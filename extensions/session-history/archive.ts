// Archive layout and lifecycle inspired by Gordon Brander's pi-archive (see LICENSE-MIT).
import { createHash, randomUUID, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ResolvedProject } from "./project.js";
import { assertPrivateStorage } from "./storage.mjs";

// Identify our database before changing a user-configured SQLite file.
const applicationId = 0x54415548; // TAUH
const schema = `
  CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL, pi_id TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '', header_json TEXT NOT NULL DEFAULT '{}');
  CREATE INDEX sessions_pi_id ON sessions(pi_id);
  CREATE TABLE entries(
    key TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL DEFAULT 0,
    id TEXT NOT NULL DEFAULT '', parent_id TEXT, type TEXT NOT NULL DEFAULT '', timestamp TEXT, role TEXT,
    raw_json TEXT NOT NULL DEFAULT '{}', UNIQUE(session_id,seq), UNIQUE(session_id,id)
  );
  CREATE INDEX entries_type_role ON entries(type,role);
  CREATE VIRTUAL TABLE search USING fts5(text, session_id UNINDEXED, seq UNINDEXED);
  CREATE TABLE provenance(session_id TEXT PRIMARY KEY NOT NULL, checkout TEXT NOT NULL, branch TEXT);
  CREATE TABLE checkpoints(session_id TEXT PRIMARY KEY NOT NULL, file TEXT NOT NULL, origin TEXT NOT NULL,
    inode TEXT NOT NULL, birth TEXT NOT NULL, stamp TEXT NOT NULL, bytes INTEGER NOT NULL,
    digest BLOB NOT NULL, seq INTEGER NOT NULL);
  CREATE INDEX checkpoints_inode ON checkpoints(inode,birth,origin);
  CREATE TABLE source_issues(session_id TEXT NOT NULL, seq INTEGER NOT NULL, offset INTEGER NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(session_id,seq)) WITHOUT ROWID;
`;

export function openArchive(file: string): DatabaseSync {
  if (file.toLowerCase().endsWith(".jsonl"))
    throw new Error("History database must not be a session file");
  file = assertPrivateStorage(file, true);
  let db = new DatabaseSync(file, { timeout: 4000 });
  try {
    if (db.prepare("PRAGMA application_id").get()!.application_id !== applicationId) {
      initializeArchive(db, file);
      // MEMORY is connection-local. Do not return the bootstrap connection to ingestion.
      db.close();
      db = new DatabaseSync(file, { timeout: 4000 });
    }
    if (db.prepare("PRAGMA user_version").get()!.user_version !== 1)
      throw new Error("Unsupported history database version");
    if (db.prepare("PRAGMA encoding").get()!.encoding !== "UTF-8")
      throw new Error("History database must use UTF-8 encoding");
    // WAL permits a reader during ingestion. It is an optimization, not a condition for
    // correctness: a concurrent opener may already have the lock needed to change modes.
    if (db.prepare("PRAGMA journal_mode").get()!.journal_mode !== "wal") {
      db.exec("PRAGMA busy_timeout=0");
      try {
        db.exec("PRAGMA journal_mode=WAL");
      } catch (error) {
        if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) !== 5) throw error;
      } finally {
        db.exec("PRAGMA busy_timeout=4000");
      }
    }
    return db;
  } catch (error) {
    if (db.isOpen) db.close();
    throw error;
  }
}

function initializeArchive(db: DatabaseSync, file: string) {
  const identity = db.prepare("PRAGMA application_id");
  const checkEmpty = (id: unknown) => {
    if (id !== 0 || lstatSync(file).size)
      throw new Error("History database path already contains another database");
  };
  // Read the identity under a shared lock before choosing a journal mode. A
  // peer cannot finish initialization or switch to WAL while we hold it.
  db.exec("BEGIN");
  const id = identity.get()!.application_id;
  if (id === applicationId) {
    db.exec("COMMIT");
    return;
  }
  checkEmpty(id);
  if (db.prepare("PRAGMA journal_mode=MEMORY").get()!.journal_mode !== "memory")
    throw new Error("Cannot initialize the empty history database");
  // Use SQLite's writer lock (not a read-lock upgrade) to serialize creation.
  db.exec("COMMIT; BEGIN IMMEDIATE");
  const lockedId = identity.get()!.application_id;
  if (lockedId !== applicationId) {
    checkEmpty(lockedId);
    // No evidence is written with an in-memory journal. A crash here can leave
    // an incomplete new archive; do not try to repair an unrecognized file.
    db.exec(`${schema} PRAGMA application_id=${applicationId}; PRAGMA user_version=1`);
  }
  db.exec("COMMIT");
}

type ArchiveProject = Pick<ResolvedProject, "projectId" | "checkout" | "branch">;
type HeaderIdentity = { id: string; cwd: string; timestamp?: string };
type Issue = { seq: number; offset: number; reason: string };
type Header = {
  identity: HeaderIdentity;
  version: number;
  raw: string;
  bytes: number;
  seq: number;
  hash: Hash;
  preamble: Issue[];
};
type Checkpoint = {
  session_id: string;
  stamp: string;
  bytes: number;
  digest: Uint8Array;
  seq: number;
};
type Source = {
  fd: number;
  size: number;
  file: string;
  inode: string;
  birth: string;
  stamp: string;
};
type CachedCheckpoint = { session_id: string; pi_id: string; branch: string | null };
type SourceIssues = { issues: number; firstIssue: { offset: number; reason: string } };

/** Inspect a snapshot through a regular read-only descriptor, never SessionManager.open (which may migrate it). */
export async function ingestFile(
  db: DatabaseSync,
  file: string,
  projectFor: (cwd: string, header: HeaderIdentity) => Promise<ArchiveProject | undefined>,
  liveId?: string,
): Promise<SourceIssues | undefined> {
  const requested = path.resolve(file);
  const active = liveId !== undefined;
  let fd: number;
  try {
    file = sourcePath(requested, active);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // Pi has not flushed yet, or the file moved.
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error("Not a regular session file");
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) throw new Error("Session file size exceeds safe byte offsets");
    if (!size) return;
    const inode = sourceInode(stat);
    const birth = sourceBirth(stat);
    const stamp = sourceStamp(stat);
    const source = { fd, size, file, inode, birth, stamp };
    const cached = birth
      ? (db
          .prepare(`SELECT c.session_id, s.pi_id, p.branch FROM checkpoints c
        JOIN sessions s ON s.id=c.session_id JOIN provenance p ON p.session_id=s.id
        WHERE c.inode=? AND c.birth=? AND c.stamp=?`)
          .get(inode, birth, stamp) as CachedCheckpoint | undefined)
      : undefined;
    if (cached) {
      requireLiveId(liveId, cached.pi_id);
      if (!active || cached.branch !== null) {
        requireSnapshot(requested, active, source);
        return sourceIssues(db, cached.session_id);
      }
    }
    const header = readHeader(fd, size);
    if (!header) return;
    const { id: piId, cwd, timestamp } = header.identity;
    requireLiveId(liveId, piId);
    const project = await projectFor(cwd, { ...header.identity });
    if (!project) return;
    const branch = active ? project.branch : null;
    const origin = JSON.stringify([piId, cwd, timestamp ?? null]);
    const check = db.prepare(`SELECT session_id, stamp, bytes, digest, seq FROM checkpoints
      WHERE inode=? AND birth=? AND origin=? ${birth ? "" : "AND file=?"}
      ORDER BY rowid DESC LIMIT 1`);
    const args = birth ? [inode, birth, origin] : [inode, birth, origin, file];
    const prior = check.get(...args) as Checkpoint | undefined;
    requireSnapshot(requested, active, source);
    const verified = birth && prior?.stamp === stamp ? undefined : verifyPrefix(fd, size, prior);

    // Hash ordinary appends before taking the writer lock. If another writer advanced the
    // checkpoint in the meantime, only its current checkpoint can authorize an append.
    db.exec("BEGIN IMMEDIATE");
    try {
      requireSnapshot(requested, active, source);
      const current = check.get(...args) as Checkpoint | undefined;
      let id: string;
      if (birth && current?.stamp === stamp) id = current.session_id;
      else {
        const prefix = sameCheckpoint(prior, current) ? verified : verifyPrefix(fd, size, current);
        // Without a birth time, only a verified prefix at this same path can continue. A
        // rewrite could be an inode reuse, so retain the earlier evidence separately.
        id = indexSnapshot(
          db,
          source,
          header,
          project,
          branch,
          origin,
          birth || prefix ? current : undefined,
          prefix,
        );
      }
      if (branch)
        db.prepare(
          "UPDATE provenance SET branch=? WHERE session_id=? AND checkout=? AND branch IS NULL",
        ).run(branch, id, project.checkout);
      const issues = sourceIssues(db, id);
      requireSnapshot(requested, active, source);
      db.exec("COMMIT");
      return issues;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

function indexSnapshot(
  db: DatabaseSync,
  source: Source,
  header: Header,
  project: ArchiveProject,
  branch: string | null,
  origin: string,
  prior: Checkpoint | undefined,
  verified: Hash | undefined,
): string {
  const { id: piId } = header.identity;
  const id = prior?.session_id ?? archiveId(db, piId);
  if (!prior) {
    db.prepare("INSERT INTO sessions(id,pi_id,project_id,header_json) VALUES(?,?,?,?)").run(
      id,
      piId,
      project.projectId,
      header.raw,
    );
    // Historical headers don't contain a branch; don't infer it from today's HEAD.
    db.prepare("INSERT INTO provenance(session_id,checkout,branch) VALUES(?,?,?)").run(
      id,
      project.checkout,
      branch,
    );
  }

  if (prior && !verified) {
    db.prepare(
      "DELETE FROM search WHERE rowid IN (SELECT rowid FROM entries WHERE session_id=?)",
    ).run(id);
    db.prepare("DELETE FROM entries WHERE session_id=?").run(id);
    db.prepare("DELETE FROM source_issues WHERE session_id=?").run(id);
    db.prepare("UPDATE sessions SET header_json=? WHERE id=?").run(header.raw, id);
  }
  if (!verified && header.preamble.length) {
    const insert = db.prepare("INSERT INTO source_issues VALUES(?,?,?,?)");
    for (const { seq, offset, reason } of header.preamble) insert.run(id, seq, offset, reason);
  }
  const hash = verified ?? header.hash;
  const { bytes, seq } = appendRecords(
    db,
    source.fd,
    source.size,
    id,
    header.version,
    hash,
    verified ? prior!.bytes : header.bytes,
    verified ? prior!.seq : header.seq,
  );
  db.prepare(`INSERT INTO checkpoints VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET file=excluded.file, stamp=excluded.stamp,
      bytes=excluded.bytes, digest=excluded.digest, seq=excluded.seq`).run(
    id,
    source.file,
    origin,
    source.inode,
    source.birth,
    source.stamp,
    bytes,
    hash.digest(),
    seq,
  );
  return id;
}

function archiveId(db: DatabaseSync, piId: string): string {
  const taken = db.prepare("SELECT 1 FROM sessions WHERE id=?");
  if (!taken.get(piId)) return piId;
  let id: string;
  do id = `~${randomUUID()}`;
  while (taken.get(id));
  return id;
}

function sameCheckpoint(prior: Checkpoint | undefined, current: Checkpoint | undefined) {
  if (!prior || !current) return prior === current;
  return (
    prior.session_id === current.session_id &&
    prior.stamp === current.stamp &&
    prior.bytes === current.bytes &&
    prior.seq === current.seq &&
    Buffer.from(prior.digest).equals(current.digest)
  );
}

function verifyPrefix(
  fd: number,
  size: number,
  checkpoint: Checkpoint | undefined,
): Hash | undefined {
  if (!checkpoint || checkpoint.bytes > size) return;
  const buf = Buffer.allocUnsafe(readSize);
  if (checkpoint.bytes < size) {
    readExactly(fd, buf, 1, checkpoint.bytes - 1);
    if (buf[0] !== 10) return; // Re-read a valid unframed record: it can gain trailing whitespace.
  }
  const hash = createHash("sha256");
  // A verified append still reads and hashes the entire prefix (but doesn't parse or index it).
  for (let offset = 0; offset < checkpoint.bytes; ) {
    const length = Math.min(buf.length, checkpoint.bytes - offset);
    readExactly(fd, buf, length, offset);
    hash.update(buf.subarray(0, length));
    offset += length;
  }
  if (hash.copy().digest().equals(checkpoint.digest)) return hash;
}

function appendRecords(
  db: DatabaseSync,
  fd: number,
  size: number,
  id: string,
  version: number,
  hash: Hash,
  bytes: number,
  seq: number,
) {
  const issue = db.prepare("INSERT INTO source_issues VALUES(?,?,?,?)");
  const insert = db.prepare(`
    INSERT INTO entries(key,session_id,seq,id,parent_id,type,timestamp,role,raw_json) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id,id) DO NOTHING
  `);
  const indexText = db.prepare("INSERT INTO search(rowid,text,session_id,seq) VALUES(?,?,?,?)");
  let parentV1 =
    version === 1 && seq > 0
      ? (db.prepare("SELECT id FROM entries WHERE session_id=? ORDER BY seq DESC LIMIT 1").get(id)
          ?.id ?? null)
      : null;
  for (const line of lines(fd, bytes, size)) {
    const item = parseRecord(line.body);
    if (!line.separator.length && ("reason" in item || !item.record)) break; // Unfinished EOF: retry on growth.
    hash.update(line.body).update(line.separator);
    bytes = line.end;
    seq++;
    if ("reason" in item) {
      issue.run(id, seq, line.start, item.reason);
      continue;
    }
    const entry = item.record;
    if (!entry) continue; // Blank line (still part of the prefix and physical sequence).
    const entryId = version === 1 ? `line:${seq}` : entry.id;
    const parent = version === 1 ? parentV1 : entry.parentId;
    if (
      !validString(entryId) ||
      (parent !== null && !validString(parent)) ||
      !validString(entry.type) ||
      entry.type === "session"
    ) {
      issue.run(id, seq, line.start, "Invalid Pi session entry");
      continue;
    }
    const key = createHash("sha256")
      .update(JSON.stringify([id, entryId]))
      .digest("hex");
    const message = entry.message;
    const role =
      message &&
      typeof message === "object" &&
      "role" in message &&
      typeof message.role === "string"
        ? message.role
        : null;
    const row = insert.run(
      key,
      id,
      seq,
      entryId,
      parent,
      entry.type,
      typeof entry.timestamp === "string" ? entry.timestamp : null,
      role,
      item.raw,
    );
    if (!row.changes) {
      issue.run(id, seq, line.start, "Duplicate Pi entry ID");
      continue;
    }
    if (version === 1) parentV1 = entryId;
    const text = searchableText(entry);
    if (text) indexText.run(row.lastInsertRowid, text, id, seq);
  }
  return { bytes, seq };
}

function sourceIssues(db: DatabaseSync, id: string): SourceIssues | undefined {
  const first = db
    .prepare(`SELECT offset, reason, count(*) OVER () AS issues FROM source_issues
    WHERE session_id=? ORDER BY seq LIMIT 1`)
    .get(id) as { offset: number; reason: string; issues: number } | undefined;
  if (first)
    return { issues: first.issues, firstIssue: { offset: first.offset, reason: first.reason } };
}

function requireLiveId(liveId: string | undefined, id: string) {
  if (liveId !== undefined && liveId !== id)
    throw new Error("Current session ID does not match the source header");
}

function sourceInode(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}`;
}
function sourceBirth(stat: BigIntStats) {
  // An unavailable birth time may be zero or a ctime fallback. If it tracks ctime,
  // newly observed changes look like new generations; they do not erase older evidence.
  return stat.birthtimeNs > 0n ? String(stat.birthtimeNs) : "";
}
function sourceStamp(stat: BigIntStats) {
  return `${sourceInode(stat)}:${sourceBirth(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
function sourcePath(requested: string, active: boolean) {
  // Pi can intentionally open a symlink with --session; do not follow a discovered leaf link.
  return active
    ? realpathSync(requested)
    : path.join(realpathSync(path.dirname(requested)), path.basename(requested));
}
function requireSnapshot(requested: string, active: boolean, source: Source): void {
  try {
    if (sourcePath(requested, active) === source.file) {
      const stat = lstatSync(source.file, { bigint: true, throwIfNoEntry: false });
      if (stat?.isFile() && sourceStamp(stat) === source.stamp) return;
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error;
  }
  throw new Error("Session changed during ingestion; retry on the next refresh");
}

// Adapted from pi-archive's extractTextContent. Raw evidence always includes non-text blocks too.
function searchableText(entry: Record<string, unknown>) {
  const source = entry.type === "message" ? entry.message : entry;
  if (!source || typeof source !== "object") return "";
  if (
    "role" in source &&
    source.role === "toolResult" &&
    "toolName" in source &&
    typeof source.toolName === "string" &&
    ["history_sql", "history_read", "history_branch"].includes(source.toolName)
  )
    return "";
  if ("summary" in source && typeof source.summary === "string") return source.summary;
  if ("role" in source && source.role === "bashExecution") {
    return ["command" in source && source.command, "output" in source && source.output]
      .filter((v) => typeof v === "string")
      .join("\n");
  }
  if (!("content" in source)) return "";
  const content = source.content;
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((block) => block?.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("\n")
      : "";
}

function readHeader(fd: number, size: number): Header | undefined {
  // Pi ignores blank and malformed lines, but does not skip a parsed non-header entry.
  // Count preamble bytes and physical line positions in the checkpoint too.
  const limit = 1024 * 1024;
  const hash = createHash("sha256");
  const preamble: Issue[] = [];
  let seq = -1;
  for (const line of lines(fd, 0, Math.min(size, limit))) {
    if (size > limit && !line.separator.length) break;
    seq++;
    hash.update(line.body).update(line.separator);
    const item = parseRecord(line.body, true);
    if ("reason" in item) {
      if (item.piEntry) throw new Error(`${item.reason} at byte ${line.start} (Pi session header)`);
      if (line.separator.length) preamble.push({ seq, offset: line.start, reason: item.reason });
      continue;
    }
    const header = item.record;
    if (!header) continue;
    const version = header.version === undefined ? 1 : header.version;
    if (
      header.type !== "session" ||
      !validString(header.id) ||
      !validString(header.cwd) ||
      !path.isAbsolute(header.cwd) ||
      (header.timestamp !== undefined && typeof header.timestamp !== "string") ||
      (version !== 1 && version !== 2 && version !== 3)
    )
      throw new Error(`Invalid or unsupported Pi session header at byte ${line.start}`);
    const { id, cwd, timestamp } = header;
    return {
      identity: { id, cwd, ...(timestamp === undefined ? {} : { timestamp }) },
      version,
      raw: item.raw,
      bytes: line.end,
      seq,
      hash,
      preamble,
    };
  }
  if (size > limit) throw new Error("Pi session header exceeds 1 MiB scan limit");
  if (preamble.length) {
    const { reason, offset } = preamble[0];
    throw new Error(`${reason} at byte ${offset} (Pi session header not found)`);
  }
}

function validString(value: unknown): value is string {
  return typeof value === "string" && !!value && !value.includes("\0");
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function parseRecord(
  body: Buffer,
  beforeHeader = false,
): { raw: string; record?: Record<string, unknown> } | { reason: string; piEntry?: boolean } {
  let raw: string;
  try {
    raw = decoder.decode(body);
  } catch {
    return {
      reason: "Invalid UTF-8 session record",
      // Pi decodes with replacement. Do not select a later header if Pi parsed this line.
      piEntry: beforeHeader && !!parseJson(body.toString("utf8")),
    };
  }
  if (!raw.trim()) return { raw };
  const record = parseJson(raw);
  if (record === undefined) return { reason: "Malformed JSONL record" };
  if (!record || typeof record !== "object" || Array.isArray(record))
    return { reason: "Expected a JSON object", piEntry: !!record };
  return { raw, record: record as Record<string, unknown> };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const readSize = 64 * 1024;
const [unframed, lf, crlf] = [Buffer.alloc(0), Buffer.from("\n"), Buffer.from("\r\n")];
type Line = { body: Buffer; start: number; end: number; separator: Buffer };

/** Framing is byte-based, so chunk boundaries never split a decoded UTF-8 character. */
function* lines(fd: number, start: number, size: number): Generator<Line> {
  let chunks: Buffer[] = [];
  for (let offset = start; offset < size; ) {
    const chunk = Buffer.allocUnsafe(Math.min(readSize, size - offset));
    readExactly(fd, chunk, chunk.length, offset);
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from);
      if (newline < 0) {
        chunks.push(chunk.subarray(from));
        break;
      }
      const part = chunk.subarray(from, newline);
      const record = chunks.length ? Buffer.concat([...chunks, part]) : part;
      const end = offset + newline + 1;
      const cr = record.at(-1) === 13;
      yield { body: cr ? record.subarray(0, -1) : record, start, end, separator: cr ? crlf : lf };
      start = end;
      chunks = [];
      from = newline + 1;
    }
    offset += chunk.length;
  }
  if (chunks.length) yield { body: Buffer.concat(chunks), start, end: size, separator: unframed };
}

function readExactly(fd: number, buf: Buffer, length: number, offset: number): void {
  for (let read = 0; read < length; ) {
    const count = readSync(fd, buf, read, length - read, offset + read);
    if (!count) throw new Error("Session shortened during ingestion");
    read += count;
  }
}
