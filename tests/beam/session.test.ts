import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { saveSession, snapshot } from "../../extensions/beam/session.js";
import { assistantMessage, isolatePiHome } from "../helpers/pi.js";

describe("beam session files", () => {
  let home: Awaited<ReturnType<typeof isolatePiHome>>;
  let sourceCwd: string;
  let targetCwd: string;

  beforeEach(async () => {
    home = await isolatePiHome();
    const root = path.dirname(getAgentDir());
    sourceCwd = path.join(root, "lunar-bakery");
    targetCwd = path.join(root, "orbital-cafe");
    await Promise.all([mkdir(sourceCwd), mkdir(targetCwd)]);
  });

  afterEach(async () => {
    await home?.dispose();
  });

  for (const storage of ["default", "custom"] as const) {
    test(`restores the exact latest leaf in ${storage} storage at a different cwd`, async () => {
      const directory = storage === "custom" ? path.join(sourceCwd, "transcripts") : undefined;
      const source = SessionManager.create(sourceCwd, directory);
      source.appendMessage({
        role: "system",
        content: [{ type: "text", text: "Run the orbital café." }],
        sections: { tools: "Bake only after takeoff." },
        toolsAdded: [{ name: "bake", description: "Bake", parameters: { type: "object" } }],
        timestamp: 0,
      });
      const order = source.appendMessage({
        role: "user",
        content: "🥐".repeat(20_000),
        timestamp: 1,
      });
      source.appendContextEdit(order, { content: "Only one croissant, please." });
      const leaf = source.appendMessage(assistantMessage("Coming right up."));
      const wire = [...(await snapshot(source))];
      const body = Buffer.from(wire.join(""));
      const original = await readFile(source.getSessionFile()!);
      assert.deepEqual(body, original.subarray(original.indexOf(10) + 1));
      const receivedPath = await saveSession(
        { sessionManager: source, cwd: targetCwd },
        splitCroissant(body),
        new AbortController().signal,
      );
      const received = SessionManager.open(receivedPath, directory);
      assert.equal(
        path.dirname(receivedPath),
        SessionManager.create(targetCwd, directory).getSessionDir(),
      );
      assert.equal(received.getCwd(), targetCwd);
      assert.equal(received.getLeafId(), leaf);
      assert.deepEqual(
        received.getEntries(),
        SessionManager.open(source.getSessionFile()!).getEntries(),
      );
      assert.deepEqual(received.buildSessionContext(), source.buildSessionContext());
    });
  }

  for (const storage of ["deferred", "ephemeral"] as const) {
    test(`snapshots ${storage} setup history without creating a source file`, async () => {
      const source =
        storage === "deferred"
          ? SessionManager.create(sourceCwd)
          : SessionManager.inMemory(sourceCwd);
      source.appendModelChange("bakery", "croissant");
      source.appendThinkingLevelChange("off");
      const wire = await snapshot(source);
      assert.equal(
        [...wire].join(""),
        source
          .getEntries()
          .map((entry) => `${JSON.stringify(entry)}\n`)
          .join(""),
      );
      const file = source.getSessionFile();
      if (file) await assert.rejects(stat(file), { code: "ENOENT" });
    });
  }

  test("preserves text and SGR styles but refuses terminal commands before publication", async () => {
    const receiver = SessionManager.create(targetCwd);
    const signal = new AbortController().signal;
    function importText(text: string) {
      const history = SessionManager.inMemory(sourceCwd);
      history.appendMessage(assistantMessage(`🥐 ${text}`));
      const entry = history.getEntries()[0];
      return saveSession(
        { sessionManager: receiver, cwd: targetCwd },
        splitCroissant(Buffer.from(`${JSON.stringify(entry)}\n`)),
        signal,
      );
    }
    for (const control of [
      "\x1b]52;c;Zml4dHVyZQ==\x07",
      "\x1bPexample\x1b\\",
      "\x9dtitle",
      "\x1b[2J",
    ]) {
      await assert.rejects(importText(control), /terminal controls/);
    }
    assert.deepEqual(await readdir(receiver.getSessionDir()), []);
    const safe = "\x1b[1;32mFresh\x1b[0m, literal \\u001b]52";
    const saved = SessionManager.open(await importText(safe));
    assert.deepEqual(saved.buildSessionContext().messages, [assistantMessage(`🥐 ${safe}`)]);
  });

  test("rejects an oversized multibyte entry on both ends", async () => {
    const source = SessionManager.inMemory(sourceCwd);
    source.appendCustomEntry("recipe", { ingredients: "🥐".repeat(4 * 1024 * 1024) });
    await assert.rejects(snapshot(source), /entry exceeds 16 MiB/);
    const receiver = SessionManager.create(targetCwd);
    const entry = Buffer.from(`${JSON.stringify(source.getEntries()[0])}\n`);
    const signal = new AbortController().signal;
    await assert.rejects(
      saveSession({ sessionManager: receiver, cwd: targetCwd }, splitCroissant(entry), signal),
      /entry exceeds 16 MiB/,
    );
    assert.deepEqual(await readdir(receiver.getSessionDir()), []);
  });
});

/** Deliver a large entry in uneven chunks, including a split inside a UTF-8 code point. */
async function* splitCroissant(bytes: Buffer) {
  const split = bytes.indexOf(Buffer.from("🥐")) + 1;
  assert.ok(split > 0);
  yield bytes.subarray(0, split);
  yield bytes.subarray(split);
}
