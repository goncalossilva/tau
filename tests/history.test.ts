import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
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

const native = process.env.TAU_HISTORY_TEST_ASSETS;
let replicaStarted: number | undefined;
const needsAssets = {
  skip: native
    ? false
    : "set TAU_HISTORY_TEST_ASSETS to the verified offline Memory + GGUF fixtures",
};

describe("history", () => {
  let dir: string;
  let cwd: string;
  let prior: string | undefined;
  let priorAssets: string | undefined;
  let apps: Awaited<ReturnType<typeof openApp>>[];

  beforeEach(async () => {
    apps = [];
    dir = await mkdtemp(path.join(os.tmpdir(), "puffin-history-"));
    cwd = path.join(dir, "reef");
    await mkdir(cwd);
    prior = process.env.PI_CODING_AGENT_DIR;
    priorAssets = process.env.TAU_HISTORY_ASSETS;
    process.env.TAU_HISTORY_ASSETS = native ?? path.join(dir, "missing-assets");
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
      if (priorAssets === undefined) delete process.env.TAU_HISTORY_ASSETS;
      else process.env.TAU_HISTORY_ASSETS = priorAssets;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("shows scope and setup without creating an archive or fetching assets", async () => {
    process.env.TAU_HISTORY_ASSETS = path.join(dir, "not installed");
    const app = await openApp(cwd, path.join(dir, "profile"));
    apps.push(app);
    assert.match(await app.command("status"), /Capture: off for dir:.*reef/);
    assert.match(await app.command("enable", true), /Missing local assets.*setup.sh/);
    await assert.rejects(stat(path.join(dir, "profile", "history-memory")), { code: "ENOENT" });
    await mkdir(path.join(dir, "profile"), { recursive: true });
    await chmod(path.join(dir, "profile"), 0o777);
    assert.match(await app.command("status", true), /Unsafe archive ancestor/);
  });

  test(
    "offline worktree replicas exchange original tool evidence and divergent branch links with repeat delivery",
    // Allow headroom on macOS for native model initialization and replica reindexing.
    { ...needsAssets, timeout: process.platform === "darwin" ? 120_000 : 60_000 },
    async (t) => {
      replicaStarted = performance.now();
      t.after(() => {
        replicaStarted = undefined;
      });
      phase("prepare Git and Pi fixtures");
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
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
      const wt = path.join(dir, "tide pool");
      git("worktree", "add", "-q", "-b", "tide", wt);
      const records = await puffinRecords(cwd, path.join(dir, "sources"));
      const leftFile = path.join(dir, "left.jsonl"),
        rightFile = path.join(dir, "right.jsonl");
      const leftBytes = records.slice(0, 4).join(""),
        rightBytes = [records[0], records[1], records[4]].join("");
      await writeFile(leftFile, leftBytes);
      await writeFile(rightFile, rightBytes);
      const left = await openApp(cwd, path.join(dir, "left"));
      apps.push(left);
      const right = await openApp(wt, path.join(dir, "right"));
      apps.push(right);
      assert.match(await left.command(`import ${leftFile}`), /4 new records/);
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
        assert.match(await app.command(`apply ${file}`), /5 verified records/);
        assert.match(await app.command(`apply ${file}`), /5 verified records, 0 locally reindexed/);
        const hits = await app.search("amber beacon");
        const result = await app.read(hits[0].ref);
        assert.equal(result.raw, records[3]);
        assert.ok(
          (await app.search("why did the signal light fail?")).some((h) => h.ref === result.ref),
        );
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
      const local = path.join(dir, "notes, archive"),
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
      await writeFile(path.join(inbox, "2.jsonl"), leftBytes);
      await writeFile(path.join(inbox, "3\x1b.jsonl"), oldHeader + "\n?\n");
      assert.match(await harbor.command(`import ${leftFile}`, true), /outside current project/);
      const stopped = await harbor.command(`import ${inbox}`, true);
      assert.match(stopped, /1 files committed, 3 new records, 1 out of scope/);
      assert.ok(stopped.includes(`3\\u{1b}.jsonl: byte ${Buffer.byteLength(oldHeader) + 1}`));
      const [localHits, alsoLocal] = await Promise.all([
        harbor.search("amber beacon"),
        harbor.search("amber beacon"),
      ]);
      assert.deepEqual(new Set(alsoLocal.map((h) => h.ref)), new Set(localHits.map((h) => h.ref)));
      const localRef = localHits.find((h) => h.snippet.includes("amber beacon"))!.ref;
      const lastPage = await harbor.read(localRef);
      assert.equal(lastPage.raw, last); // v1, no final separator
      const firstPage = await harbor.read(lastPage.parent!);
      assert.equal(firstPage.raw, first + "\n");
      assert.equal(firstPage.parent, null);
      const forwarded = path.join(dir, "forwarded.payload");
      await right.command(`export ${forwarded}`);
      const third = await openApp(local, path.join(dir, "third"));
      apps.push(third);
      assert.match(await third.command(`apply ${forwarded}`), /8 verified records/);
      const localRefs = new Set([localRef, firstPage.ref, firstPage.header]);
      const localSearch = await third.search("amber beacon");
      assert.ok(
        localSearch.some((h) => h.ref === localRef) &&
          localSearch.every((h) => localRefs.has(h.ref)),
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
      const changed = path.join(dir, "edited.payload");
      phase("start native edit and payload encode");
      await exportEditedNote(forwarded, ref, changed);
      phase("end native edit and payload encode");
      assert.match(
        await third.command(`apply ${changed}`, true),
        /Conflicting or unrecognized immutable Memory record/,
      );
      assert.equal((await third.read(ref)).raw, records[3]);
      assert.equal(await readFile(leftFile, "utf8"), leftBytes);
      assert.equal(await readFile(rightFile, "utf8"), rightBytes);
    },
  );

  test(
    "captures active records at turn boundaries, pages original bytes, retains rewrites and rejects lossy imports",
    needsAssets,
    async () => {
      const manager = SessionManager.create(cwd, path.join(dir, "sessions"));
      const profile = path.join(dir, "profile");
      const app = await openApp(cwd, profile, manager);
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
      await app.command("disable");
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
      const resumed = await openApp(cwd, profile, SessionManager.open(source));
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
        resumed.notices.some((n) =>
          n.message.includes(`waiting for complete JSONL at byte ${tail}`),
        ),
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
        path.join(profile, "history-memory/archive.sqlite"),
        path.join(profile, "saved.sqlite"),
      );
      await after.close();
      assert.ok(after.notices.some((n) => n.type === "error" && n.message.includes("No archive")));
      await observer.command("disable");
    },
  );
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

/** A regular upstream Memory client may edit a note in place. Deliver that real changeset, not hand-crafted bytes. */
async function exportEditedNote(source: string, ref: string, destination: string) {
  const require = createRequire(import.meta.url);
  const db = new DatabaseSync(":memory:", { allowExtension: true });
  try {
    db.loadExtension(require("@sqliteai/sqlite-vector").getExtensionPath());
    db.loadExtension(require("@sqliteai/sqlite-sync").getExtensionPath());
    db.loadExtension(
      path.join(native!, process.platform === "darwin" ? "memory.dylib" : "memory.so"),
    );
    db.prepare("SELECT memory_enable_sync()").get();
    db.prepare("SELECT cloudsync_payload_apply(?)").get(await readFile(source));
    assert.equal(
      db.prepare("UPDATE dbmem_content SET value=value || ' ' WHERE path GLOB ?").run(`${ref}/*`)
        .changes,
      1,
    );
    const payload = db
      .prepare(
        "SELECT cloudsync_payload_encode(tbl,pk,col_name,col_value,col_version,db_version,site_id,cl,seq) AS payload FROM cloudsync_changes",
      )
      .get()?.payload;
    assert.ok(payload instanceof Uint8Array);
    await writeFile(destination, payload);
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

// Flush phase markers before entering a native operation; timeout reports alone
// cannot distinguish slow progress from a single blocked macOS worker.
function phase(name: string) {
  if (replicaStarted !== undefined)
    console.info(`[replica +${Math.round(performance.now() - replicaStarted)}ms] ${name}`);
}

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
      phase(`start ${path.basename(profile)} ${name}`);
      const result = await active.execute("test-call", args);
      phase(`end ${path.basename(profile)} ${name}`);
      return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    }
    return {
      session,
      close,
      notices,
      async command(args: string, expectError = false) {
        const n = notices.length;
        const step = `${path.basename(profile)} /history ${args.split(" ", 1)[0]}`;
        phase(`start ${step}`);
        await session.prompt(`/history ${args}`, { source: "interactive" });
        phase(`end ${step}`);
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
