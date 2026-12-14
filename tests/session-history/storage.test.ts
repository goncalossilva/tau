import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, describe, test } from "node:test";
import { openArchive } from "../../extensions/session-history/archive.js";
import {
  assertPrivateRoute,
  assertPrivateStorage,
} from "../../extensions/session-history/storage.mjs";

describe("private archive storage", () => {
  let root: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tau-private-history-")));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("opens an initialized database while another Pi owns the writer lock, even before WAL is available", () => {
    const file = path.join(root, "herons", "colony.sqlite");
    const first = openArchive(file);
    try {
      assert.equal(lstatSync(path.dirname(file)).mode & 0o777, 0o700);
      assert.equal(lstatSync(file).mode & 0o777, 0o600);
      first.exec("PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE");
      const peer = openArchive(file);
      try {
        assert.equal(peer.prepare("SELECT count(*) AS n FROM sessions").get()?.n, 0);
        assertExternalWriterIsLockedOut(file);
      } finally {
        peer.close();
      }
      first.exec("COMMIT");
      const next = openArchive(file);
      try {
        assert.equal(next.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
      } finally {
        next.close();
      }
    } finally {
      first.close();
    }
  });

  test("refuses public or replaceable database and sidecar entries before touching their contents", async () => {
    const db = path.join(root, "history.sqlite");
    const contents = Buffer.from("heron colony");
    const target = path.join(root, "existing");
    await writeFile(target, contents, { mode: 0o600 });
    for (const kind of ["public", "symlink", "hardlink", "sidecar"]) {
      if (kind === "public") {
        await writeFile(db, contents);
        await chmod(db, 0o644);
      } else if (kind === "symlink") await symlink(target, db);
      else if (kind === "hardlink") await link(target, db);
      else await symlink(target, db + "-wal");
      assert.throws(() => openArchive(db), /private regular file|symbolic link/i);
      assert.deepEqual(await readFile(kind === "public" ? db : target), contents);
      await rm(kind === "sidecar" ? db + "-wal" : db);
    }
    const shared = path.join(root, "shared");
    await mkdir(path.join(shared, "private"), { recursive: true });
    await chmod(shared, 0o777);
    await symlink(path.join(shared, "private"), path.join(root, "alias"));
    assert.throws(
      () => openArchive(path.join(root, "alias", "sessions.sqlite")),
      /replace files|writable/i,
    );
  });

  test("refuses orphan sidecars without creating a database or recovering an empty one", async () => {
    const file = path.join(root, "history.sqlite");
    const contents = Buffer.from("orphan rookery cache");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = file + suffix;
      await writeFile(sidecar, contents, { mode: 0o600 });
      assert.throws(() => openArchive(file), /orphan sidecars/i);
      assert.throws(() => lstatSync(file), { code: "ENOENT" });
      await writeFile(file, "", { mode: 0o600 });
      assert.throws(() => openArchive(file), /orphan sidecars/i);
      assert.throws(() => assertPrivateStorage(file), /orphan sidecars/i);
      assert.equal(lstatSync(file).size, 0);
      assert.deepEqual(await readFile(sidecar), contents);
      await rm(file);
      await rm(sidecar);
    }
    await writeFile(file, "", { mode: 0o600 });
    openArchive(file).close();
    assert.ok(lstatSync(file).size > 0);
  });

  test("preserves unmanaged and incompatible SQLite files, even with no tables", async () => {
    const owned = path.join(root, "history.sqlite");
    const archive = openArchive(owned);
    const applicationId = archive.prepare("PRAGMA application_id").get()!.application_id;
    archive.exec("PRAGMA user_version=2");
    archive.close();
    assert.throws(() => openArchive(owned), /unsupported history database version/i);
    const file = path.join(root, "herons.sqlite");
    for (const [id, encoding, error] of [
      [0, "UTF-8", /contains another database/i],
      [0, "UTF-16", /contains another database/i],
      [applicationId, "UTF-16", /must use UTF-8 encoding/i],
    ] as const) {
      await writeFile(file, "", { mode: 0o600 });
      const existing = new DatabaseSync(file);
      try {
        // SQLite persists the encoding when it first writes the schema.
        existing.exec(`PRAGMA encoding='${encoding}'; CREATE TABLE herons(id);
          PRAGMA user_version=1; PRAGMA application_id=${id}`);
        if (encoding === "UTF-8") existing.exec("INSERT INTO herons VALUES('night heron')");
        else existing.exec("DROP TABLE herons");
      } finally {
        existing.close();
      }
      const contents = await readFile(file);
      assert.throws(() => openArchive(file), error);
      assert.deepEqual(await readFile(file), contents);
      await rm(file);
    }
  });

  test("resolves trusted relative symlink targets in filesystem order", async () => {
    const actual = path.join(root, "actual");
    const child = path.join(actual, "child");
    await mkdir(actual, { mode: 0o700 });
    await mkdir(child, { mode: 0o700 });
    await symlink(path.relative(root, child), path.join(root, "hop"));
    await symlink("hop/..", path.join(root, "alias"));
    const archive = openArchive(path.join(root, "alias", "sessions.sqlite"));
    try {
      assert.equal(archive.location(), path.join(actual, "sessions.sqlite"));
    } finally {
      archive.close();
    }
  });

  test("requires private route directories and trusted ancestors", async () => {
    const history = path.join(root, "history");
    const routes = path.join(history, "routes");
    const marker = path.join(routes, "session-heron");
    assert.equal(assertPrivateRoute(marker), marker);
    assert.equal(lstatSync(routes).mode & 0o777, 0o700);
    await chmod(routes, 0o755);
    assert.throws(() => assertPrivateRoute(marker), /private directory/i);
    await chmod(routes, 0o700);
    await chmod(history, 0o777);
    assert.throws(() => assertPrivateRoute(marker), /replace files/i);
    await chmod(history, 0o700);
    const alias = path.join(root, "alias");
    await symlink(routes, alias);
    assert.throws(
      () => assertPrivateRoute(path.join(alias, "session-heron")),
      /private directory/i,
    );
  });

  test("checks route files without mistaking immutable marker publication for tampering", async () => {
    const marker = path.join(root, "routes", "session-heron");
    const temp = marker + ".temp";
    assert.equal(assertPrivateRoute(marker), marker);
    assert.throws(() => lstatSync(marker), { code: "ENOENT" });
    await mkdir(marker, { mode: 0o700 });
    assert.throws(() => assertPrivateRoute(marker), /private regular file/i);
    await rm(marker, { recursive: true });
    await writeFile(temp, "{}", { mode: 0o600 });
    await symlink(temp, marker);
    assert.throws(() => assertPrivateRoute(marker), /private regular file/i);
    await rm(marker);
    await link(temp, marker);
    assert.equal(assertPrivateRoute(marker), marker);
    await rm(temp);
    assert.equal(assertPrivateRoute(marker), marker);
    await chmod(marker, 0o644);
    assert.throws(() => assertPrivateRoute(marker), /private regular file/i);
  });
});

/** A peer in this process can see cached SQLite lock state; check the OS lock from another one. */
function assertExternalWriterIsLockedOut(file: string) {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import assert from 'node:assert/strict';
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    try {
      assert.throws(() => db.exec('BEGIN IMMEDIATE'), { errcode: 5 });
    } finally {
      db.close();
    }`,
    file,
  ]);
}
