import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { mock, type MockTracker } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  InteractiveMode,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionContext,
  type ExtensionFactory,
  type InteractiveModeOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { deadline } from "./async.js";
import { type createPiResources, fixtureModel } from "./pi.js";

const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { ProcessTerminal, TuiMainScreen, TuiAltScreen }: typeof import("@earendil-works/pi-tui") =
  await import(requireFromPi.resolve("@earendil-works/pi-tui"));

/** Substitute physical I/O only. Native layout, overlays, focus and input priority stay real. */
export function captureTerminal(columns: number, rows: number, target = ProcessTerminal.prototype) {
  let input: ((data: string) => void) | undefined;
  let resize: (() => void) | undefined;
  const writes: string[] = [];
  const waiters = new Map<string, () => void>();
  mock.getter(target, "columns", () => columns);
  mock.getter(target, "rows", () => rows);
  mock.method(target, "start", (onInput: (data: string) => void, onResize: () => void) => {
    input = onInput;
    resize = onResize;
  });
  mock.method(target, "stop", () => {
    input = undefined;
    resize = undefined;
  });
  mock.method(target, "drainInput", async () => {});
  mock.method(target, "write", (data: string) => {
    writes.push(data);
    const plain = stripVTControlCharacters(data);
    for (const [text, resolve] of waiters) if (plain.includes(text)) resolve();
  });
  for (const method of [
    "moveBy",
    "hideCursor",
    "showCursor",
    "clearLine",
    "clearFromCursor",
    "clearScreen",
    "setTitle",
    "setProgress",
  ] as const)
    mock.method(target, method, () => {});
  return {
    writes,
    get started() {
      return input !== undefined;
    },
    send(data: string) {
      assert.ok(input, "terminal must be running");
      input(data);
    },
    resize(newColumns: number, newRows: number) {
      columns = newColumns;
      rows = newRows;
      assert.ok(resize, "terminal must be running");
      resize();
    },
    repaint(tui: TUI) {
      writes.length = 0;
      tui.renderNow(true);
      return writes.map(stripVTControlCharacters).join("");
    },
    async waitForText(text: string) {
      if (writes.some((data) => stripVTControlCharacters(data).includes(text))) return;
      try {
        await deadline(
          new Promise<void>((resolve) => waiters.set(text, resolve)),
          `terminal output: ${text}`,
        );
      } finally {
        waiters.delete(text);
      }
    },
  };
}

/** Deliver a normalized left click to a progress widget without running a fullscreen terminal. */
export function clickWidgetHeader(widget: Component, heading: RegExp) {
  const width = 160;
  const lines = widget.render(width);
  assert.match(stripVTControlCharacters(lines[0] ?? ""), heading);
  widget.handleMouse?.({
    type: "click",
    button: "left",
    x: 1,
    y: 0,
    screenX: 1,
    screenY: 0,
    width,
    height: lines.length,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

/** Capture public session context, TUI and real overlay handles without inspecting host internals. */
export function observeInteractive() {
  let overlay: OverlayHandle | undefined;
  for (const screen of [TuiMainScreen, TuiAltScreen]) {
    const showOverlay = screen.prototype.showOverlay;
    mock.method(
      screen.prototype,
      "showOverlay",
      function (this: TUI, ...args: Parameters<TUI["showOverlay"]>) {
        overlay = showOverlay.apply(this, args);
        return overlay;
      },
    );
  }
  return {
    ...observeScreen(),
    getOverlayBounds() {
      const bounds = overlay?.getBounds();
      assert.ok(bounds, "overlay must be visible and rendered");
      return bounds;
    },
  };
}

/** Bind a zero-row observer to this app only, including after session replacement. */
export function observeScreen() {
  let ctx: ExtensionContext | undefined;
  let tui: TUI | undefined;
  const extension: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, context) => {
      ctx = context;
      ctx.ui.setWidget("interactive-test-observer", (screen) => {
        tui = screen;
        return { render: () => [], invalidate() {} };
      });
    });
    pi.on("session_shutdown", () => ctx?.ui.setWidget("interactive-test-observer", undefined));
  };
  return {
    extension,
    get() {
      assert.ok(ctx && tui, "interactive session must be initialized");
      return { ctx, tui };
    },
  };
}

/** Start the real application with caller-owned isolated resources and history. */
export async function openInteractive(
  resources: Awaited<ReturnType<typeof createPiResources>>,
  failures: unknown[],
  modeName: "default" | "regular" = "default",
  options: {
    terminal?: InteractiveModeOptions["terminal"];
    replace?: (cwd: string, agentDir: string) => Promise<typeof resources>;
  } = {},
) {
  let unsubscribe: (() => void) | undefined;
  const create: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir,
    sessionManager,
    sessionStartEvent,
  }) => {
    if (sessionStartEvent) {
      if (!options.replace) {
        const error = new Error("Unexpected session replacement");
        failures.push(error);
        throw error;
      }
      resources = await options.replace(cwd, agentDir);
    }
    resources.settingsManager.setTheme("dark");
    resources.settingsManager.setQuietStartup(true);
    resources.settingsManager.setShowTerminalProgress(false);
    await resources.settingsManager.flush();
    const services = { ...resources, diagnostics: [] };
    const result = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: fixtureModel,
      noTools: "all",
    });
    unsubscribe?.();
    unsubscribe = result.session.extensionRunner.onError((error) => failures.push(error));
    return { ...result, services, diagnostics: [] };
  };
  const runtime = await createAgentSessionRuntime(create, resources);
  const mode = new InteractiveMode(runtime, {
    terminal: options.terminal,
    ...(modeName === "regular" ? { tuiMode: "regular" as const } : {}),
    initialThemeSetting: "dark",
  });
  const dispose = async () => {
    try {
      await runtime.session.abort();
    } finally {
      mode.stop();
      try {
        await runtime.dispose();
      } finally {
        unsubscribe?.();
        await runtime.services.settingsManager.flush();
      }
    }
  };
  try {
    await mode.init();
    return {
      get session() {
        return runtime.session;
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Reject all external work except Pi's exact startup executable probes. Owners may stub required HTTP. */
export function rejectInteractiveExternalWork(
  failures: unknown[],
  allow: {
    network?: (tracker: MockTracker, reject: (operation: string) => never) => void;
    spawn?: (
      ...args: Parameters<typeof childProcess.spawn>
    ) => ReturnType<typeof childProcess.spawn> | undefined;
  } = {},
) {
  const reject = (...args: unknown[]): never => {
    const error = new Error(`Unexpected external work: ${String(args[0])}`);
    failures.push(error);
    throw error;
  };
  mock.method(globalThis, "fetch", reject);
  if (allow.network) allow.network(mock, reject);
  else mock.method(Socket.prototype, "connect", reject);
  mock.method(childProcess, "spawnSync", (command: string, args: string[], options: unknown) => {
    if (
      (command === "fd" || command === "rg") &&
      JSON.stringify(args) === '["--version"]' &&
      JSON.stringify(options) === '{"stdio":"pipe"}'
    )
      return {
        status: 0,
        signal: null,
        pid: 0,
        output: [],
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      };
    return reject(command, args);
  });
  mock.method(
    childProcess,
    "spawn",
    (...args: Parameters<typeof childProcess.spawn>) => allow.spawn?.(...args) ?? reject(args[0]),
  );
  for (const method of ["exec", "execSync", "execFile", "execFileSync", "fork"] as const)
    mock.method(childProcess, method, reject);
  syncBuiltinESMExports();
}
