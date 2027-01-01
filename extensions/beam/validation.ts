import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { Type as T } from "typebox";
import { Compile, type Validator } from "typebox/compile";

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/** Pi's JSONL loader skips bad rows. Validate without coercing or stripping extension metadata. */
export class HistoryValidator {
  // Store only IDs and the allowed replacement content for editable entries.
  private readonly entries = new Map<string, Validator | undefined>();
  leaf: string | null = null;

  get count() {
    return this.entries.size;
  }

  add(entry: unknown) {
    if (
      !sessionEntry.Check(entry) ||
      !Number.isFinite(Date.parse(entry.timestamp)) ||
      this.entries.has(entry.id) ||
      (entry.parentId !== null && !this.entries.has(entry.parentId)) ||
      !this.validReferences(entry)
    )
      throw new Error("Invalid Beam session history entry.");

    let replacement: Validator | undefined;
    if (entry.type === "custom_message") replacement = userEdit;
    if (entry.type === "message") {
      const { role } = entry.message;
      if (role === "assistant") replacement = assistantEdit;
      if (role === "user" || role === "toolResult") replacement = userEdit;
    }
    this.entries.set(entry.id, replacement);
    this.leaf = entry.id;
  }

  private validReferences(entry: T.Static<typeof entrySchema>) {
    switch (entry.type) {
      case "label":
        return this.entries.has(entry.targetId);
      case "context_edit":
        return this.entries.get(entry.targetId)?.Check(entry.replacement);
      case "compaction":
        return entry.firstKeptEntryId === entry.id || this.entries.has(entry.firstKeptEntryId);
      default:
        // A fork can retain a summary without retaining the abandoned branch it references.
        return true;
    }
  }
}

export function validateSourceHeader(value: unknown) {
  if (!header.Check(value) || !Number.isFinite(Date.parse(value.timestamp)))
    throw new Error("Invalid Beam session source header.");
}

export function checkEntrySize(bytes: number) {
  if (bytes > MAX_ENTRY_BYTES) throw new Error("Beam session entry exceeds 16 MiB.");
}

export function checkHistorySize(bytes: number) {
  if (bytes > MAX_HISTORY_BYTES) throw new Error("Beam session exceeds 256 MiB.");
}

/** Decode each line once, growing a bounded buffer only for lines spanning chunks. */
export class JsonlReader {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private pending = Buffer.alloc(0);
  private used = 0;

  constructor(private readonly onValue: (value: unknown, line: string) => void) {}

  push(chunk: Buffer) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      const part = chunk.subarray(start, end);
      if (this.used) {
        this.append(part);
        this.read(this.pending.subarray(0, this.used));
        this.used = 0;
      } else this.read(part);
      start = end + 1;
    }
    if (start < chunk.length) this.append(chunk.subarray(start));
  }

  finish(allowFinalLine = false) {
    if (!this.used) return;
    if (!allowFinalLine) throw new Error("Incomplete Beam session history.");
    this.read(this.pending.subarray(0, this.used));
  }

  private append(part: Buffer) {
    const size = this.used + part.length;
    checkEntrySize(size);
    if (size > this.pending.length) {
      const next = Buffer.allocUnsafe(
        Math.min(MAX_ENTRY_BYTES, Math.max(size, this.pending.length * 2)),
      );
      this.pending.copy(next, 0, 0, this.used);
      this.pending = next;
    }
    part.copy(this.pending, this.used);
    this.used = size;
  }

  private read(bytes: Buffer) {
    checkEntrySize(bytes.length);
    let line: string;
    let value: unknown;
    try {
      line = this.decoder.decode(bytes);
      // Check decoded strings (including extension data), not literal backslash
      // escapes. Avoid a reviver traversal for ordinary text and large images.
      const controls = /\\u00(?:1b|[89][a-f0-9])|[\u0080-\u009f]/i.test(line);
      value = JSON.parse(line, controls ? checkTerminalText : undefined);
    } catch (cause) {
      if (!(cause instanceof SyntaxError || cause instanceof TypeError)) throw cause;
      throw new Error("Invalid Beam session JSONL entry.", { cause });
    }
    this.onValue(value, line);
  }
}

/** Preserve SGR styling, but refuse other terminal commands rather than rewriting the transcript. */
function checkTerminalText(key: string, value: unknown) {
  // oxlint-disable-next-line no-control-regex -- reject non-SGR escape sequences and C1 controls.
  const unsafe = /\u001b(?!\[[0-9;:]*m)|[\u0080-\u009f]/;
  if (unsafe.test(key) || (typeof value === "string" && unsafe.test(value))) {
    throw new Error("Beam cannot safely display the terminal controls in this session.");
  }
  return value;
}

// Only Pi's standard fields have a fixed shape. Provider payloads and custom data stay opaque.
const string = T.String();
const number = T.Number();
const id = T.String({ minLength: 1 });
const optionalString = T.Optional(string);
const optionalNumber = T.Optional(number);
const optionalBoolean = T.Optional(T.Boolean());
const object = T.Object({});
const header = Compile(
  T.Object({
    type: T.Literal("session"),
    version: T.Literal(CURRENT_SESSION_VERSION),
    id,
    timestamp: string,
    cwd: string,
    parentSession: optionalString,
  }),
);

const tokens = { input: number, output: number, cacheRead: number, cacheWrite: number };
const usage = T.Object({
  ...tokens,
  cacheWrite1h: optionalNumber,
  reasoning: optionalNumber,
  imageOutput: optionalNumber,
  totalTokens: number,
  cost: T.Object({ ...tokens, total: number, totalFromProvider: optionalBoolean }),
});
const diagnostic = T.Object({
  type: string,
  timestamp: number,
  details: T.Optional(object),
  error: T.Optional(
    T.Object({
      message: string,
      name: optionalString,
      stack: optionalString,
      code: T.Optional(T.Union([string, number])),
    }),
  ),
});
const deferred = T.Object({
  provider: string,
  modelId: string,
  api: string,
  id: string,
  expiresAt: optionalNumber,
  pollAfterMs: optionalNumber,
});
const nestedCalls = T.Object({
  complete: T.Boolean(),
  calls: T.Array(
    T.Object({
      id: string,
      name: string,
      status: T.Enum(["ok", "error", "unfinished"]),
      arguments: T.Optional(object),
      argumentsBytes: optionalNumber,
      durationMs: optionalNumber,
      error: optionalString,
    }),
  ),
});
const tool = T.Object({
  name: id,
  description: string,
  parameters: object,
  constrainedSampling: T.Optional(
    T.Union([
      T.Literal(false),
      T.Object({ type: T.Literal("json_schema"), strict: T.Enum(["prefer", "require"]) }),
      T.Object({
        type: T.Literal("grammar"),
        variants: T.Object({}, { additionalProperties: string }),
      }),
    ]),
  ),
});

const text = T.Object({ type: T.Literal("text"), text: string, textSignature: optionalString });
const image = T.Object({ type: T.Literal("image"), data: string, mimeType: string });
const thinking = T.Object({
  type: T.Literal("thinking"),
  thinking: string,
  thinkingSignature: optionalString,
  redacted: optionalBoolean,
});
const toolCall = T.Object({
  type: T.Literal("toolCall"),
  id: string,
  name: string,
  arguments: object,
  thoughtSignature: optionalString,
  namespace: optionalString,
  argumentsError: optionalString,
});
const toolContent = T.Array(T.Union([text, image]));
const userContent = T.Union([string, toolContent]);
const assistantContent = T.Array(T.Union([text, thinking, toolCall]));
const custom = { customType: string, display: T.Boolean(), content: userContent };
const system = T.Object({
  role: T.Literal("system"),
  timestamp: number,
  content: T.Union([string, T.Array(text)]),
  sections: T.Optional(T.Object({}, { additionalProperties: T.Union([string, T.Null()]) })),
  toolsAdded: T.Optional(T.Array(tool)),
  toolsRemoved: T.Optional(T.Array(T.Object({ name: id }))),
});
const message = T.Union([
  system,
  T.Object({ role: T.Literal("user"), timestamp: number, content: userContent }),
  T.Object({
    role: T.Literal("assistant"),
    timestamp: number,
    content: assistantContent,
    api: string,
    provider: string,
    model: string,
    usage,
    stopReason: T.Enum(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]),
    responseModel: optionalString,
    responseId: optionalString,
    providerThinkingLevel: optionalString,
    thinkingLevel: optionalString,
    diagnostics: T.Optional(T.Array(diagnostic)),
    errorMessage: optionalString,
    rawStopReason: optionalString,
    endTurn: optionalBoolean,
    durationMs: optionalNumber,
    deferred: T.Optional(deferred),
  }),
  T.Object({
    role: T.Literal("toolResult"),
    timestamp: number,
    content: toolContent,
    toolCallId: string,
    toolName: string,
    isError: T.Boolean(),
    usage: T.Optional(usage),
    durationMs: optionalNumber,
    nestedCalls: T.Optional(nestedCalls),
  }),
  T.Object({
    role: T.Literal("bashExecution"),
    timestamp: number,
    command: string,
    output: string,
    cancelled: T.Boolean(),
    truncated: T.Boolean(),
    exitCode: optionalNumber,
    fullOutputPath: optionalString,
    fullOutputError: optionalString,
    excludeFromContext: optionalBoolean,
  }),
  T.Object({ role: T.Literal("custom"), timestamp: number, ...custom }),
  T.Object({
    role: T.Literal("branchSummary"),
    timestamp: number,
    summary: string,
    fromId: T.Union([string, T.Null()]),
  }),
  T.Object({
    role: T.Literal("compactionSummary"),
    timestamp: number,
    summary: string,
    tokensBefore: number,
  }),
]);

// Pi allows string replacements on every editable role, normalizing them to text blocks as needed.
const userEdit = Compile(T.Union([T.Null(), T.Object({ content: userContent })]));
const assistantEdit = Compile(
  T.Union([T.Null(), T.Object({ content: T.Union([string, assistantContent]) })]),
);
const summary = { summary: string, usage: T.Optional(usage), fromHook: optionalBoolean };
const entrySchema = T.Intersect([
  T.Object({ id, parentId: T.Union([string, T.Null()]), timestamp: string }),
  T.Union([
    T.Object({ type: T.Literal("message"), message }),
    T.Object({ type: T.Literal("model_change"), provider: string, modelId: string }),
    T.Object({ type: T.Literal("thinking_level_change"), thinkingLevel: string }),
    T.Object({
      type: T.Literal("usage"),
      kind: string,
      provider: string,
      model: string,
      usage,
      note: optionalString,
    }),
    T.Object({
      type: T.Literal("compaction"),
      ...summary,
      firstKeptEntryId: string,
      tokensBefore: number,
      systemMessage: T.Optional(system),
    }),
    T.Object({ type: T.Literal("branch_summary"), fromId: id, ...summary }),
    T.Object({ type: T.Literal("context_edit"), targetId: string, replacement: T.Unknown() }),
    T.Object({ type: T.Literal("custom"), customType: string }),
    T.Object({ type: T.Literal("custom_message"), ...custom }),
    T.Object({ type: T.Literal("label"), targetId: string, label: optionalString }),
    T.Object({ type: T.Literal("session_info"), name: optionalString }),
  ]),
]);
const sessionEntry = Compile(entrySchema);
