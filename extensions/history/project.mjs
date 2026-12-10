import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

// One cache per short-lived worker, never across replacement of a checkout.
const projects = new Map();
export function projectOf(cwd) {
  const dir = realpathSync(cwd);
  if (!projects.has(dir)) projects.set(dir, identify(dir));
  return projects.get(dir);
}

function identify(dir) {
  let output;
  try {
    output = execFileSync(
      "/usr/bin/git",
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
      ],
      {
        cwd: dir,
        encoding: "utf8",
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
      },
    );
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
  const paths = output.replace(/\n$/, "").split("\n");
  if (paths.length !== 3) throw new Error("Cannot verify Git worktree paths");
  const [root, admin, common] = paths.map((p) => realpathSync(p));
  const dotgit = path.join(root, ".git");
  const primary = admin === common && common === dotgit && lstatSync(dotgit).isDirectory();
  const linked =
    path.dirname(admin) === path.join(common, "worktrees") &&
    lstatSync(dotgit).isFile() &&
    path.resolve(admin, readFileSync(path.join(admin, "gitdir"), "utf8").replace(/\n$/, "")) ===
      dotgit;
  const within = dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  // Unregistered Git indirections get their own cwd scope. Explicit /history
  // use still works, but the pointer alone cannot grant default replica reads.
  return within && (primary || linked) ? label("git", common) : label("dir", dir);
}

function label(kind, dir) {
  // Memory interprets commas as context separators. Leave ordinary paths readable.
  const name = dir.replace(/[%,\p{Cc}\p{Cf}]/gu, encodeURIComponent);
  return `${kind}:${name}`;
}
