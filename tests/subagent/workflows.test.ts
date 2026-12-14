import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, rm, access, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import {
  contentText,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type JsonObject,
  type ClassifierModel,
  type ProviderClassifier,
} from "@earendil-works/pi-ai";
import {
  SandboxManager,
  type SandboxAskCallback,
  type SandboxRuntimeConfig,
} from "@anthropic-ai/sandbox-runtime";
import {
  createAgentSession,
  CustomEditor,
  ToolExecutionComponent,
  getAgentDir,
  initTheme,
  type ExtensionAPI,
  type ExtensionUIContext,
  type KeybindingsManager,
  type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import {
  TuiMainScreen,
  KeybindingsManager as TuiKeys,
  TUI_KEYBINDINGS,
  getKeybindings,
  isKeyRelease,
  setKeybindings,
  truncateToWidth,
  type Component,
  type Terminal,
  visibleWidth,
} from "@earendil-works/pi-tui";
import ghostty from "../../extensions/ghostty.js";
import subagent from "../../extensions/subagent/index.js";
import sandbox from "../../extensions/sandbox/index.js";
import {
  assistantMessage,
  createPiResources,
  getPiCliPath,
  isolatePiHome,
  uiBoundary,
} from "../helpers/pi.js";
import { scriptedProvider, type Generation } from "../helpers/provider.js";
import { holdShellWork } from "../helpers/shell.js";
import { deadline } from "../helpers/async.js";
import { openSelector } from "../helpers/dialog.js";
import { approvalCommand, connectionCommand, parentModel, workerModel } from "./provider.js";

const spawn = childProcess.spawn;
const spawnSync = childProcess.spawnSync;
type Request = Generation & { child: string; reply: (message: AssistantMessage) => void };
const reviewModel: ClassifierModel<"icing-classify"> = {
  type: "classifier",
  provider: "icing-fixture",
  api: "icing-classify",
  id: "review",
  name: "Icing review",
  baseUrl: "https://icing.invalid",
  input: ["text"],
  contextWindow: 64000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const reviewUsage = {
  input: 9,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 11,
  cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
};
type Dialog = {
  title: string;
  choices?: string[];
  answer: (value: string | boolean | undefined) => void;
  signal?: AbortSignal;
};

describe("subagent", { concurrency: false }, () => {
  let directory: string;
  let cwd: string;
  let failures: unknown[];
  let processes: { process: ChildProcess; closed: Promise<void>; hasClosed: boolean }[];
  let generations: ReturnType<typeof mailbox<Request>>;
  let app: Awaited<ReturnType<typeof openParent>> | undefined;
  let shell: Awaited<ReturnType<typeof holdShellWork>> | undefined;
  let foregroundShell: Awaited<ReturnType<typeof holdShellWork>> | undefined;
  let unavailable: boolean;
  let sandboxed: boolean;
  let reviewConnection: boolean;
  let reviewCancellation: ReturnType<typeof mailbox<void>>;
  let holdStartup: boolean;
  let starting: ReturnType<typeof mailbox<void>>;
  let policies: ReturnType<typeof mailbox<SandboxRuntimeConfig>>;
  let trust: ReturnType<typeof mailbox<boolean>>;
  let bashRuns: ReturnType<typeof mailbox<{ child: string; command: string; cwd: string }>>;
  let childEvents: ReturnType<
    typeof mailbox<{
      child: string;
      type: string;
      aborted?: boolean;
      toolCallId?: string;
      isError?: boolean;
      result?: { usage?: unknown };
      messages?: { role: string; stopReason?: string }[];
    }>
  >;

  beforeEach(async () => {
    failures = [];
    processes = [];
    generations = mailbox<Request>();
    unavailable = false;
    sandboxed = false;
    reviewConnection = false;
    reviewCancellation = mailbox<void>();
    holdStartup = false;
    starting = mailbox<void>();
    policies = mailbox<SandboxRuntimeConfig>();
    trust = mailbox<boolean>();
    bashRuns = mailbox<{ child: string; command: string; cwd: string }>();
    childEvents = mailbox();
    directory = await mkdtemp(path.join(os.tmpdir(), "tau-subagent-test-"));
    cwd = path.join(directory, "cookie workshop");
    await mkdir(cwd);
    await writeFile(path.join(cwd, "toppings.txt"), "Pistachios and lime.\n");
    const cli = await getPiCliPath();
    const reject = (...args: unknown[]): never => {
      const error = new Error(`Unexpected external work: ${String(args[0])}`);
      failures.push(error);
      throw error;
    };
    mock.method(globalThis, "fetch", reject);
    for (const method of ["exec", "execSync", "execFile", "execFileSync", "fork"] as const)
      mock.method(childProcess, method, reject);
    mock.method(
      childProcess,
      "spawnSync",
      (...[command, args, options]: Parameters<typeof spawnSync>) => {
        if (command !== "git" || options?.cwd !== cwd) return reject(command);
        assert.deepEqual(args, [
          "rev-parse",
          "--path-format=absolute",
          "--git-dir",
          "--git-common-dir",
        ]);
        return spawnSync(command, args, options);
      },
    );
    mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
      if (command === "/bin/bash" && foregroundShell) {
        assert.deepEqual(args, ["-c", foregroundShell.command]);
        return spawn(command, args, options);
      }
      assert.equal(command, "pi");
      assert.equal(options.cwd, cwd);
      assert.equal(options.detached, true);
      assert.equal(options.env?.PI_CODING_AGENT_DIR, getAgentDir());
      assert.equal(options.env?.TAU_SUBAGENT_CHILD, "1");
      assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
      assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe", "ipc"]);
      const sessionFile = args[args.indexOf("--session") + 1];
      const child = path.basename(path.dirname(sessionFile));
      const proc = spawn(
        unavailable ? path.join(directory, "missing-pi") : process.execPath,
        [
          cli,
          ...args,
          "--offline",
          "--no-extensions",
          "--no-context-files",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--extension",
          fileURLToPath(new URL("./provider.js", import.meta.url)),
        ],
        {
          ...options,
          env: {
            ...options.env,
            ...(shell ? { TAU_SUBAGENT_TEST_SHELL: shell.command } : {}),
            ...(sandboxed ? { TAU_SUBAGENT_TEST_SANDBOX: "1" } : {}),
            ...(reviewConnection ? { TAU_SUBAGENT_TEST_REVIEW: "1" } : {}),
            ...(holdStartup ? { TAU_SUBAGENT_TEST_STARTUP: "1" } : {}),
          },
          stdio: options.stdio,
        },
      );
      const tracked = { process: proc, closed: Promise.resolve(), hasClosed: false };
      tracked.closed = new Promise<void>((resolve) =>
        proc.once("close", () => {
          tracked.hasClosed = true;
          resolve();
        }),
      );
      processes.push(tracked);
      // Observe actual RPC lifecycle records without replacing the child's protocol or event dispatch.
      let buffer = "";
      proc.stdout!.setEncoding("utf8");
      proc.stdout!.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (
            [
              "auto_retry_start",
              "agent_end",
              "agent_settled",
              "tool_execution_start",
              "tool_execution_end",
            ].includes(event.type)
          )
            childEvents.push({ ...event, child });
          if (event.type === "extension_error") failures.push(event);
        }
      });
      proc.on("message", (data) => {
        const request = data as Generation & { type: string; id: number; channel?: string };
        if (request.channel === "tau:subagent-review") {
          if (request.type === "cancel") reviewCancellation.push();
          return;
        }
        if (request.type === "bash") {
          const { command, cwd } = data as { command: string; cwd: string };
          bashRuns.push({ child, command, cwd });
          return;
        }
        if (request.type === "trust") {
          trust.push((data as { trusted: boolean }).trusted);
          return;
        }
        if (request.type === "startup") {
          starting.push();
          return;
        }
        if (request.type === "sandbox") {
          policies.push((data as { config: SandboxRuntimeConfig }).config);
          return;
        }
        if (request.type !== "generation") {
          failures.push(data);
          return;
        }
        generations.push({
          ...request,
          child,
          reply: (message) => {
            assert.ok(proc.connected, "fixture reply belongs to a live child");
            proc.send({ type: "reply", id: request.id, message });
          },
        });
      });
      return proc;
    });
    syncBuiltinESMExports();
  });

  afterEach(async () => {
    try {
      try {
        await app?.dispose();
      } finally {
        await shell?.dispose();
        await foregroundShell?.dispose();
        for (const tracked of processes) if (!tracked.hasClosed) tracked.process.kill("SIGKILL");
        await Promise.all(processes.map((tracked) => tracked.closed));
      }
      assert.deepEqual(failures, [], "unexpected work and native extension errors must surface");
    } finally {
      app = undefined;
      shell = undefined;
      foregroundShell = undefined;
      mock.restoreAll();
      syncBuiltinESMExports();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("runs parallel fresh conversations, steers work, follows up, and delivers bounded answers exactly once", async () => {
    app = await openParent(cwd, failures);
    const first = await app.run({
      action: "start",
      goal: "Map toppings",
      prompt: "Read toppings.txt and explain the choices.",
    });
    assert.equal(first.isError, false, contentText(first.content));
    assert.deepEqual(first.details, {
      id: "alpha",
      state: "running",
      model: "test/reply",
      thinking: "high",
    });
    const alpha = await generations.next();
    assert.match(app.view(), /^ Subagents · 1 running/);
    assert.equal(app.activity(), "1 subagent");
    const second = await app.run({
      action: "start",
      goal: "Write menu",
      prompt: "Write menu.txt. Do not change toppings.txt.",
      model: "worker-fixture/quick",
      thinking: "low",
    });
    assert.equal(second.isError, false);
    assert.equal(second.details.thinking, "low");
    const beta = await generations.next();
    assert.equal(beta.model.provider, "worker-fixture");
    for (const [request, prompt] of [
      [alpha, "Read toppings.txt and explain the choices."],
      [beta, "Write menu.txt. Do not change toppings.txt."],
    ] as const) {
      const conversation = request.context.messages.filter((message) => message.role !== "system");
      assert.equal(conversation.length, 1, "children do not inherit parent history");
      assert.equal(conversation[0].role, "user");
      assert.equal(contentText(conversation[0].content), `Assigned task:\n${prompt}`);
      assert.equal(
        request.context.messages[0].role,
        "system",
        "retain the raw provider transcript",
      );
      assert.ok(!JSON.stringify(request.context).includes("parent-only secret"));
      const tools = getCurrentTools(request.context.messages).map((tool) => tool.name);
      for (const name of ["read", "write", "edit", "bash", "ask"])
        assert.ok(tools.includes(name), `child tool ${name} is available`);
      assert.ok(!tools.includes("subagent"), "children cannot recursively delegate");
      const systemPrompt = getCurrentSystemPrompt(request.context.messages);
      assert.match(systemPrompt, /Other agents share these files/);
      assert.match(systemPrompt, /Cookie catalogue revision 1\./);
      assert.equal(systemPrompt.split("<subagent>").length - 1, 1);
    }
    assert.equal(app.status(), "", "progress must not appear in the footer");
    assert.deepEqual(
      app.metrics(),
      { statusWrites: 0, renders: 2 },
      "collapsed workers repaint only when their count changes, not at event or spinner rate",
    );
    assert.match(app.view(), /^ Subagents · 2 running/);
    assert.equal(app.activity(), "2 subagents");
    app.handleActivity(true);
    assert.deepEqual(app.lines(), [], "the collapsed header yields only to an accepting editor");
    app.handleActivity(false);
    assert.match(app.view(), /^ Subagents · 2 running/, "unhandled activity retains its header");
    app.handleActivity(true);
    assert.equal(app.session.isIdle, true);
    assert.match(app.title(), /^[\u2800-\u28ff] · .* · subagent$/u);
    assert.deepEqual(app.workEvents, ["start"], "overlapping children share one active span");
    app.press("\x0f");
    assert.match(app.view(), /alpha.*Map toppings.*test\/reply.*high/);
    assert.match(app.view(), /beta.*Write menu.*worker-fixture\/quick.*low/);
    const [header, alphaRow, betaRow] = app.lines().map(stripVTControlCharacters);
    assert.match(header, /^ Subagents · 2 running/);
    assert.equal(alphaRow.indexOf("alpha"), betaRow.indexOf("beta"));
    // Adapt only the indicator text; CustomEditor owns the native border and its spacing.
    app.editor.setWorkingStatusIndicator({
      renderInBorder: (width: number) => truncateToWidth("⠋ Working", width, ""),
      renderSpinnerInBorder: (width: number) => truncateToWidth("⠋", width, ""),
    } as NonNullable<Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]>);
    try {
      for (const width of [40, 80, 160]) {
        const border = stripVTControlCharacters(app.editor.render(width)[0]);
        assert.match(border, /Working/);
        for (const line of app.lines(width).slice(1).map(stripVTControlCharacters)) {
          assert.equal(
            line.search(/[\u2800-\u28ff]/u),
            border.indexOf("⠋"),
            "subagent spinners must align with Pi's working indicator",
          );
        }
      }
    } finally {
      app.editor.setWorkingStatusIndicator(undefined);
    }
    assert.equal(alphaRow.indexOf("Map toppings"), betaRow.indexOf("Write menu"));
    assert.equal(alphaRow.indexOf("test/reply"), betaRow.indexOf("worker-fixture/quick"));
    assert.ok(app.lines()[0].includes(app.theme.fg("muted", "Subagents · 2 running")));
    assert.ok(app.lines()[1].includes(app.theme.fg("accent", alphaRow.trimStart()[0])));
    assert.ok(app.lines()[1].includes(app.theme.fg("muted", "alpha")));
    assert.ok(app.lines()[1].includes(app.theme.fg("text", "Map toppings")));
    assert.ok(app.lines()[1].includes(app.theme.fg("dim", "test/reply · high")));
    for (const width of [1, 10, 40, 80, 160])
      assert.ok(app.lines(width).every((line) => visibleWidth(line) <= width));
    assert.match(app.view(40), /Map toppings/);
    assert.match(app.view(40), /Write menu/);
    assert.doesNotMatch(app.view(40), /test\/reply · high|worker-fixture\/quick/);
    assert.equal(app.editor.getText(), "Unsent cookie recipe");

    await app.run({ action: "steer", id: "alpha", message: "Also explain the lime." });
    alpha.reply(call("read", { path: "toppings.txt" }));
    const steered = await generations.next();
    assert.equal(steered.child, "alpha");
    assert.match(contentText(steered.context.messages.at(-1)!.content), /Also explain the lime/);
    assert.ok(
      steered.context.messages.some(
        (message) =>
          message.role === "toolResult" && contentText(message.content).includes("Pistachios"),
      ),
    );
    beta.reply(call("write", { path: "menu.txt", content: "Lime cookies 🐙\n" }));
    const written = await generations.next();
    assert.equal(written.child, "beta");
    assert.equal(await readFile(path.join(cwd, "menu.txt"), "utf8"), "Lime cookies 🐙\n");
    written.reply(assistantMessage("Menu ready.\u2028Lime wins.\u2029"));
    assert.match(await app.reports.next(), /Menu ready.\u2028Lime wins.\u2029/);
    await app.session.waitForIdle();
    assert.match(app.view(), /✓ beta/, "automatic reports keep recently completed rows visible");
    assert.equal(app.activity(), "1 subagent", "retained idle children do not count as work");
    assert.match(app.title(), /^[\u2800-\u28ff] · .* · subagent$/u);
    assert.deepEqual(app.workEvents, ["start"], "one completion must not end a sibling's work");
    await app.session.prompt("Next, choose the filling.", { source: "interactive" });
    assert.doesNotMatch(app.view(), /beta/, "the next user request clears completed rows");
    assert.match(app.view(), /alpha.*Map toppings/, "active work stays visible across requests");
    const retained = await app.run({ action: "status" });
    assert.match(contentText(retained.content), /beta.*idle/);
    assert.doesNotMatch(app.view(), /beta/, "status queries do not revive hidden rows");
    assert.ok(
      processes.every((process) => !process.hasClosed),
      "hiding does not stop children",
    );

    const answer = `\x1b]52;c;dGVzdA==\x07${"Lime makes cookies bright 🐙.\n".repeat(1000)}`;
    steered.reply(assistantMessage(answer));
    const delivered = await app.reports.next();
    assert.ok(Buffer.byteLength(delivered) < 14_000);
    const snapshot = await app.run({ action: "status", id: "alpha" });
    const component = new ToolExecutionComponent(
      "subagent",
      "answer-preview",
      { action: "status", id: "alpha" },
      { showImages: false },
      app.session.getToolDefinition("subagent"),
      app.tui,
      cwd,
    );
    component.updateResult(snapshot);
    component.setArgsComplete();
    assert.ok(!component.render(160).join("\n").includes("Lime makes cookies"));
    component.setExpanded(true);
    const expanded = component.render(160).join("\n");
    assert.ok(expanded.includes("Lime makes cookies"));
    assert.ok(!expanded.includes("\x1b]52"), "rendering must not replay child terminal controls");
    const fullPath = delivered.match(/Full answer: (.+)/)?.[1];
    assert.ok(fullPath);
    assert.equal(await readFile(fullPath, "utf8"), answer);
    assert.match(app.view(), /✓ alpha/, "extension-injected control prompts do not clear rows");
    assert.match(app.title(), /^π · /u);
    assert.deepEqual(app.workEvents, ["start", "end"]);
    assert.equal(app.activity(), undefined);
    await app.session.prompt("Now adjust the recipe.", { source: "rpc" });
    assert.equal(app.view(), "", "explicit RPC requests also clear completed rows");
    await app.run({ action: "steer", id: "alpha", message: "How much lime?" });
    assert.match(app.view(), /alpha.*Map toppings/, "steering shows a hidden child again");
    assert.match(app.title(), /^[\u2800-\u28ff] · .* · subagent$/u);
    assert.deepEqual(app.workEvents, ["start", "end", "start"]);
    assert.doesNotMatch(app.view(), /beta/);
    const followup = await generations.next();
    assert.equal(followup.child, "alpha");
    const followupPrompt = getCurrentSystemPrompt(followup.context.messages);
    assert.match(followupPrompt, /Other agents share these files/);
    assert.match(followupPrompt, /Cookie catalogue revision 2\./);
    assert.doesNotMatch(followupPrompt, /Cookie catalogue revision 1\./);
    assert.equal(followupPrompt.split("<subagent>").length - 1, 1);
    assert.ok(followup.context.messages.some((message) => contentText(message.content) === answer));
    followup.reply(assistantMessage("One zest per batch."));
    assert.match(await app.reports.next(), /One zest per batch/);
    assert.equal(
      await readFile(fullPath, "utf8"),
      answer,
      "follow-ups must not overwrite earlier answers",
    );
    await app.session.waitForIdle();
    assert.equal(app.reportCount(), 3);
    assert.match(app.title(), /^π · /u);
    assert.deepEqual(app.workEvents, ["start", "end", "start", "end"]);
    assert.ok(
      app.parentContexts.some((context) =>
        context.messages.some((message) =>
          contentText(message.content).includes("One zest per batch."),
        ),
      ),
      "hidden reports still reach the parent model",
    );
    assert.equal(app.status(), "", "idle children must not leave a zero-running footer");
    app.press("\x0f");
    assert.equal(
      app.view(),
      "",
      "idle views still follow native expansion without a spinner timer",
    );
    await app.dispose();
    assert.ok(processes.every((process) => process.hasClosed));
    await assert.rejects(access(fullPath), { code: "ENOENT" });
  });

  test("toggles the current subagent details without changing global tool expansion", async () => {
    app = await openParent(cwd, failures);
    app.handleActivity(true);
    await app.run({ action: "start", goal: "Count cookies", prompt: "Count the tray." });
    const child = await generations.next();
    const ui = app.session.extensionRunner.getUIContext();
    const { action } = app.activities.at(-1)!;
    assert.ok(action);
    assert.equal(action.label, "1 subagent");
    action.onClick();
    assert.match(app.view(), /alpha.*Count cookies.*test\/reply.*high/);
    assert.equal(app.lines().length, 1, "the composer already displays the count");
    assert.equal(ui.getToolsExpanded(), false);
    action.onClick();
    assert.equal(app.view(), "");

    action.onClick();
    app.press("\x0f");
    assert.match(app.view(), /Subagents · 1 running.*\n.*Count cookies/);
    app.press("\x0f");
    assert.equal(app.view(), "", "global collapse clears the local expansion");

    app.press("\x0f");
    app.clickHeader();
    assert.match(app.view(), /Subagents · 1 running/);
    assert.doesNotMatch(app.view(), /Count cookies/);
    assert.equal(ui.getToolsExpanded(), true);
    app.press("\x0f");
    app.handleActivity(false);
    app.clickHeader();
    assert.match(app.view(), /Count cookies/);
    assert.equal(ui.getToolsExpanded(), false);

    app.handleActivity(true);
    child.reply(assistantMessage("One dozen."));
    await app.reports.next();
    await app.session.waitForIdle();
    assert.match(app.view(), /✓ alpha.*Count cookies/);
    await app.session.prompt("Start a fresh batch.", { source: "interactive" });
    await app.run({ action: "steer", id: "alpha", message: "Count the next tray." });
    await generations.next();
    assert.equal(app.view(), "", "a fresh batch starts collapsed");
  });

  for (const [action, answer] of [
    ["status", "There are twelve lime cookies."],
    ["stop", "There are twelve lime cookies."],
    ["status", ""],
  ] as const) {
    test(`consumes a completed ${answer ? "" : "no-text "}${action} result during a busy parent run without duplicate delivery`, async () => {
      app = await openParent(cwd, failures);
      app.press("\x0f");
      await app.run({ action: "start", goal: "Count cookies", prompt: "Count the tray." });
      const worker = await generations.next();
      const parent = app.session.prompt("Wait for the timer.");
      const waiting = await app.parentGenerations.next();
      const expected = answer || "Subagent finished without a text answer.";
      worker.reply(assistantMessage(answer));
      await app.waitForView((view) => view.includes("✓ alpha"));
      assert.equal(app.reportCount(), 0, "busy parents retain unread completions");

      const id = randomUUID();
      waiting(call("subagent", { action, id: "alpha" }, id));
      const continued = await app.parentGenerations.next();
      const result = app.result(id);
      assert.equal(result.isError, false, contentText(result.content));
      assert.equal(contentText(result.content).split("\n\n").at(-1), expected);
      if (action === "stop") assert.equal(processes[0].hasClosed, true);
      const calls = app.parentCalls();
      continued(assistantMessage("The tray is counted."));
      await parent;
      await app.session.waitForIdle();
      assert.equal(app.reportCount(), 0, "the tool result already delivered this completion");
      assert.equal(app.reports.size, 0);
      assert.equal(app.parentCalls(), calls, "consuming a report must suppress its wakeup");

      if (action === "status") {
        await app.run({ action: "steer", id: "alpha", message: "Count the next identical tray." });
        const before = app.parentCalls();
        (await generations.next()).reply(assistantMessage(answer));
        assert.ok((await app.reports.next()).includes(expected));
        await app.session.waitForIdle();
        assert.equal(app.reportCount(), 1, "a later run is eligible even with identical text");
        assert.equal(app.parentCalls(), before + 1);
      }
    });
  }

  test("reading a late process exit error leaves the completed answer unread for delivery", async () => {
    app = await openParent(cwd, failures);
    app.press("\x0f");
    await app.run({ action: "start", goal: "Count cookies", prompt: "Count the tray." });
    const worker = await generations.next();
    const parent = app.session.prompt("Wait for the timer.");
    const waiting = await app.parentGenerations.next();
    worker.reply(assistantMessage("There are twelve lime cookies."));
    await app.waitForView((view) => view.includes("✓ alpha"));
    const child = processes[0];
    assert.equal(child.process.kill("SIGKILL"), true);
    await deadline(child.closed, "late child process exit");

    const id = randomUUID();
    waiting(call("subagent", { action: "status", id: "alpha" }, id));
    const continued = await app.parentGenerations.next();
    const result = app.result(id);
    assert.equal(result.isError, false);
    assert.equal(result.details.state, "error");
    assert.match(contentText(result.content), /Subagent exited \(SIGKILL\)/);
    assert.doesNotMatch(contentText(result.content), /There are twelve lime cookies/);
    assert.equal(app.reportCount(), 0);
    const calls = app.parentCalls();
    continued(assistantMessage("The timer rang."));
    await parent;
    const report = await app.reports.next();
    assert.match(report, /alpha · Count cookies · idle/);
    assert.match(report, /There are twelve lime cookies\./);
    assert.doesNotMatch(report, /Subagent exited|SIGKILL/);
    await app.session.waitForIdle();
    assert.equal(
      app.reportCount(),
      1,
      "reading a different error must not consume the completed snapshot",
    );
    assert.equal(app.reports.size, 0);
    assert.equal(app.parentCalls(), calls + 1);
  });

  test("listing completed children leaves their answers unread and batches them into one hidden wakeup", async () => {
    app = await openParent(cwd, failures);
    app.press("\x0f");
    await app.run({ action: "start", goal: "Count cookies", prompt: "Count the tray." });
    const alpha = await generations.next();
    await app.run({ action: "start", goal: "Choose icing", prompt: "Choose an icing." });
    const beta = await generations.next();
    const parent = app.session.prompt("Wait for the timer.");
    const waiting = await app.parentGenerations.next();
    alpha.reply(assistantMessage("There are twelve cookies."));
    beta.reply(assistantMessage("Use the lime icing."));
    await app.waitForView((view) => view.includes("✓ alpha") && view.includes("✓ beta"));

    const id = randomUUID();
    waiting(call("subagent", { action: "status" }, id));
    const continued = await app.parentGenerations.next();
    const listed = app.result(id);
    assert.equal(listed.isError, false);
    assert.match(contentText(listed.content), /alpha.*idle/);
    assert.match(contentText(listed.content), /beta.*idle/);
    assert.doesNotMatch(contentText(listed.content), /twelve cookies|lime icing/);
    assert.equal(app.reportCount(), 0);
    const calls = app.parentCalls();
    continued(assistantMessage("The timer rang."));
    await parent;
    const report = await app.reports.next();
    assert.match(report, /alpha · Count cookies · idle/);
    assert.match(report, /There are twelve cookies\./);
    assert.match(report, /beta · Choose icing · idle/);
    assert.match(report, /Use the lime icing\./);
    await app.session.waitForIdle();
    assert.equal(app.reportCount(), 1, "all unread completions share one custom message");
    assert.equal(app.reports.size, 0);
    assert.equal(app.parentCalls(), calls + 1, "the batch schedules only one model request");
    const modelReport = app.parentContexts.at(-1)!.messages.at(-1)!;
    assert.equal(modelReport.role, "user", "Pi converts hidden custom content for the model");
    assert.equal(
      contentText(modelReport.content),
      report,
      "the internal wrapper reaches the model",
    );
  });

  test("reading a partial status does not consume its completion or an identical follow-up", async () => {
    app = await openParent(cwd, failures);
    app.press("\x0f");
    await app.run({ action: "start", goal: "Inspect toppings", prompt: "Read toppings.txt." });
    const worker = await generations.next();
    const parent = app.session.prompt("Wait for the timer.");
    const waiting = await app.parentGenerations.next();
    worker.reply({
      ...call("read", { path: "toppings.txt" }),
      content: [
        { type: "text", text: "The pistachios look promising." },
        ...call("read", { path: "toppings.txt" }).content,
      ],
    });
    let event;
    do {
      event = await childEvents.next();
    } while (event.child !== worker.child || event.type !== "tool_execution_start");
    const finishing = await generations.next();
    const id = randomUUID();
    waiting(call("subagent", { action: "status", id: "alpha" }, id));
    const continued = await app.parentGenerations.next();
    const partial = app.result(id);
    assert.equal(partial.isError, false);
    assert.equal(partial.details.state, "running");
    assert.match(contentText(partial.content), /The pistachios look promising\./);
    const answer = "Pistachios and lime are ready.";
    finishing.reply(assistantMessage(answer));
    await app.waitForView((view) => view.includes("✓ alpha"));
    continued(assistantMessage("The toppings are inspected."));
    await parent;
    assert.match(await app.reports.next(), /Pistachios and lime are ready\./);
    await app.session.waitForIdle();
    assert.equal(app.reportCount(), 1);

    await app.run({ action: "steer", id: "alpha", message: "Inspect the next identical batch." });
    const calls = app.parentCalls();
    (await generations.next()).reply(assistantMessage(answer));
    assert.match(await app.reports.next(), /Pistachios and lime are ready\./);
    await app.session.waitForIdle();
    assert.equal(app.reportCount(), 2, "delivery does not deduplicate future runs by answer text");
    assert.equal(app.parentCalls(), calls + 1);
  });

  for (const readsNewCompletion of [false, true]) {
    test(`steering an unread child preserves its older completed snapshot ${readsNewCompletion ? "after a newer completion is consumed" : "while new work runs"}`, async () => {
      app = await openParent(cwd, failures);
      app.press("\x0f");
      await app.run({ action: "start", goal: "Count toppings", prompt: "Count the pistachios." });
      const worker = await generations.next();
      const parent = app.session.prompt("Wait for the timer.");
      const waiting = await app.parentGenerations.next();
      worker.reply(assistantMessage("Six pistachios."));
      await app.waitForView((view) => view.includes("✓ alpha"));
      const steerId = randomUUID();
      waiting(
        call(
          "subagent",
          { action: "steer", id: "alpha", message: "Count the lime slices." },
          steerId,
        ),
      );
      const steered = await app.parentGenerations.next();
      assert.equal(app.result(steerId).isError, false);
      const followUp = await generations.next();
      const statusId = randomUUID();
      steered(call("subagent", { action: "status", id: "alpha" }, statusId));
      let continued = await app.parentGenerations.next();
      const running = app.result(statusId);
      assert.equal(running.details.state, "running");
      assert.doesNotMatch(contentText(running.content), /Six pistachios/);
      assert.equal(app.reportCount(), 0);
      if (readsNewCompletion) {
        followUp.reply(assistantMessage("Eight lime slices."));
        await app.waitForView((view) => view.includes("✓ alpha"));
        const completedId = randomUUID();
        continued(call("subagent", { action: "status", id: "alpha" }, completedId));
        continued = await app.parentGenerations.next();
        const completed = app.result(completedId);
        assert.equal(completed.isError, false);
        assert.match(contentText(completed.content), /Eight lime slices\./);
        assert.doesNotMatch(contentText(completed.content), /Six pistachios/);
      }
      const calls = app.parentCalls();
      continued(assistantMessage("The timer rang."));
      await parent;
      const report = await app.reports.next();
      assert.match(report, /alpha · Count toppings · idle/);
      assert.match(report, /Six pistachios\./);
      assert.doesNotMatch(report, /Eight lime slices/);
      await app.session.waitForIdle();
      assert.equal(
        app.reportCount(),
        1,
        "the unread older run survives steering and reads of newer runs",
      );
      assert.equal(app.reports.size, 0);
      assert.equal(app.parentCalls(), calls + 1);
      if (!readsNewCompletion) {
        followUp.reply(assistantMessage("Eight lime slices."));
        assert.match(await app.reports.next(), /Eight lime slices\./);
        await app.session.waitForIdle();
        assert.equal(
          app.reportCount(),
          2,
          "finishing new work remains eligible after the old snapshot was delivered",
        );
      }
    });
  }

  for (const action of ["status", "stop"] as const) {
    test(`${action} joins delayed answer persistence before returning and consuming a completed report`, async () => {
      app = await openParent(cwd, failures);
      await app.run({
        action: "start",
        goal: "Seal the recipe",
        prompt: "Report the full recipe.",
      });
      const worker = await generations.next();
      const parent = app.session.prompt("Wait for the timer.");
      const waiting = await app.parentGenerations.next();
      const saving = mailbox<void>();
      const release = mailbox<void>();
      const executing = mailbox<void>();
      const id = randomUUID();
      const unsubscribe = app.session.subscribe((event) => {
        if (event.type === "tool_execution_start" && event.toolCallId === id) executing.push();
      });
      const originalWrite = fs.writeFile;
      const writer = mock.method(
        fs,
        "writeFile",
        async (...args: Parameters<typeof fs.writeFile>) => {
          if (/\/answer-[^/]+\.md$/.test(String(args[0]))) {
            saving.push();
            await release.next();
          }
          return originalWrite(...args);
        },
      );
      syncBuiltinESMExports();
      try {
        const answer = "Lime zest and pistachios.\n".repeat(1000);
        worker.reply(assistantMessage(answer));
        await saving.next();
        waiting(call("subagent", { action, id: "alpha" }, id));
        await executing.next();
        assert.equal(app.reportCount(), 0, "persistence cannot deliver early");
        release.push();
        const continued = await app.parentGenerations.next();
        const result = app.result(id);
        assert.equal(result.isError, false, contentText(result.content));
        const fullPath = contentText(result.content).match(/Full answer: (.+)/)?.[1];
        assert.ok(
          fullPath,
          "the tool must wait for the persisted completed snapshot, not return a partial answer",
        );
        assert.equal(await readFile(fullPath, "utf8"), answer);
        if (action === "stop") assert.equal(processes[0].hasClosed, true);
        const calls = app.parentCalls();
        continued(assistantMessage("The recipe is sealed."));
        await parent;
        await app.session.waitForIdle();
        assert.equal(
          app.reportCount(),
          0,
          "a completion queued during persistence is consumed by the read",
        );
        assert.equal(app.reports.size, 0);
        assert.equal(app.parentCalls(), calls);
      } finally {
        release.push();
        unsubscribe();
        writer.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }

  test("delivers completed answers after a busy parent settles, without waking an aborted parent", async () => {
    app = await openParent(cwd, failures);
    app.press("\x0f");
    for (const boundary of ["complete", "model", "tool", "retry", "complete"] as const) {
      const abort = boundary !== "complete";
      const child = await app.run({
        action: "start",
        goal: "Watch the timer",
        prompt: "Report when ready.",
      });
      const worker = await generations.next();
      let busyChild: (typeof processes)[number] | undefined;
      if (boundary === "tool" || boundary === "retry") {
        await app.run({ action: "start", goal: "Keep stirring", prompt: "Wait for instructions." });
        await generations.next();
        busyChild = processes.at(-1)!;
      }
      const ready = mailbox<void>();
      const settlements: boolean[] = [];
      let lastReason: string | undefined;
      const unsubscribe = app.session.subscribe((event) => {
        if (event.type === "auto_retry_start" || event.type === "tool_execution_start")
          ready.push();
        if (event.type === "agent_settled") settlements.push(event.aborted);
        if (event.type === "agent_end")
          lastReason = event.messages.findLast(
            (message) => message.role === "assistant",
          )?.stopReason;
      });
      app.settingsManager.applyOverrides({
        retry: { enabled: boundary === "retry", baseDelayMs: 60_000, maxRetries: 1 },
      });
      const parent = app.session.prompt("Wait for the timer.");
      const waiting = await app.parentGenerations.next();
      if (boundary === "retry")
        waiting({ ...assistantMessage(""), stopReason: "error", errorMessage: "529 overloaded" });
      if (boundary === "tool") waiting(call("wait", {}));
      if (boundary === "retry" || boundary === "tool") await ready.next();
      if (boundary === "retry") assert.equal(app.session.isRetrying, true);
      worker.reply(assistantMessage("The cookies are ready."));
      await app.waitForView((view) => view.includes(`✓ ${child.details.id}`));
      const before = app.parentCalls();
      const count = app.reportCount();
      if (boundary === "model") app.press("\x1b");
      else if (abort) await app.session.abort();
      else waiting(assistantMessage("The timer rang."));
      await parent;
      if (busyChild) {
        assert.equal(
          busyChild.hasClosed,
          true,
          "whole-run abort joins the working child's process",
        );
        assert.equal(
          lastReason,
          boundary === "tool" ? "aborted" : "error",
          "tool cancellation is aborted; cancelled retry retains the last provider error",
        );
      }
      assert.equal(settlements[0], abort);
      unsubscribe();
      assert.match(await app.reports.next(), /The cookies are ready/);
      await app.session.waitForIdle();
      assert.equal(app.reportCount(), count + 1);
      assert.equal(app.parentCalls(), before + (abort ? 0 : 1));
    }
  });

  test("holds reports until its own settlement handler sees cancellation after an earlier extension waits", async () => {
    const settling = mailbox<void>();
    const release = mailbox<void>();
    app = await openParent(cwd, failures, true, false, true, async (aborted) => {
      if (!aborted) return;
      settling.push();
      await release.next();
    });
    app.press("\x0f");
    await app.run({ action: "start", goal: "Watch the glaze", prompt: "Report readiness." });
    const worker = await generations.next();
    app.settingsManager.applyOverrides({
      retry: { enabled: true, baseDelayMs: 60_000, maxRetries: 1 },
    });
    const retrying = mailbox<void>();
    const unsubscribe = app.session.subscribe((event) => {
      if (event.type === "auto_retry_start") retrying.push();
    });
    const parent = app.session.prompt("Wait for the timer.");
    (await app.parentGenerations.next())({
      ...assistantMessage(""),
      stopReason: "error",
      errorMessage: "529 overloaded",
    });
    await retrying.next();
    const abort = app.session.abort();
    try {
      await settling.next();
      assert.equal(
        app.session.isIdle,
        true,
        "Pi becomes idle before all extension settlement handlers finish",
      );
      const calls = app.parentCalls();
      worker.reply(assistantMessage("The glaze is ready."));
      await app.waitForView((view) => view.includes("✓ alpha"));
      assert.equal(
        app.reportCount(),
        0,
        "the completed report waits for cancellation classification",
      );
      assert.equal(
        app.parentCalls(),
        calls,
        "an earlier settlement dialog must not allow a report to restart the parent",
      );
      release.push();
      await abort;
      await parent;
      assert.match(await app.reports.next(), /The glaze is ready/);
      assert.equal(
        app.parentCalls(),
        calls,
        "the report must not have scheduled a post-cancellation turn",
      );
      assert.equal(app.reportCount(), 1);
      await app.run({ action: "steer", id: "alpha", message: "Watch the next glaze." });
      const before = app.parentCalls();
      (await generations.next()).reply(assistantMessage("The next glaze is ready."));
      assert.match(await app.reports.next(), /The next glaze is ready/);
      await app.session.waitForIdle();
      assert.equal(app.parentCalls(), before + 1, "idle background reports resume on a fresh run");
    } finally {
      release.push();
      unsubscribe();
      await abort;
      await parent;
    }
  });

  for (const boundary of ["tool", "retry"] as const) {
    test(`keeps independently aborted ${boundary} child runs steerable and preserves their partial answers`, async () => {
      // Child settings are ordinary isolated Pi configuration, not a manufactured retry event.
      await mkdir(path.join(cwd, ".pi"));
      await writeFile(
        path.join(cwd, ".pi", "settings.json"),
        JSON.stringify({
          retry: { enabled: true, baseDelayMs: 60_000, maxRetries: 1 },
          compaction: { enabled: false },
        }),
      );
      app = await openParent(cwd, failures);
      app.press("\x0f");
      await app.run({ action: "start", goal: "Inspect icing", prompt: "Inspect the icing." });
      const worker = await generations.next();
      const partial = "The lime icing is bright.\n".repeat(1000);
      if (boundary === "retry")
        worker.reply({
          ...assistantMessage(partial),
          stopReason: "error",
          errorMessage: "529 overloaded",
        });
      else
        worker.reply({
          ...call("wait", {}),
          content: [{ type: "text", text: partial }, ...call("wait", {}).content],
        });
      let event;
      do {
        event = await childEvents.next();
      } while (event.type !== (boundary === "retry" ? "auto_retry_start" : "tool_execution_start"));
      const child = processes[0];
      child.process.stdin!.write(`${JSON.stringify({ id: "fixture-abort", type: "abort" })}\n`);
      do {
        event = await childEvents.next();
      } while (event.type !== "agent_settled");
      assert.equal(event.aborted, true);
      const report = await app.reports.next();
      assert.match(report, / · aborted · /);
      const fullPath = report.match(/Full answer: (.+)/)?.[1];
      assert.ok(fullPath);
      const detail = boundary === "retry" ? "529 overloaded" : "This operation was aborted";
      assert.equal(
        await readFile(fullPath, "utf8"),
        `${partial}\n\n${detail}\n\nSubagent run aborted.`,
      );
      await app.session.waitForIdle();
      assert.equal(child.hasClosed, false, "an aborted run is not a closed conversation");
      assert.equal(generations.size, 0);
      const status = await app.run({ action: "status", id: "alpha" });
      assert.equal(status.details.state, "aborted");
      assert.match(contentText(status.content), /The lime icing is bright/);
      await app.run({ action: "steer", id: "alpha", message: "Try the vanilla icing." });
      (await generations.next()).reply(assistantMessage("Vanilla icing is ready."));
      do {
        event = await childEvents.next();
      } while (event.type !== "agent_settled");
      assert.equal(event.aborted, false);
      assert.match(await app.reports.next(), / · idle · .*\n\nVanilla icing is ready\./s);
      assert.equal(app.reportCount(), 2);
      assert.equal(
        await readFile(fullPath, "utf8"),
        `${partial}\n\n${detail}\n\nSubagent run aborted.`,
      );
    });
  }

  test("requires confirmation without interrupting work on dismissal and preserves native queued input", async () => {
    app = await openParent(cwd, failures);
    for (const goal of ["Watch the oven", "Count sprinkles"]) {
      await app.run({ action: "start", goal, prompt: "Wait for instructions." });
      await generations.next();
    }
    const parent = app.session.prompt("Wait for the timer.");
    await app.parentGenerations.next();
    await app.session.prompt("Keep the hazelnuts aside.", { streamingBehavior: "steer" });
    await app.session.prompt("Then plate the cookies.", { streamingBehavior: "followUp" });
    const calls = app.parentCalls();
    app.press("\x1b[27;1:3u");
    assert.equal(app.dialogs.size, 0, "key releases must not open a confirmation");

    for (const dismiss of ["escape", "no"]) {
      app.press("\x1b");
      assert.equal((await app.dialogs.next()).title, "Cancel all ongoing work?");
      const selector: Component = app.tui.getFocusedComponent()!;
      assert.match(selector.render(40).map(stripVTControlCharacters).join("\n"), /→ Yes/);
      for (const width of [10, 40, 100])
        assert.ok(selector.render(width).every((line) => visibleWidth(line) <= width));
      assert.equal(app.session.isStreaming, true);
      assert.ok(processes.every((child) => !child.hasClosed));
      if (dismiss === "no") {
        app.press("\x1b[B");
        app.press("\r");
      } else {
        app.press("\x1b[27;1:3u");
        assert.equal(app.tui.getFocusedComponent(), selector, "key release must not dismiss it");
        app.press("\x1b");
        app.press("\x1b");
      }
      await setImmediate();
      assert.equal(app.currentDialog(), undefined);
      assert.equal(app.session.isStreaming, true);
      assert.equal(app.session.pendingMessageCount, 2);
      assert.ok(processes.every((child) => !child.hasClosed));
      assert.equal(app.editor.getText(), "Unsent cookie recipe");
    }

    const menu = openSelector(app.tui, app.editor, "Pick an icing", ["Lemon", "Maple"]);
    app.press("\x1b");
    assert.equal(await menu.result, undefined, "native selectors keep their own Escape");
    assert.equal(app.dialogs.size, 0);
    assert.equal(app.session.isStreaming, true);

    getKeybindings().setUserBindings({ "app.interrupt": "ctrl+k" });
    app.press("\x0b");
    app.press("\r");
    assert.equal((await app.dialogs.next()).title, "Cancel all ongoing work?");
    await deadline(parent, "confirmed parent cancellation");
    await Promise.all(
      processes.map((child) => deadline(child.closed, "confirmed child cancellation")),
    );
    assert.equal(app.parentCalls(), calls, "cancelled queues must not restart the parent");
    assert.equal(app.session.pendingMessageCount, 0);
    assert.equal(
      app.editor.getText(),
      "Keep the hazelnuts aside.\n\nThen plate the cookies.\n\nUnsent cookie recipe",
    );
    assert.equal(app.reportCount(), 0);
  });

  test("dismisses obsolete confirmations when work finishes or the session reloads", async () => {
    app = await openParent(cwd, failures);
    app.press("\x0f");
    await app.run({ action: "start", goal: "Cool the tray", prompt: "Wait for instructions." });
    const worker = await generations.next();
    app.press("\x1b");
    const obsolete = await app.dialogs.next();
    worker.reply(assistantMessage("The tray is cool."));
    await app.reports.next();
    await app.session.waitForIdle();
    assert.equal(obsolete.signal?.aborted, true);
    assert.equal(app.currentDialog(), undefined);
    assert.equal(processes[0].hasClosed, false, "completed conversations remain available");

    for (const stop of ["confirm", "reload"]) {
      if (stop === "confirm")
        await app.run({ action: "steer", id: "alpha", message: "Watch the next tray." });
      else
        await app.run({
          action: "start",
          goal: "Glaze a new tray",
          prompt: "Wait for instructions.",
        });
      const followUp = await generations.next();
      app.press("\x1b");
      const dialog = await app.dialogs.next();
      followUp.reply(call("ask", { name: "May I glaze the tray?", select: true }));
      await app.waitForView((view) => view.includes("approval"));
      assert.equal(
        app.currentDialog(),
        dialog,
        "new approvals wait behind cancellation confirmation",
      );
      assert.equal(app.dialogs.size, 0);
      if (stop === "confirm") {
        app.press("\r");
        await deadline(processes.at(-1)!.closed, "confirmed approval cancellation");
        await app.session.waitForIdle();
      } else await app.session.reload();
      assert.equal(dialog.signal?.aborted, true);
      assert.equal(app.currentDialog(), undefined);
      assert.equal(
        app.dialogs.size,
        0,
        "closing the confirmation must not release approvals during cancellation or reload",
      );
      assert.ok(processes.every((child) => child.hasClosed));
      assert.equal(generations.size, 0, "cancelled approvals cannot start another generation");
      assert.equal(app.editor.getText(), "Unsent cookie recipe");
    }
  });

  test("queues child and parent approvals, cancels a queued child independently, and drains dialogs on shutdown", async () => {
    sandboxed = true;
    const errors = mock.method(console, "error", () => {});
    app = await openParent(cwd, failures, true, true);
    await app.session.prompt("/sandbox network deny add syrup.invalid");
    await app.session.prompt("/sandbox filesystem deny-write add glaze-secret.txt");
    app.press("\x0f");
    await app.run({ action: "start", goal: "Choose icing", prompt: "Ask about icing." });
    const alpha = await generations.next();
    const inherited = await policies.next();
    assert.deepEqual(inherited.network.deniedDomains, ["syrup.invalid"]);
    assert.ok(inherited.filesystem.denyWrite.includes(path.join(cwd, "glaze-secret.txt")));
    await app.run({ action: "start", goal: "Choose sprinkles", prompt: "Ask about sprinkles." });
    const beta = await generations.next();
    const unrelated = app.session.prompt("/recipe-notes");
    const notes = await app.dialogs.next();
    alpha.reply(call("ask", { name: "Allow icing?", select: true }));
    await app.waitForView((view) => /alpha.*approval/.test(view));
    assert.equal(
      app.currentDialog(),
      notes,
      "child approvals must wait for unrelated native prompts",
    );
    assert.equal(app.dialogs.size, 0);
    app.press("\x1b");
    await unrelated;
    const icing = await app.dialogs.next();
    assert.match(icing.title, /alpha.*Choose icing/s);
    assert.match(app.title(), /^\? · /, "approvals retain the native waiting-for-input marker");
    beta.reply(call("ask", { name: "Allow sprinkles?", select: false }));
    await app.waitForView((view) => /beta.*approval/.test(view));
    assert.equal(app.activity(), "2 subagents · 2 awaiting approval");
    await app.session.prompt("Keep waiting for approval.", { source: "rpc" });
    assert.match(app.view(), /alpha.*approval/);
    assert.match(app.view(), /beta.*approval/);
    assert.ok(app.lines().some((line) => line.includes(app!.theme.fg("warning", "?"))));
    const parent = app.session.prompt("/parent-approval");
    await app.parentQueued.next().catch((error) => {
      throw new Error("Parent network approval was not queued", { cause: error });
    });
    const stopped = await app.run({ action: "stop", id: "beta" });
    assert.equal(stopped.details.state, "stopped");
    assert.ok(processes[1].hasClosed);
    assert.equal(
      app.currentDialog(),
      icing,
      "stopping a queued child must not dismiss another child's dialog",
    );
    icing.answer("Allow");
    const parentDialog = await app.dialogs.next();
    assert.match(parentDialog.title, /Sandbox blocked network access to parent-approval.invalid/);
    const approved = await generations.next();
    assert.equal(approved.child, "alpha");
    assert.equal(contentText(approved.context.messages.at(-1)!.content), '"Allow"');
    approved.reply(assistantMessage("Icing approved."));
    parentDialog.answer(false);
    await parent;
    await app.reports.next();
    assert.equal(app.editor.getText(), "Unsent cookie recipe");

    await app.run({ action: "steer", id: "alpha", message: "Ask again." });
    (await generations.next()).reply(call("ask", { name: "Another batch?", select: false }));
    const pending = await app.dialogs.next();
    await app.run({ action: "start", goal: "Choose garnish", prompt: "Ask about garnish." });
    (await generations.next()).reply(call("ask", { name: "Allow garnish?", select: true }));
    await app.waitForView((view) => /gamma.*approval/.test(view));
    const parentOnShutdown = app.session.prompt("/parent-approval");
    await app.parentQueued.next().catch((error) => {
      throw new Error("Shutdown network approval was not queued", { cause: error });
    });
    await app.dispose();
    await parentOnShutdown;
    assert.deepEqual(
      errors.mock.calls.map((call) => call.arguments),
      [],
      "cancellation is a denial, not a prompt failure",
    );
    assert.equal(pending.signal?.aborted, true);
    assert.equal(app.currentDialog(), undefined);
    assert.equal(app.dialogs.size, 0, "queued requests must never appear after shutdown");
    assert.ok(processes.every((process) => process.hasClosed));
    assert.equal(app.reportCount(), 1, "cancelled tasks must not wake the parent");
  });

  for (const disabledBy of ["command", "config", "flag"] as const) {
    test(`new children inherit a sandbox disabled by ${disabledBy}`, async () => {
      sandboxed = true;
      app = await openParent(
        cwd,
        failures,
        true,
        disabledBy === "command" ? true : disabledBy === "config" ? "disabled" : "no-sandbox",
      );
      if (disabledBy === "command") await app.session.prompt("/sandbox disable");
      await app.run({
        action: "start",
        goal: "Ice a biscuit locally",
        prompt: "Run the icing command with the inherited sandbox state.",
      });
      const child = await generations.next();
      assert.ok(
        child.context.messages.some((message) =>
          contentText(message.content).includes("Sandbox disabled"),
        ),
        "the child model must know that its inherited sandbox is disabled",
      );
      child.reply(call("bash", { command: approvalCommand }));
      const result = await generations.next();
      assert.equal(contentText(result.context.messages.at(-1)!.content), "iced biscuit\n");
      assert.equal(app.dialogs.size, 0, "disabled sandbox execution must not request approval");
      result.reply(assistantMessage("Biscuit iced without sandboxing."));
      await app.reports.next();
    });
  }

  test("child Bash uses the parent's active sandbox policy", async () => {
    sandboxed = true;
    reviewConnection = true;
    let calls = 0;
    const reviewing = mailbox<void>();
    let release!: () => void;
    const lateReview = new Promise<void>((resolve) => {
      release = resolve;
    });
    const intent = "Allow one pending connection to icing.invalid to inspect biscuit icing.";
    app = await openParent(
      cwd,
      failures,
      true,
      true,
      true,
      undefined,
      async (model, context, options) => {
        calls++;
        assert.equal(options?.apiKey, "fixture-only");
        assert.ok(
          Array.isArray(context.state.userIntent) && context.state.userIntent.includes(intent),
        );
        const delegation = context.state.delegation;
        assert.ok(
          delegation &&
            typeof delegation === "object" &&
            !Array.isArray(delegation) &&
            "childId" in delegation,
        );
        assert.equal(delegation.childId, "alpha");
        if (calls === 2) {
          reviewing.push();
          await deadline(lateReview, "late classifier result");
        }
        const question = Object.keys(context.questions)[0];
        assert.ok(question);
        return {
          api: model.api,
          provider: model.provider,
          model: model.id,
          answers: {
            [question]: {
              type: "choice",
              choice: "approve",
              confidence: 0.99,
              probabilities: { approve: 0.99, escalate: 0.01 },
            },
          },
          stopReason: "stop",
          timestamp: 0,
          usage: reviewUsage,
        };
      },
    );
    await app.session.prompt(intent, { source: "rpc" });
    const config = await readFile(path.join(cwd, "sandbox-fixture.json"), "utf8");
    const policy = structuredClone(SandboxManager.getConfig());
    try {
      await app.run({
        action: "start",
        goal: "Ice one biscuit",
        prompt: "Run the icing command with the inherited sandbox state.",
      });
      (await generations.next()).reply(call("bash", { command: approvalCommand }));
      const result = await generations.next();
      assert.equal(contentText(result.context.messages.at(-1)!.content), "sandboxed biscuit\n");
      assert.deepEqual(await bashRuns.next(), {
        child: "alpha",
        command: "printf 'sandboxed biscuit\\n'",
        cwd: await fs.realpath(cwd),
      });
      assert.equal(app.dialogs.size, 0, "ordinary Bash uses the inherited sandbox");
      result.reply(assistantMessage("The biscuit stayed sandboxed."));
      assert.match(await app.reports.next(), /The biscuit stayed sandboxed/);
      assert.equal(app.editor.getText(), "Unsent cookie recipe");

      await app.run({ action: "steer", id: "alpha", message: "Inspect the icing connection." });
      (await generations.next()).reply(
        call("bash", { command: connectionCommand }, "icing-connect"),
      );
      const connected = await generations.next();
      const message = connected.context.messages.at(-1);
      assert.ok(message?.role === "toolResult");
      assert.equal(contentText(message.content), "connected icing\n");
      assert.deepEqual(message.usage, reviewUsage);
      assert.equal(calls, 1);
      assert.equal((await bashRuns.next()).command, connectionCommand);
      assert.ok(!JSON.stringify(connected.context).includes("parent-only secret"));
      assert.equal(app.dialogs.size, 0, "automatic review must not become a manual prompt");
      connected.reply(assistantMessage("Icing connection inspected."));
      await app.reports.next();

      await app.run({ action: "steer", id: "alpha", message: "Inspect a fresh icing connection." });
      (await generations.next()).reply(
        call("bash", { command: connectionCommand }, "cancelled-connect"),
      );
      await reviewing.next();
      const reports = app.reportCount();
      const stopping = app.run({ action: "stop", id: "alpha" });
      try {
        await reviewCancellation.next();
        assert.equal(processes[0].hasClosed, false, "native abort must precede joining late usage");
      } finally {
        release();
        await stopping;
      }
      let ended;
      do {
        ended = await childEvents.next();
      } while (ended.type !== "tool_execution_end" || ended.toolCallId !== "cancelled-connect");
      assert.equal(ended.isError, true);
      assert.deepEqual(ended.result?.usage, reviewUsage);
      assert.equal(calls, 2, "the first approval cannot authorize another connection");
      assert.equal(bashRuns.size, 0, "stopping cannot launch a classifier-approved command");
      assert.equal(app.reportCount(), reports);
      assert.equal(app.dialogs.size, 0);
      assert.equal(app.editor.getText(), "Unsent cookie recipe");
      assert.deepEqual(SandboxManager.getConfig(), policy);
      assert.equal(await readFile(path.join(cwd, "sandbox-fixture.json"), "utf8"), config);
    } finally {
      release();
    }
  });

  test("Escape and session changes join startup, Bash work, and result delivery", async () => {
    shell = await holdShellWork();
    app = await openParent(cwd, failures);
    app.handleActivity(true);
    await app.run({
      action: "start",
      goal: "Hold the oven",
      prompt: "Run the assigned shell workload.",
    });
    (await generations.next()).reply(call("bash", { command: shell.command }));
    await deadline(shell.ready, "native Bash readiness");
    await app.run({ action: "steer", id: "alpha", message: "Report when the shell finishes." });
    foregroundShell = await holdShellWork();
    const foreground = app.session.executeBash(foregroundShell.command, undefined, {
      excludeFromContext: true,
    });
    try {
      await deadline(foregroundShell.ready, "foreground Bash readiness");
      await app.confirmInterrupt();
      await deadline(processes[0].closed, "cancelled RPC child close");
      await deadline(foregroundShell.closed, "foreground Bash cancellation");
      assert.equal((await foreground).cancelled, true, "Escape must reach native standalone Bash");
    } finally {
      app.session.abortBash();
      await foreground;
      await foregroundShell.dispose();
      foregroundShell = undefined;
    }
    await deadline(shell.closed, "native Bash exit");
    assert.equal(generations.size, 0, "cancellation must not run queued directions");
    await shell.dispose();
    shell = undefined;
    const stopped = await app.run({ action: "status", id: "alpha" });
    assert.equal(stopped.details.state, "stopped");
    assert.equal(app.activity(), undefined);
    assert.equal(app.reportCount(), 0);
    holdStartup = true;
    const preparation = app.run({
      action: "start",
      goal: "Warm the oven",
      prompt: "Do not start after cancellation.",
    });
    await starting.next();
    assert.equal(app.workEvents.at(-1), "start", "startup is part of the work lifecycle");
    assert.equal(app.activity(), "1 subagent");
    assert.deepEqual(app.lines(), [], "startup interruption remains attached to the hidden widget");
    await app.confirmInterrupt();
    assert.equal((await preparation).isError, true);
    assert.ok(processes[1].hasClosed, "startup cancellation joins the unready RPC process");
    assert.equal(app.activity(), undefined);
    assert.equal(generations.size, 0);
    holdStartup = false;
    await app.run({ action: "start", goal: "Count cookies", prompt: "Count the next batch." });
    await generations.next();
    app.press("\x1b");
    const closingDialog = await app.dialogs.next();
    await app.dispose();
    assert.equal(closingDialog.signal?.aborted, true);
    assert.equal(app.currentDialog(), undefined);
    assert.ok(processes.every((process) => process.hasClosed));
    assert.equal(app.reportCount(), 0);
    assert.equal(app.activity(), undefined);
    const previousSessionKey = app.activities.at(-1)!.sessionKey;
    app = await openParent(cwd, failures);
    await app.run({ action: "start", goal: "Fresh batch", prompt: "Report readiness." });
    assert.notEqual(app.activities.at(-1)!.sessionKey, previousSessionKey);
    assert.equal(
      app.activities.at(-1)!.sessionKey,
      app.session.sessionManager.getSessionFile() ??
        `session:${app.session.sessionManager.getSessionId()}`,
    );
    (await generations.next()).reply(assistantMessage("Ready."));
    assert.match(await app.reports.next(), /Ready\./);
    await app.session.waitForIdle();
    await app.session.reload();
    assert.ok(processes.every((process) => process.hasClosed));
    assert.equal(
      (await app.run({ action: "steer", id: "alpha", message: "Are you still there?" })).isError,
      true,
    );
    const next = await app.run({
      action: "start",
      goal: "Another branch",
      prompt: "Wait for instructions.",
    });
    assert.equal(next.details.id, "beta", "reload must not reuse IDs from the same conversation");
    await generations.next();
    const target = app.session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "message");
    assert.ok(target);
    await app.session.navigateTree(target.id, { summarize: false });
    assert.ok(
      processes.every((process) => process.hasClosed),
      "branch navigation must not receive results from abandoned work",
    );
    assert.equal(app.status(), "");

    const saving = mailbox<void>();
    const release = mailbox<void>();
    const originalWrite = fs.writeFile;
    const writer = mock.method(
      fs,
      "writeFile",
      async (...args: Parameters<typeof fs.writeFile>) => {
        if (/\/answer-[^/]+\.md$/.test(String(args[0]))) {
          saving.push();
          await release.next();
        }
        return originalWrite(...args);
      },
    );
    syncBuiltinESMExports();
    try {
      await app.run({ action: "start", goal: "Seal the answer", prompt: "Report readiness." });
      (await generations.next()).reply(assistantMessage("Ready for delivery."));
      await saving.next();
      assert.equal(app.session.isIdle, true);
      assert.match(app.title(), /^[\u2800-\u28ff] · .* · subagent$/u);
      await app.confirmInterrupt();
      await deadline(processes.at(-1)!.closed, "cancellation during answer persistence");
      assert.equal(app.workEvents.at(-1), "start", "cancellation must still join finalization");
      assert.equal(app.activity(), "1 subagent", "persistence is still active after child exit");
      assert.match(app.title(), /^[\u2800-\u28ff] · .* · subagent$/u);
    } finally {
      release.push();
      writer.mock.restore();
      syncBuiltinESMExports();
    }
    await app.dispose();
    assert.equal(app.activity(), undefined);
    assert.equal(
      app.reportCount(),
      1,
      "cancellation during result delivery must not wake the parent",
    );
  });

  test("reserves Greek-letter IDs through rollover, failed starts, reloads, and branches", async () => {
    app = await openParent(cwd, failures, false);
    const names = (
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda omicron " +
      "rho sigma upsilon phi chi psi omega"
    ).split(" ");
    unavailable = true;
    for (const name of names) {
      const failed = await app.run({
        action: "start",
        goal: `Reserve ${name}`,
        prompt: "Inspect the missing oven.",
      });
      assert.equal(failed.isError, true);
      assert.match(contentText(failed.content), /ENOENT/);
    }
    const status = await app.run({ action: "status" });
    assert.deepEqual(
      contentText(status.content)
        .split("\n")
        .map((line) => line.split(" · ")[0]),
      names,
      "failed children retain distinct, sequential names",
    );
    await app.session.reload();
    unavailable = false;
    const next = await app.run({
      action: "start",
      goal: "Try the spare oven",
      prompt: "Report readiness.",
    });
    assert.equal(next.isError, false, contentText(next.content));
    assert.equal(next.details.id, "alpha-2", "reload must preserve failed starts' reservations");
    const worker = await generations.next();
    assert.equal(worker.child, "alpha-2");
    worker.reply(assistantMessage("The spare oven is ready."));
    assert.match(
      await app.reports.next(),
      /^Internal subagent reports\b[\s\S]*\nalpha-2 · Try the spare oven/,
    );
    await app.session.waitForIdle();

    const target = app.session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "message");
    assert.ok(target);
    await app.session.navigateTree(target.id, { summarize: false });
    await app.session.reload();
    const branched = await app.run({
      action: "start",
      goal: "Another batch",
      prompt: "Wait for instructions.",
    });
    assert.equal(branched.isError, false, contentText(branched.content));
    assert.equal(branched.details.id, "beta-2", "names stay reserved on abandoned branches");
    assert.equal((await generations.next()).child, "beta-2");
    const stopped = await app.run({ action: "stop", id: "beta-2" });
    assert.equal(stopped.isError, false, contentText(stopped.content));
    assert.equal(stopped.details.id, "beta-2");
    assert.equal(stopped.details.state, "stopped");
  });

  for (const trusted of [true, false]) {
    test(`inherits the parent's project trust (${trusted}) in the real child`, async () => {
      app = await openParent(cwd, failures, true, false, trusted);
      assert.equal(
        (await app.run({ action: "start", goal: "Check trust", prompt: "Wait for the recipe." }))
          .isError,
        false,
      );
      assert.equal(await trust.next(), trusted);
      await generations.next();
    });
  }

  test("recommendations stay advisory and children do not load the parent's selection config", async () => {
    const home = await isolatePiHome();
    const configPath = path.join(getAgentDir(), "subagent.json");
    try {
      await mkdir(getAgentDir(), { recursive: true });
      await writeFile(
        configPath,
        JSON.stringify([{ id: "high", model: "worker-fixture/quick", thinking: "low" }]),
      );
      app = await openParent(cwd, failures, false);
      // The parent has loaded its guidance. Children must not read selection configuration.
      await writeFile(configPath, "not valid JSON");
      const inherited = await app.run({
        action: "start",
        goal: "Inspect the oven",
        prompt: "Investigate the oven's concurrency controls.",
      });
      assert.equal(inherited.isError, false, contentText(inherited.content));
      assert.equal(inherited.details.model, "test/reply");
      assert.equal(inherited.details.thinking, "high");
      await generations.next();
      const explicit = await app.run({
        action: "start",
        goal: "Check the timer",
        prompt: "Inspect timer.txt only.",
        model: "worker-fixture/quick",
        thinking: "low",
      });
      assert.equal(explicit.isError, false, contentText(explicit.content));
      assert.equal(explicit.details.model, "worker-fixture/quick");
      assert.equal(explicit.details.thinking, "low");
      await generations.next();
    } finally {
      try {
        await app?.dispose();
      } finally {
        await home.dispose();
      }
    }
  });

  test("headless startup failures stay failures, and permission requests are denied without waiting", async () => {
    app = await openParent(cwd, failures, false);
    unavailable = true;
    const missing = await app.run({ action: "start", goal: "Missing oven", prompt: "Inspect it." });
    assert.equal(missing.isError, true);
    assert.match(contentText(missing.content), /ENOENT/);
    assert.ok(processes[0].hasClosed);
    assert.deepEqual(app.workEvents, ["start", "end"], "failed headless startup ends its span");
    assert.deepEqual(app.activities, [], "activity contributions are terminal-only");
    unavailable = false;
    const unsupported = await app.run({
      action: "start",
      goal: "Too much thinking",
      prompt: "Inspect it.",
      thinking: "max",
    });
    assert.equal(unsupported.isError, true);
    assert.equal(generations.size, 0, "invalid settings must not start generation");
    assert.ok(processes[1].hasClosed);
    assert.deepEqual(app.workEvents, ["start", "end", "start", "end"]);
    await app.run({ action: "start", goal: "Ask headlessly", prompt: "Ask before proceeding." });
    (await generations.next()).reply(call("ask", { name: "May I proceed?", select: false }));
    const denied = await generations.next();
    assert.equal(contentText(denied.context.messages.at(-1)!.content), "false");
    const denial = `Permission was denied.\n${"Diagnostic detail.\n".repeat(4000)}`;
    denied.reply({
      ...assistantMessage(""),
      stopReason: "error",
      errorMessage: denial,
    });
    const report = await app.reports.next();
    assert.match(report, /error.*\n\nPermission was denied\./s);
    assert.ok(Buffer.byteLength(report) < 13_000);
    const answerPath = report.match(/Full answer: (.+)/)?.[1];
    assert.ok(answerPath);
    assert.equal(await readFile(answerPath, "utf8"), denial);
    assert.equal(app.dialogs.size, 0);
    await app.dispose();
    app = await openParent(cwd, failures, false, "blocked");
    const count = processes.length;
    const blocked = await app.run({
      action: "start",
      goal: "Blocked oven",
      prompt: "Do not bypass the sandbox.",
    });
    assert.equal(blocked.isError, true);
    assert.match(contentText(blocked.content), /Sandbox is not ready/);
    assert.equal(processes.length, count, "a blocked parent must refuse before spawning");
    assert.equal(generations.size, 0);
  });
});

/** Real parent sessions and RPC children; adapt terminal dialogs and model generation, not queues or tools. */
async function openParent(
  cwd: string,
  failures: unknown[],
  interactive = true,
  withSandbox: boolean | "blocked" | "disabled" | "no-sandbox" = false,
  trusted = true,
  beforeSettled?: (aborted: boolean) => Promise<void>,
  classifier?: ProviderClassifier["classify"],
) {
  let askParent: SandboxAskCallback | undefined;
  if (withSandbox) {
    mock.method(SandboxManager, "checkDependencies", () => ({
      warnings: [],
      errors: withSandbox === "blocked" ? ["Fixture: no sandbox runtime"] : [],
    }));
    mock.method(
      SandboxManager,
      "initialize",
      async (...[config, ask]: Parameters<typeof SandboxManager.initialize>) => {
        SandboxManager.updateConfig(config);
        askParent = ask;
      },
    );
    // Exercise parent approvals within a real Bash invocation, replacing only SRT's boundary.
    mock.method(SandboxManager, "wrapWithSandbox", async (command: string) => {
      assert.equal(command, "fixture-parent-network");
      assert.ok(askParent);
      assert.equal(await askParent({ host: "parent-approval.invalid", port: 443 }), false);
      throw new Error("Fixture parent network request denied");
    });
    await writeFile(
      path.join(cwd, "sandbox-fixture.json"),
      JSON.stringify({
        enabled: withSandbox !== "disabled",
        mode: "interactive",
        ...(classifier ? { classifier: `${reviewModel.provider}/${reviewModel.id}` } : {}),
        network: { allowedDomains: [], deniedDomains: [], allowUnixSockets: [] },
        filesystem: {
          denyRead: [],
          denyWrite: [],
          allowWrite: [cwd],
          allowTempDirs: false,
          allowGitCommonDir: false,
        },
      }),
    );
  }
  const titles: string[] = [];
  const workEvents: string[] = [];
  const activities: {
    sessionKey: string;
    source: string;
    text?: string;
    action?: { label: string; onClick: () => void };
  }[] = [];
  let activityHandled = false;
  const planned = new Map<string, JsonObject>();
  const reports = mailbox<string>();
  const dialogs = mailbox<Dialog>();
  const views = mailbox<string>();
  const parentQueued = mailbox<void>();
  const parentGenerations = mailbox<(message: AssistantMessage) => void>();
  let parentCalls = 0;
  let waitingParent = false;
  const parentContexts: Generation["context"][] = [];
  const resources = await createPiResources(cwd, getAgentDir(), [
    ghostty,
    ...(withSandbox ? [sandbox] : []),
    ...(beforeSettled
      ? [
          (pi: ExtensionAPI) => {
            pi.on("agent_settled", (event) => beforeSettled(event.aborted));
          },
        ]
      : []),
    subagent,
    ...(classifier
      ? [
          (pi: ExtensionAPI) => {
            pi.registerProvider(reviewModel.provider, {
              apiKey: "fixture-only",
              models: [reviewModel],
              classifiers: {
                [reviewModel.api]: {
                  async classify(model, context, options) {
                    try {
                      return await classifier(model, context, options);
                    } catch (error) {
                      failures.push(error);
                      throw error;
                    }
                  },
                },
              },
            });
            pi.on("session_start", async (_event, ctx) => {
              await ctx.modelRegistry.refresh({
                allowNetwork: false,
                providers: [reviewModel.provider],
              });
            });
          },
        ]
      : []),
    scriptedProvider(parentModel, ({ context }, signal) => {
      parentCalls++;
      parentContexts.push(context);
      const last = context.messages.at(-1)!;
      if (last.role === "user") waitingParent = contentText(last.content) === "Wait for the timer.";
      // Keep this scripted run controllable across real tool batches until its final answer.
      if (waitingParent) {
        return new Promise<AssistantMessage>((resolve) => {
          const finish = (message: AssistantMessage) => {
            signal?.removeEventListener("abort", cancel);
            waitingParent = message.stopReason === "toolUse";
            resolve(message);
          };
          const cancel = () => finish({ ...assistantMessage(""), stopReason: "aborted" });
          signal?.addEventListener("abort", cancel, { once: true });
          if (signal?.aborted) cancel();
          else parentGenerations.push(finish);
        });
      }
      const action = last.role === "user" ? planned.get(contentText(last.content)) : undefined;
      return action
        ? call("subagent", action, contentText(last.content))
        : assistantMessage("Noted.");
    }),
    scriptedProvider(workerModel, () => {
      throw new Error("The parent's model must not change");
    }),
    (pi) => {
      // Substitute only the optional editor negotiation, not the producer's lifecycle or rendering.
      pi.events.on("tau:activity", (data) => {
        const request = data as (typeof activities)[number] & { handled?: boolean };
        assert.equal(request.source, "subagent");
        activities.push({ ...request });
        if (activityHandled) request.handled = true;
      });
      for (const state of ["start", "end"]) {
        pi.events.on(`subagent:${state}`, (data) => {
          assert.deepEqual(data, {
            sessionKey:
              resources.sessionManager.getSessionFile() ??
              `session:${resources.sessionManager.getSessionId()}`,
          });
          workEvents.push(state);
        });
      }
      pi.events.on("subagent:permission", () => {
        parentQueued.push();
      });
      pi.registerTool({
        name: "wait",
        label: "Wait",
        description: "Wait for the timer",
        parameters: Type.Object({}),
        async execute(_id, _args, signal) {
          assert.ok(signal);
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          signal.throwIfAborted();
          return { content: [], details: {} };
        },
      });
      pi.registerCommand("recipe-notes", {
        description: "An unrelated native UI prompt",
        async handler(_args, ctx) {
          assert.equal(
            await ctx.ui.confirm("Keep recipe notes open?", "This is not a child's approval."),
            false,
          );
        },
      });
      pi.registerCommand("parent-approval", {
        description:
          "Deliver a network denial through the parent's actual Sandbox permission callback",
        async handler() {
          const bash = session.agent.state.tools.find((tool) => tool.name === "bash");
          assert.ok(bash);
          await assert.rejects(
            bash.execute("parent-approval-fixture", { command: "fixture-parent-network" }),
            /Fixture parent network request denied|Command aborted/,
          );
        },
      });
    },
  ]);
  resources.settingsManager.setProjectTrusted(trusted);
  resources.sessionManager.appendMessage({
    role: "user",
    content: "Keep the parent-only secret private.",
    timestamp: 0,
  });
  resources.sessionManager.appendMessage(assistantMessage("Understood."));
  const { session } = await createAgentSession({
    ...resources,
    model: parentModel,
    thinkingLevel: "high",
    tools: ["subagent", "wait", ...(withSandbox ? ["bash"] : [])],
  });
  let disposed = false;
  let sequence = 0;
  let activeDialog: Dialog | undefined;
  let expanded = false;
  let renders = 0;
  let statusWrites = 0;
  const statuses = new Map<string, string>();
  const widgets = new Map<string, Component>();
  const listeners = new Set<TerminalInputHandler>();
  initTheme("dark", false);
  const theme = session.extensionRunner.getUIContext().theme;
  const terminal = { columns: 160, rows: 40, showCursor() {}, stop() {} } as Terminal;
  const tui = new TuiMainScreen(terminal);
  tui.stop();
  const plain = (value: string) => value;
  const keys = new TuiKeys({
    ...TUI_KEYBINDINGS,
    "app.tools.expand": { defaultKeys: "ctrl+o" },
    "app.interrupt": { defaultKeys: "escape" },
  }) as KeybindingsManager;
  const previousKeys = getKeybindings();
  setKeybindings(keys);
  const editor = new CustomEditor(
    tui,
    {
      borderColor: plain,
      selectList: {
        selectedPrefix: plain,
        selectedText: plain,
        description: plain,
        scrollInfo: plain,
        noMatch: plain,
      },
    },
    keys,
    { embedWorkingStatus: true },
  );
  tui.setFocus(editor);
  editor.setText("Unsent cookie recipe");
  editor.actionHandlers.set("app.tools.expand", () => {
    expanded = !expanded;
  });
  editor.onEscape = () => {
    if (session.isStreaming) {
      const { steering, followUp } = session.clearQueue();
      editor.setText([...steering, ...followUp, editor.getText()].filter(Boolean).join("\n\n"));
      void session.abort();
    } else if (session.isBashRunning) session.abortBash();
  };
  const lines = (width = 160) => [...widgets.values()].flatMap((widget) => widget.render(width));
  const view = (width = 160) => lines(width).map(stripVTControlCharacters).join("\n");
  const result = (id: string) => {
    const message = session.messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === id,
    );
    assert.ok(message?.role === "toolResult", `missing result for ${id}`);
    return message as typeof message & { details: Record<string, unknown> };
  };
  const redraw = tui.requestRender.bind(tui);
  tui.requestRender = () => {
    renders++;
    views.push(view());
    redraw();
  };
  const show = async (title: string, choices: string[] | undefined, signal?: AbortSignal) => {
    if (activeDialog) failures.push(new Error("An approval dialog was overwritten"));
    const selector = openSelector(tui, editor, title, choices ?? ["Yes", "No"], signal, () => {
      expanded = !expanded;
    });
    const dialog: Dialog = {
      title,
      choices,
      answer: (value) =>
        selector.answer(
          choices
            ? (value as string | undefined)
            : value === undefined
              ? undefined
              : value
                ? "Yes"
                : "No",
        ),
      signal,
    };
    activeDialog = dialog;
    if (!signal?.aborted) dialogs.push(dialog);
    try {
      const value = await selector.result;
      return choices ? value : value === "Yes";
    } finally {
      activeDialog = undefined;
    }
  };
  const ui = uiBoundary(
    {
      theme,
      notify: (message, type) => {
        if (type === "error") failures.push(new Error(message));
      },
      setTitle: (title) => {
        titles.push(title);
      },
      getToolsExpanded: () => expanded,
      setToolsExpanded: (value) => {
        expanded = value;
      },
      getEditorText: () => editor.getText(),
      setEditorText: (value) => editor.setText(value),
      setStatus: (key, value) => {
        if (key === "subagent") statusWrites++;
        if (value === undefined) statuses.delete(key);
        else statuses.set(key, value);
      },
      setWidget: (key, content, options) => {
        if (key === "subagent" && content !== undefined)
          assert.equal(options?.placement ?? "aboveEditor", "aboveEditor");
        if (typeof content === "function") widgets.set(key, content(tui, theme));
        else if (content === undefined) widgets.delete(key);
        else assert.fail("Unexpected string widget");
      },
      onTerminalInput: (handler) => {
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
      select: async (title, choices, options) =>
        (await show(title, choices, options?.signal)) as string | undefined,
      confirm: async (title, _message, options) =>
        (await show(title, undefined, options?.signal)) === true,
    } satisfies Partial<ExtensionUIContext>,
    failures,
  );
  session.subscribe((event) => {
    if (
      event.type === "message_end" &&
      event.message.role === "custom" &&
      event.message.customType === "subagent"
    ) {
      assert.equal(event.message.display, false, "internal reports must not appear in chat");
      const content = contentText(event.message.content);
      assert.match(content, /^Internal subagent reports\b/);
      assert.match(content, /internal evidence/i);
      assert.match(content, /not (?:a )?user requests?/i);
      assert.match(content, /Never acknowledge a report as a standalone reply/);
      reports.push(content);
    }
  });
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await session.abort();
      await session.waitForIdle();
      assert.equal(workEvents.length % 2, 0, "shutdown must end every active work span");
      assert.ok(workEvents.every((event, index) => event === (index % 2 ? "end" : "start")));
      await resources.settingsManager.flush();
    } finally {
      session.dispose();
      tui.stop();
      setKeybindings(previousKeys);
    }
  };
  try {
    if (withSandbox)
      session.extensionRunner.setFlagValue(
        "sandbox-config",
        path.join(cwd, "sandbox-fixture.json"),
      );
    if (withSandbox === "no-sandbox") session.extensionRunner.setFlagValue("no-sandbox", true);
    await session.bindExtensions({
      uiContext: interactive ? ui : undefined,
      mode: interactive ? "tui" : "print",
      onError: (error) => failures.push(error),
    });
    return {
      session,
      settingsManager: resources.settingsManager,
      tui,
      editor,
      reports,
      parentContexts,
      workEvents,
      activities,
      activity: () => activities.at(-1)?.text,
      handleActivity: (handled: boolean) => {
        activityHandled = handled;
      },
      title: () => titles.at(-1) ?? "",
      dialogs,
      parentQueued,
      parentGenerations,
      parentCalls: () => parentCalls,
      result,
      view,
      lines,
      theme,
      dispose,
      currentDialog: () => activeDialog,
      status: () => statuses.get("subagent") ?? "",
      metrics: () => ({ statusWrites, renders }),
      reportCount: () => {
        const entries = session.sessionManager
          .getEntries()
          .filter((entry) => entry.type === "custom_message" && entry.customType === "subagent");
        assert.ok(
          entries.every((entry) => entry.type === "custom_message" && !entry.display),
          "saved reports stay hidden on reload",
        );
        return entries.length;
      },
      clickHeader() {
        const widget = widgets.get("subagent")!;
        const lines = widget.render(160);
        assert.match(stripVTControlCharacters(lines[0]), /^ Subagents/);
        widget.handleMouse?.({
          type: "click",
          button: "left",
          x: 1,
          y: 0,
          screenX: 1,
          screenY: 0,
          width: 160,
          height: lines.length,
          shift: false,
          alt: false,
          ctrl: false,
        });
      },
      press(data: string) {
        for (const listener of listeners) {
          const result = listener(data);
          if (result?.consume) return;
          data = result?.data ?? data;
        }
        const focused = tui.getFocusedComponent();
        if (!isKeyRelease(data) || focused?.wantsKeyRelease) focused?.handleInput?.(data);
      },
      async confirmInterrupt() {
        this.press("\x1b");
        assert.equal((await dialogs.next()).title, "Cancel all ongoing work?");
        this.press("\r");
      },
      async waitForView(predicate: (value: string) => boolean) {
        await deadline(
          (async () => {
            while (!predicate(view())) await views.next();
          })(),
          "subagent view",
        );
      },
      async run(args: JsonObject) {
        await session.waitForIdle();
        const id = `control-${++sequence}`;
        planned.set(id, args);
        await session.prompt(id, { source: "extension" });
        await session.waitForIdle();
        return result(id);
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function call(name: string, args: JsonObject, id: string = randomUUID()): AssistantMessage {
  return {
    ...assistantMessage(""),
    stopReason: "toolUse",
    content: [{ type: "toolCall", id, name, arguments: args }],
  };
}
function mailbox<T>() {
  const values: T[] = [];
  const waiting: ((value: T) => void)[] = [];
  return {
    get size() {
      return values.length;
    },
    push(value: T) {
      const resolve = waiting.shift();
      if (resolve) resolve(value);
      else values.push(value);
    },
    next(): Promise<T> {
      return deadline(
        values.length
          ? Promise.resolve(values.shift()!)
          : new Promise<T>((resolve) => waiting.push(resolve)),
        "fixture event",
      );
    },
  };
}
