import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  type JsonObject,
  type TranscriptContext,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  withFileMutationQueue,
  type ExtensionFactory,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import memoryExtension from "../extensions/memory.js";
import { assistantMessage, createPiResources, fixtureModel, uiBoundary } from "./helpers/pi.js";

const blockNames = ["directives", "context", "focus", "pending"] as const;
const pending = "- Ask the octopus before deploying on Friday.\n";
const retainApproval = [{ id: "pending-1", status: "retain" }] as const;
const consolidated = {
  directives: "- No Friday deployments.",
  context: "- The octopus owns release approval.",
  focus: "- Prepare the aquarium release.",
  pending,
};

describe("memory", { concurrency: false }, () => {
  let directory: string;
  let app: Awaited<ReturnType<typeof openMemory>> | undefined;
  let failures: unknown[];

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "tau-memory-"));
    failures = [];
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T12:00:00.000Z") });
    const rejectExternalWork = () => {
      const error = new Error("Unexpected network request or subprocess in memory workflow");
      failures.push(error);
      throw error;
    };
    mock.method(globalThis, "fetch", rejectExternalWork);
    for (const method of [
      "spawn",
      "spawnSync",
      "exec",
      "execSync",
      "execFile",
      "execFileSync",
      "fork",
    ] as const)
      mock.method(childProcess, method, rejectExternalWork);
    syncBuiltinESMExports();
  });

  afterEach(async () => {
    try {
      await app?.dispose();
      assert.deepEqual(failures, [], "Pi must not swallow unexpected boundary or extension errors");
    } finally {
      app = undefined;
      mock.restoreAll();
      mock.timers.reset();
      syncBuiltinESMExports();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("initializes without overwriting user memory and reloads disk rules into each prompt", async () => {
    let discovery = "The jellyfish catalogue is available.";
    app = await openMemory(directory, failures, [
      (pi) => {
        pi.on("before_agent_start", (event) => {
          event.systemPromptOptions.sections.aquarium_discovery = discovery;
        });
      },
    ]);
    await app.chat("Hello, uninitialized aquarium.");
    assert.doesNotMatch(getCurrentSystemPrompt(app.contexts.at(-1)!.messages), /<repo_memory>/);
    assert.deepEqual(
      getCurrentTools(app.contexts.at(-1)!.messages).map(({ name }) => name),
      ["write"],
    );
    assert.ok(!app.session.getActiveToolNames().includes("memory_update_block"));
    await writeFile(path.join(app.cwd, ".gitignore"), "# User rules\npond.tmp");

    await app.session.prompt("/memory init");
    assert.ok(app.session.getActiveToolNames().includes("memory_update_block"));
    await app.tools([call("memory_update_block", { name: "pending", content: pending })]);
    assert.ok(getCurrentSystemPrompt(app.contexts.at(-1)!.messages).includes(discovery));
    await writeFile(app.file("README.md"), "# Aquarium rules\n\nNever feed the CI gremlins.\n");
    await writeFile(app.file("research/tides.md"), "RESEARCH_BODY_NOT_AUTO_LOADED\n");
    await writeFile(app.file("attachments/map.txt"), "ATTACHMENT_NOT_AUTO_LOADED\n");
    const before = await snapshot(app.file(""));
    await app.session.prompt("/memory init");
    assert.deepEqual(await snapshot(app.file("")), before, "init is repair, not reset");
    assert.equal(
      await readFile(path.join(app.cwd, ".gitignore"), "utf8"),
      "# User rules\npond.tmp\n/.agents/memory/attachments/\n",
    );

    discovery = "The updated jellyfish catalogue is available.";
    await app.session.reload();
    await app.tools(
      [call("write", { path: "tides.txt", content: "The tide is rising.\n" })],
      "custom",
    );
    const prompt = getCurrentSystemPrompt(app.contexts.at(-1)!.messages);
    assert.equal(
      prompt,
      getCurrentSystemPrompt(app.contexts.at(-2)!.messages),
      "fresh memory and discovery sections survive a custom run's tool continuation",
    );
    assert.ok(prompt.includes(discovery));
    assert.doesNotMatch(prompt, /The jellyfish catalogue is available/);
    assert.equal(prompt.split("<aquarium_discovery>").length - 1, 1);
    assert.deepEqual(
      getCurrentTools(app.contexts.at(-1)!.messages)
        .map(({ name }) => name)
        .sort(),
      ["memory_append_log", "memory_dream", "memory_update_block", "write"],
    );
    assert.ok(prompt.includes("Never feed the CI gremlins."));
    assert.ok(prompt.includes(pending.trimEnd()));
    assert.ok(prompt.includes(".agents/memory/research/tides.md"));
    assert.doesNotMatch(prompt, /RESEARCH_BODY_NOT_AUTO_LOADED|ATTACHMENT_NOT_AUTO_LOADED/);
    assert.equal(prompt.split("<repo_memory>").length - 1, 1);

    await rm(app.file("README.md"));
    await app.chat("Can we still talk while the rules are missing?");
    const withoutMemory = getCurrentSystemPrompt(app.contexts.at(-1)!.messages);
    assert.doesNotMatch(withoutMemory, /<repo_memory>/);
    assert.ok(withoutMemory.includes(discovery));
    assert.ok(
      app.notifications.some(
        ({ message, type }) => type === "warning" && /README.md.*missing/.test(message),
      ),
    );
    await app.session.prompt("/memory init");
    assert.equal(await readFile(app.file("core/pending.md"), "utf8"), pending);
    await app.chat("Rules restored?");
    assert.match(getCurrentSystemPrompt(app.contexts.at(-1)!.messages), /<repo_memory>/);
  });

  for (const [cap, content, error] of [
    ["line", Array.from({ length: 200 }, () => "- Feed one fish.").join("\n"), /300-line cap/],
    ["character", "🐟".repeat(5_500), /20000-character cap/],
  ] as const) {
    test(`parallel block updates respect the combined ${cap} cap without losing the accepted write`, async () => {
      app = await openMemory(directory, failures);
      await app.session.prompt("/memory init");
      const results = await app.tools([
        call("memory_update_block", { name: "context", content }),
        call("memory_update_block", { name: "focus", content }),
      ]);
      assert.equal(results.filter((result) => !result.isError).length, 1);
      assert.equal(results.filter((result) => result.isError).length, 1);
      assert.match(text(results.find((result) => result.isError)!.content), error);
      const saved = await Promise.all(
        ["context", "focus"].map((name) => readFile(app!.file(`core/${name}.md`), "utf8")),
      );
      assert.deepEqual(saved.sort(), ["", `${content}\n`].sort());
      const accepted = results.find((result) => !result.isError)!;
      assertResultDetails(accepted, "memory_update_block");
      assert.ok(typeof accepted.details.block === "string");
      assert.equal(
        await readFile(app.file(`core/${accepted.details.block}.md`), "utf8"),
        `${content}\n`,
      );
    });
  }

  test("dream preserves append-only provenance and replays only logs not yet consolidated", async () => {
    app = await openMemory(directory, failures);
    await app.session.prompt("/memory init");
    const entries = await app.tools([
      call("memory_append_log", {
        type: "decision",
        title: "Release captain",
        body: "The octopus approves releases.",
        importance: "high",
      }),
      call("memory_append_log", {
        type: "experiment",
        title: "Friday failed",
        body: "The gremlins ate the deploy.",
        supersedes: ["old-plan", "old-plan"],
        invalidates: ["Friday is safe"],
      }),
    ]);
    const log = await readFile(app.file("log.md"), "utf8");
    for (const entry of entries) {
      assertResultDetails(entry, "memory_append_log");
      const { details } = entry;
      assert.ok(
        log.includes(
          `## ${details.timestamp} | ${details.type} | ${details.importance} | ${details.title}\n`,
        ),
      );
    }
    assert.equal(log.split("- Supersedes: old-plan").length - 1, 1);
    app.dreams.push((context) => {
      const input = dreamInput(context);
      assert.ok(input.includes("The octopus approves releases."));
      assert.ok(input.includes("The gremlins ate the deploy."));
      assert.ok(input.includes("- Invalidates: Friday is safe"));
      return dreamReply(consolidated);
    });
    const [dream] = await app.tools([call("memory_dream", {})]);
    assertResultDetails(dream, "memory_dream");
    assert.ok(typeof dream.details.summaryPath === "string");
    assert.equal(dream.details.consumedLogs, 2);
    assert.equal(await readFile(app.file("log.md"), "utf8"), log);
    const state = JSON.parse(await readFile(app.file("state.json"), "utf8"));
    const lastEntry = entries.at(-1)!;
    assertResultDetails(lastEntry, "memory_append_log");
    assert.equal(state.last_dreamed_log_at, lastEntry.details.timestamp);
    for (const name of blockNames)
      assert.equal(
        await readFile(app.file(`core/${name}.md`), "utf8"),
        `${consolidated[name].trimEnd()}\n`,
      );
    const summary = await readFile(path.join(app.cwd, dream.details.summaryPath), "utf8");
    assert.match(summary, /Undreamed log count: 2/);
    assert.ok(summary.includes(state.last_dreamed_log_at));

    mock.timers.tick(1);
    await app.tools([
      call("memory_append_log", {
        type: "plan",
        title: "Next tide",
        body: "NEW_LOG: launch on Monday.",
      }),
    ]);
    app.dreams.push((context) => {
      const replay = dreamInput(context)
        .split("<undreamed-log>\n")[1]
        .split("\n</undreamed-log>")[0];
      assert.ok(replay.includes("NEW_LOG: launch on Monday."));
      assert.doesNotMatch(replay, /The octopus approves releases|The gremlins ate the deploy/);
      return dreamReply(consolidated, retainApproval);
    });
    const [nextDream] = await app.tools([call("memory_dream", {})]);
    assertResultDetails(nextDream, "memory_dream");
    assert.equal(nextDream.details.consumedLogs, 1);
    assert.equal(await readFile(path.join(app.cwd, dream.details.summaryPath), "utf8"), summary);
    const beforeNoop = await snapshot(app.file(""));
    await app.session.prompt("/memory dream");
    assert.deepEqual(
      await snapshot(app.file("")),
      beforeNoop,
      "no-op dream neither calls the model nor writes files",
    );
  });

  for (const [proposal, response, error] of [
    ["malformed JSON", "the octopus ate the JSON", /valid JSON/],
    [
      "unresolved pending deletion",
      JSON.stringify({
        blocks: { ...consolidated, pending: "" },
        pending_dispositions: retainApproval,
        summary: "Compressed the notes.",
      }),
      /preserve retained pending item/,
    ],
    [
      "pending deletion with an explicitly negated resolution",
      JSON.stringify({
        blocks: { ...consolidated, pending: "" },
        pending_dispositions: retainApproval,
        summary: "Approval is not resolved.",
      }),
      /preserve retained pending item/,
    ],
    ...(
      [
        ["missing pending dispositions", undefined, /pending_dispositions array/],
        ["incomplete pending dispositions", [], /missing pending dispositions/],
        [
          "duplicate pending identifiers",
          [...retainApproval, ...retainApproval],
          /duplicate or unknown/,
        ],
        [
          "unknown pending identifiers",
          [{ id: "kraken-99", status: "complete" }],
          /duplicate or unknown/,
        ],
        [
          "invalid pending status",
          [{ id: "pending-1", status: "not resolved" }],
          /invalid pending disposition/,
        ],
        ["malformed pending disposition", [null], /invalid pending disposition/],
      ] as const
    ).map(
      ([proposal, dispositions, error]) =>
        [
          proposal,
          JSON.stringify({
            blocks: consolidated,
            pending_dispositions: dispositions,
            summary: "Completed compression.",
          }),
          error,
        ] as const,
    ),
  ] as const) {
    test(`rejects ${proposal} without consuming memory, then permits a valid retry`, async () => {
      app = await openMemory(directory, failures);
      await app.session.prompt("/memory init");
      await app.tools([
        call("memory_update_block", { name: "pending", content: pending }),
        call("memory_append_log", {
          type: "plan",
          title: "Ask first",
          body: "Approval is still outstanding.",
        }),
      ]);
      const before = await snapshot(app.file(""));
      app.dreams.push(() => assistantMessage(response));
      const [rejected] = await app.tools([call("memory_dream", {})]);
      assert.equal(rejected.isError, true, `Dream must reject ${proposal} before writing memory`);
      assert.match(text(rejected.content), error);
      assert.deepEqual(await snapshot(app.file("")), before);
      app.dreams.push(() => dreamReply(consolidated, retainApproval));
      const [retry] = await app.tools([call("memory_dream", {})]);
      assertResultDetails(retry, "memory_dream");
      assert.equal(retry.details.consumedLogs, 1);
      assert.equal(await readFile(app.file("core/pending.md"), "utf8"), pending);
    });
  }

  test("a dream resolves credentials once per attempt and preserves memory when auth fails", async () => {
    app = await openMemory(directory, failures);
    await app.session.prompt("/memory init");
    const [entry] = await app.tools([
      call("memory_append_log", { type: "plan", title: "Release plan", body: "Ask the octopus." }),
    ]);
    assertResultDetails(entry, "memory_append_log");
    const before = await snapshot(app.file(""));
    const apiKey = app.session.modelRuntime.getProvider(fixtureModel.provider)?.auth.apiKey;
    assert.ok(apiKey);
    const resolve = mock.method(apiKey, "resolve");
    resolve.mock.mockImplementationOnce(async () => {
      throw new Error("Could not unlock the aquarium keyring: private credential details.");
    });

    await app.session.prompt("/memory dream");
    const errors = app.extensionErrors.splice(0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /provider settings|\/login/);
    assert.doesNotMatch(errors[0].error, /private credential details/);
    assert.equal(resolve.mock.callCount(), 1);
    assert.deepEqual(await snapshot(app.file("")), before);

    resolve.mock.resetCalls();
    app.dreams.push((context) => {
      assert.match(dreamInput(context), /Ask the octopus\./);
      return dreamReply(consolidated);
    });
    await app.session.prompt("/memory dream");
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(await readFile(app.file("log.md"), "utf8"), before["log.md"]);
    assert.equal(await readFile(app.file("core/pending.md"), "utf8"), pending);
  });

  test("nested dream cancellation reaches the model without aborting the parent or committing its reply", async () => {
    const child = new AbortController();
    const started = deferred<void>();
    const reply = deferred<AssistantMessage>();
    let modelSignal: AbortSignal | undefined;
    app = await openMemory(directory, failures, [
      nestedMemoryTool(async (ctx) => {
        const outcome = await ctx.executeTool(
          "memory_dream",
          { reason: "Count the moonfish." },
          { signal: child.signal },
        );
        assert.equal(outcome.isError, true, "cancelled nested dream must fail");
        assert.equal(ctx.signal?.aborted, false, "parent must remain active");
      }),
    ]);
    await app.session.prompt("/memory init");
    const before = await snapshot(app.file(""));
    app.dreams.push((_context, signal) => {
      modelSignal = signal;
      started.resolve();
      return reply.promise;
    });
    const running = app.tools([call("nested_memory", {})]);
    try {
      await started.promise;
      child.abort();
      // A late successful provider reply must not authorize a cancelled disk commit.
      reply.resolve(dreamReply(consolidated));
      const [parent] = await running;
      assert.deepEqual(await snapshot(app.file("")), before);
      assert.equal(modelSignal?.aborted, true, "model request must receive the child signal");
      assert.equal(parent.isError, false, text(parent.content));
    } finally {
      reply.resolve(dreamReply(consolidated));
      await running;
    }
  });

  for (const [name, args, lockedFile] of [
    ["memory_update_block", { name: "focus", content: "Feed the moonfish." }, "core/context.md"],
    ["memory_append_log", { type: "plan", title: "Moonfish", body: "Feed them." }, "log.md"],
    ["memory_dream", { reason: "Count the moonfish." }, "compactions"],
  ] as const) {
    test(`nested ${name} cancelled while queued cannot mutate memory after the lock is released`, async () => {
      const child = new AbortController();
      const modelStarted = deferred<void>();
      const reply = deferred<AssistantMessage>();
      app = await openMemory(directory, failures, [
        nestedMemoryTool(async (ctx) => {
          const outcome = await ctx.executeTool(name, args, { signal: child.signal });
          assert.equal(outcome.isError, true, "cancelled queued mutation must fail");
          assert.equal(ctx.signal?.aborted, false, "parent must remain active");
        }),
      ]);
      await app.session.prompt("/memory init");
      const before = await snapshot(app.file(""));
      if (name === "memory_dream") {
        app.dreams.push(() => {
          modelStarted.resolve();
          return reply.promise;
        });
      }
      // Dream's snapshot is allowed through; hold its later commit, not its model request.
      const dreaming = name === "memory_dream" ? app.tools([call("nested_memory", {})]) : undefined;
      if (dreaming) await modelStarted.promise;
      const held = deferred<void>();
      const release = deferred<void>();
      const lockPath = app.file(lockedFile);
      const lock = withFileMutationQueue(lockPath, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const queued = deferred<void>();
      const realpath = fs.realpath;
      // Observe the public queue's filesystem boundary without replacing locking or file I/O.
      mock.method(fs, "realpath", async (file: string) => {
        const resolved = await realpath(file);
        if (file === lockPath) queued.resolve();
        return resolved;
      });
      syncBuiltinESMExports();
      const running = dreaming ?? app.tools([call("nested_memory", {})]);
      try {
        reply.resolve(dreamReply(consolidated));
        await queued.promise;
        child.abort();
        release.resolve();
        const [parent] = await running;
        assert.deepEqual(await snapshot(app.file("")), before);
        assert.equal(parent.isError, false, text(parent.content));
      } finally {
        reply.resolve(dreamReply(consolidated));
        release.resolve();
        await Promise.all([lock, running]);
      }
    });
  }

  for (const cancelDuringCommit of [false, true]) {
    test(`nested dream completes its commit and reports usage once${cancelDuringCommit ? " despite cancellation after the first write" : ""}`, async () => {
      const child = new AbortController();
      const response = dreamReply(consolidated);
      response.usage = {
        input: 17,
        output: 7,
        cacheRead: 3,
        cacheWrite: 2,
        totalTokens: 29,
        cost: { input: 0.17, output: 0.07, cacheRead: 0.03, cacheWrite: 0.02, total: 0.29 },
      };
      app = await openMemory(directory, failures, [
        nestedMemoryTool(async (ctx) => {
          assert.ok(ctx.tools.some((tool) => tool.name === "memory_dream"));
          const outcome = await ctx.executeTool(
            "memory_dream",
            { reason: "Count the moonfish." },
            { signal: child.signal },
          );
          assert.equal(outcome.isError, false, text(outcome.result.content));
          assert.equal(ctx.signal?.aborted, false);
          assert.deepEqual(outcome.result.usage, response.usage);
        }),
      ]);
      await app.session.prompt("/memory init");
      app.dreams.push(() => response);
      if (cancelDuringCommit) {
        const write = fs.writeFile;
        mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
          await write(...args);
          if (args[0] === app!.file("core/directives.md")) child.abort();
        });
      }
      const [parent] = await app.tools([call("nested_memory", {})]);
      assert.equal(parent.isError, false, text(parent.content));
      assert.equal(child.signal.aborted, cancelDuringCommit);
      for (const name of blockNames) {
        assert.equal(
          await readFile(app.file(`core/${name}.md`), "utf8"),
          `${consolidated[name].trimEnd()}\n`,
        );
      }
      const state = JSON.parse(await readFile(app.file("state.json"), "utf8"));
      assert.equal(state.last_dream_at, new Date().toISOString());
      assert.equal(
        state.last_dreamed_log_cursor.bytes,
        Buffer.byteLength(await readFile(app.file("log.md"), "utf8")),
      );
      assert.equal((await readdir(app.file("compactions"))).length, 1);
    });
  }

  test("a dream cannot overwrite a native write made while its model is thinking", async () => {
    app = await openMemory(directory, failures);
    await app.session.prompt("/memory init");
    const started = deferred<void>();
    const reply = deferred<AssistantMessage>();
    app.dreams.push(() => {
      started.resolve();
      return reply.promise;
    });
    const dreaming = app.session.prompt("/memory dream Compress the aquarium notes");
    try {
      await Promise.race([
        started.promise,
        dreaming.then(() => {
          throw new Error("Dream command finished before requesting a model reply");
        }),
      ]);
      const [write] = await app.tools([
        call("write", { path: ".agents/memory/core/pending.md", content: pending }),
      ]);
      assert.equal(write.isError, false, text(write.content));
      const before = await snapshot(app.file(""));
      reply.resolve(dreamReply({ ...consolidated, pending: "" }));
      await dreaming;
      assert.deepEqual(await snapshot(app.file("")), before);
      const conflict = app.extensionErrors.splice(0);
      assert.equal(conflict.length, 1);
      assert.match(conflict[0].error, /Memory changed while dream was running/);
      app.dreams.push(() => dreamReply(consolidated, retainApproval));
      const [retry] = await app.tools([
        call("memory_dream", { reason: "Retry with the new pending item" }),
      ]);
      assert.equal(retry.isError, false, text(retry.content));
    } finally {
      reply.resolve(dreamReply(consolidated));
      await dreaming;
    }
  });

  for (const [clock, adjustment] of [
    ["in the same millisecond", 0],
    ["after the clock moves backward", -1],
  ] as const) {
    test(`a log appended ${clock} after a dream is consumed exactly once across reload`, async () => {
      app = await openMemory(directory, failures);
      await app.session.prompt("/memory init");
      const [entry] = await app.tools([
        call("memory_append_log", {
          type: "decision",
          title: "First",
          body: "🐙 Release on Monday.",
        }),
      ]);
      const logBefore = await readFile(app.file("log.md"), "utf8");
      app.dreams.push(() => dreamReply(consolidated));
      const [first] = await app.tools([call("memory_dream", {})]);
      assertResultDetails(first, "memory_dream");
      assert.ok(typeof first.details.summaryPath === "string");
      const firstSummary = await readFile(path.join(app.cwd, first.details.summaryPath), "utf8");
      const firstState = JSON.parse(await readFile(app.file("state.json"), "utf8"));
      mock.timers.setTime(Date.now() + adjustment);
      const [correction] = await app.tools([
        call("memory_append_log", {
          type: "decision",
          title: "Correction",
          body: "Monday is also a holiday.",
          supersedes: ["First"],
          invalidates: ["Monday is safe"],
        }),
      ]);
      assertResultDetails(correction, "memory_append_log");
      assertResultDetails(entry, "memory_append_log");
      assert.ok(typeof correction.details.timestamp === "string");
      assert.ok(typeof entry.details.timestamp === "string");
      assert.equal(
        Date.parse(correction.details.timestamp) - Date.parse(entry.details.timestamp),
        adjustment,
      );
      const logAfter = await readFile(app.file("log.md"), "utf8");
      assert.ok(logAfter.startsWith(logBefore));
      await app.session.reload();
      await app.session.prompt("/memory status");
      assert.match(
        app.notifications.at(-1)?.message ?? "",
        /Undreamed logs: 1\b/,
        "newly appended memory must remain replayable even when wall-clock timestamps collide",
      );
      app.dreams.push((context) => {
        const replay = dreamInput(context)
          .split("<undreamed-log>\n")[1]
          .split("\n</undreamed-log>")[0];
        assert.ok(replay.includes("Monday is also a holiday."));
        assert.ok(replay.includes("- Supersedes: First"));
        assert.ok(replay.includes("- Invalidates: Monday is safe"));
        assert.doesNotMatch(replay, /🐙 Release on Monday/);
        return dreamReply(consolidated, retainApproval);
      });
      const [second] = await app.tools([call("memory_dream", {})]);
      assertResultDetails(second, "memory_dream");
      assert.equal(second.details.consumedLogs, 1);
      assert.equal(await readFile(app.file("log.md"), "utf8"), logAfter);
      assert.equal(
        await readFile(path.join(app.cwd, first.details.summaryPath), "utf8"),
        firstSummary,
      );
      assert.notEqual(second.details.summaryPath, first.details.summaryPath);
      const state = JSON.parse(await readFile(app.file("state.json"), "utf8"));
      assert.equal(firstState.last_dreamed_log_cursor.bytes, Buffer.byteLength(logBefore));
      assert.equal(state.last_dreamed_log_cursor.bytes, Buffer.byteLength(logAfter));
      const beforeNoop = await snapshot(app.file(""));
      await app.session.reload();
      await app.session.prompt("/memory dream");
      assert.deepEqual(await snapshot(app.file("")), beforeNoop);
    });
  }

  test("startup auto-dream consumes a same-timestamp backlog after an earlier dream", async () => {
    app = await openMemory(directory, failures);
    await app.session.prompt("/memory init");
    await app.tools([
      call("memory_append_log", { type: "plan", title: "First", body: "Already dreamed." }),
    ]);
    app.dreams.push(() => dreamReply(consolidated));
    const [first] = await app.tools([call("memory_dream", {})]);
    assert.equal(first.isError, false, text(first.content));
    const appended = await app.tools(
      Array.from({ length: 8 }, (_, index) =>
        call("memory_append_log", {
          type: "plan",
          title: `Tide ${index}`,
          body: `Check buoy ${index}.`,
        }),
      ),
    );
    assert.ok(appended.every((entry) => !entry.isError));
    let dreamed = false;
    app.dreams.push((context) => {
      const replay = dreamInput(context)
        .split("<undreamed-log>\n")[1]
        .split("\n</undreamed-log>")[0];
      for (let index = 0; index < 8; index++) assert.ok(replay.includes(`Check buoy ${index}.`));
      assert.doesNotMatch(replay, /Already dreamed/);
      dreamed = true;
      return dreamReply(consolidated, retainApproval);
    });
    await app.session.reload();
    // before_agent_start is the extension's completion barrier for a startup dream.
    await app.chat("Have the buoys been checked?");
    assert.equal(dreamed, true, "startup must inspect the append cursor, not equal timestamps");
    const state = JSON.parse(await readFile(app.file("state.json"), "utf8"));
    assert.equal(
      state.last_dreamed_log_cursor.bytes,
      Buffer.byteLength(await readFile(app.file("log.md"), "utf8")),
    );
    const beforeNoop = await snapshot(app.file(""));
    await app.session.prompt("/memory dream");
    assert.deepEqual(await snapshot(app.file("")), beforeNoop);
  });

  test("partial pending deletion needs per-item dispositions and cannot hide behind nonempty output", async () => {
    app = await openMemory(directory, failures);
    await app.session.prompt("/memory init");
    const existing = `${pending}  Bring the tide chart.\n\nCount the jellyfish.\n- Retire the submarine plan.\n${pending}`;
    await app.tools([call("memory_update_block", { name: "pending", content: existing })]);
    const dispositions = [
      ...retainApproval,
      { id: "pending-2", status: "retain" },
      { id: "pending-4", status: "complete" },
      { id: "pending-5", status: "abandon" },
      { id: "pending-6", status: "retain" },
    ] as const;
    const before = await snapshot(app.file(""));
    app.dreams.push((context) => {
      assert.match(
        getCurrentSystemPrompt(context.messages),
        /Summary wording never authorizes deletion/,
      );
      const inventory = JSON.parse(
        dreamInput(context).split("<pending-items>\n")[1].split("\n</pending-items>")[0],
      );
      assert.deepEqual(inventory, [
        { id: "pending-1", text: pending.trimEnd() },
        { id: "pending-2", text: "  Bring the tide chart." },
        { id: "pending-4", text: "Count the jellyfish." },
        { id: "pending-5", text: "- Retire the submarine plan." },
        { id: "pending-6", text: pending.trimEnd() },
      ]);
      return dreamReply(
        { ...consolidated, pending: `${pending}  Bring the tide chart.\n` },
        dispositions,
      );
    });
    const [rejected] = await app.tools([
      call("memory_dream", { reason: "Counted the jellyfish; submarine plan was abandoned." }),
    ]);
    assert.equal(rejected.isError, true);
    assert.match(text(rejected.content), /preserve retained pending item pending-6/);
    assert.deepEqual(await snapshot(app.file("")), before);
    const retained = `${pending}  Bring the tide chart.\n${pending}- Book the moon ferry.\n`;
    app.dreams.push(() => dreamReply({ ...consolidated, pending: retained }, dispositions));
    const [accepted] = await app.tools([
      call("memory_dream", { reason: "Retry without dropping either approval reminder." }),
    ]);
    assert.equal(accepted.isError, false, text(accepted.content));
    assert.equal(await readFile(app.file("core/pending.md"), "utf8"), retained);
  });

  for (const status of ["complete", "abandon"] as const) {
    test(`explicit ${status} dispositions permit clearing pending without summary keywords`, async () => {
      app = await openMemory(directory, failures);
      await app.session.prompt("/memory init");
      await app.tools([call("memory_update_block", { name: "pending", content: pending })]);
      app.dreams.push(() =>
        assistantMessage(
          JSON.stringify({
            blocks: { ...consolidated, pending: "" },
            pending_dispositions: [{ id: "pending-1", status }],
            summary: "The aquarium is ready.",
          }),
        ),
      );
      const [result] = await app.tools([
        call("memory_dream", {
          reason: status === "complete" ? "Approval was granted." : "The release was cancelled.",
        }),
      ]);
      assert.equal(result.isError, false, text(result.content));
      assert.equal(await readFile(app.file("core/pending.md"), "utf8"), "");
    });
  }

  test("a changed consumed prefix cannot redirect the append cursor and restoring it permits retry", async () => {
    app = await openMemory(directory, failures);
    await app.session.prompt("/memory init");
    await app.tools([
      call("memory_append_log", { type: "plan", title: "First", body: "Protect the tide chart." }),
    ]);
    app.dreams.push(() => dreamReply(consolidated));
    const [first] = await app.tools([call("memory_dream", {})]);
    assert.equal(first.isError, false, text(first.content));
    const log = await readFile(app.file("log.md"), "utf8");
    await app.tools([
      call("write", { path: ".agents/memory/log.md", content: log.replace("Protect", "Destroy") }),
    ]);
    const before = await snapshot(app.file(""));
    const [rejected] = await app.tools([call("memory_dream", { reason: "Check the chart." })]);
    assert.equal(rejected.isError, true);
    assert.match(text(rejected.content), /log changed before its dream cursor/);
    assert.deepEqual(await snapshot(app.file("")), before);
    await app.tools([call("write", { path: ".agents/memory/log.md", content: log })]);
    app.dreams.push(() => dreamReply(consolidated, retainApproval));
    const [retry] = await app.tools([
      call("memory_dream", { reason: "Check the restored chart." }),
    ]);
    assertResultDetails(retry, "memory_dream");
    assert.equal(retry.details.consumedLogs, 0);
  });
});

/** Real Pi session with only model generation and notifications adapted; commands, tools and queues stay native. */
async function openMemory(
  directory: string,
  failures: unknown[],
  extensions: ExtensionFactory[] = [],
) {
  const cwd = path.join(directory, "work");
  await mkdir(cwd);
  type Reply = (
    context: TranscriptContext,
    signal?: AbortSignal,
  ) => AssistantMessage | Promise<AssistantMessage>;
  const replies: Reply[] = [];
  const dreams: Reply[] = [];
  const contexts: TranscriptContext[] = [];
  const work = new Set<Promise<void>>();
  const provider: ExtensionFactory = (pi) => {
    pi.registerProvider(fixtureModel.provider, {
      api: fixtureModel.api,
      baseUrl: fixtureModel.baseUrl,
      apiKey: "fixture-only",
      models: [fixtureModel],
      streamSimple: (_model, context, options) => {
        const stream = createAssistantMessageEventStream();
        const task = (async () => {
          try {
            const request = structuredClone(context);
            const tools = getCurrentTools(request.messages);
            const isDream = tools.length === 0;
            if (!isDream) {
              assert.ok(tools.some(({ name }) => name === "write"));
              contexts.push(request);
            }
            const respond = (isDream ? dreams : replies).shift();
            assert.ok(respond, `Unexpected ${isDream ? "dream" : "agent"} request`);
            const message = await respond(request, options?.signal);
            assert.ok(message.stopReason === "stop" || message.stopReason === "toolUse");
            stream.push({ type: "start", partial: message });
            stream.push({ type: "done", reason: message.stopReason, message });
            stream.end();
          } catch (error) {
            failures.push(error);
            const message = {
              ...assistantMessage(""),
              stopReason: "error" as const,
              errorMessage: String(error),
            };
            stream.push({ type: "error", reason: "error", error: message });
            stream.end();
          }
        })();
        work.add(task);
        void task.finally(() => work.delete(task));
        return stream;
      },
    });
  };
  const resources = await createPiResources(cwd, path.join(directory, "agent"), [
    memoryExtension,
    provider,
    ...extensions,
  ]);
  const { session } = await createAgentSession({
    ...resources,
    model: fixtureModel,
    noTools: "builtin",
    tools: [
      "write",
      "memory_update_block",
      "memory_append_log",
      "memory_dream",
      ...(extensions.length ? ["nested_memory"] : []),
    ],
  });
  const notifications: { message: string; type?: string }[] = [];
  const extensionErrors: { error: string }[] = [];
  const shutdown = async () => {
    try {
      await session.abort();
      await Promise.all(work);
      await resources.settingsManager.flush();
    } finally {
      session.dispose();
    }
  };
  try {
    await session.bindExtensions({
      mode: "tui",
      uiContext: uiBoundary(
        { notify: (message, type) => notifications.push({ message, type }) },
        failures,
      ),
      onError: (error) => extensionErrors.push(error),
    });
    let toolId = 0;
    return {
      cwd,
      session,
      contexts,
      dreams,
      notifications,
      extensionErrors,
      file: (relative: string) => path.join(cwd, ".agents/memory", relative),
      async chat(prompt: string) {
        replies.push(() => assistantMessage("Acknowledged."));
        await session.prompt(prompt);
        assert.equal(
          session.getLastAssistantText(),
          "Acknowledged.",
          JSON.stringify(session.messages),
        );
      },
      async tools(calls: Omit<ToolCall, "id">[], messageType: "user" | "custom" = "user") {
        const message = assistantMessage("");
        message.content = calls.map((call) => ({ ...call, id: `memory-${++toolId}` }));
        message.stopReason = "toolUse";
        replies.push(
          () => message,
          () => assistantMessage("Tools finished."),
        );
        const start = session.messages.length;
        const prompt = "Apply the requested memory operation.";
        if (messageType === "custom") {
          await session.sendCustomMessage(
            { customType: "aquarium-update", content: prompt, display: false },
            { triggerTurn: true },
          );
        } else {
          await session.prompt(prompt);
        }
        const results = session.messages
          .slice(start)
          .filter((message) => message.role === "toolResult");
        assert.equal(results.length, calls.length, JSON.stringify(session.messages.slice(start)));
        return results;
      },
      async dispose() {
        await shutdown();
        assert.deepEqual(extensionErrors, []);
        assert.equal(replies.length + dreams.length, 0, "all scripted requests were consumed");
      },
    };
  } catch (error) {
    await shutdown();
    throw error;
  }
}

/** A real model-issued tool delegates through Pi's public nested execution pipeline. */
function nestedMemoryTool(run: (ctx: ExtensionToolContext) => Promise<void>): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "nested_memory",
      label: "Nested memory",
      description: "Coordinate the aquarium's memory operations.",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        await run(ctx);
        return { content: [{ type: "text", text: "Parent still swimming." }], details: undefined };
      },
    });
  };
}

/** Control the model boundary without timing assumptions; callers release and await work in finally. */
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function call(name: string, args: JsonObject): Omit<ToolCall, "id"> {
  return { type: "toolCall", name, arguments: args };
}

function assertResultDetails(
  result: ToolResultMessage,
  toolName: string,
): asserts result is ToolResultMessage<JsonObject> & { details: JsonObject } {
  assert.equal(result.toolName, toolName);
  assert.equal(result.isError, false, text(result.content));
  assert.ok(
    result.details !== null && typeof result.details === "object" && !Array.isArray(result.details),
  );
}

function dreamInput(context: TranscriptContext): string {
  const conversation = context.messages.filter((message) => message.role !== "system");
  assert.equal(conversation.length, 1);
  assert.equal(conversation[0].role, "user");
  return text(conversation[0].content);
}

function dreamReply(
  blocks: Record<(typeof blockNames)[number], string>,
  dispositions: readonly { id: string; status: "retain" | "complete" | "abandon" }[] = [],
) {
  return assistantMessage(
    JSON.stringify({
      blocks,
      pending_dispositions: dispositions,
      summary: "Consolidated release notes; approval remains pending.",
    }),
  );
}

function text(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      assert.equal(part.type, "text");
      return part.text;
    })
    .join("");
}

/** Capture every memory file's bytes to detect partial writes or destructive consumption on refusal. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(root, file)] = await readFile(file, "utf8");
    }
  }
  return files;
}
