/**
 * Ghostty terminal title integration.
 *
 * - Shows project/session in the terminal title
 * - Shows a braille spinner in the title while the agent is working
 * - Shows the braille spinner backwards while context is compacting
 * - Shows a ? marker while an extension prompt is waiting for input
 * - Updates title with the current tool name during tool execution
 * - Includes background Review and Subagent work via their session-scoped lifecycle events
 *
 * Pi now emits native OSC 9;4 progress indicators, so this extension only manages the title.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import path from "node:path";

const STATUS_SPINNER_INTERVAL_MS = 80;
const STATUS_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export default function (pi: ExtensionAPI) {
  const activeTools = new Map<string, string>();
  let isWorking = false;
  let isCompacting = false;
  let frameIndex = 0;
  let spinner: { timer: ReturnType<typeof setInterval>; title: string } | undefined;
  let promptPending = false;
  let latestCtx: ExtensionContext | undefined;
  let currentSessionKey: string | undefined;
  const activeBackgroundSessions = new Map([
    ["review", new Set<string>()],
    ["subagent", new Set<string>()],
  ]);

  function stopSpinner(): void {
    if (!spinner) return;
    clearInterval(spinner.timer);
    spinner = undefined;
  }

  function currentFrame(): string {
    return STATUS_SPINNER_FRAMES[frameIndex % STATUS_SPINNER_FRAMES.length];
  }

  function resetFrame(): void {
    frameIndex = 0;
  }

  function advanceFrame(): void {
    const step = isCompacting ? -1 : 1;
    frameIndex = (frameIndex + step + STATUS_SPINNER_FRAMES.length) % STATUS_SPINNER_FRAMES.length;
  }

  function getActiveBackgroundRun(): string | undefined {
    for (const [kind, sessions] of activeBackgroundSessions) {
      if (currentSessionKey && sessions.has(currentSessionKey)) return kind;
    }
    return undefined;
  }

  function isBusy(): boolean {
    return isWorking || isCompacting || getActiveBackgroundRun() !== undefined;
  }

  function getWorkingExtra(): string | undefined {
    const currentTool = [...activeTools.values()].at(-1);
    if (currentTool) return currentTool;
    if (isCompacting) return "compacting";
    if (!isWorking) return getActiveBackgroundRun();
    return undefined;
  }

  function syncTitle(ctx: ExtensionContext): void {
    const busy = isBusy();
    const segments = [path.basename(ctx.cwd)];
    const sessionName = ctx.sessionManager.getSessionName();
    if (sessionName) segments.push(sessionName);
    const extra = busy ? getWorkingExtra() : undefined;
    if (extra) segments.push(extra);

    const title = segments.join(" · ");
    const marker = promptPending ? "?" : busy ? currentFrame() : "π";
    ctx.ui.setTitle(`${marker} · ${title}`);

    if (promptPending || !busy) {
      stopSpinner();
    } else if (spinner) {
      // Frequent tool changes must not restart the frame clock.
      spinner.title = title;
    } else {
      const timer = setInterval(() => {
        if (!spinner) return;
        advanceFrame();
        ctx.ui.setTitle(`${currentFrame()} · ${spinner.title}`);
      }, STATUS_SPINNER_INTERVAL_MS);
      spinner = { timer, title };
    }
  }

  function startCompaction(ctx: ExtensionContext, signal: AbortSignal): void {
    isCompacting = true;
    activeTools.clear();
    resetFrame();
    signal.addEventListener("abort", () => stopCompaction(ctx), { once: true });
    syncTitle(ctx);
  }

  function stopCompaction(ctx: ExtensionContext): void {
    if (!isCompacting) return;
    isCompacting = false;
    syncTitle(ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    currentSessionKey = getSessionKey(ctx);
    syncTitle(ctx);
  });

  pi.on("session_info_changed", (_event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    syncTitle(ctx);
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    isCompacting = false;
    isWorking = true;
    activeTools.clear();
    resetFrame();
    syncTitle(ctx);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    isWorking = false;
    activeTools.clear();
    syncTitle(ctx);
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    if (!ctx.hasUI) return;
    activeTools.set(event.toolCallId, event.toolName);
    latestCtx = ctx;
    if (isWorking) syncTitle(ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (!ctx.hasUI) return;
    activeTools.delete(event.toolCallId);
    latestCtx = ctx;
    if (isWorking) syncTitle(ctx);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    startCompaction(ctx, event.signal);
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    stopCompaction(ctx);
  });

  pi.on("session_compact_failed", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    latestCtx = ctx;
    stopCompaction(ctx);
  });

  pi.on("ui_prompt_start", async (_event, ctx) => {
    promptPending = true;
    latestCtx = ctx;
    if (ctx.hasUI) syncTitle(ctx);
  });

  pi.on("ui_prompt_end", async (_event, ctx) => {
    promptPending = false;
    latestCtx = ctx;
    if (ctx.hasUI) syncTitle(ctx);
  });

  for (const [kind, sessions] of activeBackgroundSessions) {
    pi.events.on(`${kind}:start`, (data) => {
      const sessionKey = extractSessionKey(data);
      if (!sessionKey) return;
      sessions.add(sessionKey);

      const ctx = latestCtx;
      if (!ctx || !ctx.hasUI || currentSessionKey !== sessionKey) return;
      syncTitle(ctx);
    });

    pi.events.on(`${kind}:end`, (data) => {
      const sessionKey = extractSessionKey(data);
      if (!sessionKey) return;
      sessions.delete(sessionKey);

      const ctx = latestCtx;
      if (!ctx || !ctx.hasUI || currentSessionKey !== sessionKey) return;
      syncTitle(ctx);
    });
  }

  pi.on("session_shutdown", async (_event, ctx) => {
    stopSpinner();
    isWorking = false;
    isCompacting = false;
    activeTools.clear();
    promptPending = false;
    const sessionKey = getSessionKey(ctx);
    for (const sessions of activeBackgroundSessions.values()) sessions.delete(sessionKey);
    if (currentSessionKey === sessionKey) currentSessionKey = undefined;
    latestCtx = undefined;
  });
}

function getSessionKey(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionFile() ?? `session:${ctx.sessionManager.getSessionId()}`;
}

function extractSessionKey(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const payload = data as { sessionKey?: unknown };
  if (typeof payload.sessionKey !== "string") return undefined;
  const sessionKey = payload.sessionKey.trim();
  return sessionKey.length > 0 ? sessionKey : undefined;
}
