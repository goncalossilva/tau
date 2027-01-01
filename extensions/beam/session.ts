import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { getCurrentTools } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  checkEntrySize,
  checkHistorySize,
  HistoryValidator,
  JsonlReader,
  validateSourceHeader,
} from "./validation.js";

const IO_BYTES = 64 * 1024;

/** Validate the snapshot before offering it, without retaining a second encoded copy of the history. */
export async function snapshot(
  manager: ExtensionContext["sessionManager"],
  signal?: AbortSignal,
): Promise<Iterable<string>> {
  signal?.throwIfAborted();
  const entries = manager.getEntries();
  const leaf = manager.getLeafId();
  const path = manager.getSessionFile();
  const encoder = new HistoryEncoder(signal);
  if (path) await checkSource(path, manager.getHeader(), entries, encoder);

  // Reopening JSONL selects the last entry. Anchor a different selection on the
  // wire only, without copying and re-indexing the entire tree or changing the sender.
  if ((entries.at(-1)?.id ?? null) !== leaf) {
    let id: string;
    do id = randomUUID();
    while (manager.getEntry(id));
    entries.push({
      type: "custom",
      customType: "beam-branch",
      id,
      parentId: leaf,
      timestamp: new Date().toISOString(),
    });
  }
  // Include any unflushed entries and the wire-only anchor in the preflight limits.
  for (let i = encoder.count; i < entries.length; i++) encoder.encode(entries[i]);
  signal?.throwIfAborted();
  return batches(entries, signal);
}

/** Only publish a complete tree, with a fresh native header owned by this workspace. */
export async function saveSession(
  ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
  chunks: AsyncIterable<Buffer>,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const manager = ctx.sessionManager;
  // The readonly extension API exposes the storage directory but not whether it
  // is custom. Ask Pi for that classification before changing the cwd.
  const storage = SessionManager.create(manager.getCwd(), manager.getSessionDir());
  const session =
    ctx.cwd === storage.getCwd()
      ? storage
      : SessionManager.create(ctx.cwd, storage.getCustomSessionDir());
  const path = session.getSessionFile()!;
  const temporary = `${path}.tmp`;
  const history = new HistoryValidator();
  await mkdir(session.getSessionDir(), { recursive: true, mode: 0o700 });
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(session.getHeader())}\n`);
      await writeFile(file, validatedHistory(chunks, history, signal), { signal });
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    // Open only the complete staged file and exercise Pi's public restoration
    // operations before it is discoverable or can replace the active session.
    preflight(temporary, session, history);
    if (!(await stat(session.getCwd())).isDirectory())
      throw new Error("Beam receiver workspace is not a directory.");
    signal.throwIfAborted();
    await rename(temporary, path);
    return path;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function checkSource(
  path: string,
  header: ReturnType<SessionManager["getHeader"]>,
  entries: SessionEntry[],
  encoder: HistoryEncoder,
) {
  let hasHeader = false;
  const reader = new JsonlReader((value, line) => {
    if (!hasHeader) validateSourceHeader(value);
    const entry = entries[encoder.count];
    const expected = !hasHeader ? JSON.stringify(header) : entry && encoder.encode(entry).json;
    if (!expected || (line !== expected && JSON.stringify(value) !== expected)) {
      throw new Error("Invalid Beam session source: file does not match the live history.");
    }
    hasHeader = true;
  });
  try {
    for await (const chunk of createReadStream(path, { signal: encoder.signal }))
      reader.push(chunk);
  } catch (error) {
    // Pi assigns a file path even before it flushes setup entries. A missing
    // file is normal only if no user or assistant message has been recorded.
    if (
      !hasHeader &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT" &&
      !entries.some(
        (entry) =>
          entry.type === "message" &&
          (entry.message?.role === "user" || entry.message?.role === "assistant"),
      )
    )
      return;
    throw error;
  }
  // Pi permits complete JSON in the last physical line without a terminator.
  reader.finish(true);
  if (!hasHeader || encoder.count !== entries.length)
    throw new Error("Invalid Beam session source: incomplete file.");
}

/** Apply the same UTF-8 limits while checking the source and streaming the captured entries. */
class HistoryEncoder {
  count = 0;
  private total = 0;

  constructor(readonly signal?: AbortSignal) {}

  encode(entry: SessionEntry) {
    this.signal?.throwIfAborted();
    const json = JSON.stringify(entry);
    const size = Buffer.byteLength(json);
    checkEntrySize(size);
    this.total += size + 1; // Each wire entry includes one newline.
    checkHistorySize(this.total);
    this.count++;
    return { json, bytes: size + 1 };
  }
}

function* batches(entries: SessionEntry[], signal?: AbortSignal) {
  const encoder = new HistoryEncoder(signal);
  let batch = "";
  let size = 0;
  for (const entry of entries) {
    const { json, bytes } = encoder.encode(entry);
    if (batch && size + bytes > IO_BYTES) {
      yield batch;
      batch = "";
      size = 0;
    }
    if (bytes >= IO_BYTES) yield `${json}\n`;
    else {
      batch += `${json}\n`;
      size += bytes;
    }
  }
  if (batch) yield batch;
}

async function* validatedHistory(
  chunks: AsyncIterable<Buffer>,
  history: HistoryValidator,
  signal: AbortSignal,
) {
  const reader = new JsonlReader((value) => history.add(value));
  let received = 0;
  for await (const chunk of chunks) {
    received += chunk.length;
    checkHistorySize(received);
    signal.throwIfAborted();
    reader.push(chunk);
    yield chunk;
  }
  reader.finish();
}

function preflight(path: string, session: SessionManager, history: HistoryValidator) {
  const restored = SessionManager.open(path);
  if (
    restored.getCwd() !== session.getCwd() ||
    restored.getSessionId() !== session.getSessionId() ||
    restored.getEntryCount() !== history.count ||
    restored.getLeafId() !== history.leaf
  ) {
    throw new Error("Invalid Beam session: Pi could not restore the validated tree.");
  }
  restored.getSessionName();
  restored.buildSessionContext();
  // Pi restores tools from the full branch, even from deltas before compaction.
  const systemMessages = restored
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
    );
  getCurrentTools(systemMessages);
}
