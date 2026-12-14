import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { defaultDatabase, resolveProject } from "../../extensions/session-history/project.js";

describe("session history project resolution", () => {
  let fixture: string;
  let agentDir: string;
  let archivePath: string;
  let trust: ProjectTrustStore;

  beforeEach(async () => {
    fixture = await realpath(await mkdtemp(path.join(tmpdir(), "tau-history-project-")));
    agentDir = path.join(fixture, "profile");
    archivePath = defaultDatabase(agentDir);
    trust = new ProjectTrustStore(agentDir);
  });

  afterEach(async () => {
    await rm(fixture, { recursive: true, force: true });
  });

  it("anchors a linked worktree's archive and identity at the main checkout", async () => {
    const main = await initRepo(fixture, "reef office");
    const linked = path.join(fixture, "reef\nannex");
    git(
      main,
      "remote",
      "add",
      "origin",
      "https://bot:fixture-token@git.example.test/coral/reef.git",
    );
    git(main, "worktree", "add", "-b", "tide/forecast", linked);
    git(main, "config", "extensions.worktreeConfig", "true");
    git(linked, "config", "--worktree", "remote.origin.url", "git.example.test:other/reef.git");
    await configure(main, { database: "records/reef.sqlite" });
    await configure(linked, { database: "wrong.sqlite", projectId: "wrong" });
    const nested = path.join(linked, "charts");
    await mkdir(nested);
    const fixtureAlias = path.join(fixture, "alias");
    await symlink(fixture, fixtureAlias, "dir");
    // Git can record a checkout through a symlink (such as /tmp on macOS).
    const linkedGitDir = git(linked, "rev-parse", "--absolute-git-dir").slice(0, -1);
    await writeFile(
      path.join(linkedGitDir, "gitdir"),
      `${path.join(fixtureAlias, "reef\nannex", ".git")}\n`,
    );
    trust.set(linked, true);

    const blocked = await resolveProject(nested, agentDir, true, linked);
    assert.equal(blocked.database, archivePath);
    assert.match(blocked.activeError ?? "", /saved Pi trust for the shared project root/);
    const mainAlias = path.join(fixtureAlias, "reef office");
    const approved = await resolveProject(nested, agentDir, true, mainAlias);
    assert.equal(approved.database, path.join(main, "records", "reef.sqlite"));
    assert.equal(approved.activeError, null);
    trust.set(mainAlias, true);

    const [mainProject, linkedProject, untrusted] = await Promise.all([
      resolveProject(main, agentDir, true),
      resolveProject(nested, agentDir, true),
      resolveProject(nested, agentDir),
    ]);
    const database = path.join(main, "records", "reef.sqlite");
    assert.deepEqual(mainProject, {
      database,
      projectId: "git:git.example.test/coral/reef",
      checkout: main,
      gitCheckout: true,
      branch: "main",
      root: main,
      missingDirectory: false,
      hasProjectConfig: true,
      activeError: null,
      warning: null,
    });
    assert.deepEqual(linkedProject, { ...mainProject, checkout: linked, branch: "tide/forecast" });
    assert.deepEqual(untrusted, { ...linkedProject, database: archivePath });

    await rm(path.join(main, ".pi", "session-history.json"));
    const noSharedConfig = await resolveProject(nested, agentDir, true);
    assert.equal(noSharedConfig.database, archivePath);
    assert.equal(noSharedConfig.projectId, mainProject.projectId);
    await configure(main, { database: "records/reef.sqlite" });

    await mkdir(path.dirname(linkedProject.database));
    await writeFile(linkedProject.database, "synthetic archive bytes");
    git(main, "worktree", "remove", "--force", linked);

    assert.deepEqual(await resolveProject(main, agentDir, true), mainProject);
    assert.equal(await readFile(mainProject.database, "utf8"), "synthetic archive bytes");
    const deleted = await resolveProject(nested, agentDir);
    assert.equal(deleted.database, archivePath);
    assert.match(deleted.projectId, /^local:/);
    assert.equal(deleted.checkout, nested);
    assert.equal(deleted.branch, null);
    assert.equal(deleted.root, null);
    assert.equal(deleted.missingDirectory, true);
    assert.equal(deleted.hasProjectConfig, null);
    assert.equal(deleted.activeError, null);
    assert.equal(deleted.warning, null);
  });

  it("normalizes transports without retaining credentials or conflating forks", async () => {
    const main = await initRepo(fixture, "lighthouse");
    const alternate = await initRepo(fixture, "oystercatcher");
    git(
      main,
      "remote",
      "add",
      "origin",
      "https://bot:fixture-token@GIT.example.test:443/coral/reef.git?key=fixture-secret#private",
    );
    git(alternate, "remote", "add", "source", "git@Git.Example.Test:coral/reef.git");
    const reference = await resolveProject(main, agentDir);
    assert.equal(reference.projectId, "git:git.example.test/coral/reef");
    assert.equal(reference.database, archivePath);
    assert.equal(reference.hasProjectConfig, false);
    assert.equal((await resolveProject(alternate, agentDir)).projectId, reference.projectId);

    git(alternate, "remote", "set-url", "source", "ssh://git@GIT.example.test:22/coral/reef.git/");
    assert.equal((await resolveProject(alternate, agentDir)).projectId, reference.projectId);

    git(alternate, "remote", "set-url", "source", "git@git.example.test:/coral/reef.git");
    assert.equal(
      (await resolveProject(alternate, agentDir)).projectId,
      "git:git.example.test:/coral/reef",
    );

    git(alternate, "remote", "rename", "source", "upstream");
    git(alternate, "remote", "add", "origin", "git@git.example.test:oyster/reef.git");
    const fork = await resolveProject(alternate, agentDir);
    assert.equal(fork.projectId, "git:git.example.test/oyster/reef");
    assert.equal(fork.database, reference.database);

    git(
      alternate,
      "remote",
      "set-url",
      "origin",
      "ssh://git@git.example.test:2222/oyster/reef.git",
    );
    assert.equal(
      (await resolveProject(alternate, agentDir)).projectId,
      "git:git.example.test:2222/oyster/reef",
    );

    for (const url of [
      "../local-mirror",
      "https:/bot:fixture-token@git.example.test/oyster/reef",
      "bot:fixture-token@git.example.test:coral/reef.git",
    ]) {
      git(alternate, "remote", "set-url", "origin", url);
      assert.match((await resolveProject(alternate, agentDir)).projectId, /^local:/);
    }
    git(alternate, "remote", "rename", "origin", "mirror");
    const ambiguous = await resolveProject(alternate, agentDir);
    assert.match(ambiguous.projectId, /^local:/);
    assert.match(ambiguous.warning ?? "", /Multiple Git remotes and no origin/);
    await configure(alternate, { database: "mirror.sqlite", projectId: "oyster-reef" });
    const overridden = await resolveProject(alternate, agentDir, true, alternate);
    assert.equal(overridden.database, path.join(alternate, "mirror.sqlite"));
    assert.equal(overridden.projectId, "oyster-reef");
    assert.equal(overridden.activeError, null);
    assert.equal(overridden.warning, ambiguous.warning);
  });

  it("keeps identity overrides independent of storage and historical discovery", async () => {
    const plain = path.join(fixture, "cabinet");
    await mkdir(plain);
    const defaults = await resolveProject(plain, agentDir, false);
    assert.equal(archivePath, path.join(agentDir, "history", "sessions.sqlite"));
    assert.deepEqual(defaults, {
      database: archivePath,
      projectId: defaults.projectId,
      checkout: plain,
      gitCheckout: false,
      branch: null,
      root: plain,
      missingDirectory: false,
      hasProjectConfig: false,
      activeError: null,
      warning: null,
    });
    assert.match(defaults.projectId, /^local:[a-f0-9]{64}$/);
    const configured = {
      database: path.join(fixture, "manual.sqlite"),
      projectId: "coral-lab",
    };
    await configure(plain, configured);
    assert.deepEqual(await resolveProject(plain, agentDir), {
      ...defaults,
      hasProjectConfig: true,
    });
    trust.set(plain, true);
    assert.deepEqual(await resolveProject(plain, agentDir, true), {
      ...defaults,
      ...configured,
      hasProjectConfig: true,
    });

    await configure(plain, { projectId: configured.projectId });
    assert.deepEqual(await resolveProject(plain, agentDir, true), {
      ...defaults,
      projectId: configured.projectId,
      hasProjectConfig: true,
    });

    await configure(plain, { database: configured.database, projectId: 7 });
    const invalid = await resolveProject(plain, agentDir, true);
    assert.deepEqual(invalid, {
      ...defaults,
      hasProjectConfig: true,
      activeError: invalid.warning,
      warning: invalid.warning,
    });
    assert.match(invalid.activeError ?? "", /nonempty database\/projectId strings/);
    assert.deepEqual(await resolveProject(plain, agentDir), {
      ...defaults,
      hasProjectConfig: true,
    });

    const configDir = path.join(plain, ".pi");
    await rm(configDir, { recursive: true });
    await writeFile(configDir, "not a directory");
    const blockedConfig = await resolveProject(plain, agentDir);
    assert.equal(blockedConfig.missingDirectory, false);
    assert.equal(blockedConfig.hasProjectConfig, null);

    const blockedCwd = await resolveProject(path.join(configDir, "project"), agentDir);
    assert.equal(blockedCwd.missingDirectory, false);
    assert.equal(blockedCwd.hasProjectConfig, null);
    assert.match(blockedCwd.warning ?? "", /Could not access/);
  });

  it("requires active Pi trust and limits explicit consent to the canonical shared root", async () => {
    const reef = path.join(fixture, "reef");
    const estuary = path.join(fixture, "estuary");
    await mkdir(reef);
    await mkdir(estuary);
    await configure(reef, { database: "reef.sqlite" });
    // Invalid settings expose any accidental read in the second project.
    await configure(estuary, { database: 17 });
    const alias = path.join(fixture, "sea garden");
    await symlink(reef, alias, "dir");

    for (const [cwd, activeTrusted, approval] of [
      [reef, false, alias],
      [reef, true, path.relative(process.cwd(), reef)],
      [reef, true, estuary],
      [estuary, true, alias],
    ] as const) {
      const denied = await resolveProject(cwd, agentDir, activeTrusted, approval);
      assert.equal(denied.database, archivePath);
      assert.match(denied.activeError ?? "", /trust/);
    }
    const historical = await resolveProject(reef, agentDir, undefined, alias);
    assert.equal(historical.database, archivePath);
    assert.equal(historical.activeError, null);

    const approved = await resolveProject(reef, agentDir, true, alias);
    assert.equal(approved.database, path.join(reef, "reef.sqlite"));
    assert.equal(approved.activeError, null);
    assert.equal(trust.get(reef), null);

    trust.set(fixture, true);
    assert.equal((await resolveProject(reef, agentDir, true)).database, approved.database);
    assert.equal((await resolveProject(reef, agentDir, false)).database, archivePath);
    trust.set(reef, false);
    assert.equal((await resolveProject(reef, agentDir, true)).database, archivePath);
    await writeFile(path.join(agentDir, "trust.json"), "not valid JSON");
    const brokenTrust = await resolveProject(estuary, agentDir, true);
    assert.equal(brokenTrust.database, archivePath);
    assert.match(brokenTrust.activeError ?? "", /Could not verify saved Pi trust/);
  });

  it("fails closed when a Git marker is broken rather than treating the cwd as non-Git", async () => {
    const cwd = path.join(fixture, "plankton lab");
    await configure(cwd, { database: "must-not-use.sqlite" });
    for (const makeMarker of [
      () => writeFile(path.join(cwd, ".git"), `gitdir: ${path.join(fixture, "missing")}\n`),
      () => mkdir(path.join(cwd, ".git")),
    ]) {
      await makeMarker();
      const active = await resolveProject(cwd, agentDir, true, cwd);
      assert.equal(active.root, null);
      assert.equal(active.hasProjectConfig, null);
      assert.equal(active.database, archivePath);
      assert.match(active.activeError ?? "", /Could not inspect Git metadata/);
      assert.equal((await resolveProject(cwd, agentDir)).activeError, null);
      await rm(path.join(cwd, ".git"), { recursive: true });
    }
  });

  it("uses a separate Git dir only when the main checkout can be verified", async () => {
    const main = path.join(fixture, "main");
    const gitDir = path.join(fixture, "metadata");
    const linked = path.join(fixture, "linked");
    await mkdir(main);
    git(main, "init", "-b", "main", "--separate-git-dir", gitDir);
    commit(main);
    git(main, "worktree", "add", "--detach", linked);
    await configure(main, { database: "history.sqlite" });
    await configure(gitDir, { database: "must-not-use.sqlite" });
    const mainProject = await resolveProject(main, agentDir, true, main);
    assert.equal(mainProject.root, main);
    assert.equal(mainProject.database, path.join(main, "history.sqlite"));
    assert.equal(mainProject.activeError, null);

    const unknownMain = await resolveProject(linked, agentDir, true, gitDir);
    assert.equal(unknownMain.root, null);
    assert.equal(unknownMain.database, archivePath);
    assert.equal(unknownMain.hasProjectConfig, null);
    assert.match(unknownMain.activeError ?? "", /shared main Git checkout/);

    git(main, "config", "core.worktree", main);
    const verified = await resolveProject(linked, agentDir, true, main);
    assert.equal(verified.root, main);
    assert.equal(verified.database, mainProject.database);
    assert.equal(verified.projectId, mainProject.projectId);
    assert.equal(verified.activeError, null);
  });

  it("does not follow a config symlink outside the authorized root", async () => {
    const reef = path.join(fixture, "reef");
    const other = path.join(fixture, "cabinet");
    await configure(other, { database: "must-not-use.sqlite" });
    await mkdir(path.join(reef, ".pi"), { recursive: true });
    await symlink(
      path.join(other, ".pi", "session-history.json"),
      path.join(reef, ".pi", "session-history.json"),
    );
    const denied = await resolveProject(reef, agentDir, true, reef);
    assert.equal(denied.database, archivePath);
    assert.equal(denied.hasProjectConfig, true);
    assert.match(denied.activeError ?? "", /Could not read/);
  });

  it("reports a bare-backed worktree with no shared main checkout and ignores linked routing", async () => {
    const seed = await initRepo(fixture, "seed");
    const bare = path.join(fixture, "reef.git");
    git(fixture, "clone", "--bare", seed, bare);
    git(bare, "remote", "set-url", "origin", "ssh://git@git.example.test/coral/reef.git");
    const linked = path.join(fixture, "annex");
    git(bare, "worktree", "add", "--detach", linked);
    await configure(linked, { database: "must-not-use.sqlite" });

    const project = await resolveProject(linked, agentDir, true, linked);
    assert.deepEqual(project, {
      database: archivePath,
      projectId: "git:git.example.test/coral/reef",
      checkout: linked,
      gitCheckout: true,
      branch: null,
      root: null,
      missingDirectory: false,
      hasProjectConfig: null,
      activeError: project.warning,
      warning: project.warning,
    });
    assert.match(project.warning ?? "", /shared main Git checkout/);
  });
});

async function initRepo(parent: string, name: string) {
  const cwd = path.join(parent, name);
  await mkdir(cwd);
  git(cwd, "init", "-b", "main");
  commit(cwd);
  return cwd;
}

function commit(cwd: string) {
  git(
    cwd,
    "-c",
    "user.name=Reef Robot",
    "-c",
    "user.email=reef@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "Open the reef office",
  );
}

async function configure(root: string, config: Record<string, unknown>) {
  await mkdir(path.join(root, ".pi"), { recursive: true });
  await writeFile(path.join(root, ".pi", "session-history.json"), JSON.stringify(config));
}

/** Git fixtures use real local repositories but cannot invoke hooks or network transport. */
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    encoding: "utf8",
    stdio: "pipe",
    timeout: 10_000,
  });
}
