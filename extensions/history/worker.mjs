// One operation per process. Native SQLite work never runs on Pi's event loop.
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  linkSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  prepareIngest,
  sessionHeader,
  verifiedRefs,
  readRecord,
  searchRecords,
} from "./records.mjs";
import { projectOf } from "./project.mjs";

const require = createRequire(import.meta.url);
const maxBytes = 64 * 1024 * 1024;
const maxChanges = 250_000;
const appId = 0x54484e31; // THN1: Tau native History v1

process.umask(0o077);
try {
  const result = run(JSON.parse(readFileSync(0, "utf8")));
  if (result !== undefined)
    console.log(typeof result === "string" ? result : JSON.stringify(result));
} catch (error) {
  console.error(display(error.message));
  process.exitCode = 1;
}

function run({ action, directory, session, target, view, query, ref, offset, stage }) {
  const needsProject =
    !["export", "apply", "check-context"].includes(action) &&
    !(view && ["search", "read"].includes(action));
  const project = needsProject ? projectOf(process.cwd()) : null;
  const context = view ?? project;
  const file = path.join(directory, "archive.sqlite");
  const flag =
    project &&
    path.join(directory, `capture-${createHash("sha256").update(project).digest("hex")}`);
  if (action === "marker") return path.basename(flag);
  const on = flag && path.join(flag, "on");
  const present =
    trustedParents(path.dirname(directory)) && lstatSync(directory, { throwIfNoEntry: false });
  if (present) privateDirectory(directory);
  const enabled = present && on && existsSync(on);
  const archived = present && existsSync(file);
  const status = `Capture: ${enabled ? "on" : "off"} for ${project}\nRead context: ${display(context)}\nArchive: ${display(file)}`;
  if (action === "disable") {
    // Remove admission, including pending enables, even if SQLite is unusable.
    if (present) {
      const retired = `${flag}.off-${randomUUID()}`;
      try {
        renameSync(flag, retired);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      rmSync(retired, { force: true, recursive: true });
    }
    return `Capture off for ${project}. Archived records retained.`;
  }
  if (action === "capture" && !enabled) return;
  if (action === "status" && !archived)
    return `${status}\nNo archive yet; run /history enable or import.`;
  const create = ["enable", "import", "apply"].includes(action);
  if (!archived && !create) throw new Error("No archive. Run /history enable or import.");
  trustedParents(path.dirname(directory), true);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  privateDirectory(directory);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const st = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || st.mode & 0o077))
      throw new Error(`Unsafe archive file: ${file + suffix}`);
  }
  const readOnly = ["read", "search", "check-context", "status", "export"].includes(action);
  const native = !readOnly || action === "export";
  const db = openArchive(file, { native, readOnly, create });
  try {
    switch (action) {
      case "enable": {
        mkdirSync(flag, { recursive: true, mode: 0o700 });
        const reservation = path.join(flag, randomUUID());
        writeFileSync(reservation, "", { flag: "wx", mode: 0o600 });
        try {
          const report =
            session && existsSync(session)
              ? captureFile(db, project, session, reservation)
              : "No persisted file yet.";
          // Publish only after commit. A simultaneous disable removes this
          // specific reservation; an interrupted enable cannot turn capture on.
          renameSync(reservation, on);
          return `Capture on for ${project}. ${report}`;
        } finally {
          rmSync(reservation, { force: true });
        }
      }
      case "capture":
        if (session && existsSync(session)) return captureFile(db, project, session, on, true);
        return;
      case "import":
        return backfill(db, project, target);
      case "status": {
        const scopes = db
          .prepare(
            "SELECT context,count(*) AS records FROM records GROUP BY context ORDER BY context LIMIT 51",
          )
          .all();
        return `${status}\nContexts: ${JSON.stringify(scopes.slice(0, 50))}${scopes.length > 50 ? " (first 50)" : ""}`;
      }
      case "check-context":
        if (!db.prepare("SELECT 1 FROM records WHERE context=? LIMIT 1").get(target))
          throw new Error("Unknown archived context. See /history status.");
        return;
      case "read":
        return readRecord(db, context, ref, offset);
      case "search":
        return searchRecords(db, context, query);
      case "export":
        return exportPayload(db, directory, target, stage);
      case "apply":
        return applyPayload(db, target);
      default:
        throw new Error("Unknown history operation");
    }
  } finally {
    db.close();
  }
}

function captureFile(db, project, source, flag, quiet = false) {
  const result = importFile(db, project, source, true, false, flag);
  if (result.tail !== undefined)
    return `Captured prefix; waiting for complete JSONL at byte ${result.tail} in ${display(source)}`;
  if (!quiet) return `${result.added} new records.`;
}

function backfill(db, project, target) {
  const dir = lstatSync(target).isDirectory();
  const files = dir
    ? readdirSync(target, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
        .map((e) => path.join(target, e.name))
        .sort()
    : [target];
  let added = 0,
    skipped = 0,
    unresolved = 0,
    done = 0;
  try {
    for (const source of files) {
      const result = importFile(db, project, source, false, dir);
      if (result.unresolved) unresolved++;
      else if (result.skipped) skipped++;
      else done++;
      added += result.added;
    }
  } catch (error) {
    throw new Error(
      `Import stopped (${done} files committed, ${added} new records, ${skipped} out of scope, ${unresolved} unresolved cwd): ${error.message}`,
    );
  }
  return `Imported ${done} files; ${added} new records; ${skipped} out of scope; ${unresolved} unresolved cwd.`;
}

function importFile(db, project, file, active, skipForeign, flag) {
  try {
    let unresolved = false;
    const data = snapshot(active ? realpathSync(file) : file, (line, terminated) => {
      if (active && !terminated) return true;
      try {
        const { cwd } = sessionHeader(line);
        if (typeof cwd !== "string" || !path.isAbsolute(cwd))
          throw new Error("Missing absolute session cwd");
        let resolved;
        try {
          resolved = realpathSync(cwd);
        } catch (e) {
          if (skipForeign && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
            unresolved = true;
            return false;
          }
          throw e;
        }
        if (projectOf(resolved) === project) return true;
        if (skipForeign) return false;
        throw new Error("Session cwd is outside current project");
      } catch (error) {
        throw new Error(`byte 0: ${error.message}`);
      }
    });
    if (!data) return { skipped: true, unresolved, added: 0 };
    const plan = transaction(db, () => prepareIngest(db, data, project, active), "BEGIN");
    if (!plan.pending) return { added: 0, tail: plan.tail };
    return transaction(db, () => (flag && !existsSync(flag) ? { added: 0 } : plan.commit()));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

function exportPayload(db, directory, target, stage) {
  // Unlike the default chunks send filter, this exports changes from *every* site.
  const parent = realpathSync(path.dirname(target));
  const dest = path.join(parent, path.basename(target));
  const archive = statSync(directory, { bigint: true });
  for (let p = parent; ; p = path.dirname(p)) {
    const st = statSync(p, { bigint: true });
    if (st.dev === archive.dev && st.ino === archive.ino)
      throw new Error("Export destination must be a new file outside the archive directory");
    if (path.dirname(p) === p) break;
  }
  if (lstatSync(dest, { throwIfNoEntry: false }))
    throw new Error("EEXIST: export destination already exists");
  const { payload } = transaction(
    db,
    () => {
      // Conservative allowance for length tags and integer fields per change.
      // Count all sites in the same snapshot used for encoding.
      const { n, bytes } = db
        .prepare(
          `SELECT count(*) n,coalesce(sum(128+octet_length(tbl)+octet_length(pk)+octet_length(col_name)+coalesce(octet_length(col_value),0)+octet_length(site_id)),0) bytes FROM cloudsync_changes`,
        )
        .get();
      if (n > maxChanges || bytes + 32 > maxBytes)
        throw new Error("Full payload exceeds expanded history budget");
      return db
        .prepare(
          "SELECT cloudsync_payload_encode(tbl,pk,col_name,col_value,col_version,db_version,site_id,cl,seq) AS payload FROM cloudsync_changes",
        )
        .get();
    },
    "BEGIN",
  );
  if (!payload?.length) throw new Error("No changes to export");
  if (payload.length > maxBytes) throw new Error("Full payload exceeds 64 MiB limit");
  // Publish only complete payloads, and never replace an existing file.
  const tmp = path.join(stage, "payload");
  writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
  linkSync(tmp, dest);
  return `LOCAL REPLICATION: exported ${payload.length} bytes (all archive contexts) to ${display(dest)}`;
}

function applyPayload(db, target) {
  const payload = snapshot(target);
  // Only accept the documented candidate's full monolithic payloads. In
  // Sync 1.2.4 the 32-byte CLSY v2 header stores these counts in network order.
  // Native Sync remains responsible for checksums, decoding and merging.
  if (payload.length < 32 || payload.toString("ascii", 0, 4) !== "CLSY" || payload[4] !== 2)
    throw new Error("Expected a full SQLite-Sync history payload");
  if (payload.readUInt32BE(8) + 32 > maxBytes || payload.readUInt32BE(14) > maxChanges)
    throw new Error("Full payload exceeds expanded history budget");
  // Check a full delivery in isolation: a duplicate key must not hide an
  // invalid incoming value behind a valid local copy of the same ref.
  const incoming = openArchive(":memory:", { native: true, create: true });
  db.exec("CREATE TEMP TABLE delivered(ref TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID");
  let delivered = 0;
  try {
    incoming.prepare("SELECT cloudsync_payload_apply(?)").get(payload);
    const add = db.prepare("INSERT INTO delivered VALUES(?)");
    // WITHOUT ROWID inserts leave Sync's 64-bit lastInsertRowid in run() metadata.
    add.setReadBigInts(true);
    transaction(
      db,
      () => {
        for (const ref of verifiedRefs(incoming)) {
          add.run(ref);
          delivered++;
        }
      },
      "BEGIN",
    );
    if (!delivered) throw new Error("Payload contains no history records");
  } finally {
    incoming.close();
  }
  return transaction(db, () => {
    const prior = db.prepare("SELECT count(*) n FROM records").get().n;
    const overlap = db
      .prepare("SELECT count(*) n FROM delivered CROSS JOIN records USING(ref)")
      .get().n;
    db.prepare("SELECT cloudsync_payload_apply(?)").get(payload);
    let matched = 0;
    for (const _ref of verifiedRefs(db, true)) matched++;
    const added = delivered - overlap,
      total = db.prepare("SELECT count(*) n FROM records").get().n;
    if (matched !== delivered || total !== prior + added)
      throw new Error("Incomplete record union after payload apply");
    return `LOCAL REPLICATION: ${total} records, ${matched} delivered refs verified, ${added} new records.`;
  });
}

function openArchive(file, { native, readOnly = false, create = false }) {
  const db = new DatabaseSync(file, { allowExtension: native, readOnly, timeout: 10_000 });
  try {
    const existing = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get());
    const validate = () => {
      if (db.prepare("PRAGMA application_id").get().application_id !== appId)
        throw new Error("Not a Tau native history archive");
    };
    const fresh = !existing();
    if (!fresh || !create) validate();
    const load = () => {
      if (!native) return;
      const name = "@sqliteai/sqlite-sync";
      db.loadExtension(require(name).getExtensionPath());
      db.enableLoadExtension(false);
      const { v } = db.prepare("SELECT cloudsync_version() v").get();
      if (v !== JSON.parse(readFileSync(findPackageJSON(name, import.meta.url), "utf8")).version)
        throw new Error(`Unexpected SQLite-Sync version: ${v}`);
    };
    if (!fresh) load();
    else {
      if (file !== ":memory:") enableWal(db);
      transaction(db, () => {
        const initialized = existing();
        if (initialized) validate();
        load(); // Observe committed Sync metadata if a different initializer won.
        if (initialized) return;
        db.exec(`PRAGMA application_id=${appId};
        CREATE TABLE records(ref TEXT NOT NULL PRIMARY KEY, context TEXT NOT NULL DEFAULT '', header TEXT, parent TEXT, seq INTEGER NOT NULL DEFAULT 0, raw BLOB NOT NULL DEFAULT X'') STRICT;
        CREATE INDEX scope_refs ON records(context,ref);
        CREATE INDEX children ON records(context,header,parent,ref);`);
        db.prepare("SELECT cloudsync_init('records','gos')").get();
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Concurrent journal-mode upgrades can return BUSY immediately instead of
// invoking SQLite's busy handler. Retry only that lock transition, in the worker.
function enableWal(db) {
  const until = performance.now() + 10_000;
  for (;;)
    try {
      if (db.prepare("PRAGMA journal_mode=WAL").get().journal_mode !== "wal")
        throw new Error("Archive requires SQLite WAL support");
      return;
    } catch (e) {
      if ((e.errcode & 255) !== 5 || performance.now() >= until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
}

function transaction(db, fn, begin = "BEGIN IMMEDIATE") {
  db.exec(begin);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollback) {
        throw new Error(`${error.message}; rollback failed: ${rollback.message}`, { cause: error });
      }
    }
    throw error;
  }
}

function privateDirectory(dir) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077)
    throw new Error(`Expected private owner-only directory: ${dir}`);
}

function display(s) {
  return String(s).replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
}

// A checked component cannot be renamed by another uid if its parent is
// protected. Root-owned sticky temp directories protect existing owned entries.
function trustedParents(dir, create = false) {
  if (dir === path.dirname(dir)) return true;
  if (!trustedParents(path.dirname(dir), create)) return false;
  let st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st && create) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    st = lstatSync(dir);
  }
  if (!st) return false;
  if (st.isSymbolicLink() && st.uid === 0 && path.dirname(dir) === "/")
    return trustedParents(realpathSync(dir));
  if (
    !st.isDirectory() ||
    (st.uid !== 0 && st.uid !== process.getuid()) ||
    (st.mode & 0o022 && !(st.uid === 0 && st.mode & 0o1000))
  )
    throw new Error(`Unsafe archive ancestor: ${dir}`);
  return true;
}

// Snapshot the opening size. Don't follow links, block on FIFOs, or chase an appending writer.
function snapshot(file, acceptHeader) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || (!acceptHeader && st.size > maxBytes))
      throw new Error("Expected a regular file no larger than 64 MiB");
    // Scope a directory entry by its header before allocating its body.
    const size = Number(st.size),
      prefix = [];
    let pos = 0;
    if (acceptHeader) {
      while (pos < size) {
        if (pos >= maxBytes) throw new Error("Session header exceeds 64 MiB limit");
        const block = Buffer.allocUnsafe(Math.min(8192, size - pos, maxBytes - pos));
        const n = readSync(fd, block, 0, block.length, pos);
        if (!n) throw new Error("File shortened during read; retry");
        prefix.push(block.subarray(0, n));
        pos += n;
        const lf = block.subarray(0, n).indexOf(10);
        if (lf !== -1 || pos === size) {
          if (!acceptHeader(Buffer.concat(prefix, lf === -1 ? pos : pos - n + lf), lf !== -1))
            return null;
          break;
        }
      }
    }
    if (size > maxBytes) throw new Error("Expected a regular file no larger than 64 MiB");
    const bytes = Buffer.allocUnsafe(size);
    let i = 0;
    for (const block of prefix) i += block.copy(bytes, i);
    for (; i < bytes.length; ) {
      const n = readSync(fd, bytes, i, bytes.length - i, i);
      if (!n) throw new Error("File shortened during read; retry");
      i += n;
    }
    if (fstatSync(fd, { bigint: true }).ctimeNs !== st.ctimeNs)
      throw new Error("File changed during read; retry");
    return bytes;
  } finally {
    closeSync(fd);
  }
}
