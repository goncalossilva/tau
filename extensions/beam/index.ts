import { rm } from "node:fs/promises";
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  isKeyRelease,
  matchesKey,
  rgbColor,
  type TUI,
  type TuiMainScreen,
} from "@earendil-works/pi-tui";
import { saveSession, snapshot } from "./session.js";
import { receive, send } from "./transport.js";

export default function (pi: ExtensionAPI) {
  let active: { controller: AbortController; done: Promise<string | void> } | undefined;
  let shuttingDown = false;
  let bash: { command: string; from: number } | undefined;

  // Pi only dispatches commands separated by a literal space. Terminal selection
  // can replace that space with a newline; never let the ticket become a prompt.
  pi.on("input", (event) => {
    if (!/^\s*\/beam\s/.test(event.text)) return;
    if (!shuttingDown && event.source === "interactive") {
      const token = event.text.trimStart().slice("/beam".length).replace(/\s+/g, "");
      if (token) pi.sendUserMessage(`/beam ${token}`, { expandPromptTemplates: true });
    }
    return { action: "handled" };
  });

  // isIdle() doesn't cover !commands. Wait until Pi records their result.
  pi.on("user_bash", (event, ctx) => {
    bash = { command: event.command, from: ctx.sessionManager.getEntries().length };
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    active?.controller.abort();
    await active?.done;
  });

  pi.registerCommand("beam", {
    description: "Send this session to another Pi, or receive one with /beam <token>",
    async handler(args, ctx) {
      if (shuttingDown) return;
      if (ctx.mode !== "tui") throw new Error("/beam requires interactive mode.");
      const { ui } = ctx;
      if (active) return ui.notify("Beam already active. Press Esc to cancel.", "warning");
      if (busy(ctx)) return ui.notify("Wait for Pi to finish before using /beam.", "warning");
      const token = args.replace(/\s+/g, "");
      if (token && !ctx.sessionManager.getSessionFile()) {
        return ui.notify("Restart without --no-session to receive a session.", "error");
      }

      const controller = new AbortController();
      const { signal } = controller;
      const release = guardInput(ui, controller, !!token);
      try {
        const transfer = token ? receiveSession(ctx, token, signal) : offerSession(ctx, signal);
        const done = transfer.catch((error) => {
          if (!shuttingDown) reportFailure(ui, signal, error);
        });
        active = { controller, done };
        // Switching emits session_shutdown. Join only the transfer there, but
        // guard the draft until Pi has bound the replacement session.
        const path = await done;
        if (!path || shuttingDown) return;
        if (signal.aborted || busy(ctx) || (await ctx.switchSession(path)).cancelled) {
          ui.notify("Session received. Open it with /resume.", "info");
        }
      } finally {
        release();
        active = undefined;
      }
    },
  });

  function busy(ctx: ExtensionContext) {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return true;
    if (!bash) return false;
    const { command, from } = bash;
    const recorded = ctx.sessionManager
      .getEntries()
      .slice(from)
      .some(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "bashExecution" &&
          entry.message.command === command,
      );
    if (recorded) bash = undefined;
    return !recorded;
  }
}

async function offerSession(ctx: ExtensionContext, signal: AbortSignal) {
  const { ui } = ctx;
  const history = await snapshot(ctx.sessionManager, signal);
  let listening = true;
  let clipboard: Promise<void> | undefined;
  try {
    await send(history, signal, announce, () => {
      listening = false;
      status(ui, "transferring");
    });
    ui.notify("Session sent.", "info");
  } finally {
    listening = false;
    ui.setStatus("beam", undefined);
    // Clipboard writes aren't cancellable. Never let a late write replace the next ticket.
    await clipboard;
  }

  function announce(ticket: string) {
    status(ui, "listening");
    const command = `/beam ${ticket}`;
    // A ticket is a credential, not a durable transcript entry.
    const show = (suffix = "") =>
      ui.notify(
        `Paste only in a Pi with /beam enabled, within 2 minutes${suffix}:\n${command}\nEsc to cancel.`,
        "info",
      );
    show();
    clipboard = copyToClipboard(command).then(
      () => {
        if (listening && !signal.aborted) show(" (copied to clipboard)");
      },
      () => {},
    );
  }
}

async function receiveSession(ctx: ExtensionContext, token: string, signal: AbortSignal) {
  const { ui } = ctx;
  status(ui, "connecting");
  try {
    const result = await receive(
      token,
      signal,
      () => status(ui, "transferring"),
      (chunks, operation) => saveSession(ctx, chunks, operation),
    );
    switch (result.status) {
      case "confirmed":
        return result.value;
      case "cancelled":
        await rm(result.value, { force: true });
        throw signal.reason;
      case "unconfirmed":
        ui.notify(
          "Session saved, but delivery confirmation failed. Open it with /resume.",
          "warning",
        );
    }
  } finally {
    ui.setStatus("beam", undefined);
  }
}

function status(ui: ExtensionUIContext, state: string) {
  const text = `beam (${state})`;
  const { theme } = ui;
  ui.setStatus(
    "beam",
    theme.appearance === "light"
      ? theme.fg("text", text)
      : theme.style(text, { fg: rgbColor(255, 255, 255) }),
  );
}

function reportFailure(ui: ExtensionUIContext, signal: AbortSignal, error: unknown) {
  if (signal.aborted) return ui.notify("Beam cancelled.", "info");
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code && ["ECONNRESET", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "Z_BUF_ERROR"].includes(code))
    return ui.notify("Beam interrupted. Run /beam again on the sender.", "error");
  ui.notify(error instanceof Error ? error.message : String(error), "error");
}

/** Pi clears extension input subscriptions during a switch, before the next editor is ready. */
function guardInput(ui: ExtensionUIContext, controller: AbortController, receiving: boolean) {
  let tui!: TUI & Partial<Pick<TuiMainScreen, "getFocusedComponent">>;
  ui.setWidget("beam-input", (screen) => {
    tui = screen;
    return { render: () => [], invalidate() {} };
  });
  ui.setWidget("beam-input", undefined);
  const composer = tui.getFocusedComponent?.();
  return tui.addInputListener((data) => {
    if (isKeyRelease(data)) return;
    const focus = tui.getFocusedComponent?.();
    // An overlay can have its own editor, and Pi can rebind the composer.
    if (focus !== composer && tui.hasOverlay()) return;
    if (!focus || !("getText" in focus) || !("setText" in focus)) return;
    if (matchesKey(data, "escape")) {
      controller.abort();
      return { consume: true };
    }
    // Native Enter can also submit a trailing backslash when mapped to newline.
    const keys = getKeybindings();
    if (
      receiving &&
      (matchesKey(data, "enter") ||
        keys.matches(data, "tui.input.submit") ||
        keys.matches(data, "app.message.followUp"))
    )
      return { consume: true };
  });
}
