import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createAgentSession, initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import history from "../extensions/history/index.js";
import {
  assistantMessage,
  createPiResources,
  emitCompletedTurn,
  fixtureModel,
  uiBoundary,
} from "./helpers/pi.js";
import { scriptedProvider } from "./helpers/provider.js";

describe("history", () => {
  let dir: string;
  let cwd: string;
  let prior: string | undefined;
  let apps: Awaited<ReturnType<typeof openApp>>[];

  beforeEach(async () => {
    apps = [];
    dir = await mkdtemp(path.join(os.tmpdir(), "puffin-history-"));
    cwd = path.join(dir, "reef");
    await mkdir(cwd);
    prior = process.env.PI_CODING_AGENT_DIR;
  });

  afterEach(async () => {
    try {
      const results = await Promise.allSettled(apps.map((app) => app.close()));
      const failures = results.filter((r) => r.status === "rejected");
      if (failures.length)
        throw new AggregateError(
          failures.map((r) => r.reason),
          "History replica shutdown failed",
        );
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("shows scope without creating an archive and rejects an unsafe archive parent", async () => {
    const manager = SessionManager.create(cwd, path.join(dir, "sessions"));
    const app = await openApp(cwd, path.join(dir, "profile"), manager);
    apps.push(app);
    assert.match(await app.command("status"), /Capture: off for dir:.*reef/);
    manager.appendMessage({ role: "user", content: "Never enabled", timestamp: 1 });
    await emitCompletedTurn(app.session.extensionRunner, manager);
    await assert.rejects(stat(path.join(dir, "profile", "history-native")), { code: "ENOENT" });
    await mkdir(path.join(dir, "profile"), { recursive: true });
    await chmod(path.join(dir, "profile"), 0o777);
    assert.match(await app.command("status", true), /Unsafe archive ancestor/);
    await app.close();
    await assert.rejects(stat(path.join(dir, "profile", "history-native")), { code: "ENOENT" });
    assert.equal(app.notices.length, 2);
  });

  test("offline worktree replicas exchange original tool evidence and divergent branch links with repeat delivery", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=Puffin",
      "-c",
      "user.email=puffin@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "reef",
    );
    const wt = path.join(dir, "tide\n pool");
    git("worktree", "add", "-q", "-b", "tide", wt);
    const records = await puffinRecords(cwd, path.join(dir, "sources"));
    const leftFile = path.join(cwd, "left landing.jsonl"),
      rightFile = path.join(dir, "right.jsonl");
    const leftBytes = records.slice(0, 4).join(""),
      rightBytes = [records[0], records[1], records[4]].join("");
    await writeFile(leftFile, leftBytes);
    await writeFile(rightFile, rightBytes);
    const left = await openApp(cwd, path.join(dir, "left"));
    apps.push(left);
    const right = await openApp(wt, path.join(dir, "right"));
    apps.push(right);
    const mirror = await openApp(wt, path.join(dir, "left"));
    apps.push(mirror);
    const firstImports = await Promise.all([
      left.command("import left landing.jsonl"),
      mirror.command(`import ${leftFile}`),
    ]);
    assert.deepEqual(firstImports.map((s) => s.match(/(\d+) new records/)![1]).sort(), ["0", "4"]);
    assert.match(await right.command(`import ${rightFile}`), /3 new records/);
    assert.match(await left.command(`import ${leftFile}`), /0 new records/);
    const l = path.join(dir, "left.payload"),
      r = path.join(dir, "right.payload");
    for (const [app, file] of [
      [left, l],
      [right, r],
    ] as const) {
      assert.match(await app.command(`export ${file}`), /LOCAL REPLICATION/);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
    }
    assert.match(await left.command(`export ${leftFile}`, true), /EEXIST/);
    for (const [app, file] of [
      [left, r],
      [right, l],
    ] as const) {
      assert.match(await app.command(`apply ${file}`), /5 records, \d+ delivered refs verified/);
      assert.match(
        await app.command(`apply ${file}`),
        /5 records, \d+ delivered refs verified, 0 new records/,
      );
      const hits = await app.search("amber beacon");
      const result = await app.read(hits[0].ref);
      assert.equal(result.raw, records[3]);
      assert.deepEqual(await app.search("why did the signal light fail?"), []);
      assert.deepEqual(
        (await app.search("Caf\\u00e9")).map((h) => h.ref),
        [result.ref],
      );
      assert.deepEqual(await app.search("Café"), []);
      const call = await app.read(result.parent!);
      const root = await app.read(call.parent!);
      const sibling = await app.read(root.children.find((c) => c !== call.ref)!);
      const header = await app.read(result.header);
      assert.deepEqual(
        Buffer.from([header.raw, root.raw, call.raw, result.raw, sibling.raw].join("")),
        Buffer.from(records.join("")),
      );
      assert.deepEqual(header.children, [root.ref]);
      assert.equal(root.parent, null);
    }
    // Commit files individually, skip foreign headers, and stop on a bad file.
    const local = path.join(dir, "notes, archive "),
      inbox = path.join(dir, "inbox");
    await mkdir(local);
    await mkdir(inbox);
    const harbor = await openApp(local, path.join(dir, "right"));
    apps.push(harbor);
    const oldHeader = JSON.stringify({ type: "session", id: "harbor", cwd: local });
    const first = JSON.stringify({
      type: "message",
      message: { role: "user", content: "At the harbor" },
    });
    const last = JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: "琥珀色の灯台。".repeat(90) + " amber beacon at the harbor",
      },
    });
    await writeFile(path.join(inbox, "1.jsonl"), [oldHeader, first, last].join("\n"));
    await writeFile(
      path.join(inbox, "0.jsonl"),
      JSON.stringify({ type: "session", id: "old", cwd: path.join(dir, "retired") }) + "\n",
    );
    await writeFile(path.join(inbox, "2.jsonl"), leftBytes);
    await truncate(path.join(inbox, "2.jsonl"), 64 * 1024 * 1024 + 1); // sparse foreign body
    await writeFile(path.join(inbox, "3\x1b.jsonl"), oldHeader + "\nprivate-fragment\n");
    assert.match(await harbor.command(`import ${leftFile}`, true), /outside current project/);
    const stopped = await harbor.command(`import ${inbox}`, true);
    assert.match(stopped, /1 files committed, 3 new records, 1 out of scope, 1 unresolved cwd/);
    assert.ok(!stopped.includes("private-fragment"));
    assert.ok(stopped.includes(`3\\u{1b}.jsonl: byte ${Buffer.byteLength(oldHeader) + 1}`));
    const localHits = await harbor.search("amber beacon");
    const localRef = localHits.find((h) => h.snippet.includes("amber beacon"))!.ref;
    const lastPage = await harbor.read(localRef);
    assert.equal(lastPage.raw, last); // v1, no final separator
    const firstPage = await harbor.read(lastPage.parent!);
    assert.equal(firstPage.raw, first + "\n");
    assert.equal(firstPage.parent, null);
    const harborScope = (await harbor.command("status")).match(/^Read context: (.+)$/m)![1];
    await right.command(`use ${harborScope}`);
    assert.equal((await right.read(localRef)).raw, last);
    await right.command("use current");
    await assert.rejects(right.read(localRef), /No such record/);
    const forwarded = path.join(dir, "forwarded.payload");
    await right.command(`export ${forwarded}`);
    const third = await openApp(local, path.join(dir, "third"));
    apps.push(third);
    assert.match(await third.command(`apply ${forwarded}`), /8 records, 8 delivered refs verified/);
    const localRefs = new Set([localRef, firstPage.ref, firstPage.header]);
    const localSearch = await third.search("amber beacon");
    assert.ok(
      localSearch.some((h) => h.ref === localRef) && localSearch.every((h) => localRefs.has(h.ref)),
    );
    assert.equal((await third.read(localRef)).raw, last);
    const ref = (await left.search("amber beacon"))[0].ref;
    await assert.rejects(third.read(ref), /No such record/);
    const scope = (await left.command("status")).match(/^Read context: (.+)$/m)![1];
    await third.command(`use ${scope}`);
    const selectedHits = await third.search("amber beacon");
    assert.ok(
      selectedHits.some((h) => h.ref === ref) && selectedHits.every((h) => !localRefs.has(h.ref)),
    );
    assert.equal((await third.read(ref)).raw, records[3]);
    const beforeReject = await third.command("status");
    const freshFile = path.join(dir, "fresh.jsonl");
    await writeFile(
      freshFile,
      leftBytes +
        JSON.stringify({ type: "custom", id: "tide", parentId: null, data: "Fresh tide gauges" }) +
        "\n",
    );
    await left.command(`import ${freshFile}`);
    const changed = path.join(dir, "edited.payload");
    insertInvalidObservation(path.join(dir, "left", "history-native", "archive.sqlite"), ref);
    await left.command(`export ${changed}`);
    assert.match(
      await third.command(`apply ${changed}`, true),
      /Conflicting or unrecognized immutable history record/,
    );
    assert.equal((await third.read(ref)).raw, records[3]);
    assert.equal(await third.command("status"), beforeReject);
    assert.deepEqual(await third.search("Fresh tide gauges"), []);
    await third.session.reload();
    await assert.rejects(third.read(ref), /No such record/);
    assert.equal((await third.read(localRef)).raw, last);
    assert.equal(await readFile(leftFile, "utf8"), leftBytes);
    assert.equal(await readFile(rightFile, "utf8"), rightBytes);

    await left.command("enable");
    assert.match(await mirror.command("status"), /Capture: on for git:/);
    const other = path.join(dir, "separate");
    git("init", "-q", "--separate-git-dir", path.join(dir, "separate-admin"), other);
    const manager = SessionManager.create(other, path.join(dir, "separate-sessions"));
    const isolated = await openApp(other, path.join(dir, "left"), manager);
    apps.push(isolated);
    assert.match(await isolated.command("status"), /Capture: off for dir:/);
    await assert.rejects(isolated.read(ref), /No such record/);
    manager.appendMessage({ role: "user", content: "Unarchived plumage", timestamp: 1 });
    await emitCompletedTurn(isolated.session.extensionRunner, manager);
    await isolated.close();
    assert.ok(!(await left.command("status")).includes("dir:"));
    await left.command("disable");
  });

  test("captures active records at turn boundaries, pages original bytes, retains rewrites and rejects lossy imports", async () => {
    const manager = SessionManager.create(cwd, path.join(dir, "sessions"));
    const profile = path.join(dir, "profile");
    const app = await openApp(cwd, path.relative(process.cwd(), profile), manager);
    apps.push(app);
    manager.appendMessage({ role: "user", content: "Puffin manifest", timestamp: 1 });
    assert.match(await app.command("enable"), /Capture on/);
    const root = (await app.search("Puffin manifest")).find((h) =>
      h.snippet.includes("Puffin manifest"),
    )!;
    const source = manager.getSessionFile()!;
    const largeId = manager.appendCustomEntry("manifest", { data: "🐧".repeat(2500) });
    await emitCompletedTurn(app.session.extensionRunner, manager);
    const bytes = await readFile(source);
    const child = (await app.read(root.ref)).children[0];
    const page = await app.read(child);
    assert.ok(page.nextOffset && page.nextOffset <= 8192);
    assert.equal(Buffer.byteLength(page.raw), page.nextOffset);
    const rest = await app.read(child, page.nextOffset);
    const original = page.raw + rest.raw;
    const line = bytes
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .find((s) => JSON.parse(s).id === largeId);
    assert.equal(original, line + "\n");
    assert.equal(rest.nextOffset, null);
    await assert.rejects(
      app.read(child, Buffer.from(original).indexOf("🐧") + 1),
      /UTF-8 page boundary/,
    );
    await assert.rejects(app.read(child, Buffer.byteLength(original) + 1), /UTF-8 page boundary/);
    const archive = path.join(profile, "history-native", "archive.sqlite");
    await chmod(archive, 0o644);
    assert.match(await app.command("status", true), /Unsafe archive file/);
    await app.command("disable");
    await chmod(archive, 0o600);
    const copy = path.join(dir, "rewrite.jsonl");
    await writeFile(copy, bytes.toString("utf8").replace("🐧", "🦤"));
    assert.match(await app.command(`import ${copy}`), /2 new records/);
    const variants = (await app.read(root.ref)).children;
    assert.equal(variants.length, 2);
    assert.ok(variants.includes(child));
    assert.equal((await app.read(child)).raw, page.raw);
    const before = await app.command("status");
    const extra =
      JSON.stringify({ type: "custom", id: "gannet", parentId: largeId, data: "new feather" }) +
      "\n";
    await appendFile(copy, extra);
    await appendFile(copy, Buffer.from([0xff, 10]));
    assert.match(await app.command(`import ${copy}`, true), /byte \d+: invalid UTF-8/);
    assert.equal(await app.command("status"), before);
    assert.deepEqual(await readFile(source), bytes);
    await writeFile(copy, (await readFile(copy)).subarray(0, -2));
    assert.match(await app.command(`import ${copy}`), /1 new records/);

    const tip = page.children[0];
    const id = manager.appendCustomEntry("late", { note: "tide table" });
    await emitCompletedTurn(app.session.extensionRunner, manager);
    await app.close();
    const alias = path.join(dir, "current.jsonl");
    await symlink(source, alias);
    const resumed = await openApp(cwd, profile, SessionManager.open(alias));
    apps.push(resumed);
    assert.deepEqual((await resumed.read(tip)).children, []);
    await resumed.command("enable");
    const late = (await resumed.read(tip)).children[0];
    assert.equal(JSON.parse((await resumed.read(late)).raw).id, id);

    // Observe shutdown from an ephemeral session before the resumed start can repair a torn line.
    const one = JSON.stringify({
      type: "custom",
      id: "tern",
      parentId: id,
      data: "last landing",
    });
    const two = JSON.stringify({
      type: "custom",
      id: "nest",
      parentId: "tern",
      data: "safe arrival",
    });
    await appendFile(source, one + "\n" + two.slice(0, 8));
    const tail = (await stat(source)).size - 8;
    await resumed.close();
    assert.ok(
      resumed.notices.some((n) => n.message.includes(`waiting for complete JSONL at byte ${tail}`)),
    );
    const observer = await openApp(cwd, profile);
    apps.push(observer);
    const tern = (await observer.read(late)).children;
    const landed = (await Promise.all(tern.map((ref) => observer.read(ref)))).find(
      (r) => r.raw === one + "\n",
    )!;
    assert.deepEqual(landed.children, []);
    await appendFile(source, two.slice(8) + "\n");
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const after = await openApp(
      cwd,
      profile,
      SessionManager.open(source),
      async (_request, signal) => {
        began();
        await new Promise<void>((resolve) =>
          signal!.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("generation interrupted");
      },
    );
    apps.push(after);
    const nest = (await after.read(landed.ref)).children[0];
    assert.equal((await after.read(nest)).raw, two + "\n");
    const generating = after.session.prompt("Interrupt this puffin.");
    await started;
    await Promise.all([after.session.abort(), generating]);
    assert.ok(!after.notices.some((n) => n.type === "error"));
    let pending = (await after.read(nest)).children;
    let interrupted = false;
    while (pending.length) {
      const page = await after.read(pending[0]);
      interrupted ||= JSON.parse(page.raw).message?.stopReason === "aborted";
      pending = page.children;
    }
    assert.ok(interrupted, "aborted record captured before shutdown");
    await rename(
      path.join(profile, "history-native/archive.sqlite"),
      path.join(profile, "saved.sqlite"),
    );
    await after.close();
    assert.ok(after.notices.some((n) => n.type === "error" && n.message.includes("No archive")));
    await observer.command("disable");
  });

  test("shutdown stops an admitted import before releasing its writer lock", async () => {
    const profile = path.join(dir, "profile");
    const app = await openApp(cwd, profile);
    apps.push(app);
    await app.command("enable");
    const source = path.join(dir, "held.jsonl");
    await writeFile(source, (await puffinRecords(cwd, path.join(dir, "sessions"))).join(""));
    const db = new DatabaseSync(path.join(profile, "history-native", "archive.sqlite"));
    const births = channel("child_process");
    let spawned!: (child: ChildProcess) => void;
    const started = new Promise<ChildProcess>((resolve) => {
      spawned = resolve;
    });
    const observe = (event: unknown) => {
      const child = (event as { process: ChildProcess }).process;
      child.once("spawn", () => {
        if (child.spawnargs.some((s) => s.endsWith("/history/worker.mjs"))) spawned(child);
      });
    };
    db.exec("BEGIN IMMEDIATE");
    births.subscribe(observe);
    try {
      const importing = app.session.prompt(`/history import ${source}`, { source: "interactive" });
      const child = await started;
      await app.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
      await importing;
      assert.notEqual(child.signalCode, null);
    } finally {
      births.unsubscribe(observe);
      db.close();
    }
    const next = await openApp(cwd, profile);
    apps.push(next);
    assert.deepEqual(await next.search("amber beacon"), []);
    assert.match(await next.command(`import ${source}`), /5 new records/);
  });
});

/** Pi writes the real branches; format a separate copy of the tool line so reserialization fails byte checks. */
async function puffinRecords(cwd: string, sessions: string) {
  const m = SessionManager.create(cwd, sessions);
  const timestamp = 1700000000000;
  const root = m.appendMessage({
    role: "user",
    content: "Why did the puffin release stop?",
    timestamp,
  });
  m.appendMessage({
    ...assistantMessage(""),
    stopReason: "toolUse",
    content: [
      { type: "toolCall", name: "bash", id: "call-reef", arguments: { command: "check beacon" } },
    ],
  });
  m.appendMessage({
    role: "toolResult",
    toolCallId: "call-reef",
    toolName: "bash",
    content: [
      { type: "text", text: 'Amber beacon failed: reef offline.\n  Café 🐧\t"port 7"  \n' },
    ],
    details: { code: 17 },
    isError: true,
    timestamp,
  });
  m.branch(root);
  m.appendMessage({
    role: "user",
    content: "On this branch, just count the guillemots.",
    timestamp,
  });
  const lines = (await readFile(m.getSessionFile()!, "utf8")).trimEnd().split("\n");
  return lines.map((s, i) => (i === 3 ? `  ${s.replace("Café", "Caf\\u00e9")} \t\r\n` : s + "\n"));
}

/** A second native client cannot edit/delete a GOS member. It can insert a row
 * with a mistaken ref; a receiver must reject that otherwise real payload. */
function insertInvalidObservation(file: string, ref: string) {
  const db = new DatabaseSync(file, { allowExtension: true });
  try {
    db.loadExtension(createRequire(import.meta.url)("@sqliteai/sqlite-sync").getExtensionPath());
    const select = db.prepare("SELECT raw FROM records WHERE ref=?");
    const original = select.get(ref);
    assert.ok(original);
    assert.throws(() => db.prepare("UPDATE records SET raw=X'7B7D' WHERE ref=?").run(ref));
    assert.throws(() => db.prepare("DELETE FROM records WHERE ref=?").run(ref));
    assert.deepEqual(select.get(ref), original);
    assert.equal(
      db
        .prepare(
          "INSERT INTO records(ref,context,header,parent,seq,raw) SELECT ?,context,header,parent,seq,raw FROM records WHERE ref=?",
        )
        .run("0".repeat(64), ref).changes,
      1,
    );
  } finally {
    db.close();
  }
}

type Page = {
  raw: string;
  ref: string;
  header: string;
  parent: string | null;
  children: string[];
  nextOffset: number | null;
};

/** Dispatch commands through Pi and call the session's active tools with the real extension context. */
async function openApp(
  cwd: string,
  profile: string,
  manager = SessionManager.inMemory(cwd),
  reply?: Parameters<typeof scriptedProvider>[1],
) {
  process.env.PI_CODING_AGENT_DIR = profile;
  const failures: unknown[] = [];
  const notices: { message: string; type?: string }[] = [];
  const resources = await createPiResources(cwd, profile, [
    history,
    scriptedProvider(
      fixtureModel,
      reply ??
        (() => {
          failures.push("Unexpected model request");
          throw new Error("Unexpected model request");
        }),
    ),
  ]);
  const { session } = await createAgentSession({
    ...resources,
    sessionManager: manager,
    model: fixtureModel,
    tools: ["history_search", "history_read"],
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await resources.settingsManager.flush();
      assert.deepEqual(failures, []);
    } finally {
      session.dispose();
    }
  }
  try {
    initTheme("dark", false);
    const ui = uiBoundary(
      {
        theme: session.extensionRunner.getUIContext().theme,
        notify: (message, type) => notices.push({ message, type }),
      },
      failures,
    );
    await session.bindExtensions({
      mode: "tui",
      uiContext: ui,
      onError: (error) => failures.push(error),
    });
    async function tool(name: string, args: Record<string, unknown>) {
      const active = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(active);
      const result = await active.execute("test-call", args);
      return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    }
    return {
      session,
      close,
      notices,
      async command(args: string, expectError = false) {
        const n = notices.length;
        await session.prompt(`/history ${args}`, { source: "interactive" });
        assert.deepEqual(failures, []);
        assert.equal(notices.length, n + 1);
        const notice = notices[n];
        assert.equal(notice.type === "error", expectError, notice.message);
        return notice.message;
      },
      async search(query: string): Promise<{ ref: string; snippet: string }[]> {
        return JSON.parse(await tool("history_search", { query }));
      },
      async read(ref: string, offset?: number): Promise<Page> {
        return JSON.parse(await tool("history_read", { ref, offset }));
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
