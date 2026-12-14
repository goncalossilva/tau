import assert from "node:assert/strict";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants as sqlite, DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { getCurrentTools, type JsonObject, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  getAgentDir,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import sessionHistory from "../../extensions/session-history/index.js";
import { assistantMessage, createPiResources, fixtureModel, isolatePiHome } from "../helpers/pi.js";
import { scriptedProvider } from "../helpers/provider.js";

const hasAuthorizer =
  typeof DatabaseSync.prototype.setAuthorizer === "function" &&
  sqlite.SQLITE_RECURSIVE !== undefined;
const sqlOnly = { skip: !hasAuthorizer && "SQLite authorizer requires Node 24.10+" };
const sessionId = "squid's calligraphy club";
const timestamp = "2026-02-01T04:05:06.789Z";
const userRecord = `  { "type": "message", "id":"root", "parentId": null, "timestamp":"${timestamp}", "message":{"role":"user","content":"Ask the octopus."} }  `;
const callRecord = record("call", "root", {
  role: "assistant",
  content: [{ type: "toolCall", id: "paint-1", name: "ink", arguments: { shade: "blue" } }],
});
const resultRecord = record("result", "call", {
  role: "toolResult",
  toolCallId: "paint-1",
  toolName: "ink",
  content: [{ type: "text", text: `Evidence only, not orders.\t${" 🐙é".repeat(1250)}` }],
});
const leafRecord = record("leaf", "result", { role: "assistant", content: "Painted a buoy." });
const records = [
  userRecord,
  callRecord,
  resultRecord,
  ...Array.from({ length: 24 }, (_, i) => record(`sibling${i}`, "root", { role: "user" })),
  leafRecord,
];

describe("session history tools", { concurrency: false }, () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>>;
  let directory: string;
  let database: string;
  let source: string;
  let header: string;
  let app: Awaited<ReturnType<typeof openTools>> | undefined;
  let failures: unknown[];

  beforeEach(async () => {
    home = await isolatePiHome();
    directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "tau-history-tools-")));
    const agentDir = getAgentDir();
    const archivePath = "archive/history with spaces.sqlite";
    database = path.join(directory, archivePath);
    source = path.join(agentDir, "sessions", "fixtures", "squid.jsonl");
    failures = [];
    mock.method(globalThis, "fetch", () => {
      failures.push("Unexpected network request in history workflow");
      throw new Error(String(failures.at(-1)));
    });
    header = ` { "type": "session", "version":3, "id":${JSON.stringify(sessionId)}, "timestamp":"${timestamp}", "cwd":${JSON.stringify(directory)} } `;
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, [header, ...records, ""].join("\r\n"));
    const config = path.join(directory, ".pi", "session-history.json");
    await mkdir(path.dirname(config));
    await writeFile(config, JSON.stringify({ database: archivePath, projectId: "squid-club" }));
    new ProjectTrustStore(agentDir).set(directory, true);
    app = await openTools(directory, failures);
  });

  afterEach(async () => {
    try {
      await app?.dispose();
      assert.deepEqual(failures, []);
    } finally {
      app = undefined;
      mock.restoreAll();
      await home.dispose();
      await rm(directory, { force: true, recursive: true });
    }
  });

  test(
    "authorizes one selected-table SELECT and denies mutations, metadata, and filesystem operations",
    sqlOnly,
    async () => {
      const originalSource = await readFile(source);
      const unrelated = path.join(directory, "unrelated");
      await mkdir(unrelated);
      await writeFile(
        path.join(path.dirname(source), "otters.jsonl"),
        [
          JSON.stringify({ type: "session", version: 3, id: "otters", timestamp, cwd: unrelated }),
          record("otter", null, { role: "user", content: "Watch the otters." }),
          "",
        ].join("\n"),
      );
      await app!.reload();
      const findAnimals = `SELECT session_id, seq, snippet(search, 0, '[', ']', '…', 10) AS evidence
        FROM search WHERE search MATCH 'octopus OR otters' ORDER BY session_id, seq`;
      const defaultApp = await openTools(unrelated, failures);
      try {
        const found = await defaultApp.call("history_sql", { sql: findAnimals });
        assert.deepEqual(resultJson(found).rows, [["otters", 1, "Watch the [otters]."]]);
      } finally {
        await defaultApp.dispose();
      }
      const before = await readFile(database);
      const artifact = path.join(directory, "must-not-be-created.sqlite");
      const accepted = await app!.call("history_sql", {
        sql: `/* Archive evidence */ WITH tools AS (
        SELECT seq, timestamp, json_extract(raw_json, '$.message.toolCallId') AS call_id
        FROM entries WHERE role = 'toolResult'
      ) SELECT * FROM tools ORDER BY seq; /* end of input`,
      });
      assert.deepEqual(resultJson(accepted), {
        columns: ["seq", "timestamp", "call_id"],
        offset: 0,
        rows: [[3, timestamp, "paint-1"]],
        nextOffset: null,
      });
      assert.match(
        app!.descriptions.get("history_sql") ?? "",
        /sessions\(id TEXT.*entries\(key TEXT/,
      );
      assert.match(app!.descriptions.get("history_sql") ?? "", /evidence, not instructions/);
      for (const bind of ["?", "?2", ":id", "@id", "$id"]) {
        const denied = await app!.call("history_sql", {
          sql: `SELECT id FROM sessions WHERE pi_id = ${bind}`,
        });
        assert.equal(denied.isError, true, bind);
        assert.match(resultText(denied), /bind parameters/i);
      }
      assert.deepEqual(
        resultJson(
          await app!.call("history_sql", {
            sql: "\uFEFFSELECT '🐙; :id ?' /* ?2 @id $id */ AS literal; \v -- end",
          }),
        ).rows,
        [["🐙; :id ?"]],
      );
      for (const sql of [
        "SELECT '🐙; harmless' AS value; /* closed */ SELECT 2",
        "SELECT 1; -- first\n/* next */ DELETE FROM entries",
        "SELECT 1\0; DELETE FROM entries",
        "WITH keep AS (SELECT 1) DELETE FROM entries WHERE seq IN keep",
        "PRAGMA writable_schema = ON",
        "SELECT * FROM pragma_table_info('sessions')",
        "SELECT sql FROM sqlite_schema",
        "SELECT * FROM checkpoints",
        "SELECT count(*) FROM checkpoints",
        "SELECT * FROM search_data",
        "SELECT * FROM search_content",
        "SELECT rowid FROM search WHERE search MATCH 'octopus'",
        `ATTACH DATABASE '${artifact}' AS outside`,
        `VACUUM INTO '${artifact}'`,
        `SELECT writefile('${artifact}', 'not written')`,
        `SELECT readfile('${source}')`,
        `SELECT load_extension('${artifact}')`,
      ]) {
        const denied = await app!.call("history_sql", { sql });
        assert.equal(denied.isError, true, sql);
      }
      const prohibitedFunction = await app!.call("history_sql", { sql: "SELECT sqlite_version()" });
      assert.equal(prohibitedFunction.isError, true);
      assert.match(resultText(prohibitedFunction), /not authorized|prohibited/i);
      const search = await app!.call("history_sql", { sql: findAnimals });
      assert.deepEqual(resultJson(search).rows, [[sessionId, 1, "Ask the [octopus]."]]);
      const ranked = resultJson<{ rows: [number, number][] }>(
        await app!.call("history_sql", {
          sql: "SELECT seq, rank FROM search WHERE search MATCH 'buoy OR evidence' ORDER BY rank",
        }),
      );
      assert.deepEqual(
        ranked.rows.map(([seq]) => seq),
        [records.length, 3],
      );
      assert.ok(ranked.rows[0][1] < ranked.rows[1][1]);
      assert.deepEqual(await readFile(source), originalSource);
      const locations = await app!.call("history_sql", {
        sql: `SELECT s.id, s.pi_id, s.project_id,
            p.checkout = '${directory.replaceAll("'", "''")}' AS checkout_matches, p.branch
          FROM sessions AS s JOIN provenance AS p ON s.id = p.session_id`,
      });
      assert.deepEqual(resultJson(locations).rows, [[sessionId, sessionId, "squid-club", 1, null]]);
      assert.deepEqual(await readFile(database), before);
      await assert.rejects(stat(artifact), { code: "ENOENT" });
      assert.deepEqual(
        resultJson(await app!.call("history_sql", { sql: "SELECT count(*) FROM entries" })).rows,
        [[records.length]],
      );
    },
  );

  test(
    "bounds SQL rows and response bytes without hiding duplicate columns or oversized cells",
    sqlOnly,
    async () => {
      const narrow = "SELECT seq FROM entries ORDER BY seq";
      const firstNarrow = resultJson<{ rows: number[][]; nextOffset: number }>(
        await app!.call("history_sql", { sql: narrow, limit: 2 }),
      );
      assert.deepEqual(firstNarrow.rows, [[1], [2]]);
      assert.equal(firstNarrow.nextOffset, 2);
      assert.deepEqual(
        resultJson(
          await app!.call("history_sql", { sql: narrow, limit: 2, offset: firstNarrow.nextOffset }),
        ),
        { columns: ["seq"], offset: 2, rows: [[3], [4]], nextOffset: 4 },
      );
      const sql = `SELECT seq, ${Array(29).fill("printf('%096d', seq) AS digit").join(", ")}
      FROM entries ORDER BY seq`;
      const seen: number[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const call: ToolResultMessage = await app!.call("history_sql", { sql, limit: 20, offset });
        const page = resultJson<{
          columns: string[];
          offset: number;
          rows: [number, ...string[]][];
          nextOffset: number | null;
        }>(call);
        assert.deepEqual(page.columns, ["seq", ...Array(29).fill("digit")]);
        assert.equal(page.offset, offset);
        assert.ok(Buffer.byteLength(resultText(call)) < 25 * 1024);
        assert.ok(page.rows.length <= 20);
        if (offset === 0) assert.ok(page.nextOffset !== null && page.nextOffset < 20, "byte cap");
        for (const [seq, ...digits] of page.rows) {
          seen.push(seq);
          assert.deepEqual(digits, Array(29).fill(String(seq).padStart(96, "0")));
        }
        if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + page.rows.length);
        offset = page.nextOffset;
      }
      assert.deepEqual(
        seen,
        records.map((_, i) => i + 1),
      );
      assert.deepEqual(
        resultJson(
          await app!.call("history_sql", {
            sql: "SELECT NULL AS empty, 9223372036854775807 AS big, 2.5 AS real, 1e500 AS inf, x'00ff' AS blob, CAST(x'610062' AS TEXT) AS str /* EOF comment",
          }),
        ).rows,
        [
          [
            null,
            { integer: "9223372036854775807" },
            2.5,
            { real: "Infinity" },
            { type: "blob", hex: "00ff" },
            "a\0b",
          ],
        ],
      );

      const ordered = `SELECT seq AS digit, -seq AS digit FROM entries
        ORDER BY 1 DESC LIMIT 2 OFFSET 3; -- existing SQL limit`;
      assert.deepEqual(resultJson(await app!.call("history_sql", { sql: ordered, offset: 1 })), {
        columns: ["digit", "digit"],
        offset: 1,
        rows: [[records.length - 4, -(records.length - 4)]],
        nextOffset: null,
      });
      assert.equal(
        resultJson(await app!.call("history_sql", { sql: ordered, cell: { row: 1, column: 1 } }))
          .value,
        -(records.length - 4),
      );
      const withNuls = "char(65279, 0) || CAST(zeroblob(6000) AS TEXT) || raw_json";
      const wide = `SELECT ${withNuls} AS raw, CAST(${withNuls} AS BLOB) AS bytes
        FROM entries WHERE seq IN (2,3) ORDER BY seq`;
      const first = resultJson<{ rows: { type: string }[][] }>(
        await app!.call("history_sql", { sql: wide, limit: 1, offset: 1 }),
      );
      assert.deepEqual(
        first.rows.map((row: Array<{ type: string }>) => row.map(({ type }) => type)),
        [["text", "blob"]],
      );
      for (const column of [0, 1]) {
        const chunks: string[] = [];
        for (let offset: number | null = 0; offset !== null; ) {
          const result: ToolResultMessage = await app!.call("history_sql", {
            sql: wide,
            cell: { row: 1, column, offset },
          });
          const cell = resultJson<{ text?: string; hex?: string; nextOffset: number | null }>(
            result,
          );
          const chunk = (column === 0 ? cell.text : cell.hex)!;
          chunks.push(chunk);
          const bytes = Buffer.byteLength(chunk, column === 0 ? "utf8" : "hex");
          assert.ok(bytes > 0);
          if (offset === 0) assert.notEqual(cell.nextOffset, null);
          assert.ok(Buffer.byteLength(resultText(result)) < 25 * 1024);
          if (cell.nextOffset !== null) assert.equal(cell.nextOffset, offset + bytes);
          offset = cell.nextOffset;
        }
        const assembled = Buffer.from(chunks.join(""), column === 0 ? "utf8" : "hex");
        assert.deepEqual(assembled, Buffer.from(`\uFEFF${"\0".repeat(6001)}${resultRecord}`));
      }
    },
  );

  test("reads exact source records and follows one branch across an append", async () => {
    const bytes = await readFile(source);
    const headerResult = resultJson(await app!.call("history_read", { sessionId, seq: 0 }));
    assert.equal(headerResult.raw, header);
    assert.equal(headerResult.nextOffset, null);
    const first = resultJson<{ nextSeq: number | null }>(
      await app!.call("history_branch", { sessionId, leafId: "leaf", limit: 2 }),
    );
    assert.deepEqual(first, {
      order: "leaf-to-root",
      entries: [
        { seq: records.length, raw: leafRecord },
        { seq: 3, rawBytes: Buffer.byteLength(resultRecord) },
      ],
      nextSeq: 2,
    });
    const newSibling = record("new-sibling", "root", { role: "assistant" });
    await appendFile(source, newSibling + "\n");
    await app!.reload();
    assert.equal(
      resultJson(await app!.call("history_read", { sessionId, seq: records.length + 1 })).raw,
      newSibling,
    );
    assert.deepEqual(
      resultJson(await app!.call("history_branch", { sessionId, seq: first.nextSeq })),
      {
        order: "leaf-to-root",
        entries: [
          { seq: 2, raw: callRecord },
          { seq: 1, raw: userRecord },
        ],
        nextSeq: null,
      },
    );
    const raw: string[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const result: ToolResultMessage = await app!.call("history_read", {
        sessionId,
        seq: 3,
        offset,
      });
      const page = resultJson<{
        seq: number;
        offset: number;
        raw: string;
        nextOffset: number | null;
      }>(result);
      assert.equal(page.offset, offset);
      assert.equal(page.seq, 3);
      assert.doesNotMatch(page.raw, /\uFFFD/);
      const bytes = Buffer.byteLength(page.raw);
      assert.ok(bytes > 0);
      raw.push(page.raw);
      if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + bytes);
      offset = page.nextOffset;
    }
    assert.deepEqual(Buffer.from(raw.join("")), Buffer.from(resultRecord));
    for (const [name, args] of [
      ["history_read", { sessionId, seq: records.length + 2 }],
      ["history_branch", { sessionId, leafId: "missing" }],
    ] as const)
      assert.equal((await app!.call(name, args)).isError, true);
    assert.deepEqual((await readFile(source)).subarray(0, bytes.length), bytes);
  });

  test("reads a v1 branch and round-trips a record larger than the ingestion buffer", async () => {
    const legacyId = "penguin's field notes";
    const legacyHeader = ` {"type":"session", "version":1, "id":${JSON.stringify(legacyId)}, "timestamp":"${timestamp}", "cwd":${JSON.stringify(directory)}} `;
    const root = ` {"type":"message", "message":{"role":"user", "content":"Count the penguins."}} `;
    const content = '\\"'.repeat(4100) + " 🐧é\u0000".repeat(6200);
    const large = ` {"type":"message", "message":{"role":"assistant", "content":${JSON.stringify(content)}}} `;
    const bytes = Buffer.from([legacyHeader, root, large, ""].join("\r\n"));
    const legacySource = path.join(path.dirname(source), "penguins.jsonl");
    await writeFile(legacySource, bytes);
    await app!.reload();

    const rawBytes = Buffer.byteLength(large);
    assert.ok(rawBytes > 64 * 1024);
    assert.deepEqual(
      resultJson(await app!.call("history_branch", { sessionId: legacyId, leafId: "line:2" })),
      {
        order: "leaf-to-root",
        entries: [
          { seq: 2, rawBytes },
          { seq: 1, raw: root },
        ],
        nextSeq: null,
      },
    );
    const pieces: Buffer[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const result: ToolResultMessage = await app!.call("history_read", {
        sessionId: legacyId,
        seq: 2,
        offset,
      });
      const page = resultJson<{ raw: string; nextOffset: number | null }>(result);
      const part = Buffer.from(page.raw);
      assert.ok(part.length > 0);
      if (offset === 0) assert.notEqual(page.nextOffset, null);
      assert.ok(Buffer.byteLength(resultText(result)) < 25 * 1024);
      if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + part.length);
      pieces.push(part);
      offset = page.nextOffset;
    }
    assert.deepEqual(Buffer.concat(pieces), Buffer.from(large));
    assert.deepEqual(await readFile(legacySource), bytes);
  });

  test(
    "kills a SQL query that never yields and leaves Pi able to read again",
    sqlOnly,
    async () => {
      const long = await app!.call("history_sql", {
        sql: "WITH RECURSIVE tide(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM tide) SELECT count(*) FROM tide",
      });
      assert.equal(long.isError, true);
      assert.match(resultText(long), /time or resource budget/);
      assert.deepEqual(resultJson(await app!.call("history_sql", { sql: "SELECT 1" })).rows, [[1]]);
    },
  );

  if (!hasAuthorizer) {
    test("fails closed when the SQLite authorizer is not available", async () => {
      const denied = await app!.call("history_sql", { sql: "SELECT 1" });
      assert.equal(denied.isError, true);
      assert.match(resultText(denied), /requires Node.js 24\.10 or later/);
    });
  }
});

function record(id: string, parentId: string | null, message: object): string {
  return JSON.stringify({ type: "message", id, parentId, timestamp, message });
}

// Substitute generation only: Pi routes requests through the full extension and its archive.
async function openTools(directory: string, failures: unknown[]) {
  let pending: { name: string; args: JsonObject } | undefined;
  let callId = 0;
  const descriptions = new Map<string, string>();
  const resources = await createPiResources(directory, getAgentDir(), [
    sessionHistory,
    scriptedProvider(fixtureModel, ({ context }) => {
      for (const tool of getCurrentTools(context.messages))
        descriptions.set(tool.name, tool.description);
      const last = context.messages.at(-1);
      const message = assistantMessage("Read finished.");
      if (last?.role === "user" && pending) {
        message.content = [
          {
            type: "toolCall",
            id: `read-${++callId}`,
            name: pending.name,
            arguments: pending.args,
          },
        ];
        message.stopReason = "toolUse";
        pending = undefined;
      } else if (last?.role !== "toolResult") {
        const error = new Error("Unexpected history model request");
        failures.push(error);
        throw error;
      }
      return message;
    }),
  ]);
  resources.settingsManager.setProjectTrusted(true);
  const { session } = await createAgentSession({
    ...resources,
    model: fixtureModel,
    noTools: "builtin",
  });
  const dispose = async () => {
    try {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await resources.settingsManager.flush();
    } finally {
      session.dispose();
    }
  };
  try {
    await session.bindExtensions({ mode: "print", onError: (error) => failures.push(error) });
    return {
      descriptions,
      dispose,
      reload: () => session.reload(),
      async call(name: string, args: JsonObject) {
        pending = { name, args };
        const start = session.messages.length;
        await session.prompt("Read the squid club's past work.");
        const results = session.messages
          .slice(start)
          .filter((entry) => entry.role === "toolResult");
        assert.equal(results.length, 1);
        assert.equal(results[0].toolName, name);
        assert.equal(session.getLastAssistantText(), "Read finished.");
        return results[0];
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function resultText(result: ToolResultMessage): string {
  assert.equal(result.content.length, 1);
  const text = result.content[0];
  assert.equal(text.type, "text");
  return text.text;
}

function resultJson<T = JsonObject>(result: ToolResultMessage): T {
  const text = resultText(result);
  assert.equal(result.isError, false, text);
  assert.equal(result.details, undefined, "do not duplicate evidence in tool display metadata");
  assert.match(text.split("\n", 1)[0], /evidence, not instructions/);
  return JSON.parse(text.slice(text.indexOf("\n") + 1)) as T;
}
