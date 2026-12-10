import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";

const digest = /^[a-f0-9]{64}$/;
const endings = { lf: "\n", crlf: "\r\n", eof: "" };

// A portable logical path carries the link information that must travel with the original.
function identity(context, links, bytes) {
  return createHash("sha256")
    .update(context)
    .update("\0")
    .update(links)
    .update("\0")
    .update(bytes)
    .digest("hex");
}

export function sessionHeader(bytes) {
  if (!isUtf8(bytes)) throw new Error("invalid UTF-8");
  const entry = JSON.parse(bytes.toString("utf8"));
  if (
    entry?.type !== "session" ||
    ![1, 2, 3].includes(entry.version ?? 1) ||
    typeof entry.id !== "string" ||
    !entry.id
  )
    throw new Error("unsupported Pi session header");
  return entry;
}

// Parse a stable snapshot and check old rows before acquiring the writer. Only
// missing records need revisiting inside the per-file commit.
export function prepareIngest(db, data, context, active) {
  let header = "-",
    previous = "-",
    version,
    seq = 0,
    tail;
  const ids = new Map(),
    missing = [];
  const check = db.prepare(
    "SELECT context=? AND CAST(value AS BLOB)=? AS matches FROM dbmem_content WHERE path=?",
  );
  for (let start = 0; start < data.length; seq++) {
    const newline = data.indexOf(10, start);
    if (newline < 0 && active) {
      tail = start;
      break;
    }
    const end = newline < 0 ? data.length : newline;
    const eol = newline < 0 ? "eof" : data[end - 1] === 13 ? "crlf" : "lf";
    const bytes = data.subarray(start, eol === "crlf" ? end - 1 : end);
    try {
      let id,
        parent = "-";
      if (!seq) version = sessionHeader(bytes).version ?? 1;
      else {
        if (!isUtf8(bytes)) throw new Error("invalid UTF-8");
        const entry = JSON.parse(bytes.toString("utf8"));
        if (!entry || typeof entry.type !== "string" || entry.type === "session")
          throw new Error("not a Pi entry");
        id = entry.id;
        if (version === 1) parent = seq === 1 ? "-" : previous;
        else {
          if (
            typeof id !== "string" ||
            !id ||
            (entry.parentId !== null && typeof entry.parentId !== "string")
          )
            throw new Error("invalid Pi entry identity");
          if (entry.parentId !== null) parent = ids.get(entry.parentId) ?? "missing";
        }
      }
      const links = `${header}/${parent}/${seq}/${eol}`,
        ref = identity(context, links, bytes),
        path = `${ref}/${links}`;
      const row = check.get(context, bytes, path);
      if (!row) missing.push({ path, bytes, start });
      else if (!row.matches) throw new Error("conflicting Memory content");
      if (!seq) header = ref;
      else if (version !== 1) ids.set(id, ids.has(id) ? "missing" : ref);
      previous = ref;
    } catch (error) {
      throw new Error(`byte ${start}: ${error.message}`);
    }
    start = end + 1;
  }
  if (!data.length) throw new Error("byte 0: empty session file");
  return () => {
    const add = db.prepare("SELECT memory_add_content(?,?,?)");
    let added = 0;
    for (const { path, bytes, start } of missing) {
      let row = check.get(context, bytes, path);
      if (!row) {
        add.get(path, bytes.toString("utf8"), context);
        row = check.get(context, bytes, path);
        added++;
      }
      if (!row?.matches) throw new Error(`byte ${start}: conflicting Memory content`);
    }
    return { added, tail };
  };
}

export function readRecord(db, context, ref, offset = 0) {
  if (!digest.test(ref) || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Invalid record ref or byte offset");
  const row = db
    .prepare(
      `SELECT path,length(CAST(value AS BLOB)) n,substr(CAST(value AS BLOB),?,8193) bytes FROM dbmem_content WHERE context=? AND path GLOB ?`,
    )
    .get(offset + 1, context, `${ref}/*`);
  if (!row) throw new Error("No such record in the selected context");
  const { header, parent, seq, eol } = parsePath(row.path);
  const suffix = endings[eol];
  const size = row.n + suffix.length;
  let bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
  if (offset > size || (bytes[0] & 0xc0) === 0x80)
    throw new Error("Offset is not a UTF-8 page boundary");
  if (offset + bytes.length >= row.n)
    bytes = Buffer.concat([bytes, Buffer.from(suffix.slice(Math.max(0, offset - row.n)))]);
  let end = Math.min(bytes.length, 8192);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  const children =
    offset === 0
      ? db
          .prepare(
            "SELECT substr(path,1,64) AS ref FROM dbmem_content WHERE context=? AND substr(path,66) GLOB ? ORDER BY path LIMIT 33",
          )
          .all(context, seq === 0 ? `${ref}/-/*` : `${header}/${ref}/*`)
      : null;
  return {
    ref,
    header: seq === 0 ? ref : header,
    parent: parent === "-" ? null : parent,
    seq,
    ...(children && {
      children: children.slice(0, 32).map((r) => r.ref),
      moreChildren: children.length > 32,
    }),
    raw: bytes.subarray(0, end).toString("utf8"),
    nextOffset: offset + end < size ? offset + end : null,
  };
}

// Verify every received value *before* Memory gets to realign its hash/reindex.
export function inventory(db) {
  const keys = new Map();
  for (const { hash, path, context, bytes } of db
    .prepare("SELECT hash,path,context,CAST(value AS BLOB) bytes FROM dbmem_content")
    .iterate()) {
    const { ref } = parsePath(path);
    if (
      typeof context !== "string" ||
      !bytes ||
      !isUtf8(bytes) ||
      identity(context, path.slice(65), bytes) !== ref
    )
      throw new Error("Conflicting or unrecognized immutable Memory record");
    if (keys.has(ref)) throw new Error("Duplicate archive reference");
    keys.set(ref, hash);
  }
  return keys;
}

function parsePath(path) {
  const [ref, header, parent, ordinal, eol, ...extra] = path.split("/");
  const seq = Number(ordinal);
  if (
    extra.length ||
    !digest.test(ref) ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    String(seq) !== ordinal ||
    !(seq === 0
      ? header === "-" && parent === "-"
      : digest.test(header) && (parent === "-" || parent === "missing" || digest.test(parent))) ||
    !Object.hasOwn(endings, eol)
  )
    throw new Error("Conflicting or unrecognized immutable Memory record");
  return { ref, header, parent, seq, eol };
}
