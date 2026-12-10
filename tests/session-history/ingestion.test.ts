import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createAgentSession,
  getAgentDir,
  ProjectTrustStore,
  RpcClient,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import history from "../../extensions/session-history/index.js";
import { createPiResources, getPiCliPath, isolatePiHome } from "../helpers/pi.js";

const extension = fileURLToPath(
  new URL("../../extensions/session-history/index.js", import.meta.url),
);

describe("automatic session history ingestion", () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>>;
  let root: string;
  let clients: RpcClient[];
  let errors: unknown[];

  beforeEach(async () => {
    home = await isolatePiHome();
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tau-history-ingest-")));
    clients = [];
    errors = [];
  });

  afterEach(async () => {
    try {
      await Promise.all(clients.map((c) => c.stop()));
      assert.deepEqual(errors, []);
    } finally {
      await home.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("backfills other projects, including a deleted cwd, and completes a partial UTF-8 tail exactly once", async () => {
    process.env.PI_CODING_AGENT_DIR = path.relative(process.cwd(), getAgentDir());
    const active = SessionManager.create(root);
    const neighbor = path.join(root, "colony");
    await mkdir(neighbor);
    const shared = path.join(root, "disk");
    const offshore = SessionManager.create(neighbor, shared);
    offshore.appendMessage({ role: "user", content: "Frigatebird census", timestamp: 0 });
    await symlink(shared, path.join(getAgentDir(), "sessions", "offshore"));
    await mkdir(path.join(getAgentDir(), "sessions", "unreadable"), { mode: 0o000 });
    const other = path.join(root, "abandoned rookery");
    const source = SessionManager.create(other);
    const entryId = source.appendMessage({
      role: "user",
      content: "blue-footed booby",
      timestamp: 0,
    });
    const original = await readFile(source.getSessionFile()!);
    const config = path.join(root, ".pi", "session-history.json");
    await mkdir(path.dirname(config));
    await writeFile(config, '{"database":42}');
    new ProjectTrustStore(getAgentDir()).set(root, true);
    const resources = await createPiResources(root, getAgentDir(), [history]);
    resources.settingsManager.setProjectTrusted(true);
    const { session } = await createAgentSession({
      ...resources,
      sessionManager: active,
      tools: [],
    });
    const database = path.join(getAgentDir(), "history", "sessions.sqlite");
    try {
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      assert.equal(errors.length, 1, "bad routing must not silently fall back to global storage");
      assert.match(String((errors.pop() as { error: string }).error), /history settings/i);
      await assert.rejects(stat(database), { code: "ENOENT" });
      await rm(config);
      await session.reload();
      assert.deepEqual(
        rows(database, "SELECT id FROM entries WHERE session_id=?", source.getSessionId()),
        [[entryId]],
      );
      assert.deepEqual(
        rows(database, "SELECT role FROM entries WHERE session_id=?", offshore.getSessionId()),
        [["user"]],
      );
      assert.equal((await stat(database)).mode & 0o777, 0o600);
      const first = active.appendMessage({
        role: "user",
        content: "count the chicks",
        timestamp: 1,
      });
      const file = active.getSessionFile()!;
      const line = `  { "type":"custom", "customType":"nest", "id":"chick", "parentId":"${first}", "timestamp":"2026-03-01T00:00:00Z", "data":"🐣" } `;
      const bytes = Buffer.from(line + "\r\n");
      const split = bytes.indexOf(Buffer.from("🐣")) + 1;
      await appendFile(file, bytes.subarray(0, split));
      // A settled agent run also captures final entries that are appended after turn_end.
      await session.extensionRunner.emit({ type: "agent_settled", messages: [], aborted: false });
      assert.deepEqual(
        rows(
          database,
          "SELECT id FROM entries WHERE session_id=? ORDER BY seq",
          active.getSessionId(),
        ),
        active.getEntries().map((entry) => [entry.id]),
      );
      await appendFile(file, bytes.subarray(split));
      await session.extensionRunner.emit({ type: "agent_settled", messages: [], aborted: false });
      assert.deepEqual(
        rows(database, "SELECT raw_json FROM entries WHERE id='chick'"),
        [[line]],
        "available without a restart",
      );
      const projects = rows(database, "SELECT project_id FROM sessions").flat();
      assert.equal(new Set(projects).size, 3, "each unrelated cwd has its own identity");
      assert.ok(projects.every((id) => /^local:[\da-f]{64}$/.test(String(id))));
      await session.reload();
      assert.deepEqual(rows(database, "SELECT raw_json FROM entries WHERE id=?", "chick"), [
        [line],
      ]);
      assert.deepEqual(rows(database, "SELECT seq FROM search WHERE search MATCH 'blue'"), [[1]]);
      assert.deepEqual(await readFile(source.getSessionFile()!), original);
      assert.deepEqual((await readFile(file)).subarray(-bytes.length), bytes);
      // An active file can change underneath Pi. Reload must leave the archive usable,
      // and the shutdown boundary must capture a later entry without another turn.
      await rename(file, file + ".held");
      await symlink(source.getSessionFile()!, file);
      await session.reload();
      assert.deepEqual(errors, []);
      await rm(file);
      await rename(file + ".held", file);
      const last = active.appendMessage({
        role: "user",
        content: "Close the bird blind",
        timestamp: 2,
      });
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.deepEqual(rows(database, "SELECT id FROM entries WHERE id=?", last), [[last]]);
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await resources.settingsManager.flush();
      await chmod(path.join(getAgentDir(), "sessions", "unreadable"), 0o700);
    }
  });

  test("continues an external session from a fallback cwd without importing its siblings", async (t) => {
    const downloads = path.join(root, "downloads");
    const vanished = path.join(root, "lost checkout");
    const stored = SessionManager.create(vanished, downloads);
    stored.appendMessage({ role: "user", content: "Trace the old coastline", timestamp: 0 });
    const sibling = SessionManager.create(root, downloads);
    sibling.appendMessage({ role: "user", content: "Not selected for import", timestamp: 1 });
    const siblingBefore = await readFile(sibling.getSessionFile()!);
    const alias = path.join(downloads, "selected-link");
    await symlink(stored.getSessionFile()!, alias);
    const configured = path.join(root, "survey files");
    const resumed = SessionManager.open(alias, undefined, root);
    assert.notEqual(resumed.getHeader()!.cwd, resumed.getCwd());
    const resources = await createPiResources(root, getAgentDir(), [history]);
    resources.settingsManager.applyOverrides({ sessionDir: pathToFileURL(configured).href });
    const { session } = await createAgentSession({
      ...resources,
      sessionManager: resumed,
      tools: [],
    });
    try {
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      const id = resumed.appendMessage({
        role: "user",
        content: "The tide has turned",
        timestamp: 2,
      });
      await session.extensionRunner.emit({ type: "agent_settled", messages: [], aborted: false });
      const db = path.join(getAgentDir(), "history", "sessions.sqlite");
      assert.deepEqual(rows(db, "SELECT id FROM sessions"), [[resumed.getSessionId()]]);
      assert.deepEqual(rows(db, "SELECT checkout,branch FROM provenance"), [[vanished, null]]);
      assert.deepEqual(rows(db, "SELECT raw_json FROM entries WHERE id=?", id), [
        [(await readFile(resumed.getSessionFile()!, "utf8")).trimEnd().split("\n").at(-1)],
      ]);
      assert.deepEqual(await readFile(sibling.getSessionFile()!), siblingBefore);
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await resources.settingsManager.flush();
    }

    const other = path.join(root, "second fallback");
    await mkdir(path.join(other, ".pi"), { recursive: true });
    const override = path.join(other, "notes.sqlite");
    await writeFile(
      path.join(other, ".pi/session-history.json"),
      JSON.stringify({ database: override }),
    );
    new ProjectTrustStore(getAgentDir()).set(other, true);
    const setup = await createPiResources(other, getAgentDir(), [history]);
    setup.settingsManager.setProjectTrusted(true);
    const custom = pathToFileURL(configured).href;
    setup.settingsManager.applyOverrides({ sessionDir: custom });
    const reopened = SessionManager.open(alias, custom, other);
    const next = await createAgentSession({ ...setup, sessionManager: reopened, tools: [] });
    try {
      const addSurvey = () => {
        const manager = SessionManager.create(other, configured);
        manager.appendMessage({ role: "user", content: "Plovers surveyed", timestamp: 3 });
        return manager.getSessionId();
      };
      const first = addSurvey();
      await next.session.bindExtensions({ onError: (error) => errors.push(error) });
      assert.deepEqual(rows(override, "SELECT id FROM sessions"), [[first]]);
      const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
      process.env.PI_CODING_AGENT_SESSION_DIR = path.relative(process.cwd(), configured);
      t.after(() => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
        else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
      });
      const second = addSurvey();
      await next.session.reload();
      assert.deepEqual(
        rows(override, "SELECT id FROM sessions ORDER BY id").flat(),
        [first, second].sort(),
      );
      const db = path.join(getAgentDir(), "history/sessions.sqlite");
      assert.deepEqual(
        rows(
          db,
          "SELECT checkout,branch FROM provenance WHERE session_id=?",
          resumed.getSessionId(),
        ),
        [[vanished, null]],
      );
    } finally {
      await next.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      next.session.dispose();
      await setup.settingsManager.flush();
    }
  });

  test("respects Pi’s unflushed reserved pathname and does not archive a temporary child", async () => {
    const reserved = path.join(root, "next-conversation");
    const persisted = SessionManager.open(reserved, undefined, root);
    await mkdir(path.join(root, ".pi"));
    await writeFile(
      path.join(root, ".pi", "session-history.json"),
      JSON.stringify({ database: path.join(root, "NEXT-CONVERSATION") }),
    );
    new ProjectTrustStore(getAgentDir()).set(root, true);
    const resources = await createPiResources(root, getAgentDir(), [history]);
    resources.settingsManager.setProjectTrusted(true);
    const { session } = await createAgentSession({
      ...resources,
      sessionManager: persisted,
      tools: [],
    });
    try {
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      assert.match(JSON.stringify(errors.splice(0)), /reserved for the active Pi session/);
      await assert.rejects(stat(reserved), { code: "ENOENT" });
      persisted.appendMessage({ role: "user", content: "Pi writes here first", timestamp: 0 });
      const before = await readFile(reserved);
      await rm(path.join(root, ".pi", "session-history.json"));
      process.env.TAU_SUBAGENT_CHILD = "1";
      await session.reload();
      assert.ok(!session.getAllTools().some((tool) => tool.name.startsWith("history_")));
      assert.deepEqual(await readFile(reserved), before);
      await assert.rejects(stat(path.join(getAgentDir(), "history", "sessions.sqlite")), {
        code: "ENOENT",
      });
    } finally {
      delete process.env.TAU_SUBAGENT_CHILD;
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await resources.settingsManager.flush();
    }
  });

  test("two Pi processes index a shared worktree override without duplicates or leaking it into the default archive", async () => {
    const main = path.join(root, "main");
    const linked = path.join(root, "linked");
    await mkdir(main);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: main,
        stdio: "pipe",
      });
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=Heron",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--allow-empty",
      "-m",
      "nest",
    );
    git("worktree", "add", "-b", "marsh", linked);
    await mkdir(path.join(main, ".pi"));
    await writeFile(
      path.join(main, ".pi", "session-history.json"),
      JSON.stringify({ database: "archive/birds.sqlite", projectId: "wetland" }),
    );
    const [mainSession, linkedSession, outsider] = [main, linked, root].map((cwd) => {
      const manager = SessionManager.create(cwd);
      // Pi restores missing thinking metadata on resume. Seed it before either peer scans.
      manager.appendThinkingLevelChange("off");
      manager.appendMessage({ role: "user", content: "egret", timestamp: 0 });
      return manager;
    });
    const mainNotes = SessionManager.create(main);
    mainNotes.appendMessage({ role: "user", content: "An earlier field trip", timestamp: 0 });
    const unopened = SessionManager.create(linked);
    unopened.appendMessage({ role: "user", content: "Unopened field notes", timestamp: 1 });
    const open = async (manager: SessionManager, flags: string[] = []) => {
      const client = new RpcClient({
        cliPath: await getPiCliPath(),
        cwd: manager.getCwd(),
        env: { PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter) },
        args: [
          "--offline",
          ...flags,
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "--no-tools",
          "-e",
          extension,
          "--session",
          manager.getSessionFile()!,
        ],
      });
      clients.push(client);
      client.onEvent((event) => {
        if (["extension_error", "extension_ui_request"].includes(event.type)) errors.push(event);
      });
      await client.start();
      assert.equal((await client.getState()).sessionId, manager.getSessionId());
      return client;
    };
    const database = path.join(main, "archive", "birds.sqlite");
    const global = path.join(getAgentDir(), "history", "sessions.sqlite");
    // Pi auto-trusts this cwd with only session-history.json. It has not approved our override.
    const unapproved = await open(mainSession);
    assert.equal(errors.length, 1);
    assert.match(JSON.stringify(errors.pop()), /history settings.*trust/i);
    await unapproved.stop();
    new ProjectTrustStore(getAgentDir()).set(main, true);
    const refused = await open(mainSession, ["--no-approve"]);
    assert.equal(errors.length, 1);
    assert.match(JSON.stringify(errors.pop()), /history settings.*trust/i);
    await refused.stop();
    clients = [];
    for (const file of [database, global]) await assert.rejects(stat(file), { code: "ENOENT" });
    const lostRoom = path.join(linked, "observatory");
    await mkdir(lostRoom);
    const nested = SessionManager.create(lostRoom);
    nested.appendMessage({ role: "user", content: "Counts from the old dome", timestamp: 0 });
    await rm(lostRoom, { recursive: true });
    await (await open(outsider)).stop();
    clients = [];
    assert.deepEqual(
      rows(global, "SELECT id FROM sessions"),
      [[outsider.getSessionId()]],
      "a missing child of a configured checkout is not global",
    );
    new ProjectTrustStore(getAgentDir()).set(main, null);
    const consent = ["--history-trust-root", main];
    const peers = await Promise.all([open(mainSession, consent), open(linkedSession, consent)]);
    assert.deepEqual(errors, [], "both cold-open processes completed discovery and live capture");
    for (const manager of [mainSession, linkedSession]) {
      const jsonl = await readFile(manager.getSessionFile()!, "utf8");
      assert.deepEqual(
        rows(
          database,
          "SELECT raw_json FROM entries WHERE session_id=? ORDER BY seq",
          manager.getSessionId(),
        ).flat(),
        jsonl.split("\n").slice(1, -1),
      );
    }
    new ProjectTrustStore(getAgentDir()).set(main, true);
    assert.deepEqual(rows(database, "SELECT DISTINCT project_id FROM sessions"), [["wetland"]]);
    assert.deepEqual(
      rows(database, "SELECT checkout,branch FROM provenance ORDER BY branch,checkout"),
      [
        [linked, null],
        [linked, null],
        [main, null],
        [main, "main"],
        [linked, "marsh"],
      ],
    );
    assert.deepEqual(rows(database, "SELECT count(*) FROM search WHERE search MATCH 'egret'"), [
      [2],
    ]);
    await Promise.all(peers.map((peer) => peer.stop()));
    clients = [];
    git("worktree", "remove", linked);
    // A previously unseen JSONL from the removed checkout keeps its recorded project identity,
    // even if the opening project now uses a different identity in the same SQLite file.
    const recovered = SessionManager.create(lostRoom);
    recovered.appendMessage({ role: "user", content: "Recovered field guide", timestamp: 3 });
    const config = path.join(main, ".pi", "session-history.json");
    await writeFile(config, JSON.stringify({ database, projectId: "renamed" }));
    await open(mainNotes);
    assert.deepEqual(
      rows(database, "SELECT branch FROM provenance WHERE session_id=?", mainNotes.getSessionId()),
      [[null]],
      "an observed branch from another identity does not fill old provenance",
    );
    assert.deepEqual(
      rows(database, "SELECT project_id FROM sessions WHERE id=?", recovered.getSessionId()),
      [["wetland"]],
    );
    for (const manager of [mainSession, linkedSession])
      assert.deepEqual(
        rows(database, "SELECT project_id FROM sessions WHERE id=?", manager.getSessionId()),
        [["wetland"]],
      );
    await mkdir(path.join(linked, ".pi"), { recursive: true });
    const replacement = path.join(linked, "new-tenant.sqlite");
    await writeFile(
      path.join(linked, ".pi/session-history.json"),
      JSON.stringify({ database: replacement }),
    );
    new ProjectTrustStore(getAgentDir()).set(linked, true);
    const last = linkedSession.appendMessage({
      role: "user",
      content: "Final marsh tally",
      timestamp: 4,
    });
    const reused = SessionManager.create(linked);
    reused.appendMessage({ role: "user", content: "A new building on the marsh", timestamp: 2 });
    await open(mainSession);
    assert.deepEqual(
      rows(database, "SELECT id FROM entries WHERE id=?", last),
      [[last]],
      "the replacement project's config cannot suppress bound evidence",
    );
    await open(reused);
    assert.equal(errors.length, 1);
    assert.match(
      JSON.stringify(errors.pop()),
      /active session belongs to another or unresolved archive/,
    );
    await open(outsider);
    assert.deepEqual(
      rows(replacement, "SELECT id FROM sessions"),
      [],
      "an unseen file at the reused path is ambiguous",
    );
    assert.deepEqual(rows(global, "SELECT id FROM sessions"), [[outsider.getSessionId()]]);
    assert.deepEqual(
      rows(database, "SELECT id FROM sessions ORDER BY id").flat(),
      [mainSession, mainNotes, linkedSession, unopened, recovered, nested]
        .map((manager) => manager.getSessionId())
        .sort(),
    );
    const changed = path.join(main, "archive", "new.sqlite");
    await writeFile(config, JSON.stringify({ database: changed }));
    const fresh = SessionManager.create(main);
    const resources = await createPiResources(main, getAgentDir(), [history]);
    resources.settingsManager.setProjectTrusted(true);
    const { session } = await createAgentSession({
      ...resources,
      sessionManager: fresh,
      tools: [],
    });
    try {
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      await assert.rejects(stat(fresh.getSessionFile()!), { code: "ENOENT" });
      fresh.appendMessage({ role: "user", content: "Start the new notebook", timestamp: 4 });
      // There has been no capture boundary. Another process sees the JSONL first,
      // after the private override has gone away, just as it could after an abrupt exit.
      await rm(config);
      await open(outsider);
      assert.deepEqual(rows(global, "SELECT id FROM sessions"), [[outsider.getSessionId()]]);
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.deepEqual(rows(changed, "SELECT id FROM sessions"), [[fresh.getSessionId()]]);
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await resources.settingsManager.flush();
    }
  });
});

function rows(file: string, sql: string, ...args: string[]) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(sql)
      .all(...args)
      .map((row) => Object.values(row));
  } finally {
    db.close();
  }
}
