import { execFileSync } from "node:child_process";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

// One cache per operation, never shared across checkouts or sessions.
const projects = new Map();
export function projectOf(cwd) {
  const dir = realpathSync(cwd);
  if (!projects.has(dir)) projects.set(dir, identify(dir));
  return projects.get(dir);
}

function identify(dir) {
  const git = (arg) =>
    execFileSync("/usr/bin/git", ["rev-parse", "--path-format=absolute", arg], {
      cwd: dir,
      encoding: "utf8",
      timeout: 3000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: process.env.HOME,
        LC_ALL: "C",
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
        GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
        GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
      },
    }).replace(/\n$/, ""); // Strip Git's terminator, not newlines inside the path.
  try {
    if (git("--is-inside-work-tree") === "false") return label("dir", dir);
  } catch (error) {
    const unavailable = error.code === "ENOENT" || error.code === "EACCES";
    if (
      !unavailable &&
      !(error.status === 128 && String(error.stderr).includes("not a git repository"))
    )
      throw error;
    for (let d = dir; ; d = path.dirname(d)) {
      if (lstatSync(path.join(d, ".git"), { throwIfNoEntry: false }))
        throw new Error(`Cannot verify Git checkout in ${d}`);
      if (path.dirname(d) === d) break;
    }
    return label("dir", dir);
  }
  const [root, admin, common] = ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"].map(
    (arg) => realpathSync(git(arg)),
  );
  const dotgit = path.join(root, ".git");
  const primary = admin === common && common === dotgit && lstatSync(dotgit).isDirectory();
  const linked =
    path.dirname(admin) === path.join(common, "worktrees") &&
    lstatSync(dotgit).isFile() &&
    registered(admin, dotgit);
  const within = dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  return within && (primary || linked) ? label("git", common) : label("dir", dir);
}

function registered(admin, dotgit) {
  const fd = openSync(
    path.join(admin, "gitdir"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > 16384)
      throw new Error("Invalid Git worktree backlink");
    const bytes = Buffer.alloc(st.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== st.size)
      throw new Error("Git worktree backlink changed; retry");
    return path.resolve(admin, bytes.toString("utf8", 0, st.size).replace(/\n$/, "")) === dotgit;
  } finally {
    closeSync(fd);
  }
}

function label(kind, dir) {
  // Preserve ordinary shared labels; make a trailing space selectable in Pi's editor.
  return `${kind}:${dir.replace(/[%,\p{Cc}\p{Cf}]|\s+$/gu, encodeURIComponent)}`;
}
