import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
  AgentSessionRuntime,
  createAgentSessionFromServices,
  getAgentDir,
  InteractiveMode,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  type TUI,
  type TuiAltScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import toolDisplayMode from "../../extensions/tool-display-mode.js";
import { deadline } from "../helpers/async.js";
import { captureTerminal, rejectInteractiveExternalWork } from "../helpers/interactive.js";
import { assistantMessage, createPiResources, fixtureModel, isolatePiHome } from "../helpers/pi.js";
import { scriptedProvider } from "../helpers/provider.js";

type ActivityPacket = {
  sessionKey: string;
  source: "subagent" | "review";
  text?: string;
  action?: { label: string; onClick: () => void };
  handled?: boolean;
};
const draft = "ink";
const summary = "2 subagents, review 1/3";
const widths = [100, 40, 12, 4];

describe("tool-display-mode InteractiveMode", { concurrency: false }, () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>> | undefined;
  let app: Awaited<ReturnType<typeof openInteractive>> | undefined;
  let cwd: string;
  let failures: unknown[];
  let terminal: ReturnType<typeof captureTerminal>;
  let timers: ReturnType<typeof observeAnimationTimers>;
  let listeners: ReturnType<typeof nativeListeners>;

  beforeEach(async () => {
    home = await isolatePiHome();
    cwd = path.join(getAgentDir(), "octopus-office");
    await mkdir(cwd, { recursive: true });
    failures = [];
    rejectInteractiveExternalWork(failures);
    terminal = captureTerminal(100, 40);
    timers = observeAnimationTimers();
    listeners = nativeListeners();
  });

  afterEach(async () => {
    try {
      await app?.dispose();
      assert.equal(timers.size, 0, "native and background animation timers must be stopped");
      const writes = terminal.writes.length;
      mock.timers.tick(800);
      assert.equal(terminal.writes.length, writes, "shutdown cannot animate or repaint");
      assert.deepEqual(
        nativeListeners(),
        listeners,
        "InteractiveMode must release native listeners",
      );
      assert.deepEqual(failures, [], "unexpected work and extension errors must not be swallowed");
    } finally {
      app = undefined;
      mock.restoreAll();
      mock.timers.reset();
      syncBuiltinESMExports();
      await home?.dispose();
      home = undefined;
    }
  });

  for (const tuiMode of ["regular", "fullscreen"] as const) {
    test(`matches native border animation and background handoff in ${tuiMode} mode`, async () => {
      app = await openInteractive(cwd, failures, { tuiMode });
      terminal.send(draft);
      assert.equal(app.ctx.ui.getEditorText(), draft);
      assert.equal(app.ctx.mode, "tui");
      assert.equal(timers.size, 0);

      await app.startParent();
      assert.equal(timers.size, 1, "InteractiveMode owns the live parent spinner");
      // The reference is Pi's actual streaming indicator, instantiated by InteractiveMode.
      // Give it the same text as the later background indicator. No native renderer is copied.
      app.ctx.ui.setWorkingMessage(summary);
      const native = sampleAnimation(app.tui);
      assert.equal(native[0][0].plainTop.indexOf(summary), 5);
      assert.equal(native[0][0].plainTop, native[1][0].plainTop, "no animation before 80ms");
      assert.notEqual(native[1][0].top, native[2][0].top, "the native spinner advances at 80ms");
      assert.equal(native[0][0].top, native.at(-1)?.[0].top, "sample a complete default cycle");

      assert.equal(app.activity("subagent", "2 subagents").handled, true);
      assert.equal(app.activity("review", "review 1/3").handled, true);
      assertStatus(app.tui, `Working, ${summary}`);
      assert.equal(timers.size, 1, "activity annotates the native parent, not a second loader");

      app.ctx.ui.setToolsExpanded(true);
      assertStatus(app.tui, "Working");
      assert.ok(!editorBorder(app.tui, 100).plainTop.includes("subagents"));
      assert.equal(timers.size, 1, "expanded tools retain the native parent indicator");
      app.ctx.ui.setToolsExpanded(false);
      assertStatus(app.tui, `Working, ${summary}`);

      await app.finishParent();
      assert.equal(app.ctx.isIdle(), true);
      assert.equal(timers.size, 1, "settled parent hands off to one extension-owned loader");
      const background = sampleAnimation(app.tui);
      assert.deepEqual(
        background,
        native,
        "border bytes, placement, clipping and animation match Pi",
      );
      assertStatus(app.tui, summary);
      assert.ok(!editorBorder(app.tui, 100).plainTop.includes("Working"));
      assert.equal(app.ctx.ui.getEditorText(), draft);

      app.ctx.ui.setToolsExpanded(true);
      assertStatus(app.tui, undefined);
      assert.equal(timers.size, 0, "expansion stops the background loader");
      app.ctx.ui.setToolsExpanded(false);
      assertStatus(app.tui, summary);
      assert.equal(timers.size, 1, "collapsing restores still-running activity");
      app.activity("subagent");
      assertStatus(app.tui, "review 1/3");

      // Leave background work active to exercise shutdown, rather than first clearing its packet.
      await app.dispose();
      assert.deepEqual(app.shutdown, { reason: "quit", editorRestored: true, draft });
      assert.equal(timers.size, 0);
      assert.equal(terminal.started, false);
    });
  }

  test("routes fullscreen clicks independently to visible subagent and review counts", async () => {
    app = await openInteractive(cwd, failures, { tuiMode: "fullscreen" });
    const { ctx } = app;
    assert.equal(app.tui.mode, "fullscreen");
    const tui = app.tui as TuiAltScreen;
    tui.setCopyOnSelect(false);
    const screen = () => {
      tui.renderNow();
      return tui.getScreenLines().map(stripTerminalSequences);
    };
    const position = (text: string, offset = 0) => {
      const lines = screen();
      const row = lines.findIndex((line) => line.includes(text));
      assert.ok(row >= 0, `expected ${text} on screen`);
      const prefix = lines[row].slice(0, lines[row].indexOf(text) + offset);
      return { x: visibleWidth(prefix) + 1, y: row + 1 };
    };
    const mouse = ({ x, y }: ReturnType<typeof position>, button: number, phase: "M" | "m") =>
      terminal.send(`\x1b[<${button};${x};${y}${phase}`);
    const click = (point: ReturnType<typeof position>) => {
      mouse(point, 0, "M");
      mouse(point, 0, "m");
    };
    const assertPreserved = (toolsExpanded: boolean) => {
      assert.equal(ctx.ui.getEditorText(), draft);
      assert.equal(ctx.ui.getToolsExpanded(), toolsExpanded, "global tool display is unchanged");
    };

    const count = "2 subagents";
    const review = "review 1/3 complete";
    const clicks: string[] = [];
    terminal.send(draft);
    await app.startParent();
    app.activity("subagent", `${count} · 1 awaiting approval`, {
      label: count,
      onClick: () => clicks.push("subagent"),
    });
    app.activity("review", `${review} · 1 failed`, {
      label: review,
      onClick: () => clicks.push("review"),
    });

    const target = position(count);
    for (const neighbor of [
      position("Working"),
      position(count, count.length),
      position("awaiting approval"),
      position(review, review.length),
      position("1 failed"),
    ]) {
      click(neighbor);
    }
    assert.deepEqual(clicks, [], "neighboring text and punctuation are not interactive");
    mouse(target, 0, "M");
    mouse({ ...target, x: target.x + 1 }, 32, "M");
    mouse(target, 0, "m");
    assert.deepEqual(clicks, [], "a drag that returns to the count is not a click");

    click(target);
    const reviewTarget = position(review, review.length - 1);
    click(reviewTarget);
    assert.deepEqual(clicks, ["subagent", "review"]);
    assertPreserved(false);

    ctx.ui.setToolsExpanded(true);
    assert.doesNotMatch(screen().join("\n"), /subagents|review/);
    click(target);
    click(reviewTarget);
    assert.deepEqual(clicks, ["subagent", "review"], "hidden counts are not clickable");
    assertPreserved(true);

    ctx.ui.setToolsExpanded(false);
    await app.finishParent();
    assert.equal(ctx.isIdle(), true);
    terminal.resize(30, 40);
    assert.doesNotMatch(screen().join("\n"), /awaiting approval/);
    click(position(count, count.length - 1));
    app.activity("subagent");
    click(position(review));
    assert.deepEqual(
      clicks,
      ["subagent", "review", "subagent", "review"],
      "clipped suffixes do not hide actions",
    );
    app.activity("review", "review deduplicating");
    click(position("review"));
    assert.equal(clicks.length, 4, "deduplication has no focus rows to toggle");
    assertPreserved(false);
  });

  test("keeps native retry ahead of child activity until cancellation", async () => {
    let requests = 0;
    app = await openInteractive(cwd, failures, {
      reply: () => {
        assert.equal(++requests, 1, "cancellation cannot issue a retry request");
        return {
          ...assistantMessage(""),
          stopReason: "error",
          errorMessage: "503: The cuttlefish unplugged the router.",
        };
      },
    });
    app.session.settingsManager.applyOverrides({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 10000 },
    });
    terminal.send(draft);
    app.activity("subagent", "2 subagents");
    await app.startParent();
    assertStatus(app.tui, "Working, 2 subagents");
    const retry = deferred();
    const unsubscribe = app.session.subscribe((event) => {
      if (event.type === "auto_retry_start") retry.resolve();
    });
    try {
      app.releaseParent();
      await deadline(retry.promise, "native retry indicator");
      assertNativePriority(app, "Retrying (1/1)");
      assert.equal(timers.size, 2, "only the native spinner and retry countdown remain");
      await app.session.abort();
      await app.finishParent();
      assertStatus(app.tui, summary);
      assert.equal(timers.size, 1, "cancellation restores one background loader");
      assert.equal(requests, 1);
    } finally {
      unsubscribe();
    }
  });

  test("keeps native compaction ahead of child activity until cancellation", async () => {
    const entered = deferred();
    const release = deferred();
    app = await openInteractive(cwd, failures, {
      extensions: [
        (pi) => {
          pi.on("session_before_compact", async () => {
            entered.resolve();
            await release.promise;
            return { cancel: true };
          });
        },
      ],
    });
    terminal.send(draft);
    seedConversation(app.session);
    app.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
    app.activity("subagent", "2 subagents");
    const compacting = app.session.compact();
    const cancelled = assert.rejects(compacting, /Compaction cancelled/);
    try {
      await deadline(entered.promise, "native compaction indicator");
      assertNativePriority(app, "Compacting context...");
      assert.equal(timers.size, 1, "compaction owns the only spinner");
    } finally {
      release.resolve();
      await cancelled;
    }
    assertStatus(app.tui, summary);
    assert.equal(timers.size, 1, "compaction cleanup restores one background loader");
    assert.equal(app.ctx.isIdle(), true);
  });

  test("keeps native branch summarization ahead of child activity until navigation cleanup", async () => {
    const entered = deferred();
    const release = deferred();
    app = await openInteractive(cwd, failures, {
      extensions: [
        (pi) => {
          pi.on("session_before_tree", async (event) => {
            assert.equal(event.preparation.userWantsSummary, true);
            entered.resolve();
            await release.promise;
            return { cancel: true };
          });
        },
      ],
    });
    seedConversation(app.session);
    app.activity("subagent", "2 subagents");
    app.ctx.ui.setEditorText("/tree");
    terminal.send("\r");
    terminal.send("\x1b[A");
    terminal.send("\r");
    await terminal.waitForText("Summarize branch?");
    terminal.send("\x1b[B");
    terminal.send("\r");
    try {
      await deadline(entered.promise, "native branch-summary indicator");
      app.ctx.ui.setEditorText(draft);
      assertNativePriority(app, "Summarizing branch...");
      assert.equal(timers.size, 1, "branch summarization owns the only spinner");
    } finally {
      release.resolve();
      await terminal.waitForText("Navigation cancelled");
    }
    assertStatus(app.tui, summary);
    assert.equal(timers.size, 1, "navigation cleanup restores one background loader");
    assert.equal(app.ctx.isIdle(), true);
  });
});

/** Real SDK runtime and InteractiveMode, with scripted generation and terminal/tool-discovery boundaries. */
async function openInteractive(
  cwd: string,
  failures: unknown[],
  options: {
    tuiMode?: "regular" | "fullscreen";
    reply?: Parameters<typeof scriptedProvider>[1];
    extensions?: ExtensionFactory[];
  } = {},
) {
  let ctx!: ExtensionContext;
  let tui!: TUI;
  let events!: ExtensionAPI["events"];
  let shutdown: { reason: string; editorRestored: boolean; draft: string } | undefined;
  const entered = deferred();
  const release = deferred();
  let prompt: Promise<void> | undefined;
  const resources = await createPiResources(cwd, getAgentDir(), [
    toolDisplayMode,
    (pi) => {
      events = pi.events;
      pi.on("session_start", (_event, context) => {
        ctx = context;
        // A zero-row public widget exposes the owning TUI without replacing its editor or renderer.
        ctx.ui.setWidget("activity-test-observer", (screen) => {
          tui = screen;
          return { render: () => [], invalidate() {} };
        });
      });
      pi.on("session_shutdown", (event, context) => {
        shutdown = {
          reason: event.reason,
          editorRestored: context.ui.getEditorComponent() === undefined,
          draft: context.ui.getEditorText(),
        };
        context.ui.setWidget("activity-test-observer", undefined);
      });
    },
    scriptedProvider(fixtureModel, async (request, signal) => {
      entered.resolve();
      await release.promise;
      return options.reply?.(request, signal) ?? assistantMessage("The reef is quiet.");
    }),
    ...(options.extensions ?? []),
  ]);
  resources.settingsManager.setTheme("dark");
  resources.settingsManager.setQuietStartup(true);
  resources.settingsManager.setShowTerminalProgress(false);
  await resources.settingsManager.flush();
  const services = { ...resources, diagnostics: [] };
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: resources.sessionManager,
    model: fixtureModel,
    noTools: "all",
  });
  const unsubscribeErrors = session.extensionRunner.onError((error) => failures.push(error));
  const runtime = new AgentSessionRuntime(session, services, async () => {
    throw new Error("Unexpected session replacement in activity presentation test");
  });
  const mode = new InteractiveMode(runtime, {
    tuiMode: options.tuiMode ?? "regular",
    initialThemeSetting: "dark",
  });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    release.resolve();
    try {
      await session.abort();
      await prompt;
    } finally {
      // Same public teardown order as interactive quit, without terminating the test process.
      mode.stop();
      try {
        await runtime.dispose();
      } finally {
        unsubscribeErrors();
        await resources.settingsManager.flush();
      }
    }
  };
  try {
    await mode.init();
    return {
      ctx,
      tui,
      session,
      releaseParent: () => release.resolve(),
      get shutdown() {
        return shutdown;
      },
      async startParent() {
        assert.equal(prompt, undefined);
        prompt = session.prompt("Tend the coral nursery.");
        await deadline(entered.promise, "scripted parent generation");
      },
      async finishParent() {
        release.resolve();
        await deadline(prompt!, "parent settlement");
      },
      activity(source: ActivityPacket["source"], text?: string, action?: ActivityPacket["action"]) {
        const packet: ActivityPacket = {
          sessionKey: session.sessionFile ?? `session:${session.sessionId}`,
          source,
          text,
          action,
        };
        events.emit("tau:activity", packet);
        return packet;
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Canonical history supplies real compaction and tree-navigation preparation without provider work. */
function seedConversation(session: Awaited<ReturnType<typeof openInteractive>>["session"]) {
  for (const text of ["The octopus ordered ink.", "Keep the receipt."]) {
    session.sessionManager.appendMessage({ role: "user", content: text, timestamp: 0 });
    session.sessionManager.appendMessage(assistantMessage("Filed under sea."));
  }
  session.refreshContext();
}

/** Compare native ANSI border bytes before and after child packets, including clipped spinner-only borders. */
function assertNativePriority(app: Awaited<ReturnType<typeof openInteractive>>, label: string) {
  assertStatus(app.tui, label);
  const before = widths.map((width) => editorBorder(app.tui, width));
  assert.equal(app.activity("review", "review 1/3").handled, false);
  assert.equal(app.activity("subagent", "2 subagents").handled, false);
  assert.deepEqual(
    widths.map((width) => editorBorder(app.tui, width)),
    before,
  );
  mock.timers.tick(79);
  assert.deepEqual(
    widths.map((width) => editorBorder(app.tui, width)),
    before,
  );
  mock.timers.tick(1);
  const advanced = widths.map((width) => editorBorder(app.tui, width));
  for (const [index, border] of advanced.entries()) {
    assert.notEqual(border.top, before[index].top, "the native spinner advances at 80ms");
    assert.equal(border.bottom, before[index].bottom, "border colors remain native");
    assert.doesNotMatch(border.plainTop, /subagents|review|Working/);
  }
  assert.equal(app.ctx.ui.getEditorText(), draft);
}

/** Observe just the two native editor borders and their position around the preserved draft. */
function editorBorder(tui: TUI, width: number) {
  const lines = tui.render(width);
  const plain = lines.map(stripTerminalSequences);
  const borderRows = plain.flatMap((line, row) => (line.startsWith("─") ? [row] : []));
  assert.equal(borderRows.length, 2, "only the native editor has borders in this fixture");
  const [topRow, bottomRow] = borderRows;
  assert.equal(
    plain
      .slice(topRow + 1, bottomRow)
      .map((line) => line.trim())
      .join(""),
    draft,
  );
  const top = lines[topRow];
  const bottom = lines[bottomRow];
  assert.match(stripTerminalSequences(bottom), /^─+$/);
  assert.equal(visibleWidth(top), width);
  assert.equal(visibleWidth(bottom), width);
  return { top, bottom, editorHeight: bottomRow - topRow, plainTop: stripTerminalSequences(top) };
}

function sampleAnimation(tui: TUI) {
  // 0, 79, 80, then every 80ms through a complete ten-frame native default cycle.
  return [0, 79, 1, ...Array<number>(9).fill(80)].map((elapsed) => {
    mock.timers.tick(elapsed);
    return widths.map((width) => editorBorder(tui, width));
  });
}

function assertStatus(tui: TUI, text: string | undefined) {
  tui.renderNow();
  const border = editorBorder(tui, 100).plainTop;
  if (text === undefined) assert.match(border, /^─+$/);
  else {
    assert.ok(border.includes(text), border);
    assert.equal(
      tui
        .render(100)
        .map(stripTerminalSequences)
        .filter((line) => line.includes(text)).length,
      1,
      "activity appears only once, in the editor border",
    );
  }
}

/** Controlled clock plus live timer ownership checks, without mocking Loader or its native counterpart. */
function observeAnimationTimers() {
  mock.timers.enable({ apis: ["setInterval"] });
  const active = new Set<ReturnType<typeof setInterval>>();
  const set = globalThis.setInterval;
  const clear = globalThis.clearInterval;
  mock.method(globalThis, "setInterval", (...args: Parameters<typeof setInterval>) => {
    const timer = set(...args);
    active.add(timer);
    return timer;
  });
  mock.method(globalThis, "clearInterval", (timer: ReturnType<typeof setInterval>) => {
    active.delete(timer);
    clear(timer);
  });
  return active;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nativeListeners() {
  return {
    signals: ["SIGTERM", "SIGHUP", "uncaughtException"].map((event) => process.rawListeners(event)),
    stdout: process.stdout.rawListeners("error"),
    stderr: process.stderr.rawListeners("error"),
    stdin: process.stdin.rawListeners("data"),
    resize: process.stdout.rawListeners("resize"),
  };
}
