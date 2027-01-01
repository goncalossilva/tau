import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { lock } from "proper-lockfile";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import {
  BorderedLoader,
  createAgentSession,
  ExtensionSelectorComponent,
  getAgentDir,
  initTheme,
  VERSION,
  type ExtensionFactory,
  type ExtensionUIContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";
import openaiDaybreak from "../extensions/openai-daybreak.js";
import fast from "../extensions/fast.js";
import openaiVerbosity from "../extensions/openai-verbosity.js";
import { createPiResources, fixtureModel, isolatePiHome, uiBoundary } from "./helpers/pi.js";
import { deadline } from "./helpers/async.js";
import { preferenceChild } from "./helpers/preferences.js";

const reply = "The café's daybreak crew reports for duty 🐙.";
const codexCatalog = `https://chatgpt.com/backend-api/codex/models?client_version=${VERSION}`;

const openaiModel: Model<"openai-responses"> = {
  ...fixtureModel,
  provider: "openai",
  api: "openai-responses",
  id: "gpt-6.2-sol",
  baseUrl: "https://api.openai.com/v1",
};
const codexModel: Model<"openai-codex-responses"> = {
  ...fixtureModel,
  provider: "openai-codex",
  api: "openai-codex-responses",
  id: "gpt-6.2-sol",
  baseUrl: "https://chatgpt.com/backend-api",
};
const proxyModel: Model<"openai-responses"> = {
  ...openaiModel,
  provider: "daybreak-proxy",
  baseUrl: "https://proxy.invalid/v1",
};

describe("openai-daybreak", { concurrency: false }, () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>> | undefined;
  let configPath: string;
  let sessions: Awaited<ReturnType<typeof openDaybreak>>[];
  let failures: unknown[];
  let transport: ReturnType<typeof providerTransport>;
  let children: ReturnType<typeof preferenceChild>[];

  beforeEach(async () => {
    sessions = [];
    children = [];
    failures = [];
    home = await isolatePiHome();
    configPath = path.join(getAgentDir(), "openai-daybreak.json");
    await mkdir(getAgentDir(), { recursive: true });
    transport = providerTransport(failures);
    mock.method(globalThis, "fetch", transport.fetch);
    function rejectExternalWork() {
      const error = new Error("Unexpected subprocess or WebSocket in daybreak workflow");
      failures.push(error);
      throw error;
    }
    mock.method(globalThis, "WebSocket", rejectExternalWork);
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
      const shutdowns = await Promise.allSettled([
        ...children.map((child) => child.stop()),
        ...sessions.map((session) => session.dispose()),
      ]);
      assert.deepEqual(
        shutdowns.filter((result) => result.status === "rejected"),
        [],
      );
      assert.deepEqual(failures, [], "unexpected work and extension errors must surface");
      assert.equal(transport.catalogReplies.length, 0, "expected catalog lookups must run");
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      await home?.dispose();
      home = undefined;
    }
  });

  test("persists the selected model's program, restores it on reload, and leaves unsupported models alone", async () => {
    const app = await openDaybreak({
      model: openaiModel,
      failures,
      extraModels: [proxyModel],
    });
    sessions.push(app);
    assert.equal(app.status(), undefined);
    assertPayload(await transport.prompt(app, openaiModel), undefined);
    const history = structuredClone(app.session.messages);

    const beforeCommands = transport.requests.length;
    transport.expectCatalog();
    await app.session.prompt("/daybreak  BlUe  ");
    assert.equal(app.status(), "daybreak (blue)");
    assert.equal(app.notices.at(-1)?.type, "info");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "blue" },
    });
    assert.deepEqual(app.session.messages, history, "commands do not enter model context");
    assert.equal(
      transport.requests.length,
      beforeCommands,
      "setting daybreak must not call a model",
    );
    assertPayload(await transport.prompt(app, openaiModel), "daybreak_blue");

    await app.session.reload();
    assert.equal(app.status(), "daybreak (blue)", "reload restores the persisted choice");
    assertPayload(await transport.prompt(app, openaiModel), "daybreak_blue");

    const saved = await readFile(configPath);
    await app.session.prompt("/daybreak red tide");
    assert.equal(app.notices.at(-1)?.type, "error");
    assert.equal(app.status(), "daybreak (blue)");
    assert.deepEqual(await readFile(configPath), saved);

    transport.expectCatalog();
    await app.session.prompt("/daybreak red");
    assert.equal(app.status(), "daybreak (red)");
    assertPayload(await transport.prompt(app, openaiModel), "daybreak_red");

    await app.session.setModel(proxyModel);
    assert.equal(app.status(), undefined, "model switches must clear stale status");
    await app.session.prompt("/daybreak standard");
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "red" },
    });
    assertPayload(await transport.prompt(app, proxyModel), undefined);

    await app.session.setModel(openaiModel);
    assert.equal(app.status(), "daybreak (red)");
    await app.session.prompt("/daybreak auto");
    assert.equal(app.status(), undefined);
    assert.equal(app.notices.at(-1)?.type, "info");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "auto" },
    });
    assertPayload(await transport.prompt(app, openaiModel), undefined);
    await app.session.reload();
    assert.equal(app.status(), undefined);
    assertPayload(await transport.prompt(app, openaiModel), undefined);
  });

  test("Codex requests carry the selection over SSE with fixture OAuth credentials", async () => {
    const app = await openDaybreak({ model: codexModel, failures });
    sessions.push(app);
    assert.equal(app.status(), undefined);

    transport.expectCatalog();
    await app.session.prompt("/daybreak red");
    const [request] = transport.catalogs;
    assert.equal(request.url, codexCatalog);
    assert.equal(request.headers.get("chatgpt-account-id"), "octopus-fixture-account");
    assert.match(request.headers.get("authorization") ?? "", /^Bearer fixture\./);
    assert.equal(app.status(), "daybreak (red)");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai-codex/gpt-6.2-sol": "red" },
    });
    assertPayload(await transport.prompt(app, codexModel), "daybreak_red");

    await app.session.prompt("/daybreak standard");
    assertPayload(await transport.prompt(app, codexModel), "standard");

    await app.session.reload();
    assert.equal(app.status(), "daybreak (standard)");
    assertPayload(await transport.prompt(app, codexModel), "standard");

    await app.session.prompt("/daybreak auto");
    assert.equal(app.status(), undefined);
    assertPayload(await transport.prompt(app, codexModel), undefined);
  });

  test("a provider rejection never downgrades the saved selection", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    transport.expectCatalog();
    await app.session.prompt("/daybreak blue");
    const rejection = "Daybreak isn't available for this model";
    assertPayload(await transport.prompt(app, openaiModel, rejection), "daybreak_blue");
    assert.equal(transport.requests.length, 1, "no retry with a different program");
    assert.equal(app.status(), "daybreak (blue)", "no fallback to another program or model");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "blue" },
    });

    assertPayload(await transport.prompt(app, openaiModel), "daybreak_blue");
  });

  test("fast and verbosity selections survive daybreak rewrites", async () => {
    const app = await openDaybreak({
      model: openaiModel,
      failures,
      extensions: [fast, openaiDaybreak, openaiVerbosity],
    });
    sessions.push(app);
    await app.session.prompt("/fast on");
    await app.session.prompt("/verbosity low");
    transport.expectCatalog();
    await app.session.prompt("/daybreak blue");
    const payload = await transport.prompt(app, openaiModel);
    assert.equal(payload.service_tier, "priority", "fast keeps its top-level selection");
    assert.deepEqual(payload.text, { verbosity: "low" }, "verbosity keeps its text selection");
    assert.deepEqual(payload.access_programs, { cyber: "daybreak_blue" });
  });

  test("resolves provider-specific preferences before shared defaults and reloads file edits", async () => {
    const models = {
      "gpt-6.2-sol": "standard",
      "openai/gpt-6.2-sol": "blue",
    };
    await writeFile(configPath, JSON.stringify({ models }));
    const app = await openDaybreak({
      model: openaiModel,
      failures,
      extraModels: [codexModel],
    });
    sessions.push(app);

    assert.equal(app.status(), "daybreak (blue)");
    await app.session.setModel(codexModel);
    assert.equal(
      app.status(),
      "daybreak (standard)",
      "a shared default applies to the Codex route",
    );
    assertPayload(await transport.prompt(app, codexModel), "standard");
    assert.deepEqual(await readConfig(configPath), { models }, "selection never rewrites defaults");

    transport.expectCatalog();
    await app.session.prompt("/daybreak red");
    assert.equal(app.status(), "daybreak (red)");
    assert.deepEqual(await readConfig(configPath), {
      models: { ...models, "openai-codex/gpt-6.2-sol": "red" },
    });

    await writeFile(
      configPath,
      JSON.stringify({ models: { ...models, "openai-codex/gpt-6.2-sol": "auto" } }),
    );
    await app.session.reload();
    assert.equal(app.status(), undefined, "an explicit auto overrides the shared default");
    assertPayload(await transport.prompt(app, codexModel), undefined);
    await app.session.setModel(openaiModel);
    assert.equal(app.status(), "daybreak (blue)");

    await app.session.prompt("/daybreak auto");
    assert.equal(app.status(), undefined);
    await app.session.reload();
    assert.equal(app.status(), undefined, "auto stays provider-local after reload");
    assert.deepEqual(await readConfig(configPath), {
      models: { ...models, "openai-codex/gpt-6.2-sol": "auto", "openai/gpt-6.2-sol": "auto" },
    });
  });

  test("payload rewrites preserve unrelated fields and never touch mismatched requests", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    transport.expectCatalog();
    await app.session.prompt("/daybreak blue");

    const existing = { other: "keep", cyber: "standard" };
    const payload = { model: openaiModel.id, tools: [], access_programs: existing };
    const rewritten = await emitBeforeProviderRequest(app, payload);
    assert.notEqual(rewritten, payload, "handlers return a fresh payload object");
    assert.equal(payload.access_programs.cyber, "standard", "prior handler objects survive");
    assert.deepEqual(rewritten.access_programs, { other: "keep", cyber: "daybreak_blue" });

    const mismatched = { model: "gpt-5.4", access_programs: existing };
    assert.equal(await emitBeforeProviderRequest(app, mismatched), mismatched);
    const wrapped = { model: openaiModel.id, access_programs: "not-an-object" };
    assert.equal(await emitBeforeProviderRequest(app, wrapped), wrapped);
    const otherKeys = { model: openaiModel.id, access_programs: { coding: "keep" } };
    const withOther = await emitBeforeProviderRequest(app, otherKeys);
    assert.deepEqual(withOther.access_programs, { coding: "keep", cyber: "daybreak_blue" });

    await app.session.prompt("/daybreak auto");
    const untouched = { model: openaiModel.id, access_programs: { cyber: "daybreak_blue" } };
    assert.equal(
      await emitBeforeProviderRequest(app, untouched),
      untouched,
      "auto leaves values alone",
    );
  });

  for (const [route, model] of [
    ["custom provider", { ...openaiModel, provider: proxyModel.provider }],
    ["custom endpoint", { ...openaiModel, baseUrl: proxyModel.baseUrl }],
    ["Chat Completions", { ...openaiModel, api: "openai-completions" }],
  ] as const) {
    test(`${route}: skips shared preferences and warns without opening the picker`, async () => {
      const saved = JSON.stringify({ models: { [model.id]: "blue" } });
      await writeFile(configPath, saved);
      const app = await openDaybreak({ model, failures });
      sessions.push(app);
      assert.equal(app.status(), undefined);
      const payload = { model: model.id, access_programs: { cyber: "standard" } };
      assert.equal(await emitBeforeProviderRequest(app, payload), payload);
      await app.session.prompt("/daybreak");
      assert.equal(app.notices.at(-1)?.type, "warning");
      assert.equal(await readFile(configPath, "utf8"), saved);
    });
  }

  test("auto can reset an existing preference after the provider moves to a custom endpoint", async () => {
    await writeFile(configPath, JSON.stringify({ models: { "openai/gpt-6.2-sol": "blue" } }));
    const app = await openDaybreak({
      model: { ...openaiModel, baseUrl: proxyModel.baseUrl },
      failures,
    });
    sessions.push(app);
    await app.session.prompt("/daybreak auto");
    assert.deepEqual(await readConfig(configPath), { models: { "openai/gpt-6.2-sol": "auto" } });
    assert.equal(app.notices.at(-1)?.type, "info");
  });

  test("the picker and direct commands share the project's advertised choices until reload", async () => {
    const dialogs: { title: string; choices: string[] }[] = [];
    const app = await openDaybreak({
      model: {
        ...openaiModel,
        headers: { "OpenAI-Project": "reef", "OpenAI-Organization": "ocean", "X-Private": "omit" },
      },
      failures,
      select: async (title, choices) => {
        assert.equal(app.loader(), undefined, "the loader closes before the picker opens");
        dialogs.push({ title, choices });
        return dialogs.length === 1 ? "Blue" : undefined;
      },
    });
    sessions.push(app);
    const complete = app.session.extensionRunner.getCommand("daybreak")?.getArgumentCompletions;
    assert.ok(complete);
    assert.deepEqual(
      (await complete(" B"))?.map(({ value }) => value),
      ["blue"],
    );
    assert.deepEqual(
      (await complete(" L"))?.map(({ value }) => value),
      ["list"],
    );
    assert.equal(await complete("red tide"), null);
    transport.expectCatalog(
      Response.json({
        models: [
          {
            slug: openaiModel.id,
            available_access_programs: {
              cyber: ["standard", "future_program", "daybreak_blue"],
              daybreak_availability: "enrollment_required",
            },
          },
        ],
      }),
    );
    await app.session.prompt("/daybreak");
    const [request] = transport.catalogs;
    assert.equal(request.url, codexCatalog);
    assert.equal(request.headers.get("authorization"), "Bearer sk-proj-fixture-not-a-real-key");
    assert.equal(request.headers.get("openai-project"), "reef");
    assert.equal(request.headers.get("openai-organization"), "ocean");
    assert.equal(request.headers.get("x-private"), null);
    assert.equal(request.headers.get("chatgpt-account-id"), null);
    assert.equal(app.status(), "daybreak (blue)");
    assert.deepEqual(dialogs.at(-1)?.choices, ["Blue", "Standard", "Auto"]);
    assert.match(dialogs.at(-1)?.title ?? "", /openai\/gpt-6\.2-sol/);
    assert.match(dialogs.at(-1)?.title ?? "", /current: auto/);
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "blue" },
    });

    const saved = await readFile(configPath);
    await app.session.prompt("/daybreak red");
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.match(app.notices.at(-1)?.message ?? "", /red.*not available/i);
    assert.equal(dialogs.length, 1);
    assert.equal(app.status(), "daybreak (blue)");
    assert.deepEqual(await readFile(configPath), saved);
    await app.session.prompt("/daybreak");
    assert.match(dialogs.at(-1)?.title ?? "", /current: blue/);
    assert.equal(app.status(), "daybreak (blue)", "cancellation changes nothing");
    assert.deepEqual(await readFile(configPath), saved);

    await app.session.reload();
    assert.equal(app.status(), "daybreak (blue)");
    transport.expectCatalog(
      Response.json({
        models: [
          {
            slug: openaiModel.id,
            available_access_programs: { cyber: [] },
          },
          { slug: openaiModel.id },
        ],
      }),
    );
    await app.session.prompt("/daybreak");
    assert.deepEqual(dialogs.at(-1)?.choices, ["Auto"]);
    await app.session.prompt("/daybreak standard");
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.deepEqual(await readFile(configPath), saved);
    await app.session.prompt("/daybreak auto");
    assert.equal(app.status(), undefined);
  });

  test("list puts selectable programs first and warns on blocked rows without closing", async () => {
    const saved = JSON.stringify({ models: { "openai-codex/gpt-6.2-sol": "standard" } });
    await writeFile(configPath, saved);
    const app = await openDaybreak({
      model: codexModel,
      extraModels: ["gpt-6-sol", "gpt-6-cyber", "cuttlefish"].map((id) => ({ ...codexModel, id })),
      failures,
    });
    sessions.push(app);
    const history = structuredClone(app.session.messages);
    transport.expectCatalog(
      Response.json({
        models: [
          { slug: "cuttlefish" },
          {
            slug: codexModel.id,
            available_access_programs: {
              cyber: ["standard"],
              daybreak_availability: "enrollment_required",
            },
          },
          {
            slug: "gpt-6-sol",
            available_access_programs: { cyber: ["standard", "daybreak_blue"] },
          },
          {
            slug: "gpt-6-cyber",
            available_access_programs: {
              cyber: ["daybreak_red"],
              daybreak_availability: "unavailable_for_model",
            },
          },
          {
            slug: "gpt-6-cyber",
            available_access_programs: { daybreak_availability: "enrollment_required" },
          },
          { slug: "squid", available_access_programs: { cyber: ["daybreak_blue"] } },
          {
            slug: "gpt-5.4",
            available_access_programs: { daybreak_availability: "unavailable_for_model" },
          },
          { slug: "octopus", available_access_programs: { cyber: [] } },
          { slug: "ink\nforged-row" },
        ],
      }),
    );
    const { selector, command } = await app.openList();
    const output = stripVTControlCharacters(selector.render(100).join("\n"));
    assert.match(output, /Daybreak · openai-codex · 2 of 7 available · 1 unknown/);
    assert.match(
      output,
      /gpt-6-sol +Blue\s+gpt-6-cyber +Red\s+gpt-6\.2-sol +Enrollment required · current/,
    );
    assert.match(output, /squid +Blue · Not available in Pi/);
    assert.match(output, /gpt-5\.4 +Unavailable/);
    assert.match(output, /octopus +Unavailable\s+cuttlefish +Unknown/);
    assert.doesNotMatch(output, /Standard|Auto|forged-row/);
    selector.handleInput("\x1b[B");
    selector.handleInput("\x1b[B");
    selector.handleInput("\r");
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.match(
      app.notices.at(-1)?.message ?? "",
      /gpt-6\.2-sol: Daybreak enrollment required for this model\./,
    );
    selector.handleInput("\x1b[B");
    selector.handleInput("\r");
    assert.match(app.notices.at(-1)?.message ?? "", /squid.*not available in Pi/i);
    selector.handleInput("\x1b");
    await deadline(command, "cancel model selection");
    assert.equal(app.session.model?.id, codexModel.id);
    assert.equal(app.status(), "daybreak (standard)");
    assert.equal(await readFile(configPath, "utf8"), saved);
    assert.deepEqual(app.session.messages, history);
    await app.session.prompt("/daybreak blue");
    assert.equal(
      app.notices.at(-1)?.type,
      "warning",
      "the direct command reuses the list's catalog",
    );
    assert.equal(transport.catalogs.length, 1);
  });

  test("list switches models only after confirming an advertised program, even with a conflicting status", async () => {
    const target = { ...codexModel, id: "gpt-6-cyber" };
    const dialogs: { title: string; choices: string[]; active?: string }[] = [];
    const app = await openDaybreak({
      model: codexModel,
      extraModels: [target],
      failures,
      select: async (title, choices) => {
        dialogs.push({ title, choices, active: app.session.model?.id });
        return dialogs.length === 1 ? undefined : "Red";
      },
    });
    sessions.push(app);
    transport.expectCatalog(
      Response.json({
        models: [
          { slug: codexModel.id, available_access_programs: { cyber: ["standard"] } },
          {
            slug: target.id,
            available_access_programs: {
              cyber: ["daybreak_red"],
              daybreak_availability: "unavailable_for_model",
            },
          },
        ],
      }),
    );
    const before = app.session.sessionManager.getEntries().length;
    const { selector, command } = await app.openList();
    selector.handleInput("\x1b[B");
    selector.handleInput("\r");
    assert.equal(app.notices.at(-1)?.type, "warning");
    selector.handleInput("\x1b[A");
    selector.handleInput("\r");
    await deadline(command, "cancel program selection");
    assert.equal(dialogs[0].active, codexModel.id);
    assert.match(dialogs[0].title, /openai-codex\/gpt-6-cyber/);
    assert.deepEqual(dialogs[0].choices, ["Red", "Auto"]);
    assert.equal(app.session.model?.id, codexModel.id);
    assert.equal(app.session.sessionManager.getEntries().length, before, "no switch and rollback");
    await assert.rejects(readFile(configPath), { code: "ENOENT" });

    const confirmed = await app.openList();
    confirmed.selector.handleInput("\r");
    await deadline(confirmed.command, "confirm program and switch model");
    assert.equal(dialogs[1].active, codexModel.id);
    assert.equal(app.session.model?.id, target.id);
    assert.equal(app.status(), "daybreak (red)");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai-codex/gpt-6-cyber": "red" },
    });
    assertPayload(await transport.prompt(app, target), "daybreak_red");

    const history = app.session.sessionManager.getEntries().length;
    const again = await app.openList();
    again.selector.handleInput("\r");
    await deadline(again.command, "confirm the current model");
    assert.match(dialogs[2].title, /current: red/);
    assert.equal(
      app.session.sessionManager.getEntries().length,
      history,
      "no redundant model change",
    );
    assert.equal(app.status(), "daybreak (red)");
    assert.equal(transport.catalogs.length, 1);
    assert.equal(app.loadersShown(), 1);
    await app.session.prompt("/daybreak standard");
    assert.equal(app.notices.at(-1)?.type, "warning");
    await app.session.prompt("/daybreak auto");
    await app.session.prompt("/daybreak red");
    assert.equal(app.status(), "daybreak (red)", "explicit Red takes precedence over the status");
  });

  test("list checks the selected model's own OpenAI project before switching", async () => {
    const model = { ...openaiModel, headers: { "OpenAI-Project": "reef" } };
    const target = { ...openaiModel, id: "gpt-6-sol", headers: { "OpenAI-Project": "lagoon" } };
    const app = await openDaybreak({ model, extraModels: [target], failures });
    sessions.push(app);
    for (const cyber of [["daybreak_blue"], ["standard"]]) {
      transport.expectCatalog(
        Response.json({
          models: [{ slug: target.id, available_access_programs: { cyber } }],
        }),
      );
    }
    const { selector, command } = await app.openList();
    selector.handleInput("\r");
    await deadline(command, "check the selected project");
    assert.deepEqual(
      transport.catalogs.map((request) => request.headers.get("openai-project")),
      ["reef", "lagoon"],
    );
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.equal(app.session.model?.id, model.id);
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
  });

  test("list distinguishes a failed lookup from an empty catalog and retries on demand", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    transport.expectCatalog(new Response(null, { status: 503 }));
    await app.session.prompt("/daybreak list");
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.match(app.notices.at(-1)?.message ?? "", /could not load/i);
    transport.expectCatalog();
    await app.session.prompt("/daybreak list");
    assert.match(app.notices.at(-1)?.message ?? "", /no models/i);
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
  });

  test("Codex reuses the whole catalog across model switches, but not across accounts", async () => {
    const other = { ...codexModel, id: "gpt-6-sol" };
    const app = await openDaybreak({ model: codexModel, extraModels: [other], failures });
    sessions.push(app);
    transport.expectCatalog(
      Response.json({
        models: [
          {
            slug: codexModel.id,
            available_access_programs: {
              daybreak_availability: "enrollment_required",
              cyber: ["standard"],
            },
          },
          { slug: other.id, available_access_programs: { cyber: ["standard", "daybreak_blue"] } },
        ],
      }),
    );
    await app.session.prompt("/daybreak blue");
    assert.equal(app.notices.at(-1)?.type, "warning");
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
    await app.session.setModel(other);
    await app.session.prompt("/daybreak blue");
    assert.equal(app.status(), "daybreak (blue)");
    await setCodexAccount(app.credentials, "cuttlefish-fixture-account");
    await app.session.modelRuntime.refresh({ allowNetwork: false });
    transport.expectCatalog(
      Response.json({
        models: [
          {
            slug: other.id,
            available_access_programs: { daybreak_availability: "unavailable_for_model" },
          },
        ],
      }),
    );
    await app.session.prompt("/daybreak blue");
    assert.equal(
      transport.catalogs.at(-1)?.headers.get("chatgpt-account-id"),
      "cuttlefish-fixture-account",
    );
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.equal(app.status(), "daybreak (blue)", "discovery never changes an existing preference");
    const { selector, command } = await app.openList();
    const output = stripVTControlCharacters(selector.render(100).join("\n"));
    assert.match(output, /0 of 1 available/);
    assert.match(output, /gpt-6-sol +Unavailable · current/);
    selector.handleInput("\r");
    assert.match(app.notices.at(-1)?.message ?? "", /Daybreak unavailable for this model\./);
    assert.doesNotMatch(output, /gpt-6\.2-sol|Blue/, "no rows from the other account");
    assert.equal(app.loadersShown(), 0, "a cached list opens without flashing a loader");
    await app.session.prompt("/daybreak auto");
    await deadline(command, "reset dismisses the model selector");
    assert.equal(app.status(), undefined);
  });

  test("Sign in with ChatGPT stays on the API host and missing metadata is not a denial", async () => {
    const dialogs: { title: string; choices: string[] }[] = [];
    const app = await openDaybreak({
      model: openaiModel,
      failures,
      select: async (title, choices) => {
        dialogs.push({ title, choices });
        return undefined;
      },
    });
    sessions.push(app);
    await app.credentials.modify("openai", async () => ({
      type: "oauth",
      access: "fixture-plan-token",
      refresh: "fixture",
      expires: Date.now() + 3_600_000,
    }));
    await app.session.modelRuntime.refresh({ allowNetwork: false });
    transport.expectCatalog(
      Response.json({ models: [{ slug: openaiModel.id, visibility: "list" }] }),
    );
    const { selector, command } = await app.openList();
    const output = stripVTControlCharacters(selector.render(100).join("\n"));
    assert.match(output, /Daybreak · openai · Availability unknown/);
    assert.match(output, /gpt-6\.2-sol +Unknown/);
    selector.handleInput("\r");
    await deadline(command, "open unverified programs");
    const [request] = transport.catalogs;
    assert.equal(request.url, "https://api.openai.com/v1/models");
    assert.equal(request.headers.get("authorization"), "Bearer fixture-plan-token");
    assert.equal(request.headers.get("chatgpt-account-id"), null);
    assert.deepEqual(dialogs[0].choices, ["Blue", "Red", "Standard", "Auto"]);
    assert.match(dialogs[0].title, /availability unknown/i);
    await app.session.prompt("/daybreak blue");
    assert.equal(app.status(), "daybreak (blue)");
  });

  test("other API credentials stay on their original host and reuse a catalog without program data", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    await app.session.modelRuntime.setRuntimeApiKey("openai", "sk-legacy-fixture");
    transport.expectCatalog(
      Response.json({ object: "list", data: [{ id: openaiModel.id, object: "model" }] }),
    );
    await app.session.prompt("/daybreak standard");
    const [request] = transport.catalogs;
    assert.equal(request.url, "https://api.openai.com/v1/models");
    assert.equal(request.headers.get("authorization"), "Bearer sk-legacy-fixture");
    await app.session.prompt("/daybreak blue");
    assert.equal(app.status(), "daybreak (blue)");
    assert.match(app.notices.at(-1)?.message ?? "", /availability unknown/i);
  });

  test("failed lookups leave choices unverified, retry on demand, and never block reset", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    await app.session.prompt("/daybreak auto");
    transport.expectCatalog(new Response(null, { status: 503 }));
    await app.session.prompt("/daybreak blue");
    assert.equal(app.status(), "daybreak (blue)");
    assert.match(app.notices.at(-1)?.message ?? "", /availability unknown/i);
    await app.session.prompt("/daybreak auto");
    assert.equal(app.status(), undefined);
    transport.expectCatalog(
      Response.json({
        models: [{ slug: openaiModel.id, available_access_programs: { cyber: ["standard"] } }],
      }),
    );
    await app.session.prompt("/daybreak blue");
    assert.equal(app.notices.at(-1)?.type, "warning");
    assert.equal(app.status(), undefined);
  });

  test("reset stops waiting for credentials before discovery can start", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    const read = app.credentials.read.bind(app.credentials);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    mock.method(
      app.credentials,
      "read",
      async (...args: Parameters<typeof read>) => {
        started();
        await paused;
        return read(...args);
      },
      { times: 1 },
    );
    const command = app.session.prompt("/daybreak red");
    try {
      await deadline(ready, "credential read");
      await app.session.prompt("/daybreak auto");
      await deadline(command, "cancelled credential lookup");
      assert.deepEqual(await readConfig(configPath), { models: { "openai/gpt-6.2-sol": "auto" } });
    } finally {
      release();
      await command;
    }
  });

  for (const [commandText, action] of [
    ["/daybreak", "Escape"],
    ["/daybreak list", "Escape"],
    ["/daybreak", "model change"],
    ["/daybreak", "reload"],
    ["/daybreak blue", "reset"],
  ] as const) {
    test(`${commandText} cancels a pending catalog lookup on ${action} without applying stale choices`, async () => {
      const app = await openDaybreak({ model: openaiModel, extraModels: [codexModel], failures });
      sessions.push(app);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => (started = resolve));
      transport.expectCatalog(
        (request) =>
          new Promise((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), {
              once: true,
            });
            started();
          }),
      );
      const command = app.session.prompt(commandText);
      await deadline(ready, "catalog request");
      if (action === "Escape") {
        const loader = app.loader();
        assert.ok(loader);
        assert.match(
          stripVTControlCharacters(loader.render(100).join("\n")),
          /Daybreak availability/,
        );
        loader.handleInput("\x1b");
      } else if (action === "reload") await deadline(app.session.reload(), action);
      else if (action === "reset") await app.session.prompt("/daybreak auto");
      else await app.session.setModel(codexModel);
      await deadline(command, "cancelled discovery");
      assert.equal(app.loader(), undefined);
      assert.equal(transport.catalogs[0].signal.aborted, true);
      assert.equal(app.status(), undefined);
      if (action === "reset")
        assert.deepEqual(await readConfig(configPath), {
          models: { "openai/gpt-6.2-sol": "auto" },
        });
      else {
        assert.deepEqual(app.notices, []);
        await assert.rejects(readFile(configPath), { code: "ENOENT" });
      }
    });
  }

  for (const action of ["model change", "reload"] as const) {
    test(`dismisses the model selector on ${action} without switching or saving`, async () => {
      const target = { ...openaiModel, id: "gpt-6-sol" };
      const app = await openDaybreak({
        model: openaiModel,
        extraModels: [target, codexModel],
        failures,
      });
      sessions.push(app);
      transport.expectCatalog(
        Response.json({
          models: [{ slug: target.id, available_access_programs: { cyber: ["daybreak_blue"] } }],
        }),
      );
      const { command } = await app.openList();
      if (action === "reload") await deadline(app.session.reload(), action);
      else await app.session.setModel(codexModel);
      await deadline(command, "dismiss model selector");
      assert.equal(app.session.model?.provider, action === "reload" ? "openai" : "openai-codex");
      assert.equal(app.session.model?.id, openaiModel.id);
      await assert.rejects(readFile(configPath), { code: "ENOENT" });
    });

    test(`dismisses the picker on ${action} without saving a stale selection`, async () => {
      let opened!: () => void;
      const ready = new Promise<void>((resolve) => (opened = resolve));
      let choose!: (selection?: string) => void;
      const app = await openDaybreak({
        model: openaiModel,
        extraModels: [codexModel],
        failures,
        select: (_title, _choices, options) =>
          new Promise((resolve) => {
            choose = resolve;
            options?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
            opened();
          }),
      });
      sessions.push(app);
      transport.expectCatalog();
      const command = app.session.prompt("/daybreak");
      try {
        await deadline(ready, "Daybreak picker");
        if (action === "reload") await deadline(app.session.reload(), action);
        else await app.session.setModel(codexModel);
      } finally {
        choose?.("Red");
        await command;
      }
      assert.equal(app.status(), undefined);
      await assert.rejects(readFile(configPath), { code: "ENOENT" });
    });
  }

  test("headless sessions report usage and accept explicit selections", async () => {
    const app = await openDaybreak({ model: openaiModel, failures, mode: "print" });
    sessions.push(app);
    const errors: string[] = [];
    mock.method(console, "error", (line: string) => errors.push(line));
    await app.session.prompt("/daybreak");
    assert.match(errors.join("\n"), /Usage: \/daybreak .*list/);
    const output: string[] = [];
    mock.method(console, "log", (line: string) => output.push(line));
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
    transport.expectCatalog(
      Response.json({
        models: [{ slug: openaiModel.id, available_access_programs: { cyber: ["standard"] } }],
      }),
    );
    await app.session.prompt("/daybreak list");
    assert.match(output.join("\n"), /gpt-6\.2-sol +Unavailable · current/);
    await app.session.prompt("/daybreak red");
    assert.match(errors.at(-1) ?? "", /red.*not available/i);
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
    await app.session.prompt("/daybreak standard");
    assertPayload(await transport.prompt(app, openaiModel), "standard");
  });

  test("merges a first save published by another session during path resolution", async () => {
    const app = await openDaybreak({ model: openaiModel, failures });
    sessions.push(app);
    // Let a competing writer publish between observing the missing path and taking the lock.
    const realpath = fs.realpath;
    mock.method(fs, "realpath", async (...args: Parameters<typeof realpath>) => {
      try {
        return await realpath(...args);
      } catch (error) {
        if (args[0] === configPath && (error as NodeJS.ErrnoException).code === "ENOENT") {
          await writeFile(configPath, JSON.stringify({ models: { "openai/gpt-5.4": "auto" } }), {
            flag: "wx",
          });
        }
        throw error;
      }
    });
    syncBuiltinESMExports();
    transport.expectCatalog();
    await app.session.prompt("/daybreak standard");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-5.4": "auto", "openai/gpt-6.2-sol": "standard" },
    });
    assert.equal(app.status(), "daybreak (standard)");
  });

  test("independent children merge fresh preferences under contention through a file symlink", async () => {
    const initial = {
      note: "Keep the café 🐙",
      models: { untouched: "future-mode", "gpt-6.2-sol": "red" },
    };
    await writeFile(configPath, JSON.stringify(initial));
    const alias = path.join(getAgentDir(), "alias");
    await mkdir(alias);
    await symlink(configPath, path.join(alias, "openai-daybreak.json"));
    const first = startChild(openaiModel);
    const second = startChild(codexModel, alias);
    await Promise.all([first.ready(), second.ready()]);
    const release = await lock(configPath);
    const auto = first.start("command", "auto");
    const blue = second.start("command", "blue");
    try {
      await Promise.all([auto.wait("contended"), blue.wait("contended")]);
      await writeFile(
        configPath,
        JSON.stringify({ ...initial, models: { ...initial.models, late: "standard" } }),
      );
    } finally {
      await release();
    }
    const [reset, enabled] = await Promise.all([auto.wait(), blue.wait()]);
    assert.equal(reset.notices?.at(-1)?.type, "info");
    assert.equal(reset.status, undefined);
    assertPayload(reset.payload, undefined);
    assert.equal(enabled.status, "daybreak (blue)");
    assertPayload(enabled.payload, "daybreak_blue");
    assert.deepEqual(await readConfig(configPath), {
      ...initial,
      models: {
        ...initial.models,
        "openai/gpt-6.2-sol": "auto",
        "openai-codex/gpt-6.2-sol": "blue",
        late: "standard",
      },
    });
    assert.equal((await lstat(path.join(alias, "openai-daybreak.json"))).isSymbolicLink(), true);
    await assertNoSaveArtifacts();
  });

  test("a child refuses damaged configuration and cleans a failed atomic publication before retrying", async () => {
    const original = JSON.stringify({
      models: { "openai/gpt-6.2-sol": "blue", "gpt-6.2-sol": "red" },
    });
    await writeFile(configPath, original);
    const child = startChild(openaiModel);
    await child.ready();
    for (const damaged of ['{"models":', '{"models":[]}']) {
      await writeFile(configPath, damaged);
      const result = await child.start("command", "auto").wait();
      assert.equal(result.notices?.at(-1)?.type, "error");
      assert.equal(result.status, "daybreak (blue)");
      assertPayload(result.payload, "daybreak_blue");
      assert.equal(await readFile(configPath, "utf8"), damaged);
      await assertNoSaveArtifacts();
    }
    await writeFile(configPath, original);
    await child.start("pause-rename").wait();
    const saving = child.start("command", "auto");
    try {
      await saving.wait("rename-ready");
      assert.equal(
        await readFile(configPath, "utf8"),
        original,
        "unpublished writes leave the old file intact",
      );
      assert.equal(
        (await readdir(getAgentDir())).filter((name) => name.endsWith(".tmp")).length,
        1,
      );
      await rename(configPath, `${configPath}.backup`);
      await mkdir(configPath);
    } finally {
      child.start("resume-rename");
    }
    const failed = await saving.wait();
    assert.equal(failed.notices?.at(-1)?.type, "error");
    assert.equal(failed.status, "daybreak (blue)");
    assertPayload(failed.payload, "daybreak_blue");
    assert.equal(await readFile(`${configPath}.backup`, "utf8"), original);
    await assertNoSaveArtifacts();
    await rm(configPath, { recursive: true });
    await rename(`${configPath}.backup`, configPath);
    const recovered = await child.start("command", "auto").wait();
    assert.equal(recovered.notices?.at(-1)?.type, "info");
    assert.equal(recovered.status, undefined);
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "auto", "gpt-6.2-sol": "red" },
    });
    assert.equal((await child.start("reload").wait()).status, undefined);
  });

  test("a child reports lock contention without changing its live choice and recovers a dead owner's stale lock", async () => {
    await writeFile(configPath, JSON.stringify({ models: { "openai/gpt-6.2-sol": "blue" } }));
    const holder = startChild(openaiModel);
    const writer = startChild(openaiModel);
    await Promise.all([holder.ready(), writer.ready()]);
    await holder.start("lock", configPath).wait();
    const saved = await readFile(configPath);
    const failed = await writer.start("command", "red").wait();
    assert.equal(failed.notices?.at(-1)?.type, "error");
    assert.equal(failed.status, "daybreak (blue)");
    assert.deepEqual(await readFile(configPath), saved);
    await holder.kill();
    await utimes(`${configPath}.lock`, new Date(0), new Date(0));
    const recovered = await writer.start("command", "red").wait();
    assert.equal(recovered.notices?.at(-1)?.type, "info");
    assert.equal(recovered.status, "daybreak (red)");
    assertPayload(recovered.payload, "daybreak_red");
    await assertNoSaveArtifacts();
  });

  test("two already-open sessions preserve each other's unrelated saved preferences", async () => {
    const other = { ...openaiModel, id: "gpt-5.4" };
    const first = await openDaybreak({ model: openaiModel, extraModels: [other], failures });
    sessions.push(first);
    const second = await openDaybreak({ model: other, failures });
    sessions.push(second);

    transport.expectCatalog();
    await first.session.prompt("/daybreak blue");
    assert.deepEqual(await readConfig(configPath), {
      models: { "openai/gpt-6.2-sol": "blue" },
    });
    transport.expectCatalog();
    await second.session.prompt("/daybreak standard");
    assert.equal(first.status(), "daybreak (blue)");
    assert.equal(second.status(), "daybreak (standard)");
    assert.deepEqual(
      await readConfig(configPath),
      {
        models: {
          "openai/gpt-6.2-sol": "blue",
          "openai/gpt-5.4": "standard",
        },
      },
      "a later save must not erase another session's successfully persisted model choice",
    );
    await first.session.reload();
    assert.equal(first.status(), "daybreak (blue)");
    await first.session.setModel(other);
    assert.equal(first.status(), "daybreak (standard)");
    assertPayload(await transport.prompt(first, other), "standard");
  });

  function startChild(model: Model<Api>, agentDir = getAgentDir()) {
    const child = preferenceChild({
      extension: new URL("../extensions/openai-daybreak.js", import.meta.url).href,
      command: "daybreak",
      agentDir,
      model,
    });
    children.push(child);
    return child;
  }
});

/** Mount Pi's real loader and model selector on a stopped TUI; adapt the program dialog and notices. */
async function openDaybreak(options: {
  model: Model<Api>;
  failures: unknown[];
  extraModels?: Model<Api>[];
  extensions?: ExtensionFactory[];
  mode?: "tui" | "print";
  select?: ExtensionUIContext["select"];
}) {
  const cwd = path.join(getAgentDir(), "work");
  await mkdir(cwd, { recursive: true });
  const models = [options.model, ...(options.extraModels ?? [])];
  const providerIds = new Set(models.map((model) => model.provider));
  const providers: ExtensionFactory = (pi) => {
    for (const provider of providerIds) {
      const group = models.filter((model) => model.provider === provider);
      pi.registerProvider(provider, {
        baseUrl: group[0].baseUrl,
        apiKey: provider === "openai-codex" ? undefined : "sk-proj-fixture-not-a-real-key",
        models: group,
      });
    }
  };
  const credentials = new InMemoryCredentialStore();
  if (providerIds.has("openai-codex"))
    await setCodexAccount(credentials, "octopus-fixture-account");
  const resources = await createPiResources(
    cwd,
    getAgentDir(),
    [...(options.extensions ?? [openaiDaybreak]), providers],
    credentials,
  );
  resources.settingsManager.setTransport("sse");
  resources.settingsManager.setCacheWarmingMode("off");
  const { session } = await createAgentSession({ ...resources, model: options.model, tools: [] });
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
    const statuses = new Map<string, string | undefined>();
    const notices: { message: string; type: string | undefined }[] = [];
    const theme = session.extensionRunner.getUIContext().theme;
    let loader: BorderedLoader | undefined;
    let loadersShown = 0;
    let showList: ((selector: ExtensionSelectorComponent) => void) | undefined;
    // Prime auth snapshots offline, as normal application startup does.
    await resources.modelRuntime.refresh({ allowNetwork: false });
    await session.bindExtensions({
      mode: options.mode ?? "tui",
      onError: (error) => options.failures.push(error),
      uiContext:
        options.mode === "print"
          ? undefined
          : uiBoundary(
              {
                theme,
                async custom<T>(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
                  const tui = new TuiMainScreen({
                    columns: 100,
                    rows: 24,
                    showCursor() {},
                    stop() {},
                  } as Terminal);
                  tui.stop();
                  let done!: (value: unknown) => void;
                  const result = new Promise<unknown>((resolve) => (done = resolve));
                  const component = await factory(
                    tui,
                    theme,
                    getKeybindings() as KeybindingsManager,
                    done,
                  );
                  try {
                    if (component instanceof BorderedLoader) {
                      loader = component;
                      loadersShown++;
                    } else {
                      assert.ok(component instanceof ExtensionSelectorComponent);
                      assert.ok(showList, "unexpected model selector");
                      showList(component);
                    }
                    return await deadline(result as Promise<T>, "Daybreak dialog");
                  } finally {
                    loader = undefined;
                    component.dispose?.();
                  }
                },
                setStatus: (key, text) => statuses.set(key, text),
                notify: (message, type) => notices.push({ message, type }),
                ...(options.select && { select: options.select }),
              },
              options.failures,
            ),
    });
    return {
      session,
      credentials,
      notices,
      loader: () => loader,
      loadersShown: () => loadersShown,
      async openList() {
        const opened = new Promise<ExtensionSelectorComponent>((resolve) => (showList = resolve));
        const command = session.prompt("/daybreak list");
        try {
          return { selector: await deadline(opened, "Daybreak model selector"), command };
        } finally {
          showList = undefined;
        }
      },
      status() {
        const text = statuses.get("openai-daybreak");
        return text === undefined ? undefined : stripVTControlCharacters(text);
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Substitute only HTTP: native Pi/OpenAI serializers and SSE parsers run unchanged, with one request allowed per prompt. */
function providerTransport(failures: unknown[]) {
  const requests: Record<string, unknown>[] = [];
  const catalogs: Request[] = [];
  type CatalogReply = Response | ((request: Request) => Promise<Response>);
  const catalogReplies: CatalogReply[] = [];
  let expected: { model: Model<Api>; rejection?: string } | undefined;
  return {
    requests,
    catalogs,
    catalogReplies,
    expectCatalog(reply: CatalogReply = Response.json({ models: [] })) {
      catalogReplies.push(reply);
    },
    async fetch(input: string | URL | Request, init?: RequestInit) {
      try {
        const request = new Request(input, init);
        if (request.method === "GET") {
          const reply = catalogReplies.shift();
          assert.ok(reply, "unexpected catalog lookup");
          assert.ok(
            request.url === codexCatalog || request.url === "https://api.openai.com/v1/models",
          );
          assert.equal(request.redirect, "error");
          catalogs.push(request);
          return typeof reply === "function" ? reply(request) : reply;
        }
        assert.ok(expected, "unexpected provider request (including retries)");
        const { model, rejection } = expected;
        expected = undefined;
        const expectedUrl =
          model.provider === "openai-codex"
            ? `${model.baseUrl}/codex/responses`
            : `${model.baseUrl}/responses`;
        assert.equal(request.url, expectedUrl);
        assert.equal(request.method, "POST");
        if (model.provider === "openai-codex") {
          assert.match(request.headers.get("authorization") ?? "", /^Bearer /);
          assert.equal(request.headers.get("chatgpt-account-id"), "octopus-fixture-account");
        }
        const bytes = Buffer.from(await request.arrayBuffer());
        const body =
          request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
        const payload = JSON.parse(body.toString()) as Record<string, unknown>;
        assert.equal(payload.model, model.id);
        assert.equal(payload.stream, true);
        assert.ok(JSON.stringify(payload).includes("Name the café's daybreak crew 🐙."));
        requests.push(payload);
        if (rejection) return Response.json({ error: { message: rejection } }, { status: 400 });
        return sseReply();
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
    async prompt(
      app: Awaited<ReturnType<typeof openDaybreak>>,
      model: Model<Api>,
      rejection?: string,
    ) {
      assert.equal(expected, undefined);
      const count = requests.length;
      expected = { model, rejection };
      try {
        await app.session.prompt("Name the café's daybreak crew 🐙.");
        await app.session.waitForIdle();
        assert.deepEqual(failures, []);
        assert.equal(requests.length, count + 1);
        const answer = app.session.messages.at(-1);
        assert.ok(answer?.role === "assistant");
        if (rejection) {
          assert.equal(answer.stopReason, "error");
          assert.ok(answer.errorMessage?.includes(rejection), answer.errorMessage);
        } else {
          assert.equal(answer.stopReason, "stop");
          assert.equal(app.session.getLastAssistantText(), reply);
        }
        return requests[count];
      } finally {
        expected = undefined;
      }
    },
  };
}

/** Synthetic, unexpired OAuth credentials. Never read real credentials or exercise refresh/login. */
async function setCodexAccount(credentials: InMemoryCredentialStore, accountId: string) {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url");
  await credentials.modify("openai-codex", async () => ({
    type: "oauth",
    refresh: "fixture-not-refreshable",
    access: `fixture.${payload}.fixture`,
    expires: Date.now() + 3_600_000,
  }));
}

/** Minimal successful Responses streams, parsed by Pi's built-in OpenAI and Codex adapters. */
function sseReply() {
  const item = {
    type: "message",
    id: "message-daybreak",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: reply, annotations: [] }],
  };
  const events = [
    { type: "response.created", response: { id: "response-daybreak", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    {
      type: "response.content_part.added",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: reply,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "response-daybreak",
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          total_tokens: 6,
          input_tokens_details: { cached_tokens: 0 },
        },
      },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function assertPayload(payload: unknown, cyber: string | undefined) {
  assert.ok(payload && typeof payload === "object");
  const programs = "access_programs" in payload ? payload.access_programs : undefined;
  assert.deepEqual(programs, cyber === undefined ? undefined : { cyber });
}

async function assertNoSaveArtifacts() {
  const files = await readdir(getAgentDir());
  assert.deepEqual(
    files.filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")),
    [],
  );
}

async function emitBeforeProviderRequest(
  app: Awaited<ReturnType<typeof openDaybreak>>,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return app.session.extensionRunner.emitBeforeProviderRequest(payload) as Promise<
    Record<string, unknown>
  >;
}

async function readConfig(configPath: string) {
  return JSON.parse(await readFile(configPath, "utf8"));
}
