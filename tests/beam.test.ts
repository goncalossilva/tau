import assert from "node:assert/strict";
import fs, { appendFile, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import tls from "node:tls";
import {
  getAgentDir,
  SessionManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  ProcessTerminal,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { send } from "../extensions/beam/transport.js";
import { restrictToLoopback } from "./beam/network.js";
import { deadline } from "./helpers/async.js";
import { clipboardBoundary } from "./helpers/clipboard.js";
import {
  captureTerminal,
  observeScreen,
  openInteractive,
  rejectInteractiveExternalWork,
} from "./helpers/interactive.js";
import { assistantMessage, createPiResources, fixtureModel, isolatePiHome } from "./helpers/pi.js";

const listening = "beam (listening)";
const selected = "Stock the lunar bakery with croissants.";
const sibling = "Stock the lunar bakery with bagels instead.";

describe("beam InteractiveMode", { concurrency: false }, () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>>;
  let clipboard: ReturnType<typeof clipboardBoundary>;
  let failures: unknown[];
  let apps: Awaited<ReturnType<typeof openBeam>>[];
  let sender: Awaited<ReturnType<typeof openBeam>>;
  let receiver: Awaited<ReturnType<typeof openBeam>>;

  beforeEach(async () => {
    failures = [];
    apps = [];
    home = await isolatePiHome();
    clipboard = clipboardBoundary(failures);
    rejectInteractiveExternalWork(failures, {
      network: restrictToLoopback,
      spawn: clipboard.spawn,
    });
    mock.method(os, "networkInterfaces", () => ({
      fixture: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    }));
    sender = await openBeam("sender", failures);
    apps.push(sender);
    receiver = await openBeam("receiver", failures);
    apps.push(receiver);
  });

  afterEach(async () => {
    try {
      clipboard?.release();
      for (const result of await Promise.allSettled(apps.map((app) => app.dispose()))) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      assert.deepEqual(failures, []);
    } finally {
      try {
        await clipboard?.dispose();
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
        await home?.dispose();
      }
    }
  });

  test("copies a visible command and resumes an independent full tree at the receiving cwd", async () => {
    const source = sender.session.sessionManager;
    const sourceFile = source.getSessionFile()!;
    const sourceBytes = await readFile(sourceFile);
    const selectedLeaf = source.getLeafId();
    const sourceEntries = structuredClone(source.getEntries());
    assert.notEqual(sourceEntries.at(-1)?.id, selectedLeaf, "the latest entry is off branch");
    const originalReceiverFile = receiver.session.sessionFile;
    const receiverCwd = receiver.cwd;
    const { command, done } = await offer();
    assert.deepEqual(clipboard.writes, [Buffer.from(command)]);
    await sender.terminal.waitForText("copied to clipboard");
    assert.equal(sender.footer().trim(), listening);

    await deadline(Promise.all([receiver.command(command), done]), "session transfer");

    assert.notEqual(receiver.session.sessionFile, originalReceiverFile);
    assert.notEqual(receiver.session.sessionFile, sourceFile);
    assert.notEqual(receiver.session.sessionId, source.getSessionId());
    assert.equal(receiver.cwd, receiverCwd);
    assert.ok(receiver.screen().includes(selected));
    assert.ok(!receiver.screen().includes(sibling));
    const received = SessionManager.open(receiver.session.sessionFile!);
    assert.equal(received.getHeader()?.cwd, receiverCwd);
    const entries = received.getEntries();
    const anchor = entries.pop();
    assert.deepEqual(entries, sourceEntries);
    assert.ok(anchor && anchor.type === "custom");
    assert.equal(anchor.customType, "beam-branch");
    assert.equal(anchor.parentId, selectedLeaf);
    assert.deepEqual(received.getBranch(), [...source.getBranch(), anchor]);

    receiver.submit("/name Midnight bakery");
    await receiver.terminal.waitForText("Session name set: Midnight bakery");
    assert.equal(
      SessionManager.open(received.getSessionFile()!).getSessionName(),
      "Midnight bakery",
    );
    assert.equal(sender.session.sessionFile, sourceFile);
    assert.equal(source.getLeafId(), selectedLeaf);
    assert.deepEqual(source.getEntries(), sourceEntries);
    assert.deepEqual(await readFile(sourceFile), sourceBytes);
    assert.ok(!sender.screen().includes(listening));
  });

  test("a manually selected 80-column command works even when the clipboard fails", async () => {
    clipboard.fail = true;
    sender.terminal.resize(80, 30);
    const { command, done } = await offer();
    const lines = sender
      .screen()
      .split("\n")
      .map((line) => line.trim());
    const start = lines.findIndex((line) => line.startsWith("/beam"));
    const end = lines.findIndex((line) => line.includes("Esc to cancel."));
    assert.ok(start >= 0 && end > start);
    const manual = lines.slice(start, end).join("\n");
    assert.match(manual, /^\/beam\n/);
    assert.equal(manual.replace(/\s+/g, ""), command.replace(" ", ""));
    const original = receiver.session.sessionFile!;
    const before = await readFile(original);
    await receiver.command(manual);
    await deadline(
      Promise.all([done, receiver.terminal.waitForText("Resumed session")]),
      "manual transfer",
    );
    assert.ok(receiver.screen().includes(selected));
    assert.deepEqual(await readFile(original), before);
    assert.ok(!sender.terminal.writes.some((text) => text.includes("copied to clipboard")));
  });

  test("does not offer a file with a malformed trailing entry that Pi would skip", async () => {
    const file = sender.session.sessionFile!;
    await appendFile(file, '{"type":"message",\n');
    assert.deepEqual(
      SessionManager.open(file).getEntries(),
      sender.session.sessionManager.getEntries(),
    );
    await deadline(sender.command("/beam"), "refusing a corrupt history");
    assert.match(sender.screen(), /invalid Beam session/i);
    assert.deepEqual(clipboard.writes, []);
    assert.ok(!sender.screen().includes(listening));
  });

  for (const reason of ["switch veto", "new follow-up"] as const) {
    test(`a ${reason} leaves the acknowledged session available to resume`, async () => {
      const original = receiver.session;
      sender.session.sessionManager.resetLeaf();
      if (reason === "switch veto") receiver.preventSwitch();
      const { command, done } = await offer();
      const receiving = receiver.command(command);
      if (reason === "new follow-up") await original.followUp("Bring the jam, too.");
      await deadline(Promise.all([receiving, done]), reason);
      assert.match(receiver.screen(), /Open it with \/resume/);
      assert.equal(receiver.session, original);
      const sessions = await SessionManager.list(receiver.cwd);
      const copy = sessions.find((session) => session.id !== original.sessionId);
      assert.ok(copy);
      const saved = SessionManager.open(copy.path);
      assert.deepEqual(saved.buildSessionContext().messages, []);
      for (const entry of sender.session.sessionManager.getEntries()) {
        assert.deepEqual(saved.getEntry(entry.id), entry);
      }
    });
  }

  for (const fault of [
    "self-parent",
    "malformed final JSON",
    "malformed tool delta",
    "malformed text block",
  ]) {
    test(`rejects ${fault} without publishing a partial session or submitting a draft`, async () => {
      const existing = receiver.session;
      const dir = existing.sessionManager.getSessionDir();
      const before = await readdir(dir);
      const first = existing.sessionManager.getEntries()[0];
      const message =
        fault === "malformed tool delta"
          ? { role: "system", content: "Bake", timestamp: 0, toolsAdded: {} }
          : { ...assistantMessage("Bake"), content: [{ type: "text", text: {} }] };
      const invalid =
        fault === "self-parent"
          ? { ...first, id: "bad", parentId: "bad" }
          : { ...first, type: "message", id: "bad", parentId: first.id, message };
      const leaf = fault === "malformed final JSON" ? '{"type":' : JSON.stringify(invalid);
      const draft = "Save the last croissant for me.";
      await refusedTransfer([`${JSON.stringify(first)}\n${leaf}\n`], () => receiver.submit(draft));
      assert.equal(receiver.session, existing);
      assert.equal(receiver.draft(), draft);
      assert.deepEqual(await readdir(dir), before);
      assert.match(receiver.screen(), /invalid Beam session/i);
      assert.ok(!receiver.screen().includes("beam (transferring)"));
    });
  }

  test("leaves a running !command alone and accepts a ticket once its result is recorded", async () => {
    const { command, done } = await offer();
    const original = receiver.session;
    const bash = pause();
    const name = "count croissants";
    await original.extensionRunner.emitUserBash({
      type: "user_bash",
      command: name,
      cwd: receiver.cwd,
      excludeFromContext: false,
    });
    const result = original.executeBash(name, undefined, {
      operations: {
        async exec() {
          await bash.hold();
          return { exitCode: 0 };
        },
      },
    });
    try {
      await deadline(bash.started, "running user shell");
      assert.equal(original.isIdle, true);
      assert.equal(original.isBashRunning, true);
      await deadline(receiver.command(command), "busy Bash receiver");
      assert.match(receiver.screen(), /Wait for Pi/);
      assert.equal(receiver.session, original);
      assert.equal(original.isBashRunning, true);
    } finally {
      bash.release();
      assert.equal((await result).cancelled, false);
    }
    await deadline(Promise.all([receiver.command(command), done]), "receive after Bash");
    assert.notEqual(receiver.session, original);
  });

  test("does not start a listener or change history with a queued follow-up", async () => {
    const history = sender.session.sessionManager;
    await sender.session.followUp("Save one for the baker.");
    const before = structuredClone(history.getEntries());
    await deadline(sender.command("/beam"), "guarded command");
    assert.match(sender.screen(), /Wait for Pi/);
    assert.deepEqual(clipboard.writes, []);
    assert.equal(sender.session.pendingMessageCount, 1);
    assert.deepEqual(history.getEntries(), before);
  });

  test("a second offer and a --no-session receiver leave the live offer untouched", async () => {
    const ram = await openBeam("ephemeral", failures);
    apps.push(ram);
    const { command, done } = await offer();
    await deadline(sender.command("/beam"), "concurrent offer");
    assert.match(sender.screen(), /already active/);
    assert.equal(clipboard.writes.length, 1);
    await deadline(ram.command(command), "ephemeral receiver");
    assert.match(ram.screen(), /without --no-session/);
    assert.deepEqual(await SessionManager.list(ram.cwd), []);
    assert.ok(sender.footer().includes(listening));
    sender.terminal.send("\x1b");
    await deadline(done, "offer cancelled");
  });

  test("does not start a new offer after Beam's shutdown hook has already run", async () => {
    const shutdown = pause();
    sender.onShutdown(shutdown.hold);
    const reload = sender.session.reload();
    try {
      await deadline(shutdown.started, "later shutdown hook");
      await deadline(sender.command("/beam"), "command during shutdown");
      assert.deepEqual(clipboard.writes, []);
      assert.ok(!sender.screen().includes(listening));
    } finally {
      shutdown.release();
      await deadline(reload, "shutdown finished");
    }
  });

  test("protects a draft across session teardown and rebind, including remapped Enter", async () => {
    const replacing = pause();
    receiver.onReplace(replacing.hold);
    const { command, done } = await offer();
    const receiving = receiver.command(command);
    const draft = "Save a tray for Earth.\\";
    const bindings = getKeybindings();
    try {
      await deadline(replacing.started, "replacement runtime");
      bindings.setUserBindings({
        "tui.input.newLine": "enter",
        "tui.input.submit": "shift+enter",
        "app.message.followUp": "ctrl+k",
      });
      receiver.submit(draft);
      receiver.terminal.send("\x0b");
    } finally {
      bindings.setUserBindings({});
      replacing.release();
      await deadline(Promise.all([receiving, done]), "resumed receiver");
    }
    assert.equal(receiver.draft(), draft);
    assert.ok(receiver.screen().includes(selected));
    receiver.ui().setEditorText("");
    receiver.submit("/name Earth");
    await receiver.terminal.waitForText("Session name set: Earth");
  });

  for (const phase of ["writing", "renamed"] as const) {
    test(`receiver Escape while ${phase} cancels before the receipt and leaves no session`, async () => {
      const original = receiver.session;
      const dir = original.sessionManager.getSessionDir();
      const before = await readdir(dir);
      const blocked = pause();
      holdSave(phase, blocked.hold);
      const history = sender.session.sessionManager
        .getEntries()
        .map((entry) => `${JSON.stringify(entry)}\n`);
      const transfer = refusedTransfer(history);
      try {
        await deadline(blocked.started, phase);
        assert.match(receiver.footer(), /beam \(transferring\)/);
        assert.equal((await readdir(dir)).length, before.length + 1);
        if (phase === "writing") {
          const answer = receiver.ui().custom<string>(
            (tui, theme, _keys, done) => {
              const text = (value: string) => theme.fg("text", value);
              const editor = new Editor(tui, {
                borderColor: text,
                selectList: {
                  selectedPrefix: text,
                  selectedText: text,
                  description: text,
                  scrollInfo: text,
                  noMatch: text,
                },
              });
              editor.onSubmit = done;
              return editor;
            },
            { overlay: true, onHandle: () => receiver.submit("Warm up the oven.") },
          );
          assert.equal(await deadline(answer, "overlay confirmation"), "Warm up the oven.");
        }
        receiver.terminal.send("\x1b");
      } finally {
        blocked.release();
        await transfer;
      }
      assert.equal(receiver.session, original);
      assert.match(receiver.screen(), /Beam cancelled/);
      assert.ok(!receiver.footer().includes("beam ("));
      assert.deepEqual(await readdir(dir), before);
    });
  }

  for (const escape of [false, true]) {
    test(`keeps a committed copy when the receipt fails${escape ? " during a late Escape" : ""}`, async () => {
      const original = receiver.session;
      const end = tls.TLSSocket.prototype.end;
      mock.method(
        tls.TLSSocket.prototype,
        "end",
        function (this: tls.TLSSocket, ...args: unknown[]) {
          if (args[0] !== "!") return Reflect.apply(end, this, args);
          if (escape) receiver.terminal.send("\x1b");
          return this.destroy(new Error("Receipt lost"));
        },
      );
      const history = sender.session.sessionManager.getEntries();
      await refusedTransfer(history.map((entry) => `${JSON.stringify(entry)}\n`));
      assert.equal(receiver.session, original);
      const copy = (await SessionManager.list(receiver.cwd)).find(
        (session) => session.id !== original.sessionId,
      );
      assert.ok(copy);
      assert.deepEqual(SessionManager.open(copy.path).getEntries(), history);
      assert.match(receiver.screen(), /confirmation failed.*\/resume/);
    });
  }

  for (const cancel of ["Escape", "reload"] as const) {
    test(`${cancel} stops the listener and leaves a cancelled ticket unable to replace another session`, async () => {
      const senderFile = sender.session.sessionFile;
      const existing = receiver.session;
      const receiverBytes = await readFile(existing.sessionFile!);
      const { command, done } = await offer();
      if (cancel === "Escape") {
        sender.terminal.send("\x1b");
      } else {
        sender.submit("/reload");
        await sender.terminal.waitForText("Reloaded keybindings");
      }
      await deadline(done, `beam cancellation via ${cancel}`);
      assert.ok(!sender.screen().includes(listening));
      assert.equal(sender.session.sessionFile, senderFile);
      await deadline(receiver.command(command), "connection to the cancelled listener");
      await receiver.terminal.waitForText("reach the sender");
      assert.equal(receiver.session, existing);
      assert.deepEqual(await readFile(existing.sessionFile!), receiverBytes);
    });
  }

  async function offer() {
    const copy = clipboard.pause();
    const done = sender.command("/beam");
    try {
      await deadline(
        Promise.race([
          copy.ready,
          done.then(() => assert.fail("/beam finished without writing the clipboard")),
        ]),
        "automatic clipboard write",
      );
      const command = clipboard.writes.at(-1)!.toString("utf8");
      assert.match(command, /^\/beam \S+$/);
      await sender.terminal.waitForText(listening);
      const visible = sender.screen();
      assert.ok(
        visible.replace(/\s+/g, "").includes(command.replace(" ", "")),
        "the full command is visible while copying",
      );
      assert.ok(!visible.includes("copied to clipboard"));
      return { command, done };
    } finally {
      copy.release();
    }
  }

  /** A real sender must observe missing confirmation, not a timeout in the test itself. */
  async function refusedTransfer(history: string[], transferring = () => {}) {
    const controller = new AbortController();
    let receiving!: Promise<void>;
    const sending = send(
      history,
      controller.signal,
      (ticket) => {
        receiving = receiver.command(`/beam ${ticket}`);
      },
      transferring,
    );
    try {
      await deadline(assert.rejects(sending), "refused transfer");
      await deadline(receiving, "rejected import");
    } finally {
      controller.abort();
      await Promise.allSettled([sending, receiving]);
    }
  }
});

/** A gate at a real lifecycle or I/O boundary, released by its owning test. */
function pause() {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    started,
    release,
    hold() {
      start();
      return ready;
    },
  };
}

/** Pause after the first validated bytes or publication, keeping both filesystem operations real. */
function holdSave(phase: "writing" | "renamed", hold: () => Promise<void>) {
  if (phase === "renamed") {
    const rename = fs.rename;
    mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      await rename(...args);
      if (String(args[0]).endsWith(".jsonl.tmp")) await hold();
    });
  } else {
    const write = fs.writeFile;
    mock.method(fs, "writeFile", async (...args: Parameters<typeof write>) => {
      const [file, data, options] = args;
      if (typeof data !== "object" || !(Symbol.asyncIterator in data)) return write(...args);
      await write(
        file,
        (async function* () {
          for await (const chunk of data) {
            yield chunk;
            await hold();
          }
        })(),
        options,
      );
    });
  }
  syncBuiltinESMExports();
}

/** Real interactive binding and replacement, with SDK dispatch for awaitable extension commands. */
async function openBeam(role: "sender" | "receiver" | "ephemeral", failures: unknown[]) {
  const { default: beam } = await import("../extensions/beam/index.js");
  const agentDir = getAgentDir();
  const project = path.join(path.dirname(agentDir), role);
  await mkdir(project, { recursive: true });
  const cwd = await realpath(project);
  const history = role === "ephemeral" ? SessionManager.inMemory(cwd) : SessionManager.create(cwd);
  history.appendModelChange(fixtureModel.provider, fixtureModel.id);
  history.appendThinkingLevelChange("off");
  history.appendSessionInfo(role === "sender" ? "Lunar bakery" : "Receiver notebook");
  history.appendMessage({
    role: "user",
    content: role === "sender" ? "Open a bakery on the Moon." : "Keep my grocery list.",
    timestamp: 0,
  });
  const common = history.appendMessage(assistantMessage("Let's make a list."));
  if (role === "sender") {
    history.appendCustomEntry("recipe", { ingredients: "🥐🌙".repeat(5000) });
    history.appendMessage({ role: "user", content: selected, timestamp: 1 });
    const leaf = history.appendMessage(assistantMessage("Butter first."));
    history.branch(common);
    history.appendMessage({ role: "user", content: sibling, timestamp: 2 });
    history.appendMessage(assistantMessage("Sesame first."));
    history.branch(leaf);
  }

  let veto = false;
  let replace: (() => Promise<void>) | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  const observer = observeScreen();
  const hooks: ExtensionFactory = (pi) => {
    pi.on("session_before_switch", () => (veto ? { cancel: true } : undefined));
    pi.on("session_shutdown", async () => {
      await shutdown?.();
    });
  };
  const resources = (cwd: string, agentDir: string) =>
    createPiResources(cwd, agentDir, [beam, observer.extension, hooks]);
  const device = new ProcessTerminal();
  const terminal = captureTerminal(320, 30, device);
  const pending: Promise<void>[] = [];
  const app = await openInteractive(
    { ...(await resources(cwd, agentDir)), sessionManager: history },
    failures,
    "regular",
    {
      terminal: device,
      async replace(cwd, agentDir) {
        await replace?.();
        return resources(cwd, agentDir);
      },
    },
  );
  const render = () => observer.get().tui.render(device.columns).map(stripTerminalSequences);
  return {
    terminal,
    get session() {
      return app.session;
    },
    get cwd() {
      return app.session.sessionManager.getCwd();
    },
    command(text: string) {
      const done = app.session.prompt(text, { source: "interactive" });
      pending.push(done);
      void done.catch((error) => failures.push(error));
      return done;
    },
    submit(text: string) {
      terminal.send(`\x1b[200~${text}\x1b[201~`);
      terminal.send("\r");
    },
    preventSwitch() {
      veto = true;
    },
    onReplace(handler: () => Promise<void>) {
      replace = handler;
    },
    onShutdown(handler: () => Promise<void>) {
      shutdown = handler;
    },
    ui: () => observer.get().ctx.ui,
    draft: () => observer.get().ctx.ui.getEditorText(),
    screen: () => render().join("\n"),
    footer: () => render().at(-1) ?? "",
    async dispose() {
      await deadline(app.dispose(), `${role} runtime shutdown`);
      await deadline(Promise.all(pending), `${role} pending commands`);
    },
  };
}
