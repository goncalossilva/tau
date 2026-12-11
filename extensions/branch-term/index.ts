import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  copyToClipboard,
  getAgentDir,
  SessionManager,
  highlightCode,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

const TERMINAL_FLAG = "branch-term";
const TMUX_LAYOUT_FLAG = "branch-tmux-layout";
const BRANCH_ENTRY_TYPE = "branch-term-message";
const MANUAL_RESUME_INTRO =
  "Branch session ready. Run this command in a separate terminal or tmux pane";

type TmuxLayout = "window" | "split-right" | "split-down";
type CommandMessageDetails = {
  intro: string;
  command: string;
  copiedToClipboard: boolean;
};

const TMUX_LAYOUT_CONFIG: Record<
  TmuxLayout,
  {
    label: string;
    commandArgs: (cwd: string, command: string) => string[];
  }
> = {
  window: {
    label: "window",
    commandArgs: (cwd, command) => ["new-window", "-c", cwd, "-n", "branch", command],
  },
  "split-right": {
    label: "split (right)",
    commandArgs: (cwd, command) => ["split-window", "-h", "-c", cwd, command],
  },
  "split-down": {
    label: "split (down)",
    commandArgs: (cwd, command) => ["split-window", "-v", "-c", cwd, command],
  },
};

function getStringFlag(pi: ExtensionAPI, flagName: string): string | undefined {
  const value = pi.getFlag(flagName);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTmuxLayout(value: string | undefined): TmuxLayout | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (Object.hasOwn(TMUX_LAYOUT_CONFIG, normalized)) {
    return normalized as TmuxLayout;
  }
  return undefined;
}

function parseBranchArgs(args: string): { tmuxLayout?: TmuxLayout; error?: string } {
  const tokens = args
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);

  if (tokens.length === 0) return {};

  if (tokens.length === 1) {
    const shorthandLayout = parseTmuxLayout(tokens[0]);
    if (shorthandLayout) return { tmuxLayout: shorthandLayout };

    if (tokens[0].startsWith("layout=")) {
      const explicitLayout = parseTmuxLayout(tokens[0].slice("layout=".length));
      if (explicitLayout) return { tmuxLayout: explicitLayout };
    }
  }

  return {
    error:
      "Usage: /branch [window|split-right|split-down] or /branch layout=<window|split-right|split-down>",
  };
}

function getBranchArgumentCompletions(
  prefix: string,
): Array<{ value: string; label: string }> | null {
  const trimmed = prefix.trim().toLowerCase();
  if (trimmed.includes(" ")) return null;

  const layouts = Object.keys(TMUX_LAYOUT_CONFIG) as TmuxLayout[];
  const options = [
    ...layouts.map((layout) => ({ value: layout, label: layout })),
    ...layouts.map((layout) => ({ value: `layout=${layout}`, label: `layout=${layout}` })),
  ];
  const matches = options.filter((option) => option.label.startsWith(trimmed));
  if (!matches.length) return null;

  return matches;
}

function renderTerminalCommand(template: string): string {
  // Paths stay data even when they contain shell syntax or placeholder-like text.
  const command = template.replace(
    /\{(cwd|session|command)\}/g,
    (_match, name: string) => `"$TAU_BRANCH_${name.toUpperCase()}"`,
  );
  return /\{(command|session)\}/.test(template) ? command : `${command} "$TAU_BRANCH_SESSION"`;
}

// Shared outside the factory so detached children cannot retain a session through this listener.
function ignoreDetachedLauncherError(): void {}

function shellQuote(value: string): string {
  if (value.length === 0) return "''";
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatCommandMessageIntro(intro: string, copiedToClipboard: boolean): string {
  return `${intro}${copiedToClipboard ? " (copied to clipboard)" : ""}:`;
}

async function showCommandMessage(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  intro: string,
  command: string,
): Promise<void> {
  const copiedToClipboard =
    ctx.mode === "tui" &&
    (await copyToClipboard(command).then(
      () => true,
      () => false,
    ));
  if (ctx.mode === "print") {
    console.log(formatCommandMessageIntro(intro, copiedToClipboard));
    console.log(command);
    return;
  }

  pi.appendEntry<CommandMessageDetails>(BRANCH_ENTRY_TYPE, {
    intro,
    command,
    copiedToClipboard,
  });
}

function hasValidSessionFile(sessionFile: string): boolean {
  if (!fs.existsSync(sessionFile)) return false;

  try {
    const firstLine = fs.readFileSync(sessionFile, "utf8").split("\n", 1)[0]?.trim();
    if (!firstLine) return false;

    const header = JSON.parse(firstLine) as Partial<SessionHeader>;
    return header.type === "session" && typeof header.id === "string";
  } catch {
    return false;
  }
}

/** Write a standalone handoff snapshot when Pi defers persistence; discard the manager afterward. */
function persistFork(manager: SessionManager): string {
  const sessionFile = manager.getSessionFile();
  const header = manager.getHeader();
  if (!sessionFile || !header) throw new Error("Failed to create branched session");
  if (!fs.existsSync(sessionFile)) {
    const contents =
      [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    fs.mkdirSync(dirname(sessionFile), { recursive: true });
    const fd = fs.openSync(sessionFile, "wx");
    try {
      fs.writeFileSync(fd, contents);
    } catch (error) {
      fs.rmSync(sessionFile, { force: true });
      throw error;
    } finally {
      fs.closeSync(fd);
    }
  }
  return sessionFile;
}

export default function (pi: ExtensionAPI) {
  const launchObservers = new Set<() => void>();
  pi.on("session_start", releaseLaunchObservers);
  pi.on("session_shutdown", releaseLaunchObservers);

  pi.registerEntryRenderer<CommandMessageDetails>(BRANCH_ENTRY_TYPE, (entry, _options, theme) => {
    const details = entry.data;
    if (!details || typeof details.intro !== "string" || typeof details.command !== "string") {
      return undefined;
    }

    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(
      new Text(
        [
          theme.fg(
            "customMessageText",
            formatCommandMessageIntro(details.intro, details.copiedToClipboard),
          ),
          "",
          highlightCode(details.command, "bash").join("\n"),
        ].join("\n"),
        0,
        0,
      ),
    );
    return box;
  });

  pi.registerFlag(TERMINAL_FLAG, {
    description:
      "Bash launcher template. Unquoted {cwd}, {session}, and {command} become single arguments; {command} is a command string for e.g. bash -c.",
    type: "string",
  });

  pi.registerFlag(TMUX_LAYOUT_FLAG, {
    description:
      "When inside tmux, choose where branch sessions open: window (default), split-right, or split-down.",
    type: "string",
  });

  pi.registerCommand("branch", {
    description: "Fork current session into tmux (window/split) or show a resume command",
    getArgumentCompletions: getBranchArgumentCompletions,
    handler: async (args, ctx) => {
      const parsedArgs = parseBranchArgs(args);
      if (parsedArgs.error) {
        if (ctx.hasUI) ctx.ui.notify(parsedArgs.error, "warning");
        return;
      }

      if (!ctx.isIdle()) {
        if (ctx.hasUI) ctx.ui.notify("Queued /branch", "info");
        await ctx.waitForIdle();
      }

      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        if (ctx.hasUI)
          ctx.ui.notify("Session is not persisted. Restart without --no-session.", "error");
        return;
      }

      const leafId = ctx.sessionManager.getLeafId();
      const hasPersistedMessage = ctx.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "message" &&
            (entry.message.role === "user" || entry.message.role === "assistant"),
        );

      const sessionDir = ctx.sessionManager.getSessionDir();
      let forkManager: SessionManager;
      if (leafId && hasValidSessionFile(sessionFile)) {
        forkManager = SessionManager.open(sessionFile, sessionDir, ctx.cwd);
        if (!forkManager.createBranchedSession(leafId)) {
          throw new Error("Failed to create branched session");
        }
      } else {
        if (leafId && hasPersistedMessage) {
          throw new Error(`Current session file is missing or invalid: ${sessionFile}`);
        }

        const message = leafId
          ? "Current session has no persisted history yet. Opening a fresh session."
          : "Selected conversation is empty. Opening a fresh session.";
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else console.error(message);

        forkManager = SessionManager.create(ctx.cwd, sessionDir, {
          parentSession: resolve(sessionFile),
        });
      }

      // Pi resolves a relative vault from the parent process, not the launcher cwd.
      const forkFile = resolve(persistFork(forkManager));
      const sessionDirArg = forkManager.usesDefaultSessionDir()
        ? ""
        : ` --session-dir ${shellQuote(resolve(forkManager.getSessionDir()))}`;
      const profileAssignment = process.env.PI_CODING_AGENT_DIR
        ? `PI_CODING_AGENT_DIR=${shellQuote(resolve(getAgentDir()))} `
        : "";
      const piCommand = `${profileAssignment}pi --session ${shellQuote(forkFile)}${sessionDirArg}`;
      const resumeCommand = `cd ${shellQuote(ctx.cwd)} && ${piCommand}`;

      const terminalFlag = getStringFlag(pi, TERMINAL_FLAG);
      if (terminalFlag) {
        await launchTerminal(terminalFlag, { forkFile, piCommand, resumeCommand }, ctx);
        return;
      }

      if (process.env.TMUX) {
        const rawTmuxLayout = getStringFlag(pi, TMUX_LAYOUT_FLAG);
        const tmuxLayout =
          parsedArgs.tmuxLayout ?? (rawTmuxLayout ? parseTmuxLayout(rawTmuxLayout) : "window");

        if (!tmuxLayout) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Invalid --${TMUX_LAYOUT_FLAG}: ${rawTmuxLayout}. Using window. Valid values: window, split-right, split-down`,
              "warning",
            );
          }
        }

        const resolvedLayout = tmuxLayout ?? "window";
        const layoutConfig = TMUX_LAYOUT_CONFIG[resolvedLayout];
        const result = await pi.exec("tmux", layoutConfig.commandArgs(ctx.cwd, piCommand));
        if (result.code !== 0) {
          const details = result.stderr || result.stdout || "tmux command failed";
          if (ctx.hasUI) {
            ctx.ui.notify(`tmux failed: ${details}`, "warning");
          } else {
            console.error(`tmux failed: ${details}`);
          }
          await joinRecoveryReport(() =>
            showCommandMessage(pi, ctx, MANUAL_RESUME_INTRO, resumeCommand),
          );
          return;
        }

        if (ctx.hasUI) ctx.ui.notify(`Opened fork in new tmux ${layoutConfig.label}`, "info");
        return;
      }

      await joinRecoveryReport(() =>
        showCommandMessage(pi, ctx, MANUAL_RESUME_INTRO, resumeCommand),
      );
    },
  });

  async function launchTerminal(
    template: string,
    {
      forkFile,
      piCommand,
      resumeCommand,
    }: { forkFile: string; piCommand: string; resumeCommand: string },
    ctx: ExtensionCommandContext,
  ) {
    const reportFailure = (message: string) =>
      joinRecoveryReport(async () => {
        try {
          if (ctx.hasUI) ctx.ui.notify(`Terminal command failed: ${message}`, "error");
          else console.error(`Terminal command failed: ${message}`);
          await showCommandMessage(pi, ctx, MANUAL_RESUME_INTRO, resumeCommand);
        } catch (error) {
          console.error(
            `Could not show terminal recovery instructions: ${error instanceof Error ? error.message : String(error)}`,
          );
          console.error(`${MANUAL_RESUME_INTRO}:\n${resumeCommand}`);
        }
      });
    try {
      const child = spawn("bash", ["-c", renderTerminalCommand(template)], {
        cwd: ctx.cwd,
        env: {
          ...process.env,
          TAU_BRANCH_CWD: ctx.cwd,
          TAU_BRANCH_SESSION: forkFile,
          TAU_BRANCH_COMMAND: piCommand,
        },
        detached: true,
        stdio: "ignore",
      });
      const stopObserving = () => {
        child.removeListener("error", onError);
        child.removeListener("close", onClose);
        launchObservers.delete(stopObserving);
      };
      const onError = (error: Error) => {
        stopObserving();
        void reportFailure(error.message).catch(console.error);
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
        stopObserving();
        if (code !== 0) {
          void reportFailure(signal ? `terminated by ${signal}` : `exit code ${code}`).catch(
            console.error,
          );
        }
      };
      // A detached, user-owned launcher may still emit an error after Pi stops observing it.
      child.on("error", ignoreDetachedLauncherError);
      child.once("error", onError);
      child.once("close", onClose);
      launchObservers.add(stopObserving);
      child.unref();
    } catch (error) {
      await reportFailure(error instanceof Error ? error.message : String(error));
      return;
    }
    if (ctx.hasUI) ctx.ui.notify("Terminal launch requested", "info");
  }

  function joinRecoveryReport(publish: () => Promise<void>): Promise<void> {
    const report = publish();
    const unsubscribe = pi.on("session_shutdown", () => report);
    return report.finally(unsubscribe);
  }

  function releaseLaunchObservers() {
    for (const stopObserving of launchObservers) stopObserving();
  }
}
