/**
 * Loop Extension
 *
 * Provides a /loop command that starts a follow-up loop with a breakout condition.
 * Repeat after the current run settles, until the user stops the loop or the
 * agent calls signal_loop_success.
 */

import { setImmediate as nextCheckPhase } from "node:timers/promises";
import { Type } from "typebox";
import type { Api, Model, UserMessage } from "@earendil-works/pi-ai";
import {
  compact,
  defineTool,
  keyText,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  isKeyRelease,
  Text,
  type Component,
  type TUI,
  type TuiMainScreen,
} from "@earendil-works/pi-tui";

const LOOP_PRESETS = [
  { value: "tests", label: "Until tests pass" },
  { value: "custom", label: "Until custom condition" },
  { value: "self", label: "Self driven (agent decides)" },
] as const;
const STOP_LABEL = "Stop looping (keep current work running)";

const LOOP_STATE_ENTRY = "loop-state";
const OPENAI_FAST_MODEL_ID = "gpt-6-luna";
const ANTHROPIC_FAST_MODEL_ID = "claude-haiku-5-5";

const SUMMARY_SYSTEM_PROMPT = `You summarize loop breakout conditions for a status widget.
Return a concise phrase (max 6 words) that says when the loop should stop.
Use plain text only, no quotes, no punctuation, no prefix.

Form should be "breaks when ...", "loops until ...", "stops on ...", "runs until ...", or similar.
Use the best form that makes sense for the loop condition.
`;

type LoopMode = (typeof LOOP_PRESETS)[number]["value"];

type LoopStateData = {
  active: boolean;
  mode?: LoopMode;
  condition?: string;
  prompt?: string;
  summary?: string;
  loopCount?: number;
};

type BreakConfirmation = {
  controller: AbortController;
  done: Promise<void>;
  editor?: Component;
  repeatOnDecline: boolean;
};

type ModelFamily = "openai" | "anthropic";

type ModelSelection = {
  model: Model<Api>;
};

function detectModelFamily(provider: string): ModelFamily | null {
  const normalizedProvider = provider.toLowerCase();
  if (normalizedProvider.includes("openai")) return "openai";
  if (normalizedProvider.includes("anthropic")) return "anthropic";
  return null;
}

function buildPrompt(mode: LoopMode, condition?: string): string {
  switch (mode) {
    case "tests":
      return (
        "Run all tests. If they are passing, call the signal_loop_success tool. " +
        "Otherwise continue until the tests pass."
      );
    case "custom": {
      const customCondition = condition?.trim() || "the custom condition is satisfied";
      return (
        `Continue until the following condition is satisfied: ${customCondition}. ` +
        "When it is satisfied, call the signal_loop_success tool."
      );
    }
    case "self":
      return "Continue until you are done. When finished, call the signal_loop_success tool.";
  }
}

function summarizeCondition(mode: LoopMode, condition?: string): string {
  switch (mode) {
    case "tests":
      return "tests pass";
    case "custom": {
      const summary = condition?.trim() || "custom condition";
      return summary.length > 48 ? `${summary.slice(0, 45)}...` : summary;
    }
    case "self":
      return "done";
  }
}

function getConditionText(mode: LoopMode, condition?: string): string {
  switch (mode) {
    case "tests":
      return "tests pass";
    case "custom":
      return condition?.trim() || "custom condition";
    case "self":
      return "you are done";
  }
}

async function selectSummaryModel(
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<ModelSelection | null> {
  signal.throwIfAborted();
  if (!ctx.model) return null;

  const family = detectModelFamily(ctx.model.provider);
  if (family) {
    const modelId = family === "openai" ? OPENAI_FAST_MODEL_ID : ANTHROPIC_FAST_MODEL_ID;
    const providerCandidates =
      family === "openai"
        ? [ctx.model.provider, "openai-codex", "openai"]
        : [ctx.model.provider, "anthropic"];

    for (const provider of new Set(providerCandidates)) {
      const candidate = ctx.modelRegistry.find(provider, modelId);
      if (!candidate) continue;

      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(candidate);
      signal.throwIfAborted();
      if (auth.ok) return { model: candidate };
    }
  }

  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
  signal.throwIfAborted();
  return auth.ok ? { model: ctx.model } : null;
}

async function summarizeBreakoutCondition(
  ctx: ExtensionContext,
  mode: LoopMode,
  condition: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  const fallback = summarizeCondition(mode, condition);
  const selection = await selectSummaryModel(ctx, signal);
  if (!selection) return fallback;

  const conditionText = getConditionText(mode, condition);
  const userMessage: UserMessage = {
    role: "user",
    content: [{ type: "text", text: conditionText }],
    timestamp: Date.now(),
  };

  const response = await ctx.modelRegistry.complete(
    selection.model,
    {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [userMessage],
    },
    { signal },
  );

  if (response.stopReason === "aborted" || response.stopReason === "error") {
    return fallback;
  }

  const summary = response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  if (!summary) return fallback;
  return summary.length > 60 ? `${summary.slice(0, 57)}...` : summary;
}

function getCompactionInstructions(mode: LoopMode, condition?: string): string {
  const conditionText = getConditionText(mode, condition);
  return `Loop active. Breakout condition: ${conditionText}. Preserve this loop state and breakout condition in the summary.`;
}

function loadState(ctx: ExtensionContext): LoopStateData {
  const entries = ctx.sessionManager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type: string; customType?: string; data?: LoopStateData };
    if (entry.type === "custom" && entry.customType === LOOP_STATE_ENTRY && entry.data) {
      return entry.data;
    }
  }
  return { active: false };
}

export default function loopExtension(pi: ExtensionAPI): void {
  let loopState: LoopStateData = { active: false };
  let loopGeneration = 0;
  let lastAssistantStopReason: string | undefined;
  let pendingLoopPrompt: ReturnType<typeof setImmediate> | undefined;
  let pendingLoopDispatch: Promise<void> | undefined;
  let pendingSummary: { controller: AbortController; done: Promise<void> } | undefined;
  let pendingConfirmation: BreakConfirmation | undefined;
  let uiPromptActive = false;

  function updateStatus(ctx: ExtensionContext, state: LoopStateData): void {
    if (!ctx.hasUI) return;
    if (!state.active || !state.mode) {
      ctx.ui.setWidget("loop", undefined);
      return;
    }
    const turn = `(turn ${state.loopCount ?? 0})`;
    const status = state.summary ? `Loop active: ${state.summary} ${turn}` : `Loop active ${turn}`;
    if (ctx.mode !== "tui") {
      ctx.ui.setWidget("loop", [ctx.ui.theme.fg("accent", status)]);
      return;
    }

    ctx.ui.setWidget(
      "loop",
      (tui: TUI & Partial<Pick<TuiMainScreen, "getFocusedComponent">>, theme) => {
        const sessionKey =
          ctx.sessionManager.getSessionFile() ?? `session:${ctx.sessionManager.getSessionId()}`;
        // When Review or Subagent owns the interrupt, leave the key to its cancellation dialog.
        function hasCancelAllGuard() {
          const request = { sessionKey, active: false, confirming: false };
          pi.events.emit("tau:interrupt", request);
          return request.active || request.confirming;
        }
        const dispose = ctx.ui.onTerminalInput((data) => {
          if (isKeyRelease(data) || !getKeybindings().matches(data, "app.interrupt")) return;
          const editor = tui.getFocusedComponent?.();
          if (!editor) return;
          if (pendingConfirmation?.editor === editor) return { consume: true };
          if (
            uiPromptActive ||
            pendingConfirmation ||
            !loopState.active ||
            !("onEscape" in editor) ||
            typeof editor.onEscape !== "function" ||
            ("isShowingAutocomplete" in editor &&
              typeof editor.isShowingAutocomplete === "function" &&
              editor.isShowingAutocomplete()) ||
            hasCancelAllGuard()
          )
            return;
          confirmBreak(ctx, editor);
          return { consume: true };
        });
        const text = new Text("", 1, 0);
        return {
          render(width) {
            const key =
              tui.getFocusedComponent && !hasCancelAllGuard()
                ? keyText("app.interrupt").replace(/\besc(?:ape)?\b/gi, "Esc")
                : "";
            const hint = key ? ` ${theme.fg("dim", `${key} stop`)}` : "";
            text.setText(theme.fg("accent", status) + hint);
            return text.render(width);
          },
          invalidate: () => text.invalidate(),
          dispose,
        };
      },
    );
  }

  function persistState(state: LoopStateData): void {
    pi.appendEntry(LOOP_STATE_ENTRY, state);
  }

  async function setLoopState(
    state: LoopStateData,
    ctx: ExtensionContext,
    confirmationOwner?: BreakConfirmation,
  ): Promise<boolean> {
    const generation = ++loopGeneration;
    cancelScheduledLoopPrompt();
    loopState = state;
    const cancelled = Promise.all([cancelSummary(), cancelConfirmation(confirmationOwner)]);
    try {
      persistState(state);
      updateStatus(ctx, state);
    } finally {
      await cancelled;
    }
    return generation === loopGeneration;
  }

  async function clearLoopState(ctx: ExtensionContext): Promise<void> {
    await setLoopState({ active: false }, ctx);
  }

  async function breakLoop(
    ctx: ExtensionContext,
    confirmationOwner?: BreakConfirmation,
  ): Promise<void> {
    if (await setLoopState({ active: false }, ctx, confirmationOwner))
      ctx.ui.notify("Loop ended", "info");
  }

  // An editor interrupt can be consumed before it aborts anything. SDK/RPC aborts
  // reach us only after settlement, when declining means starting another iteration.
  function confirmBreak(ctx: ExtensionContext, editor?: Component): void {
    if (pendingConfirmation) return;
    const generation = loopGeneration;
    const operation: BreakConfirmation = {
      controller: new AbortController(),
      done: Promise.resolve(),
      editor,
      repeatOnDecline: !editor || !!pendingLoopPrompt,
    };
    cancelScheduledLoopPrompt();
    pendingConfirmation = operation;
    operation.done = (async () => {
      // Defer post-abort UI until settlement returns so shutdown can cancel it.
      if (!editor) await nextCheckPhase();
      const { signal } = operation.controller;
      if (signal.aborted || generation !== loopGeneration) return;
      const confirmed = await ctx.ui.confirm(
        "Break active loop?",
        editor
          ? "Stop future iterations without cancelling current work?"
          : "Operation aborted. Stop future iterations?",
        { signal },
      );
      if (signal.aborted || generation !== loopGeneration) return;
      if (confirmed) await breakLoop(ctx, operation);
      else if (operation.repeatOnDecline) scheduleLoopPrompt(ctx);
    })().finally(() => {
      if (pendingConfirmation === operation) pendingConfirmation = undefined;
    });
    void operation.done.catch((error: unknown) => {
      console.error(
        `Loop confirmation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  function cancelConfirmation(owner?: BreakConfirmation): Promise<void> {
    const operation = pendingConfirmation;
    // A confirmation must not join itself while applying its answer. Other lifecycle
    // callers still cancel and join the entire operation, including that state change.
    if (!operation || operation === owner) return Promise.resolve();
    operation.controller.abort();
    return operation.done;
  }

  async function cancelSummary(): Promise<void> {
    const summary = pendingSummary;
    if (!summary) return;
    summary.controller.abort();
    await summary.done;
  }

  function startSummary(ctx: ExtensionContext): void {
    if (!loopState.active || !loopState.mode || loopState.summary) return;
    const { mode, condition } = loopState;
    const generation = loopGeneration;
    // A loop can survive multiple turns and declined abort confirmations.
    const controller = new AbortController();
    const done = (async () => {
      let summary: string;
      try {
        summary = await summarizeBreakoutCondition(ctx, mode, condition, controller.signal);
      } catch (error) {
        if (controller.signal.aborted || generation !== loopGeneration) return;
        summary = summarizeCondition(mode, condition);
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Loop summary failed: ${message}`, "warning");
      }
      if (controller.signal.aborted || generation !== loopGeneration) return;
      loopState = { ...loopState, summary };
      persistState(loopState);
      updateStatus(ctx, loopState);
    })().finally(() => {
      if (pendingSummary?.controller === controller) pendingSummary = undefined;
    });
    pendingSummary = { controller, done };
    // Publication failures must also be observed when no lifecycle handler is joining the task.
    void done.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Loop summary failed: ${message}`, "warning");
    });
  }

  async function triggerLoopPrompt(ctx: ExtensionContext): Promise<void> {
    const prompt = loopState.prompt;
    // A loop armed during existing work can still be stopped before its first iteration.
    if (!loopState.active || !loopState.mode || !prompt || !ctx.isIdle()) return;
    if (!pi.getActiveTools().includes("signal_loop_success")) {
      if (await setLoopState({ active: false }, ctx)) notifyMissingSuccessTool(ctx);
      return;
    }
    if (ctx.hasPendingMessages()) return;

    const loopCount = (loopState.loopCount ?? 0) + 1;
    loopState = { ...loopState, loopCount };
    persistState(loopState);
    updateStatus(ctx, loopState);

    pi.sendMessage(
      {
        customType: "loop",
        content: prompt,
        display: true,
      },
      {
        deliverAs: "followUp",
        triggerTurn: true,
      },
    );
  }

  function notifyMissingSuccessTool(ctx: ExtensionContext): void {
    const message =
      "Loop requires the active signal_loop_success tool. Enable it before starting /loop.";
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.error(message);
  }

  function scheduleLoopPrompt(ctx: ExtensionContext): void {
    if (pendingLoopPrompt || pendingLoopDispatch) return;

    pendingLoopPrompt = setImmediate(() => {
      pendingLoopPrompt = undefined;
      if (!loopState.active) return;
      const done = triggerLoopPrompt(ctx)
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Loop dispatch failed: ${message}`);
        })
        .finally(() => {
          if (pendingLoopDispatch === done) pendingLoopDispatch = undefined;
        });
      pendingLoopDispatch = done;
    });
    pendingLoopPrompt.unref?.();
  }

  function cancelScheduledLoopPrompt(): void {
    if (!pendingLoopPrompt) return;
    clearImmediate(pendingLoopPrompt);
    pendingLoopPrompt = undefined;
  }

  async function showLoopSelector(ctx: ExtensionContext): Promise<LoopMode | "stop" | undefined> {
    const labels: string[] = LOOP_PRESETS.map((preset) => preset.label);
    if (loopState.active) labels.unshift(STOP_LABEL);
    const selection = await ctx.ui.select(
      loopState.active ? "Select a loop action" : "Select a loop preset",
      labels,
    );
    return selection === STOP_LABEL
      ? "stop"
      : LOOP_PRESETS.find((preset) => preset.label === selection)?.value;
  }

  function getLoopArgumentCompletions(prefix: string) {
    const token = prefix.trimStart().toLowerCase();
    if (/\s/.test(token)) return null;
    const matches = LOOP_PRESETS.filter(({ value }) => value.startsWith(token)).map(
      ({ value }) => ({
        value: value === "custom" ? "custom " : value,
        label: value,
      }),
    );
    return matches.length ? matches : null;
  }

  pi.registerTool(
    defineTool({
      name: "signal_loop_success",
      label: "Signal Loop Success",
      description:
        "Stop the active loop when the breakout condition is satisfied. Only call signal_loop_success when explicitly instructed to do so by the user, tool, or system prompt.",
      promptSnippet: "Signal that the active /loop breakout condition has been satisfied",
      promptGuidelines: [
        "Call signal_loop_success only when the active loop's breakout condition is actually satisfied.",
        "Do not call signal_loop_success unless a loop is currently active.",
      ],
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        if (!loopState.active) {
          return {
            content: [{ type: "text", text: "No active loop is running." }],
            details: { active: false },
          };
        }

        await clearLoopState(ctx);

        return {
          content: [{ type: "text", text: "Loop ended." }],
          details: { active: false },
        };
      },
    }),
  );

  pi.registerCommand("loop", {
    description: "Choose a loop preset or stop an active loop",
    getArgumentCompletions: getLoopArgumentCompletions,
    handler: async (args, ctx) => {
      const generationAtInput = loopGeneration;
      const input = args.trim();
      const name = input.split(/\s+/, 1)[0].toLowerCase();
      let condition = input.slice(name.length).trim();
      let mode: LoopMode | undefined = LOOP_PRESETS.find(({ value }) => value === name)?.value;
      if (!name && ctx.mode === "tui") {
        const selection = await showLoopSelector(ctx);
        if (!selection || generationAtInput !== loopGeneration) return;
        if (selection === "stop") {
          await breakLoop(ctx);
          return;
        }
        mode = selection;
      }
      if (
        !mode ||
        (mode !== "custom" && condition) ||
        (mode === "custom" && !condition && ctx.mode !== "tui")
      ) {
        ctx.ui.notify("Usage: /loop tests | /loop custom <condition> | /loop self", "warning");
        return;
      }
      if (mode === "custom" && !condition) {
        condition = (await ctx.ui.editor("Enter loop breakout condition:", ""))?.trim() ?? "";
        if (!condition || generationAtInput !== loopGeneration) return;
      }

      if (loopState.active) {
        const confirm = ctx.hasUI
          ? await ctx.ui.confirm("Replace active loop?", "A loop is already active. Replace it?")
          : true;
        if (!confirm) {
          ctx.ui.notify("Loop unchanged", "info");
          return;
        }
      }

      if (!pi.getActiveTools().includes("signal_loop_success")) {
        notifyMissingSuccessTool(ctx);
        return;
      }

      if (generationAtInput !== loopGeneration) return;
      const summarizedState: LoopStateData = {
        active: true,
        mode,
        condition: condition || undefined,
        prompt: buildPrompt(mode, condition),
        loopCount: 0,
      };
      if (!(await setLoopState(summarizedState, ctx))) return;
      const generation = loopGeneration;
      ctx.ui.notify("Loop active", "info");
      await triggerLoopPrompt(ctx);

      if (generation === loopGeneration) startSummary(ctx);
    },
  });

  pi.on("ui_prompt_start", () => {
    uiPromptActive = true;
  });
  pi.on("ui_prompt_end", () => {
    uiPromptActive = false;
  });

  function retirePostAbortConfirmation() {
    if (pendingConfirmation && !pendingConfirmation.editor) return cancelConfirmation();
  }
  pi.on("input", retirePostAbortConfirmation);
  pi.on("agent_start", retirePostAbortConfirmation);

  pi.on("agent_end", (event) => {
    lastAssistantStopReason = event.messages.findLast(
      (message) => message.role === "assistant",
    )?.stopReason;
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!loopState.active) return;

    if (lastAssistantStopReason === "error" && !event.aborted) {
      await clearLoopState(ctx);
      ctx.ui.notify("Loop stopped after an agent error", "error");
      return;
    }

    if (pendingConfirmation) {
      // Settlement while the question is open must not spend another iteration.
      pendingConfirmation.repeatOnDecline = true;
      return;
    }
    if (event.aborted || lastAssistantStopReason === "aborted") {
      if (ctx.hasUI) confirmBreak(ctx);
      else await breakLoop(ctx);
      return;
    }

    scheduleLoopPrompt(ctx);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!loopState.active || !loopState.mode || !ctx.model) return;
    const request = { session: ctx.sessionManager, instructions: "", handled: false };
    pi.events.emit("tau:compaction", request);
    if (request.handled) return;
    const instructionParts = [event.customInstructions, request.instructions]
      .filter(Boolean)
      .join("\n\n");

    try {
      const compaction = await compact(
        event.preparation,
        ctx.model,
        undefined,
        undefined,
        instructionParts,
        event.signal,
        ctx.thinkingLevel,
        ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
      );
      return { compaction };
    } catch (error) {
      if (ctx.hasUI && !event.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Loop compaction failed: ${message}`, "warning");
      }
      return;
    }
  });

  async function restoreLoopState(ctx: ExtensionContext): Promise<void> {
    cancelScheduledLoopPrompt();
    const generation = ++loopGeneration;
    lastAssistantStopReason = undefined;
    const cancelled = Promise.all([cancelSummary(), pendingLoopDispatch, cancelConfirmation()]);
    try {
      loopState = loadState(ctx);
      updateStatus(ctx, loopState);
    } finally {
      await cancelled;
    }
    if (generation === loopGeneration) startSummary(ctx);
  }

  pi.on("session_start", (_event, ctx) => {
    // Contribute the same instructions whether Compaction or Loop owns the summary.
    const session = ctx.sessionManager;
    pi.events.on("tau:compaction", (data) => {
      const request = data as { session: typeof session; instructions: string };
      if (request?.session === session && loopState.active && loopState.mode) {
        request.instructions = getCompactionInstructions(loopState.mode, loopState.condition);
      }
    });
    return restoreLoopState(ctx);
  });

  pi.on("session_tree", (_event, ctx) => restoreLoopState(ctx));

  pi.on("session_shutdown", async (_event, ctx) => {
    loopGeneration += 1;
    cancelScheduledLoopPrompt();
    const wasActive = loopState.active;
    loopState = { active: false }; // Leave the saved branch state untouched on interactive shutdown.
    try {
      if (wasActive && ctx.mode === "tui") ctx.ui.setWidget("loop", undefined);
    } finally {
      await Promise.all([cancelSummary(), pendingLoopDispatch, cancelConfirmation()]);
    }
  });
}
