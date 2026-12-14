import assert from "node:assert/strict";
import fs from "node:fs";
import {
  appendFile,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ingestFile, openArchive } from "../../extensions/session-history/archive.js";

const piId = "tern-notebook";
const timestamp = "2026-03-01T04:05:06.789Z";

describe("session history source evidence", () => {
  let directory: string;
  let database: string;
  let db: DatabaseSync;
  let source: string;
  let project: { projectId: string; checkout: string; branch: string };

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "tau-history-sources-")));
    database = path.join(directory, "private", "history.sqlite");
    db = openArchive(database);
    source = path.join(directory, "tern.jsonl");
    project = { projectId: "wetland", checkout: directory, branch: "marsh" };
  });

  afterEach(async () => {
    try {
      db?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  for (const order of ["move-first", "replacement-first"]) {
    test(`continues moves and aliases while indexing copies separately (${order})`, async () => {
      const manager = SessionManager.create(directory, directory, { id: piId });
      const root = manager.appendMessage({ role: "user", content: "shorebird", timestamp: 0 });
      const original = manager.getSessionFile()!;
      const beginning = await readFile(original);
      await ingestFile(db, original, async () => project);
      const copy = original;
      const moved = path.join(directory, "moved.jsonl");
      const alias = path.join(directory, "alias.jsonl");
      await rename(original, moved);
      // Both names already exist when the scan begins, no matter which it visits first.
      await copyFile(moved, copy);
      await link(moved, alias);
      const continued = SessionManager.open(moved, directory);
      const leaf = continued.appendMessage({ role: "user", content: "sandpiper", timestamp: 1 });
      const longer = await readFile(moved);
      for (const file of order === "move-first" ? [moved, copy] : [copy, moved])
        await ingestFile(db, file, async () => project, file === moved ? piId : undefined);
      await ingestFile(db, alias, async () => project, piId);
      assert.equal(rows(db, "SELECT id FROM sessions").length, 2);
      const forkKey = String(
        rows(db, "SELECT id FROM sessions WHERE id<>? AND pi_id=?", piId, piId)[0][0],
      );
      assert.deepEqual(rows(db, "SELECT id FROM entries WHERE session_id=? ORDER BY seq", piId), [
        [root],
        [leaf],
      ]);
      assert.deepEqual(
        rows(db, "SELECT id FROM entries WHERE session_id=? ORDER BY seq", forkKey),
        [[root]],
      );
      assert.deepEqual(await readFile(copy), beginning);

      const fork = SessionManager.open(copy, directory);
      const forkLeaf = fork.appendMessage({ role: "user", content: "godwit", timestamp: 2 });
      const forkBytes = await readFile(copy);
      await ingestFile(db, copy, async () => project, piId);
      assert.deepEqual(rows(db, "SELECT session_id FROM entries WHERE id=?", forkLeaf), [
        [forkKey],
      ]);
      assert.deepEqual(await readFile(copy), forkBytes);
      const otherCwd = path.join(directory, "other-colony");
      await mkdir(otherCwd);
      const other = SessionManager.create(otherCwd, otherCwd, { id: piId });
      const unrelated = other.appendMessage({ role: "user", content: "plover", timestamp: 3 });
      const unrelatedBytes = await readFile(other.getSessionFile()!);
      const forkMoved = path.join(directory, "fork-moved.jsonl");
      await rename(copy, forkMoved);
      await rename(other.getSessionFile()!, copy);
      await ingestFile(db, copy, async (cwd, identity) => {
        assert.equal(cwd, otherCwd);
        assert.deepEqual(identity, { id: piId, cwd, timestamp: other.getHeader()!.timestamp });
        return { ...project, projectId: "colony", checkout: otherCwd };
      });
      const survivingFork = SessionManager.open(forkMoved, directory);
      const survivingLeaf = survivingFork.appendMessage({
        role: "user",
        content: "avocet",
        timestamp: 4,
      });
      await ingestFile(db, forkMoved, async () => project);
      assert.deepEqual(rows(db, "SELECT session_id FROM entries WHERE id=?", survivingLeaf), [
        [forkKey],
      ]);
      assert.deepEqual(rows(db, "SELECT pi_id, project_id FROM sessions ORDER BY project_id"), [
        [piId, "colony"],
        [piId, "wetland"],
        [piId, "wetland"],
      ]);
      assert.deepEqual(rows(db, "SELECT seq,parent_id FROM entries WHERE id=?", unrelated), [
        [1, null],
      ]);
      assert.deepEqual(rows(db, "SELECT session_id FROM search WHERE search MATCH 'godwit'"), [
        [forkKey],
      ]);
      assert.deepEqual(rows(db, "SELECT session_id FROM search WHERE search MATCH 'sandpiper'"), [
        [piId],
      ]);
      assert.deepEqual(
        rows(
          db,
          "SELECT session_id FROM search WHERE search MATCH 'shorebird' ORDER BY session_id",
        ),
        [piId, forkKey].sort().map((id) => [id]),
      );
      assert.deepEqual(await readFile(moved), longer);
      assert.deepEqual(await readFile(copy), unrelatedBytes);
    });
  }

  test("rechecks the whole prefix, keeping in-place rewrites and Pi migrations in the same archive session", async () => {
    const padding = JSON.stringify({
      type: "custom",
      id: "nest",
      parentId: "root",
      data: "🪶".repeat(20_000),
    });
    const initial = [header(directory), message("root", null, "yellowlegs"), padding, ""].join(
      "\n",
    );
    await writeFile(source, initial);
    await ingestFile(db, source, async () => project);
    const changed =
      initial.replace("yellowlegs", "turnstones") + message("tail", "nest", "oystercatcher") + "\n";
    await writeFile(source, changed);
    await ingestFile(db, source, async () => project);
    assert.deepEqual(rows(db, "SELECT id FROM sessions"), [[piId]]);
    assert.deepEqual(rows(db, "SELECT seq, raw_json FROM entries ORDER BY seq"), [
      [1, message("root", null, "turnstones")],
      [2, padding],
      [3, message("tail", "nest", "oystercatcher")],
    ]);
    assert.deepEqual(rows(db, "SELECT seq FROM search WHERE search MATCH 'yellowlegs'"), []);
    assert.deepEqual(
      rows(
        db,
        "SELECT seq FROM search WHERE search MATCH 'turnstones OR oystercatcher' ORDER BY seq",
      ),
      [[1], [3]],
    );
    assert.equal(await readFile(source, "utf8"), changed);

    const replacement = path.join(directory, "rewrite");
    const recalled = JSON.stringify({
      type: "message",
      id: "result",
      parentId: "root",
      timestamp,
      message: {
        role: "toolResult",
        toolName: "history_read",
        content: [{ type: "text", text: "recursive" }],
      },
    });
    const mixed = JSON.stringify({
      type: "message",
      id: "mixed",
      parentId: "result",
      message: {
        role: "assistant",
        content: [
          null,
          "eider",
          42,
          { type: "text", text: ["puffin"] },
          { type: "thinking", thinking: "petrel" },
          { type: "text", text: "solitary" },
        ],
      },
    });
    await writeFile(
      replacement,
      `${header(directory)}\n${message("root", null, "dunlin")}\n${recalled}\n${mixed}\n`,
    );
    await rename(replacement, source);
    await ingestFile(db, source, async () => project);
    const replacementKey = String(
      rows(db, "SELECT id FROM sessions WHERE id<>? AND pi_id=?", piId, piId)[0][0],
    );
    assert.deepEqual(rows(db, "SELECT session_id FROM search WHERE search MATCH 'solitary'"), [
      [replacementKey],
    ]);
    assert.deepEqual(
      rows(
        db,
        "SELECT session_id FROM search WHERE search MATCH 'turnstones OR oystercatcher' ORDER BY seq",
      ),
      [[piId], [piId]],
    );
    assert.deepEqual(rows(db, "SELECT raw_json FROM entries WHERE id='mixed'"), [[mixed]]);
    assert.deepEqual(
      rows(db, "SELECT seq FROM search WHERE search MATCH 'eider OR puffin OR petrel'"),
      [],
    );
    assert.deepEqual(rows(db, "SELECT raw_json FROM entries WHERE id='result'"), [[recalled]]);
    assert.deepEqual(rows(db, "SELECT seq FROM search WHERE search MATCH 'recursive'"), []);

    const legacy = path.join(directory, "legacy.jsonl");
    const v1 = `${header(directory, 1, "old-tern")}\n${JSON.stringify({ type: "message", timestamp, message: { role: "user", content: "tattler", timestamp: 0 } })}\n`;
    await writeFile(legacy, v1);
    await ingestFile(db, legacy, async () => project);
    assert.equal(await readFile(legacy, "utf8"), v1);
    assert.deepEqual(rows(db, "SELECT id FROM entries WHERE session_id='old-tern'"), [["line:1"]]);
    const migrated = SessionManager.open(legacy, directory);
    const migratedBytes = await readFile(legacy);
    assert.notEqual(migrated.getEntries()[0].id, "line:1");
    await ingestFile(db, legacy, async () => project);
    assert.deepEqual(rows(db, "SELECT id FROM entries WHERE session_id='old-tern'"), [
      [migrated.getEntries()[0].id],
    ]);
    assert.deepEqual(rows(db, "SELECT session_id FROM search WHERE search MATCH 'tattler'"), [
      ["old-tern"],
    ]);
    assert.deepEqual(await readFile(legacy), migratedBytes);
  });

  test("keeps earlier evidence when an inode's birth time changes or cannot identify a rewrite", async (t) => {
    // Inode recycling and missing birth times cannot be forced portably; vary only the
    // observed birth time, leaving the filesystem, Pi records, and database real.
    let birth = 1n;
    function withBirth(original: typeof fs.fstatSync | typeof fs.lstatSync) {
      return (...args: unknown[]) => {
        const stat = Reflect.apply(original, fs, args) as fs.Stats | fs.BigIntStats | undefined;
        if (stat && "birthtimeNs" in stat) stat.birthtimeNs = birth;
        return stat;
      };
    }
    const fstat = t.mock.method(fs, "fstatSync", withBirth(fs.fstatSync));
    const lstat = t.mock.method(fs, "lstatSync", withBirth(fs.lstatSync));
    syncBuiltinESMExports();
    try {
      const route = async () => project;
      const original = `${header(directory)}\n${message("root", null, "gannet")}\n`;
      await writeFile(source, original);
      await ingestFile(db, source, route);
      birth = 2n;
      await appendFile(source, `${message("tail", "root", "guillemot")}\n`);
      await ingestFile(db, source, route);
      assert.equal(rows(db, "SELECT session_id FROM search WHERE search MATCH 'gannet'").length, 2);
      assert.notEqual(rows(db, "SELECT session_id FROM entries WHERE id='tail'")[0][0], piId);

      birth = 0n;
      await writeFile(source, `${header(directory)}\n${message("root", null, "kittiwake")}\n`);
      await ingestFile(db, source, route);
      await appendFile(source, `${message("extra", "root", "skua")}\n{"unfinished"`);
      await ingestFile(db, source, route);
      await ingestFile(db, source, route);
      const unknownKey = rows(db, "SELECT session_id FROM entries WHERE id='extra'")[0][0];
      assert.deepEqual(rows(db, "SELECT session_id FROM search WHERE search MATCH 'kittiwake'"), [
        [unknownKey],
      ]);
      const unframed = `${header(directory)}\n${message("root", null, "fulmar")}`;
      await writeFile(source, unframed);
      await ingestFile(db, source, route);
      await ingestFile(db, source, route);
      assert.equal(await readFile(source, "utf8"), unframed);
      assert.notEqual(
        rows(db, "SELECT session_id FROM search WHERE search MATCH 'fulmar'")[0][0],
        unknownKey,
      );
      assert.deepEqual(rows(db, "SELECT session_id FROM search WHERE search MATCH 'skua'"), [
        [unknownKey],
      ]);
      assert.equal(rows(db, "SELECT id FROM sessions").length, 4);

      const headerOnly = path.join(directory, "header-only.jsonl");
      await writeFile(headerOnly, header(directory, 3, "empty-nest"));
      await ingestFile(db, headerOnly, route);
      await ingestFile(db, headerOnly, route);
      assert.deepEqual(rows(db, "SELECT id FROM sessions WHERE pi_id='empty-nest'"), [
        ["empty-nest"],
      ]);
    } finally {
      fstat.mock.restore();
      lstat.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test("preserves valid EOF evidence and indexes later valid lines beyond corrupt complete records", async () => {
    const first = message("root", null, "snipe");
    const last = `  ${message("leaf", "root", "🐣 curlew")} `;
    const afterFirst = Buffer.from(`${header(directory)}\r\n${first}\r\n`);
    const data = Buffer.concat([
      afterFirst,
      Buffer.from("{broken}\r\n"),
      Buffer.from([255, 10]),
      Buffer.from(`${message("root", null, "duplicate")}\n\n${last}`),
    ]);
    await writeFile(source, data);
    const route = async () => project;
    const issues = await ingestFile(db, source, route);
    assert.equal(issues?.issues, 3);
    assert.equal(issues.firstIssue.offset, afterFirst.length);
    assert.deepEqual(rows(db, "SELECT seq,raw_json FROM entries ORDER BY seq"), [
      [1, first],
      [6, last],
    ]);
    assert.deepEqual(await readFile(source), data);

    // Whitespace before the eventual separator is part of the record, even if an earlier read
    // saw the same JSON object and its file had not yet written the newline.
    const tail = Buffer.from(`${message("chick", "leaf", "🐣 whimbrel")}\n`);
    const split = tail.indexOf(Buffer.from("🐣")) + 1;
    await appendFile(source, Buffer.concat([Buffer.from("  \r\n"), tail.subarray(0, split)]));
    assert.equal((await ingestFile(db, source, route))?.issues, 3);
    assert.deepEqual(rows(db, "SELECT seq,raw_json FROM entries ORDER BY seq"), [
      [1, first],
      [6, last + "  "],
    ]);
    await appendFile(source, tail.subarray(split));
    assert.equal((await ingestFile(db, source, route))?.issues, 3);
    assert.deepEqual(
      rows(db, "SELECT seq FROM search WHERE search MATCH 'curlew OR whimbrel' ORDER BY seq"),
      [[6], [7]],
    );
    assert.deepEqual(rows(db, "SELECT id FROM sessions"), [[piId]]);
    assert.deepEqual(await readFile(source), Buffer.concat([data, Buffer.from("  \r\n"), tail]));
    const unsupported = path.join(directory, "future.jsonl");
    await writeFile(unsupported, `${header(directory, 42)}\n`);
    await assert.rejects(ingestFile(db, unsupported, route), /unsupported Pi session header/);
  });

  test("uses Pi's first parsed entry rule without losing preamble offsets or prefix evidence", async () => {
    const preamble = " \r\nnot-json\r\nfalse\n";
    const original = `${preamble}${header(directory)}\r\n${message("root", null, "shelduck")}\r\n`;
    await writeFile(source, original);
    const opened = SessionManager.open(source, directory);
    assert.equal(opened.getSessionId(), piId);
    assert.deepEqual(
      opened.getEntries().map((entry) => entry.id),
      ["root"],
    );
    const issue = { issues: 2, firstIssue: { offset: 3, reason: "Malformed JSONL record" } };
    assert.deepEqual(await ingestFile(db, source, async () => project), issue);
    const tail = `${message("tail", "root", "teal")}\n`;
    await appendFile(source, tail);
    assert.deepEqual(await ingestFile(db, source, async () => project), issue);
    assert.deepEqual(rows(db, "SELECT seq,id FROM entries ORDER BY seq"), [
      [4, "root"],
      [5, "tail"],
    ]);
    assert.equal(await readFile(source, "utf8"), original + tail);

    const invalid = path.join(directory, "no-header.jsonl");
    await writeFile(invalid, `\nnot-json\n[]\n${original}`);
    assert.throws(() => SessionManager.open(invalid, directory), /not a valid/);
    await assert.rejects(
      ingestFile(db, invalid, async () => project),
      /Expected a JSON object at byte 10/,
    );
  });

  test("serializes two writers and will not capture a retargeted active session symlink", async () => {
    const peer = openArchive(database);
    let entered!: () => void;
    const routing = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const proceed = new Promise<void>((resolve) => (release = resolve));
    const original = `${header(directory)}\n${message("root", null, "dowitcher")}\n`;
    await writeFile(source, original);
    const selected = path.join(directory, "selected.jsonl");
    await symlink(source, selected);
    assert.equal(SessionManager.open(selected, directory).getSessionId(), piId);
    const stale = ingestFile(
      db,
      selected,
      async () => {
        entered();
        await proceed;
        return project;
      },
      piId,
    );
    const rejected = assert.rejects(stale, /Session changed during ingestion/);
    try {
      await Promise.race([routing, rejected]);
      const replacement = path.join(directory, "replacement.jsonl");
      const next = original + `${message("new", "root", "redshank")}\n`;
      await writeFile(replacement, next);
      const redirect = path.join(directory, "redirect");
      await symlink(replacement, redirect);
      await rename(redirect, selected);
      await assert.rejects(
        ingestFile(db, selected, async () => assert.fail("Routed a discovered symlink")),
        { code: "ELOOP" },
      );
      let routed = 0;
      let bothReady!: () => void;
      const ready = new Promise<void>((resolve) => (bothReady = resolve));
      const captures = [db, peer].map((connection) =>
        ingestFile(connection, replacement, async () => {
          if (++routed === 2) bothReady();
          await proceed;
          return project;
        }),
      );
      try {
        await Promise.race([ready, ...captures]);
        assert.equal(routed, 2);
      } finally {
        release();
        await Promise.all(captures);
      }
      await rejected;
      let calls = 0;
      await ingestFile(
        db,
        selected,
        async (cwd, identity) => {
          calls++;
          assert.equal(cwd, directory);
          assert.deepEqual(identity, { cwd, id: piId, timestamp });
          return undefined;
        },
        piId,
      );
      assert.equal(calls, 1);
      assert.deepEqual(rows(db, "SELECT branch FROM provenance"), [[null]]);
      await ingestFile(db, selected, async () => project, piId);
      assert.deepEqual(rows(db, "SELECT branch FROM provenance"), [[project.branch]]);
      const unexpectedRoute = async () =>
        assert.fail("An unchanged no-op should not resolve routing");
      await ingestFile(db, replacement, unexpectedRoute);
      await ingestFile(db, selected, unexpectedRoute, piId);
      await assert.rejects(
        ingestFile(db, selected, unexpectedRoute, "not-the-id"),
        /ID does not match/,
      );
      assert.deepEqual(rows(db, "SELECT id FROM entries ORDER BY seq"), [["root"], ["new"]]);
      assert.deepEqual(rows(db, "SELECT count(*) FROM search WHERE search MATCH 'redshank'"), [
        [1],
      ]);
      assert.deepEqual(rows(db, "SELECT id FROM sessions"), [[piId]]);
      assert.equal(await readFile(source, "utf8"), original);
      assert.equal(await readFile(selected, "utf8"), next);
    } finally {
      release();
      try {
        await rejected;
      } finally {
        peer.close();
      }
    }
  });
});

function rows(db: DatabaseSync, sql: string, ...args: string[]) {
  return db
    .prepare(sql)
    .all(...args)
    .map((row) => Object.values(row));
}

function header(cwd: string, version = 3, id = piId) {
  return JSON.stringify({ type: "session", version, id, timestamp, cwd });
}

function message(id: string, parentId: string | null, content: string) {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "user", content, timestamp: 0 },
  });
}
