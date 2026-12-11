import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createAgentSession,
  createAgentSessionRuntime,
  initTheme,
  keyHint,
  keyText,
  SessionManager,
  type AgentSessionEvent,
  type CustomEntry,
  type ExtensionCommandContext,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import worktree from "../extensions/worktree.js";
import { deadline } from "./helpers/async.js";
import { clipboardBoundary } from "./helpers/clipboard.js";
import {
  assistantMessage,
  createPiResources,
  fixtureModel,
  isolatePiHome,
  uiBoundary,
} from "./helpers/pi.js";

describe("worktree", { concurrency: false }, () => {
  let directory: string | undefined;
  let repo: string;
  let history: SessionManager;
  let home: Awaited<ReturnType<typeof isolatePiHome>> | undefined;
  let ui: Awaited<ReturnType<typeof openWorktree>> | undefined;
  let external: ReturnType<typeof processBoundary> | undefined;
  let clipboard: ReturnType<typeof clipboardBoundary>;
  let failures: unknown[];

  beforeEach(async () => {
    failures = [];
    home = await isolatePiHome();
    directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "tau-worktree-")));
    repo = path.join(directory, "otter's café $coins");
    await mkdir(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Otter Keeper");
    git(repo, "config", "user.email", "otter@example.invalid");
    await writeFile(path.join(repo, "menu.txt"), "Kelp croissants\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Open the underwater café");
    history = conversation(repo, path.join(directory, "session vault"));
    clipboard = clipboardBoundary(failures);
    external = processBoundary(directory, failures, clipboard);
  });

  afterEach(async () => {
    try {
      clipboard?.release();
      await ui?.dispose();
      assert.deepEqual(
        failures,
        [],
        "Pi must not swallow unexpected UI, subprocess or extension errors",
      );
    } finally {
      ui = undefined;
      await external?.dispose();
      external = undefined;
      await clipboard?.dispose();
      mock.restoreAll();
      syncBuiltinESMExports();
      if (directory) await rm(directory, { recursive: true, force: true });
      directory = undefined;
      await home?.dispose();
      home = undefined;
    }
  });

  test("moves a checked-out feature into its own worktree with durable, usable stash recovery instructions", async () => {
    process.env.PI_CLIPBOARD_OSC52 = "1";
    git(repo, "checkout", "-b", "Feature/Otter");
    const staged = "Kelp croissants\n  Espresso for eight. 🐙\n";
    const working = `${staged}One extra kelp shot.\n`;
    const untracked = Buffer.from([0, 255, 10, 13, 42]);
    await writeFile(path.join(repo, "menu.txt"), staged);
    git(repo, "add", "menu.txt");
    await writeFile(path.join(repo, "menu.txt"), working);
    await writeFile(path.join(repo, "secret recipe.bin"), untracked);
    ui = await openWorktree(directory!, history, failures, {
      confirm: async (title) => {
        assert.match(title, /switch main worktree/i);
        return true;
      },
      select: async (title, options) => {
        assert.match(title, /main worktree.*uncommitted/i);
        return choose(options, /^Stash changes/);
      },
    });
    const sourceFile = history.getSessionFile()!;
    const context = structuredClone(history.buildSessionContext());

    const paused = clipboard.pause();
    let completed = false;
    const creating = ui.prompt("/worktree new refs/heads/Feature/Otter").then(() => {
      completed = true;
    });
    let openCopy: ReturnType<typeof clipboard.pause> | undefined;
    let reloading: Promise<void> | undefined;
    try {
      await deadline(paused.ready, "stash recovery clipboard write");
      assert.equal(completed, false, "the workflow waits for the asynchronous copy");
      assert.equal(
        history
          .getEntries()
          .some((entry) => entry.type === "custom" && entry.customType.startsWith("worktree-")),
        false,
        "the copy result is not persisted before the writer completes",
      );
      openCopy = clipboard.pause();
      reloading = ui.session.reload();
      await deadline(ui.shutdownStarted, "reload during stash recovery copy");
      paused.release();
      await deadline(openCopy.ready, "manual open clipboard write");
      assert.equal(completed, false, "the batch also waits for its second clipboard write");
    } finally {
      paused.release();
      openCopy?.release();
      await Promise.all([creating, reloading]);
    }

    const target = `${repo}-feature-otter`;
    assert.equal(git(target, "branch", "--show-current").trim(), "Feature/Otter");
    assert.equal(git(repo, "branch", "--show-current").trim(), "main");
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(
      ui.session.sessionFile,
      sourceFile,
      "new opens manually rather than switching the running session",
    );
    assert.deepEqual(
      history.buildSessionContext(),
      context,
      "operational instructions are not model input",
    );
    const stash = git(repo, "rev-parse", "stash@{0}").trim();
    assert.equal(
      git(repo, "show", `${stash}^2:menu.txt`),
      staged,
      "the original index remains recoverable",
    );
    const restore = commandEntry(SessionManager.open(sourceFile), "worktree-restore-command");
    const open = commandEntry(SessionManager.open(sourceFile), "worktree-open-command");
    assert.deepEqual(
      ui.shutdownEntries,
      [[restore, open]],
      "the later shutdown handler sees the entire outgoing batch, including its second copy",
    );
    assert.deepEqual(interpretCommand(restore.data!.command, directory!), {
      cwd: target,
      program: "git",
      args: ["stash", "apply", stash],
    });
    assert.deepEqual(interpretCommand(open.data!.command, directory!), {
      cwd: target,
      program: "pi",
      args: [],
    });
    const commands = [restore.data!.command, open.data!.command];
    assert.deepEqual(
      clipboard.writes,
      commands.map((command) => Buffer.from(command)),
    );
    assert.deepEqual(
      Buffer.concat(clipboard.stdout),
      Buffer.from(
        commands
          .map((command) => `\x1b]52;c;${Buffer.from(command).toString("base64")}\x07`)
          .join(""),
      ),
      "remote TUI copies emit the exact UTF-8 commands through OSC 52",
    );
    for (const entry of [restore, open]) {
      assert.equal(entry.data!.copiedToClipboard, true);
      assert.ok(ui.render(entry).includes(entry.data!.command));
    }

    // A later stash must not redirect the advertised recovery command to unrelated changes.
    await writeFile(path.join(repo, "another order.txt"), "Sea cucumber tea\n");
    git(repo, "stash", "push", "-u", "-m", "Another customer");
    git(target, "stash", "apply", stash);
    assert.equal(await readFile(path.join(target, "menu.txt"), "utf8"), working);
    assert.deepEqual(await readFile(path.join(target, "secret recipe.bin")), untracked);
    assert.deepEqual(
      commandEntry(SessionManager.open(sourceFile), "worktree-restore-command"),
      restore,
    );
    assert.ok(ui.render(restore).includes(restore.data!.command));
  });

  for (const mode of ["json", "rpc", "print"] as const) {
    test(`exposes manual worktree commands and list results in ${mode} without changing model context or Git bytes`, async () => {
      process.env.PI_CLIPBOARD_OSC52 = "1";
      const output: string[] = [];
      const diagnostics: string[] = [];
      mock.method(console, "log", (...parts: unknown[]) =>
        output.push(parts.map(String).join(" ")),
      );
      mock.method(console, "error", (...parts: unknown[]) =>
        diagnostics.push(parts.map(String).join(" ")),
      );
      const detached = path.join(directory!, "detached dock");
      git(repo, "worktree", "add", "--detach", detached, "HEAD");
      git(repo, "worktree", "lock", "--reason", "Otter asleep inside", detached);
      const untracked = Buffer.from([0, 255, 10, 13, 42]);
      await writeFile(path.join(detached, "only-here.bin"), untracked);
      const indexPath = git(
        repo,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ).trim();
      const index = await readFile(indexPath);
      const sourceFile = history.getSessionFile()!;
      const before = await readFile(sourceFile);
      const context = structuredClone(history.buildSessionContext());
      ui = await openWorktree(directory!, history, failures, {}, mode);
      const events: AgentSessionEvent[] = [];
      const unsubscribe = ui.session.subscribe((event) => events.push(structuredClone(event)));

      try {
        await ui.prompt("/worktree new lifeboat");
        await ui.prompt("/worktree list");
      } finally {
        unsubscribe();
      }

      const target = `${repo}-lifeboat`;
      const head = git(repo, "rev-parse", "HEAD").trim();
      assert.equal(git(target, "rev-parse", "HEAD").trim(), head);
      assert.equal(git(target, "branch", "--show-current").trim(), "lifeboat");
      assert.deepEqual(await readFile(indexPath), index);
      assert.deepEqual(await readFile(path.join(detached, "only-here.bin")), untracked);
      assert.deepEqual(history.buildSessionContext(), context);
      assert.deepEqual(ui.session.messages, context.messages);
      assert.equal(ui.session.pendingMessageCount, 0);
      assert.equal(ui.session.sessionFile, sourceFile);
      assert.equal(ui.cwd, repo);
      assert.deepEqual(diagnostics, []);
      assert.deepEqual(clipboard.writes, [], "non-TUI commands must not access the clipboard");
      assert.deepEqual(clipboard.stdout, [], "OSC 52 must not contaminate non-TUI stdout");
      const command =
        mode === "print"
          ? output[1]
          : commandEntry(SessionManager.open(sourceFile), "worktree-open-command").data!.command;
      assert.deepEqual(interpretCommand(command, directory!), {
        cwd: target,
        program: "pi",
        args: [],
      });

      if (mode === "print") {
        assert.deepEqual(events, []);
        assert.equal(output.length, 3);
        assert.equal(output[1], command);
        assert.doesNotMatch(output[0], /copied to clipboard/i);
        assert.match(output[2], /detached@\w+ \*.*locked:Otter asleep inside/);
        assert.ok(output[2].includes(detached));
        assert.deepEqual(ui.notices, []);
        assert.deepEqual(await readFile(sourceFile), before);
      } else {
        assert.deepEqual(output, []);
        const entry = commandEntry(SessionManager.open(sourceFile), "worktree-open-command");
        assert.equal(entry.data!.command, command);
        assert.equal(entry.data!.copiedToClipboard, false);
        assert.deepEqual(events[0], { type: "entry_appended", entry });
        assert.deepEqual((await readFile(sourceFile)).subarray(0, before.length), before);
        if (mode === "json") {
          assert.equal(events.length, 2);
          const list = events[1];
          assert.equal(list.type, "entry_appended");
          assert.equal(list.entry.type, "custom");
          assert.equal(list.entry.customType, "worktree-list");
          assert.deepEqual(list.entry.data, {
            items: [
              {
                wt: { path: repo, head, branchRef: "refs/heads/main" },
                branch: "main",
                isCurrent: true,
                isMain: true,
                status: "clean",
                pathState: "ok",
                tracked: false,
              },
              {
                wt: {
                  path: detached,
                  head,
                  detached: true,
                  locked: true,
                  lockedReason: "Otter asleep inside",
                },
                branch: `detached@${head.slice(0, 7)}`,
                isCurrent: false,
                isMain: false,
                status: "dirty",
                pathState: "ok",
                tracked: false,
              },
              {
                wt: { path: target, head, branchRef: "refs/heads/lifeboat" },
                branch: "lifeboat",
                isCurrent: false,
                isMain: false,
                status: "clean",
                pathState: "ok",
                tracked: false,
              },
            ],
          });
          assert.deepEqual(SessionManager.open(sourceFile).getEntries().at(-1), list.entry);
          assert.deepEqual(ui.notices, []);
        } else {
          assert.equal(events.length, 1);
          const list = ui.notices.at(-1);
          assert.equal(list?.type, "info");
          assert.match(list.message, /detached@\w+ \*.*locked:Otter asleep inside/);
          assert.ok(list.message.includes(detached));
        }
      }
    });
  }

  test("keeps the manual open command durable and visible when Pi cannot copy it", async () => {
    clipboard.fail = true;
    ui = await openWorktree(directory!, history, failures);
    const context = structuredClone(history.buildSessionContext());

    await ui.prompt("/worktree new stranded-starfish");

    const entry = commandEntry(
      SessionManager.open(history.getSessionFile()!),
      "worktree-open-command",
    );
    assert.equal(entry.data!.copiedToClipboard, false);
    assert.ok(ui.render(entry).includes(entry.data!.command));
    assert.doesNotMatch(ui.render(entry), /copied to clipboard/i);
    assert.deepEqual(interpretCommand(entry.data!.command, directory!), {
      cwd: `${repo}-stranded-starfish`,
      program: "pi",
      args: [],
    });
    assert.ok(clipboard.writes.length > 0);
    for (const bytes of clipboard.writes) assert.deepEqual(bytes, Buffer.from(entry.data!.command));
    assert.deepEqual(clipboard.stdout, []);
    assert.deepEqual(history.buildSessionContext(), context);
    await ui.session.reload();
    assert.deepEqual(
      commandEntry(SessionManager.open(history.getSessionFile()!), "worktree-open-command"),
      entry,
    );
  });

  test("copies opted-in cache bytes and symlinks without copying an explicitly excluded private subtree", async () => {
    await writeFile(path.join(repo, ".gitignore"), "cache/\n");
    await writeFile(
      path.join(repo, ".worktreeinclude"),
      [
        "# Reuse the pastry cache",
        "cache/",
        "!cache/private/",
        "cache/private/too-late.txt", // An excluded parent must be reincluded first.
        "!*.secret",
        "!/cache/root-only.bin",
        "!discard/",
        "!cache/reopened/",
        "cache/reopened/", // Last matching rule wins for the directory itself.
        "",
      ].join("\n"),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Share pastries, not secrets");
    git(repo, "tag", "bakery-base");
    await writeFile(path.join(repo, "menu.txt"), "Experimental jellyfish jam\n");
    git(repo, "add", "menu.txt");
    git(repo, "commit", "-m", "Try a newer menu without changing the requested base");
    await mkdir(path.join(repo, "cache/private"), { recursive: true });
    const bytes = Buffer.from([0, 10, 255, 13, 128]);
    await writeFile(path.join(repo, "cache/pastries.bin"), bytes);
    await symlink("pastries.bin", path.join(repo, "cache/latest"));
    await writeFile(path.join(repo, "cache/private/credentials.txt"), "fixture-only secret\n");
    const included = ["nested/root-only.bin", "nested/discard", "reopened/keep.bin"];
    const excluded = [
      "private/too-late.txt",
      "nested/recipe.secret",
      "root-only.bin",
      "discard/deep/crumb.bin",
    ];
    for (const file of [...included, ...excluded]) {
      await mkdir(path.dirname(path.join(repo, "cache", file)), { recursive: true });
      await writeFile(path.join(repo, "cache", file), bytes);
    }
    await symlink("missing-pastry", path.join(repo, "cache/dangling"));
    await symlink("nested", path.join(repo, "cache/nested-link"));
    ui = await openWorktree(directory!, history, failures, {
      confirm: async (title) => {
        assert.match(title, /copy cached files/i);
        return true;
      },
    });

    await ui.prompt("/worktree new pastry-cache --from bakery-base");

    const target = `${repo}-pastry-cache`;
    assert.deepEqual(await readFile(path.join(target, "cache/pastries.bin")), bytes);
    assert.equal(await readlink(path.join(target, "cache/latest")), "pastries.bin");
    assert.equal(await readlink(path.join(target, "cache/dangling")), "missing-pastry");
    assert.equal(await readlink(path.join(target, "cache/nested-link")), "nested");
    for (const file of included) {
      assert.deepEqual(await readFile(path.join(target, "cache", file)), bytes);
    }
    for (const file of excluded) {
      await assert.rejects(access(path.join(target, "cache", file)), { code: "ENOENT" }, file);
      assert.deepEqual(await readFile(path.join(repo, "cache", file)), bytes);
    }
    assert.equal(git(target, "rev-parse", "HEAD"), git(repo, "rev-parse", "bakery-base"));
    assert.equal(await readFile(path.join(target, "menu.txt"), "utf8"), "Kelp croissants\n");
    assert.deepEqual(await readFile(path.join(repo, "cache/pastries.bin")), bytes);
    await assert.rejects(
      access(path.join(target, "cache/private")),
      { code: "ENOENT" },
      "negated descendants must not leak into a new worktree",
    );
  });

  test("switches a persisted user-only session with its exact history and resumes it", async () => {
    const target = `${repo}-user-only`;
    git(repo, "worktree", "add", "-b", "user-only", target);
    history = SessionManager.create(repo, path.join(directory!, "session vault"));
    history.appendMessage({ role: "user", content: "Open the café?", timestamp: 0 });
    ui = await openWorktree(directory!, history, failures);
    const entries = structuredClone(history.getEntries());

    await ui.prompt("/worktree switch user-only");

    assert.equal(ui.cwd, target);
    const resumed = SessionManager.open(ui.session.sessionFile!);
    assert.deepEqual(resumed.getEntries().slice(0, entries.length), entries);
    assert.equal(
      SessionManager.continueRecent(target, history.getSessionDir()).getSessionFile(),
      resumed.getSessionFile(),
    );
  });

  test("does not treat missing user-only history as a new empty session", async () => {
    const target = `${repo}-missing-user-history`;
    git(repo, "worktree", "add", "-b", "missing-user-history", target);
    history = SessionManager.create(repo, path.join(directory!, "session vault"));
    history.appendMessage({ role: "user", content: "Open the café?", timestamp: 0 });
    const sourceFile = history.getSessionFile()!;
    await rm(sourceFile);
    ui = await openWorktree(directory!, history, failures);

    await ui.prompt(
      "/worktree switch missing-user-history",
      `Current session file is missing or invalid: ${sourceFile}`,
    );
    assert.equal(ui.cwd, repo, "the running session must not switch to a fresh fork");
    assert.deepEqual(await SessionManager.list(target), [], "no replacement session is launched");
  });

  test("does not discard persisted history outside the selected empty branch when its file is missing", async () => {
    const target = `${repo}-empty-selected-branch`;
    git(repo, "worktree", "add", "-b", "empty-selected-branch", target);
    history = conversation(repo, path.join(directory!, "session vault"));
    history.resetLeaf();
    assert.ok(
      history.getEntries().some((entry) => entry.type === "message"),
      "the source tree still contains persisted messages",
    );
    ui = await openWorktree(directory!, history, failures);
    const sourceFile = history.getSessionFile()!;
    await rm(sourceFile);

    await ui.prompt(
      "/worktree switch empty-selected-branch",
      `Current session file is missing or invalid: ${sourceFile}`,
    );

    assert.equal(ui.cwd, repo, "the missing source must not be replaced with a fresh session");
    assert.deepEqual(await SessionManager.list(target), [], "no replacement session is launched");
  });

  for (const storage of ["default", "custom vault"] as const) {
    for (const leaf of ["selected", "live", "empty"] as const) {
      test(`switch preserves the ${leaf} conversation tree, respects cancellation, and resumes from ${storage} storage`, async () => {
        const target = `${repo}-lifeboat`;
        git(repo, "worktree", "add", "-b", "lifeboat", target);
        const sessionDir =
          storage === "default" ? undefined : path.join(directory!, "custom vault");
        history =
          leaf === "empty"
            ? SessionManager.create(repo, sessionDir)
            : conversation(repo, sessionDir);
        if (leaf === "empty") {
          history.appendMessage({ role: "user", content: "Open the café?", timestamp: 0 });
          history.appendMessage(assistantMessage("Not until the otter arrives."));
        }
        const selected = history.getLeafId()!;
        history.appendMessage({
          role: "user",
          content: "Try serving coffee underwater.",
          timestamp: 1,
        });
        const abandoned = history.appendMessage(assistantMessage("The espresso has escaped."));
        ui = await openWorktree(directory!, history, failures);
        if (leaf === "selected") await ui.session.navigateTree(selected, { summarize: false });
        if (leaf === "empty") {
          await ui.session.navigateTree(history.getEntries()[0].id, { summarize: false });
          assert.equal(history.getLeafId(), null);
          assert.deepEqual(ui.session.messages, []);
        }
        await writeFile(path.join(repo, "menu.txt"), "Staged kelp\n");
        git(repo, "add", "menu.txt");
        await writeFile(path.join(repo, "menu.txt"), "Unstaged kelp\n");
        await writeFile(path.join(target, "dock.bin"), Buffer.from([0, 255, 10]));
        const sourceIndexPath = git(
          repo,
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "index",
        ).trim();
        const targetIndexPath = git(
          target,
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "index",
        ).trim();
        const sourceIndex = await readFile(sourceIndexPath);
        const targetIndex = await readFile(targetIndexPath);
        const sourceHead = git(repo, "rev-parse", "HEAD");
        const targetHead = git(target, "rev-parse", "HEAD");
        const stashes = git(repo, "stash", "list");
        const sourceFile = history.getSessionFile()!;
        const sourceBytes = await readFile(sourceFile);
        // An empty branch has no model entry; native runtime startup records its
        // explicitly configured model without adding conversation messages.
        const context = structuredClone({
          ...history.buildSessionContext(),
          model: { provider: fixtureModel.provider, modelId: fixtureModel.id },
        });
        const entries = structuredClone(history.getEntries());
        const files = await readdir(history.getSessionDir());
        ui.cancelSwitch = true;

        await ui.prompt("/worktree switch lifeboat");

        assert.equal(ui.session.sessionFile, sourceFile);
        assert.equal(ui.cwd, repo);
        assert.deepEqual(
          await readdir(history.getSessionDir()),
          files,
          "cancelled switches leave no unused fork",
        );
        assert.deepEqual(await readFile(sourceFile), sourceBytes);
        assert.deepEqual(
          await SessionManager.list(target),
          [],
          "cancellation leaves no target-default session either",
        );
        ui.cancelSwitch = false;

        await ui.prompt("/worktree switch lifeboat");

        assert.equal(ui.cwd, target, "native runtime replacement rebuilds cwd-bound services");
        assert.notEqual(ui.session.sessionId, history.getSessionId());
        const fork = SessionManager.open(ui.session.sessionFile!);
        assert.equal(fork.getCwd(), target);
        assert.equal(fork.getHeader()?.parentSession, sourceFile);
        assert.deepEqual(
          fork.buildSessionContext(),
          context,
          "switch must retain the live selection, including a reset-to-empty branch",
        );
        assert.deepEqual(
          fork.getEntries().slice(0, entries.length),
          entries,
          "switch preserves the full tree, not only an active-path clone",
        );
        assert.ok(fork.getEntry(abandoned), "alternate conversation remains navigable");
        assert.deepEqual(ui.session.messages, context.messages);
        assert.deepEqual(
          await readFile(sourceFile),
          sourceBytes,
          "switch never rewrites the source tree",
        );
        await ui.session.reload();
        assert.deepEqual(ui.session.sessionManager.buildSessionContext(), context);
        assert.deepEqual(await readFile(sourceIndexPath), sourceIndex);
        assert.deepEqual(await readFile(targetIndexPath), targetIndex);
        assert.equal(git(repo, "rev-parse", "HEAD"), sourceHead);
        assert.equal(git(target, "rev-parse", "HEAD"), targetHead);
        assert.equal(git(repo, "stash", "list"), stashes);
        assert.equal(await readFile(path.join(repo, "menu.txt"), "utf8"), "Unstaged kelp\n");
        assert.deepEqual(await readFile(path.join(target, "dock.bin")), Buffer.from([0, 255, 10]));
        if (storage === "custom vault") {
          assert.equal(path.dirname(fork.getSessionFile()!), history.getSessionDir());
          assert.deepEqual(await SessionManager.list(target), []);
        } else {
          assert.ok(
            (await SessionManager.list(target)).some(
              (session) => session.path === fork.getSessionFile(),
            ),
          );
        }
        const resumed = SessionManager.continueRecent(
          target,
          storage === "default" ? undefined : history.getSessionDir(),
        );
        assert.equal(
          resumed.getSessionFile(),
          fork.getSessionFile(),
          "restarting in the target must discover the session that was just switched there",
        );
      });
    }

    test(`switching an unpersisted empty session uses ${storage} storage without inventing history`, async () => {
      const target = `${repo}-empty-dock`;
      git(repo, "worktree", "add", "-b", "empty-dock", target);
      const vault = storage === "default" ? undefined : path.join(directory!, "custom vault");
      history = SessionManager.create(repo, vault);
      ui = await openWorktree(directory!, history, failures);
      const sourceFile = history.getSessionFile()!;
      const targetDir = SessionManager.create(target, vault).getSessionDir();
      await assert.rejects(access(targetDir), { code: "ENOENT" });
      ui.cancelSwitch = true;
      await ui.prompt("/worktree switch empty-dock");
      assert.equal(ui.notices.at(-1)?.message, "Cancelled");
      assert.equal(ui.cwd, repo);
      assert.deepEqual(await readdir(targetDir), [], "cancellation leaves no fork file");
      await assert.rejects(access(sourceFile), { code: "ENOENT" });
      ui.cancelSwitch = false;
      await ui.prompt("/worktree switch empty-dock");
      assert.equal(ui.cwd, target);
      assert.deepEqual(ui.session.messages, []);
      const fork = SessionManager.open(ui.session.sessionFile!);
      assert.equal(fork.getCwd(), target);
      assert.deepEqual(fork.buildSessionContext().messages, []);
      assert.equal(
        SessionManager.continueRecent(
          target,
          storage === "default" ? undefined : history.getSessionDir(),
        ).getSessionFile(),
        fork.getSessionFile(),
      );
      await assert.rejects(access(sourceFile), { code: "ENOENT" });
      if (storage === "custom vault")
        assert.equal(path.dirname(fork.getSessionFile()!), history.getSessionDir());
    });
  }

  for (const action of ["switch", "archive", "dismiss worktree", "dismiss action"] as const) {
    test(`the list picker preserves exact detached worktree identity for ${action}`, async () => {
      const first = path.join(directory!, "a-detached");
      const second = path.join(directory!, "b-detached");
      git(repo, "worktree", "add", "--detach", first, "HEAD");
      git(repo, "worktree", "add", "--detach", second, "HEAD");
      await writeFile(path.join(first, "only-here.txt"), "The otter chose this dock.\n");
      let selections = 0;
      let archivePrompted = false;
      ui = await openWorktree(directory!, history, failures, {
        select: async (title, options) => {
          selections++;
          if (selections === 1) {
            const labels = options.map(stripVTControlCharacters);
            assert.ok(labels.some((label) => label.endsWith(second)));
            const selected = labels.findIndex((label) => label.endsWith(first));
            assert.notEqual(selected, -1);
            assert.match(labels[selected], /detached@\w+ \*/);
            assert.equal(new Set(labels).size, labels.length);
            return action === "dismiss worktree" ? undefined : options[selected];
          }
          if (selections === 2) {
            assert.ok(title.includes(first), "actions must describe the selected path");
            assert.deepEqual(options, ["Switch", "Archive"]);
            if (action === "dismiss action") return undefined;
            return choose(options, action === "switch" ? /^Switch$/ : /^Archive$/);
          }
          assert.equal(action, "archive");
          assert.ok(title.includes(first), "archive confirmation must describe the selected path");
          assert.match(title, /uncommitted changes/);
          archivePrompted = true;
          return choose(options, /^Cancel$/);
        },
      });
      const sourceFile = ui.session.sessionFile;

      await ui.prompt("/worktree list");

      assert.equal(
        ui.cwd,
        action === "switch" ? first : repo,
        "detached commit labels repeat, so selection must retain the option's exact path",
      );
      assert.equal(archivePrompted, action === "archive");
      assert.equal(selections, action === "dismiss worktree" ? 1 : action === "archive" ? 3 : 2);
      if (action !== "switch") assert.equal(ui.session.sessionFile, sourceFile);
      assert.equal(
        await readFile(path.join(first, "only-here.txt"), "utf8"),
        "The otter chose this dock.\n",
      );
      await access(second);
    });
  }

  test("clean skips dirty, locked, current and unpublished worktrees; explicit stash-and-archive keeps dirty work recoverable", async () => {
    const remote = path.join(directory!, "harbor.git");
    await mkdir(remote);
    git(remote, "init", "--bare");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-u", "origin", "main");
    const trees = Object.fromEntries(
      ["served", "dirty", "locked", "current", "unpublished"].map((branch) => {
        const cwd = `${repo}-${branch}`;
        git(repo, "worktree", "add", "-b", branch, cwd);
        if (branch !== "unpublished") git(cwd, "push", "-u", "origin", branch);
        return [branch, cwd];
      }),
    );
    git(repo, "worktree", "lock", "--reason", "Otter asleep inside", trees.locked);
    const dirty = "  Unserved seaweed latte 🦦\n";
    await writeFile(path.join(trees.dirty, "menu.txt"), dirty);
    await writeFile(path.join(trees.dirty, "receipt.txt"), "Refund the clam.\n");
    const originalIndex = await readFile(
      git(trees.dirty, "rev-parse", "--path-format=absolute", "--git-path", "index").trim(),
    );
    history = conversation(trees.current, path.join(directory!, "session vault"));
    ui = await openWorktree(directory!, history, failures, {
      select: async (title, options) => {
        if (/pushed worktree/.test(title)) return choose(options, /^Archive clean only/);
        assert.match(title, /uncommitted changes/);
        return choose(options, /^Stash changes/);
      },
    });

    await ui.prompt("/worktree clean");

    await assert.rejects(access(trees.served), { code: "ENOENT" });
    assert.ok(!git(repo, "branch", "--list", "served").trim());
    for (const branch of ["dirty", "locked", "current", "unpublished"]) {
      await access(trees[branch]);
      assert.ok(git(repo, "branch", "--list", branch).trim(), `${branch} branch survives cleaning`);
    }
    await access(repo);
    assert.equal(await readFile(path.join(trees.dirty, "menu.txt"), "utf8"), dirty);
    assert.deepEqual(
      await readFile(
        git(trees.dirty, "rev-parse", "--path-format=absolute", "--git-path", "index").trim(),
      ),
      originalIndex,
    );
    assert.equal(ui.cwd, trees.current);

    await ui.prompt("/worktree archive dirty");

    await assert.rejects(access(trees.dirty), { code: "ENOENT" });
    assert.ok(!git(repo, "branch", "--list", "dirty").trim());
    git(repo, "stash", "apply", "stash@{0}");
    assert.equal(await readFile(path.join(repo, "menu.txt"), "utf8"), dirty);
    assert.equal(await readFile(path.join(repo, "receipt.txt"), "utf8"), "Refund the clam.\n");
    await access(trees.locked);
    await access(trees.unpublished);
    await access(trees.current);
  });
});

/** Real command dispatch and session replacement; only user decisions/output and model generation are bounded. Not CLI/PTY E2E. */
async function openWorktree(
  directory: string,
  history: SessionManager,
  failures: unknown[],
  interaction: Partial<ExtensionUIContext> = {},
  mode: ExtensionCommandContext["mode"] = "tui",
) {
  const controls = { cancelSwitch: false };
  const notices: { message: string; type?: string }[] = [];
  const statuses = new Map<string, string>();
  const shutdownEntries: CustomEntry[][] = [];
  let shuttingDown!: () => void;
  const shutdownStarted = new Promise<void>((resolve) => {
    shuttingDown = resolve;
  });
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const resources = await createPiResources(cwd, agentDir, [
        (pi) => {
          pi.on("session_shutdown", () => shuttingDown());
        },
        worktree,
        (pi) => {
          // Pi dispatches each extension's shutdown handlers together, in extension load order.
          const unsubscribe = pi.on("session_shutdown", (_event, ctx) => {
            unsubscribe();
            shutdownEntries.push(
              structuredClone(
                ctx.sessionManager
                  .getEntries()
                  .filter(
                    (entry): entry is CustomEntry =>
                      entry.type === "custom" && entry.customType.startsWith("worktree-"),
                  ),
              ),
            );
          });
          pi.on("session_before_switch", () =>
            controls.cancelSwitch ? { cancel: true } : undefined,
          );
          pi.registerProvider(fixtureModel.provider, {
            api: fixtureModel.api,
            baseUrl: fixtureModel.baseUrl,
            apiKey: "fixture-only",
            models: [fixtureModel],
            streamSimple: () => {
              const error = new Error("Unexpected model request in worktree command");
              failures.push(error);
              throw error;
            },
          });
        },
      ]);
      return {
        ...(await createAgentSession({
          ...resources,
          sessionManager,
          sessionStartEvent,
          model: fixtureModel,
          tools: [],
        })),
        services: { ...resources, diagnostics: [] },
        diagnostics: [],
      };
    },
    { cwd: history.getCwd(), agentDir: path.join(directory, "agent"), sessionManager: history },
  );
  const dispose = async () => {
    try {
      await runtime.session.abort();
      await runtime.services.settingsManager.flush();
    } finally {
      await runtime.dispose();
    }
  };
  try {
    initTheme("dark", false);
    const bind = async () => {
      const session = runtime.session;
      await session.bindExtensions({
        mode,
        uiContext:
          mode === "tui" || mode === "rpc"
            ? uiBoundary(
                {
                  theme: session.extensionRunner.getUIContext().theme,
                  setStatus: (key, value) => {
                    if (value === undefined) statuses.delete(key);
                    else statuses.set(key, value);
                  },
                  notify: (message, type) => {
                    notices.push({ message, type });
                  },
                  ...interaction,
                },
                failures,
              )
            : undefined,
        commandContextActions: {
          waitForIdle: () => session.waitForIdle(),
          newSession: (options) => runtime.newSession(options),
          switchSession: (file, options) => runtime.switchSession(file, options),
          fork: (id, options) => runtime.fork(id, options),
          navigateTree: (id, options) => session.navigateTree(id, options),
          reload: () => session.reload(),
        },
        onError: (error) => failures.push(error),
      });
    };
    runtime.setRebindSession(bind);
    await bind();
    return {
      notices,
      shutdownStarted,
      shutdownEntries,
      get cancelSwitch() {
        return controls.cancelSwitch;
      },
      set cancelSwitch(value: boolean) {
        controls.cancelSwitch = value;
      },
      get session() {
        return runtime.session;
      },
      get cwd() {
        return runtime.cwd;
      },
      async prompt(text: string, expectedError?: string) {
        await runtime.session.prompt(text, { source: "interactive" });
        const errors = notices.filter((notice) => notice.type === "error");
        if (expectedError) {
          assert.equal(errors.length, 1, "expected command error is surfaced to the user");
          assert.ok(errors[0]!.message.includes(expectedError));
        } else {
          assert.deepEqual(errors, [], "command errors must be visible failures");
        }
        assert.equal(statuses.size, 0, "completed commands release their status");
      },
      render(entry: CustomEntry) {
        const runner = runtime.session.extensionRunner;
        const renderer = runner.getEntryRenderer(entry.customType);
        assert.ok(renderer);
        const component = renderer(
          entry,
          { expanded: false, keyText, keyHint },
          runner.getUIContext().theme,
        );
        assert.ok(component);
        return component.render(2000).map(stripVTControlCharacters).join("\n");
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function conversation(cwd: string, sessionDir?: string) {
  const history = SessionManager.create(cwd, sessionDir);
  history.appendModelChange(fixtureModel.provider, fixtureModel.id);
  history.appendThinkingLevelChange("off");
  history.appendSessionInfo("Keep the café afloat");
  history.appendCustomEntry("otter-plan", { text: "  Keep the original dock.\n" });
  history.appendMessage({ role: "user", content: "Where should we serve espresso?", timestamp: 0 });
  history.appendMessage(assistantMessage("On dry land, preferably."));
  return history;
}

const spawn = childProcess.spawn;
const spawnSync = childProcess.spawnSync;

/** Restrict Git to fixture-local file transport. Fresh repositories cannot inherit hooks or personal configuration. */
function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}

/** Keep Git real and fixture-local. All other process/network work needs an explicit harmless boundary. */
function processBoundary(
  directory: string,
  failures: unknown[],
  clipboard: ReturnType<typeof clipboardBoundary>,
) {
  const children = new Map<ReturnType<typeof spawn>, Promise<void>>();
  const reject = (...args: unknown[]): never => {
    const error = new Error(`Unexpected external work: ${String(args[0])}`);
    failures.push(error);
    throw error;
  };
  mock.method(globalThis, "fetch", reject);
  for (const method of ["exec", "execSync", "execFile", "execFileSync", "fork"] as const)
    mock.method(childProcess, method, reject);
  mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    const writer = clipboard.spawn(...args);
    if (writer) return writer;
    if (
      args[0] !== "git" ||
      !Array.isArray(args[1]) ||
      typeof args[2]?.cwd !== "string" ||
      !args[2].cwd.startsWith(directory + path.sep)
    )
      return reject(args[0]);
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args[1]], {
      ...args[2],
      env: { ...process.env, ...args[2]?.env, GIT_ALLOW_PROTOCOL: "file" },
    });
    const done = new Promise<void>((resolve) =>
      child.once("close", () => {
        children.delete(child);
        resolve();
      }),
    );
    children.set(child, done);
    child.once("error", (error) => failures.push(error));
    return child;
  });
  mock.method(childProcess, "spawnSync", reject);
  syncBuiltinESMExports();
  return {
    async dispose() {
      const pending = [...children.values()];
      for (const child of children.keys()) child.kill("SIGKILL");
      await Promise.all(pending);
    },
  };
}

function choose(options: string[], pattern: RegExp) {
  const matches = options.filter((option) => pattern.test(option));
  assert.equal(matches.length, 1, "the requested user decision is available and unambiguous");
  return matches[0];
}

function commandEntry(history: SessionManager, customType: string) {
  const entries = history
    .getEntries()
    .filter((entry) => entry.type === "custom" && entry.customType === customType);
  assert.equal(entries.length, 1);
  const entry = entries[0] as CustomEntry<{ command: string; copiedToClipboard: boolean }>;
  assert.equal(typeof entry.data?.command, "string");
  return entry;
}

/** Parse advertised shell commands with real Bash but replace pi/git with builtin recorders; no external PATH or launches. */
function interpretCommand(command: string, cwd: string) {
  const result = spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-c",
      `pi() { printf '%s\\0' "$PWD" pi "$@"; }; git() { printf '%s\\0' "$PWD" git "$@"; }; ${command}`,
    ],
    { cwd, env: { HOME: process.env.HOME, PATH: "" }, encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const words = result.stdout.split("\0");
  assert.equal(words.pop(), "");
  return { cwd: words[0], program: words[1], args: words.slice(2) };
}
