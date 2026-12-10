// One operation, one owning process. Only this process loads the native libraries.
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  linkSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { prepareIngest, sessionHeader, inventory, readRecord } from "./records.mjs";
import { projectOf } from "./project.mjs";

const require = createRequire(import.meta.url);
const model = "nomic-embed-text-v1.5.Q4_K_M.gguf";
const maxBytes = 64 * 1024 * 1024;
const appId = 0x54484d31; // THM1: this implementation's private archive

process.umask(0o077);
try {
  const result = run(JSON.parse(readFileSync(0, "utf8")));
  if (result !== undefined)
    console.log(typeof result === "string" ? result : JSON.stringify(result));
} catch (error) {
  console.error(display(error.message));
  process.exitCode = 1;
}

function run({ action, directory, session, target, view, query, ref, offset }) {
  const project = projectOf(process.cwd());
  const context = view ?? project;
  const assets =
    process.env.TAU_HISTORY_ASSETS ?? path.join(path.dirname(directory), "history-assets");
  const file = path.join(directory, "archive.sqlite");
  const flag = path.join(
    directory,
    `capture-${createHash("sha256").update(project).digest("hex")}`,
  );
  const present =
    trustedParents(path.dirname(directory)) && lstatSync(directory, { throwIfNoEntry: false });
  if (present) privateDirectory(directory);
  const enabled = present && existsSync(flag);
  const archived = present && existsSync(file);
  const status = `Capture: ${enabled ? "on" : "off"} for ${project}\nRead context: ${display(context)}\nArchive: ${display(file)}\nAssets: ${display(assets)}`;
  const disable = () => {
    if (present && existsSync(flag)) rmdirSync(flag);
    return `Capture off for ${project}. Archived records retained.`;
  };
  if (action === "disable" && !archived) return disable();
  if (action === "capture" && !enabled) return;
  if (action === "status" && !archived)
    return `${status}\nNo archive yet; run setup.sh, then /history enable or import.`;
  if (!archived && !["enable", "import", "apply"].includes(action))
    throw new Error("No archive. Run /history status for setup and import.");
  const plain = ["read", "check-context", "disable"].includes(action);
  if (
    !plain &&
    (!path.isAbsolute(assets) ||
      !existsSync(path.join(assets, model)) ||
      !existsSync(memoryLibrary(assets)))
  )
    throw new Error(
      `Missing local assets in ${assets}. Run extensions/history/setup.sh with an absolute destination.`,
    );
  trustedParents(path.dirname(directory), true);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  privateDirectory(directory);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const st = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || st.mode & 0o077))
      throw new Error(`Unsafe archive file: ${file + suffix}`);
  }
  const db = plain ? openPlain(file, action !== "disable") : openArchive(file, assets);
  try {
    switch (action) {
      case "disable":
        return transaction(db, disable);
      case "enable":
        return transaction(db, () => {
          const report =
            session && existsSync(session)
              ? captureFile(db, project, session)
              : "No persisted file yet.";
          mkdirSync(flag, { recursive: true, mode: 0o700 });
          return `Capture on for ${project}. ${report}`;
        });
      case "capture":
        if (session && existsSync(session)) return captureFile(db, project, session, flag);
        return;
      case "import":
        return backfill(db, project, target);
      case "status": {
        const scopes = db
          .prepare(
            "SELECT context,count(*) AS records FROM dbmem_content GROUP BY context ORDER BY context LIMIT 51",
          )
          .all();
        return `${status}\n${db.prepare("SELECT memory_pending_count() n").get().n} pending embeddings (all contexts)\nContexts: ${JSON.stringify(scopes.slice(0, 50))}${scopes.length > 50 ? " (first 50)" : ""}`;
      }
      case "check-context":
        if (!db.prepare("SELECT 1 FROM dbmem_content WHERE context=? LIMIT 1").get(target))
          throw new Error("Unknown archived context. See /history status.");
        return;
      case "read":
        return readRecord(db, context, ref, offset);
      case "search": {
        if (typeof query !== "string" || !query.trim() || query.length > 1000)
          throw new Error("A nonempty query of at most 1000 characters is required");
        if (!db.prepare("SELECT 1 FROM dbmem_content WHERE context=? LIMIT 1").get(context))
          return [];
        if (db.prepare("SELECT memory_pending_count() n").get().n) {
          const remaining = transaction(db, () => {
            db.prepare("SELECT memory_embed_pending(16)").get();
            return db.prepare("SELECT memory_pending_count() n").get().n;
          });
          if (remaining)
            throw new Error(
              `Index incomplete: ${remaining} archive records pending. Repeat search to index the next batch.`,
            );
        }
        return db
          .prepare(
            "SELECT substr(s.path,1,64) AS ref,substr(CAST(substr(CAST(c.value AS BLOB),v.offset+1,min(v.length,2400)) AS TEXT),1,600) AS snippet,s.ranking FROM memory_search s JOIN dbmem_content c ON c.path=s.path JOIN dbmem_vault v ON v.hash=s.hash AND v.seq=s.seq WHERE s.query=? AND s.context=? AND c.context=? AND s.max_entries=8 ORDER BY s.ranking DESC LIMIT 8",
          )
          .all(query, context, context);
      }
      case "export":
        return exportPayload(db, directory, target);
      case "apply":
        return applyPayload(db, assets, target);
      default:
        throw new Error("Unknown history operation");
    }
  } finally {
    db.close();
  }
}

function captureFile(db, project, source, flag) {
  const result = importFile(db, project, source, true, false, flag);
  if (result.tail !== undefined)
    return `Captured prefix; waiting for complete JSONL at byte ${result.tail} in ${display(source)}`;
  if (!flag) return `${result.added} new records.`;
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
    done = 0;
  try {
    for (const source of files) {
      const result = importFile(db, project, source, false, dir);
      if (result.skipped) skipped++;
      else done++;
      added += result.added;
    }
  } catch (error) {
    throw new Error(
      `Import stopped (${done} files committed, ${added} new records, ${skipped} out of scope): ${error.message}`,
    );
  }
  return `Imported ${done} files; ${added} new records; ${skipped} out of scope. Search embeds pending records locally.`;
}

function importFile(db, project, file, active, skipForeign, flag) {
  try {
    const data = snapshot(file, (line, terminated) => {
      if (active && !terminated) return true;
      try {
        const { cwd } = sessionHeader(line);
        if (typeof cwd !== "string" || !path.isAbsolute(cwd))
          throw new Error("Missing absolute session cwd");
        if (projectOf(cwd) === project) return true;
        if (skipForeign) return false;
        throw new Error("Session cwd is outside current project");
      } catch (error) {
        throw new Error(`byte 0: ${error.message}`);
      }
    });
    if (!data) return { skipped: true, added: 0 };
    const commit = prepareIngest(db, data, project, active);
    if (db.isTransaction) return commit(); // initial enable owns admission and the file commit
    return transaction(db, () => (flag && !existsSync(flag) ? { added: 0 } : commit()));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

function exportPayload(db, directory, target) {
  // Unlike the default chunks send filter, this exports changes from *every* site.
  const parent = realpathSync(path.dirname(target));
  const dest = path.join(parent, path.basename(target));
  if (dest === realpathSync(directory) || dest.startsWith(realpathSync(directory) + path.sep))
    throw new Error("Export destination must be a new file outside the archive directory");
  if (lstatSync(dest, { throwIfNoEntry: false }))
    throw new Error("EEXIST: export destination already exists");
  const { payload } = db
    .prepare(
      "SELECT cloudsync_payload_encode(tbl,pk,col_name,col_value,col_version,db_version,site_id,cl,seq) AS payload FROM cloudsync_changes",
    )
    .get();
  if (!payload?.length) throw new Error("No changes to export");
  if (payload.length > maxBytes) throw new Error("Full payload exceeds 64 MiB limit");
  // Publish only complete payloads, and never replace an existing file.
  const stage = mkdtempSync(path.join(parent, ".history-export-"));
  try {
    const tmp = path.join(stage, "payload");
    writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
    linkSync(tmp, dest);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return `LOCAL REPLICATION: exported ${payload.length} bytes (all archive contexts) to ${display(dest)}`;
}

function applyPayload(db, assets, target) {
  const payload = snapshot(target);
  // Validate both sides: if an incoming 64-bit Memory key loses a conflict, the
  // surviving local row can still validate against its own ref.
  const incoming = openArchive(":memory:", assets);
  let expected;
  try {
    incoming.prepare("SELECT cloudsync_payload_apply(?)").get(payload);
    expected = new Set(inventory(incoming).keys());
    if (!expected.size) throw new Error("Payload contains no history records");
  } finally {
    incoming.close();
  }
  return transaction(db, () => {
    const prior = inventory(db);
    for (const ref of prior.keys()) expected.add(ref);
    db.prepare("SELECT cloudsync_payload_apply(?)").get(payload);
    const actual = inventory(db);
    if (actual.size !== expected.size || !expected.isSubsetOf(actual))
      throw new Error("Conflicting Memory payload: refused non-additive changes");
    let changed = actual.size !== prior.size;
    if (!changed)
      for (const [ref, key] of prior)
        if (actual.get(ref) !== key) {
          changed = true;
          break;
        }
    const n = changed ? db.prepare("SELECT memory_reindex() n").get().n : 0;
    return `LOCAL REPLICATION: ${actual.size} verified records, ${n} locally reindexed.`;
  });
}

function openPlain(file, readOnly) {
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    validate(db);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

function validate(db) {
  if (db.prepare("PRAGMA application_id").get().application_id !== appId)
    throw new Error("Not a Tau Memory history archive");
}

function openArchive(file, assets) {
  const db = new DatabaseSync(file, { allowExtension: true });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    const existing = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get());
    const fresh = !existing();
    if (!fresh) validate(db);
    if (
      file !== ":memory:" &&
      db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal" &&
      db.prepare("PRAGMA journal_mode=WAL").get().journal_mode !== "wal"
    )
      throw new Error("Archive requires SQLite WAL support");
    const load = () => {
      db.loadExtension(require("@sqliteai/sqlite-vector").getExtensionPath());
      db.loadExtension(require("@sqliteai/sqlite-sync").getExtensionPath());
      db.loadExtension(memoryLibrary(assets));
      db.enableLoadExtension(false);
      const { v, s, m } = db
        .prepare("SELECT vector_version() v,cloudsync_version() s,memory_version() m")
        .get();
      if (
        v !== packageVersion("@sqliteai/sqlite-vector") ||
        s !== packageVersion("@sqliteai/sqlite-sync") ||
        m !== "1.3.6"
      )
        throw new Error(`Unexpected Vector/Sync/Memory versions: ${v}/${s}/${m}`);
    };
    if (!fresh) load();
    else
      transaction(db, () => {
        // Loading Memory creates its schema: a new archive must be initialized
        // atomically. Another worktree may have finished while we waited.
        if (existing()) {
          validate(db);
          load();
          return;
        }
        load();
        db.exec(`PRAGMA application_id=${appId}`);
        for (const [k, v] of Object.entries({
          save_content: 1,
          preserve_duplicate_paths: 1,
          defer_embeddings: 1,
          update_access: 0,
          min_score: 0,
        }))
          db.prepare("SELECT memory_set_option(?,?)").get(k, v);
        if (file !== ":memory:")
          db.prepare("SELECT memory_set_model('local',?)").get(path.join(assets, model));
        db.prepare("SELECT memory_enable_sync()").get();
        db.exec("CREATE INDEX history_children ON dbmem_content(context,substr(path,66))");
      });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function packageVersion(name) {
  return JSON.parse(readFileSync(findPackageJSON(name, import.meta.url), "utf8")).version;
}

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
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

function memoryLibrary(assets) {
  return path.join(assets, process.platform === "darwin" ? "memory.dylib" : "memory.so");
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
    if (!st.isFile() || st.size > maxBytes)
      throw new Error("Expected a regular file no larger than 64 MiB");
    // Scope a directory entry by its header before allocating its body.
    const size = Number(st.size),
      prefix = [];
    let pos = 0;
    if (acceptHeader) {
      while (pos < size) {
        const block = Buffer.allocUnsafe(Math.min(8192, size - pos));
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
