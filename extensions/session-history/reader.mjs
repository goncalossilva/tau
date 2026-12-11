import { readFileSync } from "node:fs";
import { constants as sqlite, DatabaseSync } from "node:sqlite";
import { assertPrivateStorage } from "./storage.mjs";

// Standalone JavaScript so Node can run it from an installed npm package without a TS loader.
const PAGE_BYTES = 24 * 1024;
const TEXT_CHUNK = 15 * 1024;
const BLOB_CHUNK = 11 * 1024; // Hex doubles the byte count; leave room for JSON fields.
const BRANCH_INLINE_BYTES = 2048;
const PREVIEW = 96;
const columns = new Map([
  ["sessions", new Set(["id", "pi_id", "project_id", "header_json"])],
  [
    "entries",
    new Set([
      "key",
      "session_id",
      "seq",
      "id",
      "parent_id",
      "type",
      "role",
      "timestamp",
      "raw_json",
    ]),
  ],
  ["provenance", new Set(["session_id", "checkout", "branch"])],
  ["search", new Set(["text", "session_id", "seq", "search", "rank"])],
  [
    "json_each",
    new Set(["key", "value", "type", "atom", "id", "parent", "fullkey", "path", "json", "root"]),
  ],
  [
    "json_tree",
    new Set(["key", "value", "type", "atom", "id", "parent", "fullkey", "path", "json", "root"]),
  ],
]);
// Only built-in functions that operate on values, never extension/SQLite filesystem helpers.
const functions = new Set(
  `
  abs avg char coalesce concat concat_ws count date datetime dense_rank first_value format glob
  group_concat hex if ifnull iif instr json json_array json_array_length json_error_position
  json_extract json_group_array json_group_object json_object json_quote json_type json_valid -> ->>
  lag last_value lead length like lower ltrim max min nth_value ntile nullif octet_length printf
  quote rank replace round row_number rtrim sign strftime string_agg substr substring sum time
  total trim typeof unicode unhex unixepoch upper zeroblob
`
    .trim()
    .split(/\s+/),
);
const ftsFunctions = new Set(["match", "bm25", "snippet", "highlight"]);
const ftsTables = new Set([
  "search_data",
  "search_idx",
  "search_content",
  "search_docsize",
  "search_config",
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

try {
  const { database, request } = JSON.parse(readFileSync(0, "utf8"));
  const db = new DatabaseSync(assertPrivateStorage(database), {
    readOnly: true,
    allowExtension: false,
    timeout: 1000,
  });
  let result;
  try {
    // SQLite's heap limit is process-wide. The separate process keeps it out of Pi and ingestion.
    db.exec(`PRAGMA hard_heap_limit = 134217728;
             PRAGMA temp_store = MEMORY;
             PRAGMA trusted_schema = OFF;
             PRAGMA query_only = ON;
             BEGIN;`);
    const read = new Map([
      ["raw", readRaw],
      ["branch", readBranch],
      ["sql", readSql],
    ]).get(request.kind);
    if (!read) throw new Error("Unknown history read operation.");
    result = read(db, request);
  } finally {
    db.close();
  }
  const text = JSON.stringify(result);
  if (Buffer.byteLength(text) > PAGE_BYTES)
    throw new Error("History page exceeded its byte budget.");
  process.stdout.write(text);
} catch (error) {
  process.stdout.write(
    `!${String(error.message)
      .slice(0, 1000)
      .replace(/\p{Cc}/gu, " ")}`,
  );
}

function readSql(db, { sql, offset = 0, limit = 10, cell }) {
  if (typeof db.setAuthorizer !== "function" || sqlite.SQLITE_RECURSIVE === undefined)
    throw new Error("history_sql requires Node.js 24.10 or later (SQLite authorizer unavailable).");
  if (
    Buffer.byteLength(sql) > 8192 ||
    sql.includes("\0") ||
    !/^(?:SELECT|WITH)\b/i.test(sql.slice(skipTrivia(sql)))
  )
    throw new Error("Provide one SQLite SELECT (optionally with CTEs), up to 8192 UTF-8 bytes.");
  // The read transaction pins this schema through the FTS execution phase.
  const search = checkSchema(db);
  const storedOrVirtual = new Set(
    db
      .prepare(`SELECT lower(name) AS name FROM main.sqlite_schema
    UNION SELECT lower(name) FROM pragma_module_list`)
      .all()
      .map(({ name }) => name),
  );
  let stepping = false;
  db.setAuthorizer((action, first, second, database) => {
    if (action === sqlite.SQLITE_SELECT || action === sqlite.SQLITE_RECURSIVE)
      return sqlite.SQLITE_OK;
    if (
      action === sqlite.SQLITE_READ &&
      columns.has(first) &&
      (first !== "search" || search) &&
      ((database === "main" && columns.get(first).has(second)) ||
        ((database === "main" || database === null) && second === ""))
    )
      // count(*)
      return sqlite.SQLITE_OK;
    // A FROM-only read (e.g. count(*)) can report a CTE alias with no database or column.
    // Exclude every stored object, registered module, and SQLite's built-in alias families.
    if (
      action === sqlite.SQLITE_READ &&
      database === null &&
      second === "" &&
      first &&
      !/^(?:sqlite_|pragma_)/i.test(first) &&
      !storedOrVirtual.has(first.toLowerCase())
    )
      return sqlite.SQLITE_OK;
    const fn = second?.toLowerCase();
    if (
      action === sqlite.SQLITE_FUNCTION &&
      (functions.has(fn) || (search && ftsFunctions.has(fn)))
    )
      return sqlite.SQLITE_OK;
    // FTS5 prepares shadow-table reads and a ROWID lookup for ORDER BY rank at step time.
    if (
      stepping &&
      search &&
      database === "main" &&
      ((action === sqlite.SQLITE_READ &&
        (ftsTables.has(first) || (first === "search" && second === "ROWID"))) ||
        (action === sqlite.SQLITE_PRAGMA && first === "data_version" && second === null))
    )
      return sqlite.SQLITE_OK;
    return sqlite.SQLITE_DENY;
  });
  const statement = db.prepare(sql);
  // Node's prepare() compiles the first statement only. Never silently accept a SQL tail.
  const sourceSQL = statement.sourceSQL;
  const rest = sql.slice(sourceSQL.length);
  if (skipTrivia(rest) !== rest.length) throw new Error("Provide exactly one SQLite SELECT.");
  // SQLite expands unbound parameters to NULL without touching strings or comments.
  if (statement.expandedSQL !== sourceSQL)
    throw new Error("SQL bind parameters are not supported; use SQL literals instead.");
  const names = statement.columns().map(({ name }) => name);
  if (names.length > 32 || Buffer.byteLength(JSON.stringify(names)) > 4096)
    throw new Error("Select at most 32 columns and use short column aliases.");
  if (
    cell &&
    (!Number.isSafeInteger(cell.column) || cell.column < 0 || cell.column >= names.length)
  )
    throw new Error("SQL cell column is out of range.");
  const start = cell ? cell.row : offset;
  const byteOffset = cell?.offset ?? 0;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(byteOffset) ||
    byteOffset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20
  )
    throw new Error("Invalid SQL page limit or offset.");

  // Keep the original result names for display. Internal positional names let us project even
  // duplicate names, without modifying the model's SELECT, ORDER BY, or LIMIT.
  const fields = names.map((_, i) => `c${i}`);
  const source = sourceSQL.replace(/;$/, "");
  const lowerSource = source.toLowerCase();
  let cte = "_tau_page";
  for (let suffix = 1; lowerSource.includes(cte); suffix++) cte = `_tau_page_${suffix}`;
  const projected = cell
    ? projectCell(fields[cell.column], byteOffset, TEXT_CHUNK)
    : fields.map((field) => projectCell(field, 0, PREVIEW)).join(", ");
  // Keep the model's ORDER BY within a single FROM source. The outer LIMIT -1 prevents
  // SQLite from flattening the page subquery into the projections. The trailing empty
  // comment is neutral, including if SQLite accepted a block comment ending at EOF.
  const slice = db.prepare(`WITH ${cte}(${fields.join(", ")}) AS (${source}\n/**/)
    SELECT ${projected} FROM (
      SELECT ${cell ? fields[cell.column] : "*"} FROM ${cte}
      LIMIT ${cell ? 1 : limit + 1} OFFSET ${start}
    ) LIMIT -1`);
  slice.setReadBigInts(true);
  slice.setReturnArrays(true);
  stepping = true;
  if (cell) {
    const row = slice.get();
    if (!row) throw new Error("SQL cell row is out of range.");
    return readCell(row, start, cell.column, byteOffset);
  }
  const page = { columns: names, offset: start, rows: [], nextOffset: null };
  for (const row of slice.iterate()) {
    if (
      page.rows.length === limit ||
      !appendWithinBudget(
        page,
        "rows",
        names.map((_, i) => previewCell(row, i * 3)),
      )
    ) {
      page.nextOffset = start + page.rows.length;
      break;
    }
  }
  return page;
}

function checkSchema(db) {
  const tables = db
    .prepare(`SELECT name, type FROM pragma_table_list
    WHERE schema = 'main' AND lower(name) IN ('sessions', 'entries', 'provenance', 'search', 'json_each', 'json_tree')`)
    .all();
  const core = tables.filter(({ name }) => name !== "search");
  const expected = new Set(["sessions", "entries", "provenance"]);
  if (
    core.length !== expected.size ||
    core.some(({ name, type }) => type !== "table" || !expected.has(name))
  )
    throw new Error(
      "Archive is missing an ordinary history table or shadows a built-in JSON function.",
    );
  const search = tables.find(({ name }) => name === "search");
  if (!search) return false;
  const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'search'").get()?.sql;
  if (
    search.type !== "virtual" ||
    !/^CREATE\s+VIRTUAL\s+TABLE\s+search\s+USING\s+fts5\s*\(\s*text\s*,\s*session_id\s+UNINDEXED\s*,\s*seq\s+UNINDEXED\s*\)$/i.test(
      definition ?? "",
    )
  )
    throw new Error("Unexpected history text index schema.");
  db.prepare("SELECT text FROM search LIMIT 0").get(); // Connect the verified virtual table now.
  return true;
}

function skipTrivia(sql) {
  // SQLite treats a block comment with content and no closing delimiter as trivia up to EOF.
  const trivia = /(?:[\t\n\v\f\r \uFEFF]+|--[^\n]*|\/\*(?=[\s\S])[\s\S]*?(?:\*\/|$))/y;
  let end = 0;
  while (trivia.exec(sql)) end = trivia.lastIndex;
  return end;
}

function projectCell(field, offset, size) {
  const hasBytes = `typeof(${field}) IN ('text', 'blob')`;
  // A BLOB slice counts bytes and does not stop at NUL. Keep the underlying SQLite scalar
  // (rather than converting through JSON) for NULL, integers and reals.
  return `typeof(${field}), CASE WHEN ${hasBytes} THEN octet_length(${field}) END,
    CASE WHEN ${hasBytes} THEN substr(CAST(${field} AS BLOB), ${offset + 1}, ${size + 1})
    ELSE ${field} END`;
}

function previewCell(row, i) {
  const type = row[i];
  const length = Number(row[i + 1]);
  const value = row[i + 2];
  if (type === "text") {
    const prefix = decodeSqlText(utf8Prefix(value, PREVIEW));
    return length > PREVIEW ? { type, prefix, length } : prefix;
  }
  if (type === "blob") {
    const hex = toHex(value.subarray(0, PREVIEW));
    return length > PREVIEW ? { type, prefixHex: hex, length } : { type, hex };
  }
  return scalar(value);
}

function readCell([type, bytes, value], row, column, offset) {
  const position = { row, column, offset };
  if (type === "text" || type === "blob") {
    const length = Number(bytes);
    if (offset > length) throw new Error("Byte offset is past the end of the SQL cell.");
    if (type === "text") {
      if ((value[0] & 0xc0) === 0x80)
        throw new Error("Invalid UTF-8 byte offset; use nextOffset or cast invalid text to BLOB.");
      return textPage(value, length, { ...position, type }, "text", decodeSqlText);
    }
    const chunk = value.subarray(0, BLOB_CHUNK);
    const end = offset + chunk.length;
    return {
      ...position,
      type,
      hex: toHex(chunk),
      nextOffset: end < length ? end : null,
    };
  }
  if (offset !== 0) throw new Error("Use offset 0 for a non-text, non-blob cell.");
  return { ...position, value: scalar(value), nextOffset: null };
}

function decodeSqlText(bytes) {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new Error("SQL TEXT contains invalid UTF-8; use CAST(value AS BLOB).");
  }
}

function textPage(bytes, length, position, field, decode) {
  // Escapes (notably control characters) can make a small UTF-8 slice much larger in JSON.
  // Even the worst expansion, sixfold, fits after at most two halvings.
  for (let size = TEXT_CHUNK; size >= TEXT_CHUNK / 4; size /= 2) {
    const chunk = utf8Prefix(bytes, size);
    const end = position.offset + chunk.length;
    const page = {
      ...position,
      [field]: decode(chunk),
      nextOffset: end < length ? end : null,
    };
    if (Buffer.byteLength(JSON.stringify(page)) <= PAGE_BYTES) return page;
  }
  throw new Error("History text page exceeded its byte budget.");
}

function utf8Prefix(bytes, size) {
  // One lookahead byte tells whether the page boundary falls inside a UTF-8 character.
  let end = Math.min(size, bytes.length);
  while (end > 0 && end > size - 4 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

function scalar(value) {
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : { integer: value.toString() };
  }
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0)))
    return { real: Object.is(value, -0) ? "-0" : String(value) };
  return value;
}

function toHex(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

function readRaw(db, { sessionId, seq, offset = 0 }) {
  const { column, from, values } =
    seq === 0
      ? { column: "header_json", from: "sessions WHERE id = ?", values: [sessionId] }
      : {
          column: "raw_json",
          from: "entries WHERE session_id = ? AND seq = ?",
          values: [sessionId, seq],
        };
  const record = db
    .prepare(`SELECT octet_length(${column}) AS bytes,
    substr(CAST(${column} AS BLOB), ?, ?) AS chunk FROM ${from}`)
    .get(offset + 1, TEXT_CHUNK + 1, ...values);
  if (!record) throw new Error("No archived record matches this sessionId and seq.");
  if (offset > record.bytes) throw new Error("Byte offset is past the end of the record.");
  if ((record.chunk[0] & 0xc0) === 0x80)
    throw new Error("Invalid UTF-8 byte offset; use nextOffset.");
  return textPage(record.chunk, record.bytes, { seq, offset }, "raw", (bytes) =>
    decoder.decode(bytes),
  );
}

function readBranch(db, { sessionId, leafId, seq, limit = 10 }) {
  if ((leafId === undefined) === (seq === undefined))
    throw new Error("Provide exactly one of leafId or seq.");
  const fields = `seq, parent_id, octet_length(raw_json) AS bytes,
    CASE WHEN octet_length(raw_json) <= ${BRANCH_INLINE_BYTES} THEN raw_json END AS raw`;
  const byId = db.prepare(`SELECT ${fields} FROM entries WHERE session_id = ? AND id = ?`);
  const bySeq = db.prepare(`SELECT ${fields} FROM entries WHERE session_id = ? AND seq = ?`);
  let entry = seq === undefined ? byId.get(sessionId, leafId) : bySeq.get(sessionId, seq);
  if (!entry) throw new Error("No archived entry matches this branch.");
  const page = { order: "leaf-to-root", entries: [], nextSeq: null };
  while (entry) {
    if (
      page.entries.length === limit ||
      !appendWithinBudget(page, "entries", {
        seq: entry.seq,
        ...(entry.raw === null ? { rawBytes: entry.bytes } : { raw: entry.raw }),
      })
    ) {
      page.nextSeq = entry.seq;
      break;
    }
    if (entry.parent_id === null) break;
    const parent = byId.get(sessionId, entry.parent_id);
    if (!parent || parent.seq >= entry.seq)
      throw new Error(
        "Archived branch has a missing or invalid parent. Use history_read by physical seq.",
      );
    entry = parent;
  }
  return page;
}

function appendWithinBudget(page, field, item) {
  const items = page[field];
  items.push(item);
  // Reserve space for the continuation position (presently null).
  if (Buffer.byteLength(JSON.stringify(page)) <= PAGE_BYTES - 32) return true;
  items.pop();
  if (!items.length) throw new Error("History page cannot fit one row; select fewer columns.");
  return false;
}
