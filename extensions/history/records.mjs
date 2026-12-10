import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";

const digest = /^[a-f0-9]{64}$/;

export function sessionHeader(bytes) {
  const entry = parse(bytes);
  if (
    entry?.type !== "session" ||
    ![1, 2, 3].includes(entry.version ?? 1) ||
    typeof entry.id !== "string" ||
    !entry.id
  )
    throw new Error("unsupported Pi session header");
  return entry;
}

// Parse the snapshot outside the writer transaction. Keep only observations not
// already archived; a competing writer may have inserted them by commit time.
export function prepareIngest(db, data, context, active) {
  let header = null,
    previous = null,
    version,
    seq = 0,
    tail;
  const ids = new Map(),
    missing = [];
  const check = db.prepare(
    "SELECT context=? AND header IS ? AND parent IS ? AND seq=? AND raw=? AS matches FROM records WHERE ref=?",
  );
  for (let start = 0; start < data.length; seq++) {
    const lf = data.indexOf(10, start);
    if (lf < 0 && active) {
      tail = start;
      break;
    }
    const end = lf < 0 ? data.length : lf + 1;
    const raw = data.subarray(start, end); // Includes original LF, CRLF or no separator.
    try {
      let id,
        parent = null;
      if (!seq) version = sessionHeader(raw).version ?? 1;
      else {
        const entry = parse(raw);
        if (!entry || typeof entry.type !== "string" || entry.type === "session")
          throw new Error("not a Pi entry");
        id = entry.id;
        if (version === 1) parent = seq === 1 ? null : previous;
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
      const ref = identity(context, header, parent, seq, raw);
      const fields = [context, header, parent, seq, raw, ref];
      const prior = check.get(...fields);
      if (!prior) missing.push(fields);
      else if (!prior.matches) throw new Error("conflicting immutable record");
      if (!seq) header = ref;
      else if (version !== 1) ids.set(id, ids.has(id) ? "missing" : ref);
      previous = ref;
    } catch (error) {
      throw new Error(`byte ${start}: ${error.message}`);
    }
    start = end;
  }
  if (!data.length) throw new Error("byte 0: empty session file");
  return {
    tail,
    pending: missing.length,
    commit() {
      const add = db.prepare(
        "INSERT INTO records(context,header,parent,seq,raw,ref) VALUES(?,?,?,?,?,?) ON CONFLICT(ref) DO NOTHING",
      );
      // A conflict leaves the connection's previous 64-bit lastInsertRowid in run() metadata.
      add.setReadBigInts(true);
      let added = 0;
      for (const fields of missing) {
        if (add.run(...fields).changes) added++;
        else if (!check.get(...fields)?.matches) throw new Error("conflicting immutable record");
      }
      return { added, tail };
    },
  };
}

export function searchRecords(db, context, query) {
  if (typeof query !== "string" || !query.trim() || query.length > 1000)
    throw new Error("A nonempty literal query of at most 1000 characters is required");
  // instr/substr on TEXT both count characters. The BLOB is never rewritten.
  return db
    .prepare(`SELECT ref, substr(CAST(raw AS TEXT),max(1,instr(lower(CAST(raw AS TEXT)),lower($query))-80),600) AS snippet
    FROM records WHERE context=$context AND instr(lower(CAST(raw AS TEXT)),lower($query))>0 ORDER BY ref LIMIT 8`)
    .all({ $query: query, $context: context });
}

export function readRecord(db, context, ref, offset = 0) {
  if (!digest.test(ref) || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Invalid record ref or byte offset");
  const row = db
    .prepare(
      "SELECT header,parent,seq,length(raw) AS n,substr(raw,?,8193) AS bytes FROM records WHERE context=? AND ref=?",
    )
    .get(offset + 1, context, ref);
  if (!row) throw new Error("No such record in the selected context");
  if (offset > row.n || (row.bytes[0] & 0xc0) === 0x80)
    throw new Error("Offset is not a UTF-8 page boundary");
  const bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
  let end = Math.min(bytes.length, 8192);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  const header = row.header ?? ref;
  const children =
    offset === 0
      ? db
          .prepare(
            "SELECT ref FROM records WHERE context=? AND header=? AND parent IS ? ORDER BY ref LIMIT 33",
          )
          .all(context, header, row.header === null ? null : ref)
      : null;
  return {
    ref,
    header,
    parent: row.parent,
    seq: row.seq,
    ...(children && {
      children: children.slice(0, 32).map((r) => r.ref),
      moreChildren: children.length > 32,
    }),
    raw: bytes.subarray(0, end).toString("utf8"),
    nextOffset: offset + end < row.n ? offset + end : null,
  };
}

export function* verifiedRefs(db, deliveredOnly = false) {
  const source = deliveredOnly ? "delivered CROSS JOIN records USING(ref)" : "records";
  for (const { ref, context, header, parent, seq, raw } of db
    .prepare(`SELECT ref,context,header,parent,seq,raw FROM ${source}`)
    .iterate()) {
    if (
      typeof context !== "string" ||
      !context ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      !(seq === 0
        ? header === null && parent === null
        : digest.test(header) &&
          (parent === null || parent === "missing" || digest.test(parent))) ||
      !(raw instanceof Uint8Array) ||
      !raw.length ||
      !isUtf8(raw) ||
      identity(context, header, parent, seq, raw) !== ref
    )
      throw new Error("Conflicting or unrecognized immutable history record");
    yield ref;
  }
}

function parse(raw) {
  if (!isUtf8(raw)) throw new Error("invalid UTF-8");
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("invalid JSON");
  }
}

function identity(context, header, parent, seq, raw) {
  return createHash("sha256")
    .update(JSON.stringify([context, header, parent, seq]))
    .update("\0")
    .update(raw)
    .digest("hex");
}
