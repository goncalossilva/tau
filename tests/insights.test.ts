import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, mock, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  BorderedLoader,
  createAgentSession,
  getAgentDir,
  initTheme,
  SessionManager,
  type ExtensionFactory,
  type ExtensionUIContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type Terminal,
} from "@earendil-works/pi-tui";
import {
  assistantMessage,
  createPiResources,
  fixtureModel,
  isolatePiHome,
  uiBoundary,
} from "./helpers/pi.js";
import { scriptedProvider } from "./helpers/provider.js";

const report = "# Café insights 🐙\n\n## At a glance\nKeep the rollback drill.\n\n";
const instruction = "Keep the café online";
type Viewport = { columns: number; rows: number };

describe("insights", { concurrency: false }, () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>> | undefined;
  let extension: ExtensionFactory;
  let directory: string;
  let cwd: string;
  let sessions: string;
  let ui: Awaited<ReturnType<typeof openInsights>> | undefined;
  let failures: unknown[];

  before(async () => {
    home = await isolatePiHome();
    // Insights fixes its cache root at import time.
    ({ default: extension } = await import("../extensions/insights.js"));
  });

  after(async () => home?.dispose());

  beforeEach(async () => {
    failures = [];
    directory = await mkdtemp(path.join(os.tmpdir(), "tau-insights-test-"));
    cwd = path.join(directory, "café");
    sessions = path.join(directory, "sessions");
    await mkdir(cwd);
    // Keep real report creation inside this case's owned directory.
    mock.method(os, "tmpdir", () => directory);
    const rejectExternalWork = () => {
      const error = new Error("Unexpected network request or subprocess in insights workflow");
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
    // Session entry timestamps, not message timestamps, determine meaningful duration.
    mock.timers.enable({ apis: ["Date"], now: new Date("2025-02-03T10:00:00Z") });
  });

  afterEach(async () => {
    try {
      await ui?.dispose();
      assert.deepEqual(failures, [], "unexpected work and extension errors cannot be swallowed");
    } finally {
      ui = undefined;
      mock.restoreAll();
      mock.timers.reset();
      syncBuiltinESMExports();
      await rm(directory, { recursive: true, force: true });
      await rm(path.join(getAgentDir(), "insights"), { recursive: true, force: true });
      await rm(path.join(getAgentDir(), "sessions"), { recursive: true, force: true });
    }
  });

  test("analyzes only substantial project sessions, reuses durable facets after reload, and saves a useful synthesis fallback", async () => {
    const history = conversation(cwd, sessions, "Repair the espresso queue");
    const other = conversation(cwd, sessions, "Rehearse the rollback drill");
    const unrelated = conversation(path.join(directory, "submarine"), sessions, "Launch torpedoes");
    const trivial = SessionManager.create(cwd, sessions);
    trivial.appendMessage({ role: "user", content: "Hello, octopus!", timestamp: Date.now() });
    trivial.appendMessage(assistantMessage("Hello!"));
    history.appendMessage({
      ...assistantMessage("The queue patch is ready."),
      content: [
        { type: "thinking", thinking: "THINKING_ONLY_DO_NOT_EXPORT" },
        {
          type: "toolCall",
          id: "espresso-write",
          name: "write",
          arguments: { path: "src/espresso.ts", content: "WRITE_BODY_DO_NOT_EXPORT" },
        },
      ],
      stopReason: "toolUse",
    });
    history.appendMessage({
      role: "toolResult",
      toolCallId: "espresso-write",
      toolName: "write",
      content: [{ type: "text", text: "Queue patch written." }],
      isError: false,
      timestamp: Date.now(),
    });
    let syntheses = 0;
    ui = await openInsights(directory, history, extension, failures, (context) => {
      if (isSynthesis(context)) {
        return ++syntheses === 1
          ? assistantMessage(report)
          : { ...assistantMessage(""), stopReason: "error", errorMessage: "Fixture gateway down" };
      }
      const prompt = requestText(context);
      return facet(
        prompt.includes("Repair the espresso queue") ? "Queue repaired" : "Rollback rehearsed",
      );
    });
    const files = [history, other, unrelated, trivial].map((manager) => manager.getSessionFile()!);
    const before = await Promise.all(files.map((file) => readFile(file)));

    await ui.run(); // No scope argument means the owning project, not process.cwd().
    const facets = ui.requests.filter((context) => !isSynthesis(context));
    assert.equal(facets.length, 2, "small talk and another cwd must not cost classification calls");
    const prompts = facets.map(requestText).join("\n");
    assert.doesNotMatch(prompts, /Launch torpedoes|Hello, octopus|THINKING_ONLY|WRITE_BODY/);
    assert.match(prompts, /path: src\/espresso\.ts/);
    assert.match(prompts, /Queue patch written/);
    const aggregate = synthesisPayload(ui.requests.find(isSynthesis)!);
    assert.equal(aggregate.scope, "project");
    assert.equal(aggregate.sessionsConsidered, 3);
    assert.equal(aggregate.sessionsAnalyzed, 2);
    assert.equal(aggregate.sessionsWithFacets, 2);
    assert.equal(aggregate.sessionsSkipped, 1);
    assert.deepEqual(aggregate.topProjects, [{ key: cwd, value: 2 }]);
    assert.deepEqual(aggregate.topGoalCategories, [{ key: "fix_bug", value: 2 }]);
    assert.deepEqual(aggregate.topTools, [{ key: "write", value: 1 }]);
    assert.deepEqual(aggregate.topLanguages, [{ key: "TypeScript", value: 1 }]);
    assert.deepEqual(aggregate.repeatedInstructions, [{ text: instruction, count: 2 }]);
    assert.deepEqual(
      aggregate.repeatedWorkflows,
      [],
      "one-off and within-session duplicates are not repeated evidence",
    );
    const firstReport = await savedReport(directory);
    assert.equal(await readFile(firstReport, "utf8"), `${report.trimEnd()}\n`);
    assert.equal(
      (await stat(firstReport)).mode & 0o777,
      0o600,
      "reports contain private session evidence",
    );

    await ui.session.reload();
    await ui.run();
    assert.equal(
      ui.requests.filter((context) => !isSynthesis(context)).length,
      2,
      "reload must not pay to reclassify unchanged sessions",
    );
    assert.equal(ui.requests.length, 4, "two classifications and one synthesis per report");
    assert.deepEqual(synthesisPayload(ui.requests.at(-1)!), aggregate);
    const fallback = await readFile(await savedReport(directory), "utf8");
    assert.match(fallback, /synthesis failed.*deterministic fallback/i);
    assert.doesNotMatch(fallback, /Fixture gateway down/);
    assert.match(fallback, /Sessions analyzed: 2/);
    assert.ok(fallback.includes(`${instruction} — repeated in 2 sessions`));
    assert.deepEqual(
      await Promise.all(files.map((file) => readFile(file))),
      before,
      "analysis never rewrites source sessions",
    );
    assert.equal(ui.session.pendingMessageCount, 0);
    assert.equal(ui.session.model?.id, fixtureModel.id);
    assert.ok(ui.notifications.every((notice) => notice.type === "info"));
  });

  test("resolves credentials only for model requests and reports auth failures without leaking their contents", async () => {
    const history = SessionManager.create(cwd, sessions);
    history.appendMessage({
      role: "user",
      content: "Help keep the café online.",
      timestamp: Date.now(),
    });
    history.appendMessage(assistantMessage("Let's investigate."));
    ui = await openInsights(directory, history, extension, failures, (context) => {
      if (isSynthesis(context)) return assistantMessage(report);
      if (requestText(context).includes("Reboot the milk frother")) {
        return { ...assistantMessage(""), stopReason: "error", errorMessage: "Input too long" };
      }
      return facet("Repair the espresso queue");
    });
    const auth = ui.session.modelRuntime.getProvider(fixtureModel.provider)!.auth.apiKey!;
    const resolution = mock.method(auth, "resolve");
    resolution.mock.mockImplementationOnce(async () => {
      throw new Error("Fixture credential was rejected: CAFE_SECRET");
    });

    await ui.run("scope=current");
    const trivialReport = await savedReport(directory);
    assert.match(await readFile(trivialReport, "utf8"), /no sessions met the minimum threshold/i);
    assert.equal(resolution.mock.callCount(), 0, "a local report doesn't need credentials");

    mock.timers.tick(61_000);
    history.appendMessage({
      role: "user",
      content: "Repair the espresso queue.",
      timestamp: Date.now(),
    });
    history.appendMessage(assistantMessage("The repair is ready."));
    conversation(cwd, sessions, "Reboot the milk frother.");
    await ui.session.prompt("/insights scope=project", { source: "interactive" });
    await ui.session.waitForIdle();
    assert.equal(resolution.mock.callCount(), 1, "don't retry failed setup for each session");
    assert.equal(ui.requests.length, 0, "failed authentication must not reach the provider");
    assert.equal(await savedReport(directory), trivialReport);
    const notice = ui.notifications.at(-1)!;
    assert.equal(notice.type, "error");
    assert.ok(notice.message.includes(`${fixtureModel.provider}/${fixtureModel.id}`));
    assert.match(notice.message, /check model credentials/i);
    assert.doesNotMatch(notice.message, /CAFE_SECRET/);

    await ui.run("scope=project");
    assert.equal(ui.requests.length, 3, "one bad transcript doesn't prevent a partial report");
    assert.equal(synthesisPayload(ui.requests.at(-1)!).sessionsWithFacets, 1);
    assert.equal(resolution.mock.callCount(), 4, "one resolution per request, no preflight");
    assert.equal(await readFile(await savedReport(directory), "utf8"), `${report.trimEnd()}\n`);
  });

  test("counts branch-local usage without changing conversation counts and invalidates only stale metadata", async () => {
    const history = conversation(cwd, sessions, "Audit the espresso bill");
    const billed = history.appendMessage({
      ...assistantMessage("BILLED_BUT_OMITTED"),
      usage: {
        input: 10,
        output: 2,
        cacheRead: 20,
        cacheWrite: 30,
        totalTokens: 62,
        cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.04, total: 0.1 },
      },
    });
    const beforeUsage = history.appendContextEdit(billed, null);
    history.appendUsage("cache_warm", fixtureModel.provider, fixtureModel.id, {
      input: 100,
      output: 3,
      cacheRead: 200,
      cacheWrite: 300,
      totalTokens: 603,
      cost: { input: 0.02, output: 0.04, cacheRead: 0.06, cacheWrite: 0.08, total: 0.2 },
    });
    const malformed = history.appendUsage(
      "broken_meter",
      fixtureModel.provider,
      fixtureModel.id,
      assistantMessage("").usage,
    );
    // Session files are parsed without validating usage payloads.
    const sessionFile = history.getSessionFile()!;
    const rawHistory = await readFile(sessionFile, "utf8");
    await writeFile(
      sessionFile,
      rawHistory
        .split("\n")
        .map((line) => {
          const entry = line ? JSON.parse(line) : undefined;
          return entry?.id === malformed.id ? JSON.stringify({ ...entry, usage: null }) : line;
        })
        .join("\n"),
    );
    ui = await openInsights(directory, history, extension, failures, (context) =>
      isSynthesis(context) ? assistantMessage(report) : facet("Audit espresso billing"),
    );
    const before = await readFile(history.getSessionFile()!);
    await ui.run("scope=project");
    const aggregate = synthesisPayload(ui.requests.at(-1)!);
    assert.deepEqual(aggregate.totals, { inputTokens: 660, outputTokens: 5, cost: 0.3 });
    assert.deepEqual(aggregate.topTools, []);
    const prompt = requestText(ui.requests[0]);
    assert.doesNotMatch(prompt, /BILLED_BUT_OMITTED/);
    assert.match(
      prompt,
      /meaningful_user_messages: 2\nassistant_messages: 3\ntool_result_messages: 0\n/,
    );
    assert.match(prompt, /tool_counts: \[\]/);

    // Reproduce the previous metadata schema without invalidating the unchanged facet evidence.
    const cacheDirectory = path.join(getAgentDir(), "insights", "session-meta");
    const caches = await readdir(cacheDirectory);
    assert.equal(caches.length, 1);
    const cachePath = path.join(cacheDirectory, caches[0]);
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    await writeFile(
      cachePath,
      JSON.stringify({ ...cached, schemaVersion: 1, totalInputTokens: 0 }),
    );
    await ui.session.reload();
    await ui.run("scope=project");
    assert.deepEqual(synthesisPayload(ui.requests.at(-1)!), aggregate);
    assert.equal(ui.requests.filter((context) => !isSynthesis(context)).length, 1);
    assert.deepEqual(await readFile(history.getSessionFile()!), before);

    history.appendUsage("espresso_meter", fixtureModel.provider, fixtureModel.id, {
      input: 1_000,
      output: 4,
      cacheRead: 2_000,
      cacheWrite: 3_000,
      totalTokens: 6_004,
      cost: { input: 0.04, output: 0.08, cacheRead: 0.12, cacheWrite: 0.16, total: 0.4 },
    });
    const afterUsage = await readFile(history.getSessionFile()!);
    await ui.run("scope=project");
    assert.deepEqual(synthesisPayload(ui.requests.at(-1)!).totals, {
      inputTokens: 6_660,
      outputTokens: 9,
      cost: 0.7,
    });
    const updatedPrompt = requestText(
      ui.requests.filter((context) => !isSynthesis(context)).at(-1)!,
    );
    assert.match(
      updatedPrompt,
      /meaningful_user_messages: 2\nassistant_messages: 3\ntool_result_messages: 0\n/,
    );

    await ui.session.navigateTree(beforeUsage, { summarize: false });
    await ui.run("scope=current");
    assert.deepEqual(synthesisPayload(ui.requests.at(-1)!).totals, {
      inputTokens: 60,
      outputTokens: 2,
      cost: 0.1,
    });
    assert.deepEqual(await readFile(history.getSessionFile()!), afterUsage);
  });

  test("current scope follows tree navigation even when the previous branch has a warm cache", async () => {
    const history = conversation(cwd, sessions, "BRANCH_A: repair the café");
    const branchA = history.getLeafId()!;
    const ancestor = history
      .getBranch()
      .find((entry) => entry.type === "message" && entry.message.role === "assistant")!;
    history.branch(ancestor.id);
    mock.timers.tick(61_000);
    history.appendMessage({
      role: "user",
      content: "BRANCH_B: build a submarine",
      timestamp: Date.now(),
    });
    const branchB = history.appendMessage(assistantMessage("Submarine ready."));
    ui = await openInsights(directory, history, extension, failures, (context) => {
      if (isSynthesis(context)) return assistantMessage(report);
      return facet(requestText(context).includes("BRANCH_B") ? "Submarine built" : "Café repaired");
    });
    const before = await readFile(history.getSessionFile()!);
    await ui.run("scope=current");
    assert.equal(
      synthesisPayload(ui.requests.at(-1)!).representativeSessions[0].goal,
      "Submarine built",
    );

    await ui.session.navigateTree(branchA, { summarize: false });
    assert.equal(history.getLeafId(), branchA);
    assert.deepEqual(
      await readFile(history.getSessionFile()!),
      before,
      "navigation changes only the active view",
    );
    await ui.run("scope=current");

    assert.equal(
      synthesisPayload(ui.requests.at(-1)!).representativeSessions[0].goal,
      "Café repaired",
      "cached insights must describe the selected branch, not the previously analyzed one",
    );
    const currentFacets = ui.requests.filter((context) => !isSynthesis(context)).map(requestText);
    assert.equal(currentFacets.length, 2);
    assert.match(currentFacets[0], /BRANCH_B/);
    assert.doesNotMatch(currentFacets[0], /BRANCH_A/);
    assert.match(currentFacets[1], /BRANCH_A/);
    assert.doesNotMatch(currentFacets[1], /BRANCH_B/);
    assert.match(currentFacets[0], /duration_minutes: 2\n/);
    assert.match(currentFacets[1], /duration_minutes: 1\n/);

    await ui.session.reload();
    assert.equal(history.getLeafId(), branchA, "reload preserves the actual selected view");
    await ui.run("scope=current");
    assert.equal(ui.requests.filter((context) => !isSynthesis(context)).length, 2);
    assert.equal(
      synthesisPayload(ui.requests.at(-1)!).representativeSessions[0].goal,
      "Café repaired",
    );

    await ui.run("scope=project");
    assert.equal(
      synthesisPayload(ui.requests.at(-1)!).representativeSessions[0].goal,
      "Submarine built",
    );
    assert.equal(history.getLeafId(), branchA, "file-based analysis must not move the live leaf");

    await ui.session.navigateTree(branchB, { summarize: false });
    const callsBeforeReturn = ui.requests.length;
    await ui.run("scope=current");
    assert.equal(ui.requests.length, callsBeforeReturn + 1, "returning to B reuses its facet");
    assert.equal(
      synthesisPayload(ui.requests.at(-1)!).representativeSessions[0].goal,
      "Submarine built",
    );
    assert.equal(history.getLeafId(), branchB);
    assert.deepEqual(await readFile(history.getSessionFile()!), before);
  });

  for (const extended of [false, true]) {
    test(`retains final user feedback within a reduced transcript (${extended ? "long conversation and summaries" : "huge opening brief"})`, async () => {
      const ending = "FINAL_OUTCOME: This failed; the espresso queue still loses orders.";
      const history = conversation(
        cwd,
        sessions,
        extended ? "MIDPOINT: Try the rollback drill." : ending,
        `OPENING_GOAL: Fix the café queue.\n${"Long incident log. ".repeat(2_000)}`,
      );
      if (extended) {
        history.branchWithSummary(
          history.getLeafId()!,
          `SUMMARY_START: Rollback assumptions.\n${"Summary evidence. ".repeat(2_000)}\nSUMMARY_END: Verify the queue.`,
        );
        for (let index = 0; index < 40; index++) {
          history.appendMessage(
            assistantMessage(`DRILL_${index}: ${"Rehearsal notes. ".repeat(100)}`),
          );
        }
        history.appendMessage({
          role: "user",
          content: `FINAL_REVIEW: Here are the results.\n${"Still losing orders. ".repeat(2_000)}\n${ending}`,
          timestamp: Date.now(),
        });
        history.appendMessage(assistantMessage("ACKNOWLEDGED: More repair work is needed."));
      }
      ui = await openInsights(directory, history, extension, failures, (context) =>
        isSynthesis(context) ? assistantMessage(report) : facet("Investigate lost orders"),
      );
      const before = await readFile(history.getSessionFile()!);
      await ui.run("scope=current");
      assert.equal(ui.requests.length, 2, "one classification and one synthesis");
      const prompt = requestText(ui.requests[0]);
      const transcript = prompt.match(/<session>\n([\s\S]*)\n<\/session>/)?.[1];
      assert.ok(transcript);
      assert.ok(transcript.length <= 30_000, "analysis stays within its transcript budget");
      assert.ok(prompt.length < 32_000, "the opening brief must not leak through metadata either");
      assert.match(transcript, /\[User\]\nOPENING_GOAL/);
      assert.ok(
        transcript.includes(ending),
        "outcome classification needs the final correction, not just the opening brief",
      );
      assert.match(transcript, /omitted/);
      assert.ok(transcript.indexOf("OPENING_GOAL") < transcript.indexOf(ending));
      if (extended) {
        assert.match(transcript, /\[BranchSummary\]\nSUMMARY_START/);
        assert.match(transcript, /SUMMARY_END/);
        assert.match(transcript, /\[User\]\nFINAL_REVIEW/);
        assert.match(transcript, /\[Assistant\]\nACKNOWLEDGED/);
        const chronology = [
          "OPENING_GOAL",
          "SUMMARY_START",
          "SUMMARY_END",
          "FINAL_REVIEW",
          ending,
          "ACKNOWLEDGED",
        ];
        const positions = chronology.map((text) => transcript.indexOf(text));
        assert.deepEqual(
          positions,
          [...positions].sort((a, b) => a - b),
        );
        assert.match(transcript, /\d+ blocks omitted/);
      } else {
        assert.match(transcript, /\[Assistant\]\nLet's investigate\./);
        assert.ok(transcript.includes(`[User]\n${ending}`));
        assert.match(transcript, /\[Assistant\]\nInvestigation recorded\./);
      }
      assert.deepEqual(await readFile(history.getSessionFile()!), before);
    });
  }

  test("bounds report rendering below its usable minimum and restores navigation after resizing", async () => {
    const history = conversation(cwd, sessions, "Review café habits");
    const longReport = [
      "# FIRST_RECOMMENDATION",
      `\n\`\`\`text\n${"Café界🐙".repeat(50)}\n\`\`\``,
      `\n| Drill | Evidence |\n| --- | --- |\n| rollback | ${"界🐙".repeat(50)} |`,
      ...Array.from({ length: 60 }, (_, i) => `\n- Café drill ${i + 1}: rehearse rollback 🐙`),
      "\n## LAST_RECOMMENDATION",
    ].join("\n");
    const views: { width: number; lines: readonly string[] }[] = [];
    ui = await openInsights(
      directory,
      history,
      extension,
      failures,
      (context) => (isSynthesis(context) ? assistantMessage(longReport) : facet("Review habits")),
      (component, terminal) => {
        if (component instanceof BorderedLoader) return;
        views.push({ width: 80, lines: component.render(80) });
        press(component, "\x1b[1;5F"); // Ctrl+End
        views.push({ width: 80, lines: component.render(80) });
        for (const width of [0, 1, 2, 35, 40, 41]) {
          const lines = component.render(width);
          views.push({ width, lines });
          if (width >= 35) assert.match(plain(lines), /Resize to 44\+ columns/);
          press(component, "\x1b[1;5H"); // Hint mode ignores Ctrl+Home and preserves the reading position.
          component.invalidate();
        }
        const restored = component.render(80);
        views.push({ width: 80, lines: restored });
        assert.match(plain(restored), /LAST_RECOMMENDATION/);

        // A component can receive less than the terminal's full width.
        terminal.columns = 160;
        for (const width of [42, 60, 120]) {
          views.push({ width, lines: component.render(width) });
          press(component, "\x1b[1;5H");
          const first = component.render(width);
          views.push({ width, lines: first });
          assert.match(plain(first), /FIRST_RECOMMENDATION/);
          press(component, "\x1b[1;5F");
          const last = component.render(width);
          views.push({ width, lines: last });
          assert.match(plain(last), /LAST_RECOMMENDATION/);
        }
        for (const rows of [24, 12, 9, 8, 3, 2, 30]) {
          terminal.rows = rows;
          const frame = component.render(80);
          views.push({ width: 80, lines: frame });
          assert.ok(frame.length <= Math.max(0, rows - 2), `bounded at ${rows} rows`);
          if (rows >= 9) {
            press(component, "\x1b[1;5F");
            assert.match(plain(component.render(80)), /LAST_RECOMMENDATION/);
          } else if (rows > 2) {
            assert.match(plain(frame), /Esc close.*Resize/);
          }
        }
        terminal.columns = 35;
        views.push({ width: 35, lines: component.render(35) });
        // The dialog adapter closes with Enter while this resize hint is showing.
      },
    );
    await ui.run("scope=current");
    assert.equal(ui.requests.length, 2, "reading and scrolling never trigger more model work");
    assert.match(plain(views[0].lines), /FIRST_RECOMMENDATION/);
    assert.match(plain(views[1].lines), /LAST_RECOMMENDATION/);
    assert.equal(await readFile(await savedReport(directory), "utf8"), `${longReport}\n`);
    for (const view of views) {
      for (const line of view.lines) {
        assert.ok(
          visibleWidth(line) <= view.width,
          `render(${view.width}) returned ${visibleWidth(line)} columns: ${stripVTControlCharacters(line)}`,
        );
      }
    }
  });

  for (const scope of ["project", "all"] as const) {
    test(`cancels native ${scope} discovery without generating a partial report`, async () => {
      const history = conversation(
        cwd,
        scope === "all" ? path.join(getAgentDir(), "sessions", "espresso") : sessions,
        "Review café habits",
      );
      let loader: BorderedLoader | undefined;
      let listing: Promise<unknown> | undefined;
      let discoverySignal: AbortSignal | undefined;
      const cancelDiscovery = () => {
        if (loader && listing) press(loader, "\x1b");
      };
      ui = await openInsights(
        directory,
        history,
        extension,
        failures,
        () => {
          throw new Error("Cancelled discovery must not request model work");
        },
        (component) => {
          assert.ok(
            component instanceof BorderedLoader,
            "cancelled discovery never mounts a report",
          );
          loader = component;
          cancelDiscovery();
        },
      );
      // Observe the public boundary, retaining native filesystem discovery and cancellation.
      const list = SessionManager.list.bind(SessionManager);
      const listAll = SessionManager.listAll.bind(SessionManager);
      if (scope === "project") {
        mock.method(SessionManager, "list", (...args: Parameters<typeof SessionManager.list>) => {
          discoverySignal = args[3];
          listing = list(...args);
          cancelDiscovery();
          return listing;
        });
      } else {
        mock.method(
          SessionManager,
          "listAll",
          (progress: Parameters<typeof SessionManager.list>[2], signal?: AbortSignal) => {
            discoverySignal = signal;
            listing = listAll(progress, signal);
            cancelDiscovery();
            return listing;
          },
        );
      }
      const before = await readFile(history.getSessionFile()!);
      await ui.session.prompt(`/insights scope=${scope}`, { source: "interactive" });
      await ui.session.waitForIdle();
      assert.ok(listing, "cancellation occurs after native discovery starts");
      assert.ok(loader);
      assert.equal(discoverySignal, loader.signal);
      await assert.rejects(listing, { name: "AbortError" });
      assert.deepEqual(ui.requests, []);
      assert.equal(ui.notifications.length, 1);
      assert.equal(ui.notifications[0].type, "info");
      assert.match(ui.notifications[0].message, /cancel/i);
      assert.equal(
        (await readdir(directory)).some((file) => file.startsWith("tau-insights-")),
        false,
      );
      assert.deepEqual(await readFile(history.getSessionFile()!), before);
    });
  }

  test("Escape cancels request-time authentication without sending session data", async () => {
    const history = conversation(cwd, sessions, "Review café habits");
    let loader!: BorderedLoader;
    ui = await openInsights(
      directory,
      history,
      extension,
      failures,
      () => assert.fail("Cancelled authentication must not request model work"),
      (component) => {
        assert.ok(component instanceof BorderedLoader);
        loader = component;
      },
    );
    const auth = ui.session.modelRuntime.getProvider(fixtureModel.provider)!.auth.apiKey!;
    let authSignal: AbortSignal | undefined;
    const resolution = mock.method(
      auth,
      "resolve",
      async ({ signal }: Parameters<typeof auth.resolve>[0]) => {
        authSignal = signal;
        press(loader, "\x1b");
        signal.throwIfAborted();
        return undefined;
      },
    );
    await ui.session.prompt("/insights scope=current", { source: "interactive" });
    await ui.session.waitForIdle();
    assert.equal(resolution.mock.callCount(), 1);
    assert.equal(authSignal?.aborted, true);
    assert.deepEqual(ui.requests, []);
    assert.equal(ui.notifications.length, 1);
    assert.equal(ui.notifications[0].type, "info");
    assert.match(ui.notifications[0].message, /cancel/i);
    assert.ok(!(await readdir(directory)).some((file) => file.startsWith("tau-insights-")));
  });

  test("headless mode declines without mounting terminal UI or generating a report", async () => {
    const history = conversation(cwd, sessions, "Review café habits");
    ui = await openInsights(directory, history, extension, failures, () => {
      throw new Error("Headless insights must not request model work");
    });
    const notifications: string[] = [];
    await ui.session.bindExtensions({
      mode: "print",
      uiContext: uiBoundary({ notify: (message) => notifications.push(message) }, failures),
      onError: (error) => failures.push(error),
    });
    const before = await readFile(history.getSessionFile()!);
    await ui.session.prompt("/insights scope=current");
    await ui.session.waitForIdle();
    assert.equal(ui.requests.length, 0);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /requires TUI mode/);
    assert.equal(
      (await readdir(directory)).some((file) => file.startsWith("tau-insights-")),
      false,
    );
    assert.deepEqual(await readFile(history.getSessionFile()!), before);
  });
});

/** Seed durable native history under a controlled clock; no tools or model calls execute here. */
function conversation(
  cwd: string,
  sessionDir: string,
  followUp: string,
  opening = "Help keep the café online.",
) {
  const history = SessionManager.create(cwd, sessionDir);
  history.appendModelChange(fixtureModel.provider, fixtureModel.id);
  history.appendThinkingLevelChange("off");
  history.appendMessage({ role: "user", content: opening, timestamp: Date.now() });
  history.appendMessage(assistantMessage("Let's investigate."));
  mock.timers.tick(61_000);
  history.appendMessage({ role: "user", content: followUp, timestamp: Date.now() });
  history.appendMessage(assistantMessage("Investigation recorded."));
  return history;
}

/** Dispatch the command through real Pi resources and model runtime; only provider generation is scripted. */
async function openInsights(
  directory: string,
  history: SessionManager,
  extension: ExtensionFactory,
  failures: unknown[],
  reply: (context: TranscriptContext) => AssistantMessage,
  inspectComponent: (component: Component, terminal: Viewport) => void = () => {},
) {
  const requests: TranscriptContext[] = [];
  const provider = scriptedProvider(fixtureModel, ({ model, context }) => {
    try {
      assert.equal(model.id, fixtureModel.id);
      assert.deepEqual(getCurrentTools(context.messages), []);
      assert.equal(context.messages[0].role, "system");
      assert.equal(context.messages.filter((message) => message.role === "user").length, 1);
      assert.match(getCurrentSystemPrompt(context.messages), /coding session|insights report/);
      requests.push(structuredClone(context));
      return reply(context);
    } catch (error) {
      failures.push(error);
      throw error;
    }
  });
  const resources = await createPiResources(history.getCwd(), getAgentDir(), [extension, provider]);
  const { session } = await createAgentSession({
    ...resources,
    sessionManager: history,
    model: fixtureModel,
    tools: [],
  });
  const dispose = async () => {
    try {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await resources.settingsManager.flush();
    } finally {
      session.dispose();
    }
  };
  try {
    initTheme("dark", false);
    const dialogs = reportDialogs(
      session.extensionRunner.getUIContext().theme,
      failures,
      inspectComponent,
    );
    await session.bindExtensions({
      uiContext: dialogs.context,
      mode: "tui",
      onError: (error) => failures.push(error),
    });
    return {
      session,
      requests,
      notifications: dialogs.notifications,
      async run(args = "") {
        mock.timers.tick(1_000); // Distinct deterministic report filenames, including after reload.
        await session.prompt(`/insights ${args}`.trimEnd(), { source: "interactive" });
        await session.waitForIdle();
        assert.deepEqual(failures, []);
        assert.ok(
          (await readdir(directory)).some((file) => file.startsWith("tau-insights-")),
          "a completed analysis saves a report",
        );
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Mount real loaders/report components without physical terminal output; this is not CLI/PTY E2E. */
function reportDialogs(
  theme: ExtensionUIContext["theme"],
  failures: unknown[],
  inspectComponent: (component: Component, terminal: Viewport) => void,
) {
  const terminal = new Proxy(
    { columns: 80, rows: 24, showCursor() {}, stop() {} },
    {
      get(target, key) {
        if (key in target) return Reflect.get(target, key);
        const error = new Error(`Unexpected terminal operation: ${String(key)}`);
        failures.push(error);
        throw error;
      },
    },
  );
  const tui = new TuiMainScreen(terminal as Terminal);
  tui.stop(); // Explicit component renders only; no scheduled physical-terminal rendering.
  const keybindings = new Proxy(getKeybindings(), {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      const error = new Error(`Unexpected app keybinding operation: ${String(key)}`);
      failures.push(error);
      throw error;
    },
  }) as KeybindingsManager;
  const notifications: { message: string; type: string | undefined }[] = [];
  const context = uiBoundary(
    {
      theme,
      notify: (message, type) => {
        notifications.push({ message, type });
      },
      async custom<T>(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
        let done!: (value: unknown) => void;
        const result = new Promise<unknown>((resolve) => {
          done = resolve;
        });
        const component = await factory(tui, theme, keybindings, done);
        let deadline: NodeJS.Timeout | undefined;
        try {
          tui.setFocus(component);
          try {
            inspectComponent(component, terminal);
          } finally {
            if (!(component instanceof BorderedLoader)) press(component, "\r");
          }
          return await Promise.race([
            result as Promise<T>,
            new Promise<never>((_resolve, reject) => {
              deadline = setTimeout(() => {
                press(component, "\x1b");
                reject(new Error("Insights dialog did not finish"));
              }, 10_000);
            }),
          ]);
        } finally {
          clearTimeout(deadline);
          tui.setFocus(null);
          component.dispose?.();
        }
      },
    },
    failures,
  );
  return { context, notifications };
}

function facet(goal: string) {
  return assistantMessage(
    "```json\n" +
      JSON.stringify({
        underlyingGoal: goal,
        goalCategories: ["fix_bug", "fix_bug", "espresso_magic"],
        outcome: "achieved",
        frictionCategories: [],
        frictionDetail: "",
        briefSummary: goal,
        explicitInstructionsToRemember: [instruction, `${instruction}!`, instruction],
        repeatedWorkflowHints: [`Practice ${goal}`, `Practice ${goal}`],
      }) +
      "\n```",
  );
}

function isSynthesis(context: TranscriptContext) {
  return getCurrentSystemPrompt(context.messages).includes("/insights report");
}

function requestText(context: TranscriptContext) {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n"),
    )
    .join("\n");
}

/** Read the actual structured aggregate sent to the provider, not production's private result type. */
function synthesisPayload(context: TranscriptContext) {
  const text = requestText(context);
  return JSON.parse(text.slice(text.indexOf("{")));
}

async function savedReport(directory: string) {
  const files = (await readdir(directory))
    .filter((file) => /^tau-insights-.*\.md$/.test(file))
    .sort();
  assert.ok(files.length > 0);
  return path.join(directory, files.at(-1)!);
}

function press(component: Component, input: string) {
  assert.ok(component.handleInput);
  component.handleInput(input);
}

function plain(lines: readonly string[]) {
  return lines.map(stripVTControlCharacters).join("\n");
}
