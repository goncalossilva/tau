import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  getAgentDir,
  getLatestCompactionEntry,
  type AgentSession,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import compaction from "../extensions/compaction.js";
import loop from "../extensions/loop.js";
import {
  assistantMessage,
  createPiResources,
  fixtureModel,
  isolatePiHome,
  uiBoundary,
} from "./helpers/pi.js";
import { scriptedProvider, type Generation } from "./helpers/provider.js";

const active = { ...fixtureModel, reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } };
const summary = { ...fixtureModel, reasoning: true, provider: "café", id: "barista/mini" };
const model = `${summary.provider}/${summary.id}`;

describe("compaction", () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>>;
  let config: string;
  let session: AgentSession | undefined;
  let failures: unknown[];
  let warnings: string[];
  let requests: Generation[];
  let replies: AssistantMessage[];

  beforeEach(async () => {
    home = await isolatePiHome();
    await mkdir(getAgentDir(), { recursive: true });
    config = path.join(getAgentDir(), "compaction.json");
    failures = [];
    warnings = [];
    requests = [];
    replies = [];
  });

  afterEach(async () => {
    try {
      await session?.abort();
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await session?.settingsManager.flush();
      assert.deepEqual(failures, []);
    } finally {
      session?.dispose();
      session = undefined;
      await home.dispose();
    }
  });

  test("picks up live changes, clamps inherited thinking and keeps file history across summaries", async () => {
    const app = await open();
    const history = app.sessionManager;
    const files = { readFiles: ["menu.txt"], modifiedFiles: ["orders.txt"] };
    history.appendCompaction("Checked the menu.", retainInput(app), 100, files);
    for (const [settings, expected, reasoning, fromHook] of [
      [undefined, active.id, "xhigh", false],
      [{ model }, summary.id, "high", true],
      [{ transport: "sse" }, active.id, "xhigh", true],
      [{ thinking: "off" }, active.id, undefined, true],
      [{}, active.id, "xhigh", false],
    ] as const) {
      if (settings) await writeFile(config, JSON.stringify(settings));
      const firstKeptEntryId = retainInput(app);
      replies.push(assistantMessage("The octopus ordered eight espressos."));
      const result = await app.compact();
      assert.equal(requests.at(-1)?.model.id, expected);
      assert.equal(requests.at(-1)?.reasoning, reasoning);
      assert.equal(
        requests.at(-1)?.transport,
        settings && "transport" in settings ? settings.transport : undefined,
      );
      assert.equal(result.firstKeptEntryId, firstKeptEntryId);
      assert.deepEqual(result.details, files);
      assert.equal(getLatestCompactionEntry(history.getBranch())?.fromHook, fromHook);
      assert.equal(app.model?.id, active.id);
      assert.equal(app.thinkingLevel, "xhigh");
    }
    assert.deepEqual(warnings, []);
  });

  for (const first of [true, false]) {
    test(`includes Loop and user instructions once with Compaction loaded ${first ? "first" : "last"}`, async () => {
      await writeFile(config, JSON.stringify({ model, thinking: "low" }));
      const app = await open(first ? [compaction, loop] : [loop, compaction]);
      retainInput(app);
      replies.push(assistantMessage("Awaiting the release checks."));
      await app.compact("Keep the café checklist.");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].model.id, summary.id);
      assert.equal(requests[0].reasoning, "low");
      const prompt = contentText(requests[0].context.messages.at(-1)!.content);
      assert.match(prompt, /Keep the café checklist\./);
      assert.match(prompt, /Breakout condition: tests pass/);
      assert.deepEqual(warnings, []);
    });
  }

  test("warns and falls back to native compaction for bad settings or a failed summary", async () => {
    const app = await open();
    for (const settings of [
      { model, thinking: "xhigh" },
      { model, transport: "sse" },
    ]) {
      await writeFile(config, JSON.stringify(settings));
      retainInput(app);
      if (!settings.thinking)
        replies.push({ ...assistantMessage(""), stopReason: "error", errorMessage: "Café closed" });
      replies.push(assistantMessage("Fallback."));
      await app.compact();
      assert.equal(getLatestCompactionEntry(app.sessionManager.getBranch())?.fromHook, false);
    }
    assert.deepEqual(
      requests.map(({ model, transport }) => [model.id, transport]),
      [
        [active.id, undefined],
        [summary.id, "sse"],
        [active.id, undefined],
      ],
    );
    assert.equal(warnings.length, 2);
    assert.ok(warnings[0].includes(config));
  });

  /** Use Pi's real compaction paths, scripting only the two providers and UI. */
  async function open(extensions: ExtensionFactory[] = [compaction]) {
    const generate = (request: Generation) => {
      requests.push(request);
      const reply = replies.shift();
      if (!reply) {
        const error = new Error(`Unexpected request for ${request.model.id}`);
        failures.push(error);
        throw error;
      }
      return reply;
    };
    const cwd = path.join(getAgentDir(), "work");
    await mkdir(cwd);
    const resources = await createPiResources(cwd, getAgentDir(), [
      ...extensions,
      scriptedProvider(active, generate),
      scriptedProvider(summary, generate),
    ]);
    resources.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
    const history = resources.sessionManager;
    history.appendThinkingLevelChange("xhigh");
    history.appendMessage({ role: "user", content: "Check the café menu.", timestamp: 0 });
    if (extensions.includes(loop))
      history.appendCustomEntry("loop-state", {
        active: true,
        mode: "tests",
        summary: "tests pass",
      });
    ({ session } = await createAgentSession({ ...resources, model: active, tools: [] }));
    await session.bindExtensions({
      mode: "tui",
      onError: (error) => failures.push(error),
      uiContext: uiBoundary(
        {
          setWidget() {},
          notify: (message, type) => {
            if (type === "warning") warnings.push(message);
            else failures.push(message);
          },
        },
        failures,
      ),
    });
    return session;
  }

  function retainInput(app: AgentSession) {
    return app.sessionManager.appendMessage({
      role: "user",
      content: "Keep the saucers warm.",
      timestamp: 2,
    });
  }
});
