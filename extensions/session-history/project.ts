import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

const CONFIG = ".pi/session-history.json";
const NOT_A_REPOSITORY = "fatal: not a git repository (or any of the parent directories): .git\n";

export interface ResolvedProject {
  /** Absolute archive path. Resolving a project does not create or open the archive. */
  database: string;
  /** Explicit ID, credential-free Git remote identity, or a machine-local path hash. */
  projectId: string;
  /** Current Git checkout root, or the supplied directory if no checkout is available. */
  checkout: string;
  /** True when Git verified that cwd belongs to a checkout (not a plain directory). */
  gitCheckout: boolean;
  /** Observed branch, not necessarily the branch of a historical session. */
  branch: string | null;
  /** Shared main checkout (or non-Git cwd). Null if no reliable project anchor exists. */
  root: string | null;
  /** True only when the supplied cwd could not be resolved because it did not exist. */
  missingDirectory: boolean;
  /** Config file presence, without opening it. Null means it could not be determined. */
  hasProjectConfig: boolean | null;
  /** Blocks opening an archive for an active session. Always null during historical discovery. */
  activeError: string | null;
  /** Safe diagnostic when configuration or Git metadata could not be resolved. */
  warning: string | null;
}

interface ProjectConfig {
  database?: string;
  projectId?: string;
}

export function defaultDatabase(agentDir: string): string {
  return path.resolve(agentDir, "history", "sessions.sqlite");
}

/**
 * Omit activeTrusted for historical cwd discovery: no project config is read,
 * and no archived project can redirect writes. Check hasProjectConfig before
 * routing unrelated historical sessions into the default archive.
 * For an active session, pass Pi's current project trust and the host's explicit
 * history opt-in, if any. An activeError means the returned fallback is not safe to open.
 */
export async function resolveProject(
  cwd: string,
  agentDir: string,
  activeTrusted?: boolean,
  approvedRoot?: string,
): Promise<ResolvedProject> {
  const absolute = path.resolve(cwd);
  const warnings: string[] = [];
  let checkout = absolute;
  let gitCheckout = false;
  let branch: string | null = null;
  let root: string | null = null;
  let localKey = absolute;
  let remoteId: string | null = null;
  let missingDirectory = false;

  const directory = await realpath(absolute).catch((error: NodeJS.ErrnoException) => {
    missingDirectory = error.code === "ENOENT";
    if (!missingDirectory) {
      warnings.push("Could not access the session's project directory.");
    }
    return null;
  });
  if (directory) {
    checkout = localKey = directory;
    const common = await git(directory, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (common.code === 0) {
      const commonDir = await gitPath(common.stdout);
      if (commonDir) {
        localKey = commonDir;
        const [topLevel, gitDir, head, remote] = await Promise.all([
          readGitPath(directory, "--show-toplevel"),
          readGitPath(directory, "--absolute-git-dir"),
          git(directory, ["symbolic-ref", "--quiet", "HEAD"]),
          readRemoteIdentity(directory, warnings),
        ]);
        remoteId = remote;
        // core.worktree may point outside the working directory. Such a result
        // does not establish that the session belongs to that checkout.
        if (topLevel && isWithin(topLevel, directory)) {
          checkout = topLevel;
          gitCheckout = true;
          const ref = head.code === 0 ? head.stdout.replace(/\n$/, "") : "";
          if (ref.startsWith("refs/heads/")) branch = ref.slice("refs/heads/".length);
          if (gitDir) root = await mainCheckout(checkout, gitDir, commonDir);
        }
      }
      if (!root) warnings.push("Could not verify a shared main Git checkout for history settings.");
    } else if (
      common.code === 128 &&
      common.stderr === NOT_A_REPOSITORY &&
      (await hasNoGitMarkers(directory))
    ) {
      root = directory;
    } else {
      warnings.push("Could not inspect Git metadata for history settings.");
    }
  }

  const hasProjectConfig = root ? await configExists(root, warnings) : null;
  let config: ProjectConfig | null = {};
  let activeError: string | null = null;
  if (activeTrusted !== undefined) {
    if (!root || hasProjectConfig === null) {
      activeError =
        warnings.at(-1) ?? "Could not verify the project directory for history settings.";
    } else if (hasProjectConfig) {
      activeError = await configTrustError(root, agentDir, activeTrusted, approvedRoot);
      if (!activeError) {
        config = await readConfig(root, warnings);
        if (!config) activeError = warnings.at(-1)!;
      }
    }
  }
  return {
    database:
      root && config?.database ? path.resolve(root, config.database) : defaultDatabase(agentDir),
    projectId:
      config?.projectId ??
      remoteId ??
      `local:${createHash("sha256").update(localKey).digest("hex")}`,
    checkout,
    gitCheckout,
    branch,
    root,
    missingDirectory,
    hasProjectConfig,
    activeError,
    warning: warnings.length ? warnings.join(" ") : null,
  };
}

async function configTrustError(
  root: string,
  agentDir: string,
  activeTrusted: boolean,
  approvedRoot: string | undefined,
): Promise<string | null> {
  if (activeTrusted !== true) return "Pi has not trusted the active project for history settings.";
  if (typeof approvedRoot === "string" && (await absoluteRealPath(approvedRoot)) === root) {
    return null;
  }
  try {
    if (new ProjectTrustStore(agentDir).get(root) === true) return null;
  } catch {
    return "Could not verify saved Pi trust for the shared project root.";
  }
  return "Session-history settings require saved Pi trust for the shared project root or --history-trust-root <absolute path>.";
}

async function mainCheckout(
  checkout: string,
  gitDir: string,
  commonDir: string,
): Promise<string | null> {
  // A checkout using the common Git dir directly is itself the main checkout,
  // even when .git points to a separately located directory.
  if (gitDir === commonDir) return checkout;

  const list = await git(checkout, ["worktree", "list", "--porcelain", "-z"]);
  if (list.code !== 0) return null;
  const [mainRecord, ...linkedRecords] = list.stdout.split("\0\0");
  const [, ...flags] = mainRecord.split("\0");
  if (flags.includes("bare")) return null;
  let main = await worktreePath(mainRecord);
  if (!main) return null;
  // Worktree list reports a separate Git dir as the main entry. In that case
  // Git can only identify the real main checkout if core.worktree supplies it.
  if (main === commonDir) main = await readGitPath(commonDir, "--show-toplevel");
  if (main === null || main === checkout || main === commonDir) return null;

  for (const record of linkedRecords) {
    if ((await worktreePath(record)) !== checkout) continue;
    const [mainTop, mainGitDir] = await Promise.all([
      readGitPath(main, "--show-toplevel"),
      readGitPath(main, "--absolute-git-dir"),
    ]);
    return mainTop === main && mainGitDir === commonDir ? main : null;
  }
  return null;
}

function worktreePath(record: string): Promise<string | null> {
  const [line] = record.split("\0", 1);
  return absoluteRealPath(line.startsWith("worktree ") ? line.slice("worktree ".length) : "");
}

function isWithin(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

async function hasNoGitMarkers(cwd: string): Promise<boolean> {
  // Git can print the same discovery diagnostic for an unusable .git directory.
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    try {
      await lstat(path.join(dir, ".git"));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    if (path.dirname(dir) === dir) return true;
  }
}

async function readRemoteIdentity(cwd: string, warnings: string[]): Promise<string | null> {
  // Read only the shared repo config, without URL rewrites, includes, or per-worktree config.
  const result = await git(cwd, [
    "config",
    "--local",
    "--no-includes",
    "--null",
    "--get-regexp",
    "^remote\\..+\\.url$",
  ]);
  if (result.code !== 0) {
    if (result.code !== 1) warnings.push("Could not read the shared Git remote configuration.");
    return null;
  }

  const remotes = new Map<string, string>();
  for (const entry of result.stdout.split("\0")) {
    const separator = entry.indexOf("\n");
    if (separator < 0) continue;
    const name = entry.slice(0, separator);
    // Git uses the first URL for fetching when a remote has several.
    if (!remotes.has(name)) remotes.set(name, entry.slice(separator + 1));
  }
  const origin = remotes.get("remote.origin.url");
  if (origin !== undefined) return canonicalRemote(origin);
  if (remotes.size === 1) return canonicalRemote(remotes.values().next().value!);
  if (remotes.size > 1) {
    warnings.push(
      "Multiple Git remotes and no origin; cannot infer a portable history project ID.",
    );
  }
  return null;
}

function canonicalRemote(value: string): string | null {
  if (/\s|\\/.test(value)) return null;
  let url: URL;
  let absoluteScpPath = false;
  try {
    if (value.includes("://")) {
      url = new URL(value);
    } else {
      // Git's SCP-like syntax has no slash before the colon. Do not treat a
      // local path or a remote-helper expression as a network identity.
      if (/^(?:https?|ssh|git|file):/i.test(value)) return null;
      const scp = /^(?:[^/@:\s]+@)?(\[[\da-f:.]+\]|[\w.-]+):(?!:)(.+)$/i.exec(value);
      if (!scp || scp[2].includes("@")) return null; // Ambiguous user:secret@host:path.
      absoluteScpPath = scp[2].startsWith("/");
      url = new URL(`ssh://${scp[1]}${absoluteScpPath ? "" : "/"}${scp[2]}`);
    }
  } catch {
    return null;
  }
  const defaults: Record<string, string> = {
    "https:": "443",
    "http:": "80",
    "ssh:": "22",
    "git:": "9418",
  };
  const defaultPort = defaults[url.protocol];
  if (!defaultPort || !url.hostname) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
  const repo = url.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
  // Preserve the usual HTTPS/SSH hosting identity, but do not conflate an
  // explicitly absolute SCP path with the same spelling relative to $HOME.
  return repo.length > 1 ? `git:${host}${port}${absoluteScpPath ? ":" : ""}${repo}` : null;
}

async function configExists(root: string, warnings: string[]): Promise<boolean | null> {
  try {
    if (!(await lstat(path.join(root, ".pi"))).isDirectory()) {
      warnings.push(`Could not check for ${CONFIG}: .pi must be a directory, not a symlink.`);
      return null;
    }
    await lstat(path.join(root, CONFIG));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    warnings.push(`Could not check for ${CONFIG}.`);
    return null;
  }
}

async function readConfig(root: string, warnings: string[]): Promise<ProjectConfig | null> {
  let text: string;
  try {
    const file = await open(
      path.join(root, CONFIG),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      if (!(await file.stat()).isFile()) {
        warnings.push(`${CONFIG} must be a regular file.`);
        return null;
      }
      text = await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch {
    warnings.push(`Could not read ${CONFIG}.`);
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    warnings.push(`Invalid JSON in ${CONFIG}.`);
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    warnings.push(`${CONFIG} must contain a JSON object.`);
    return null;
  }
  const { database, projectId } = value as Record<string, unknown>;
  if (
    (database !== undefined && !validString(database)) ||
    (projectId !== undefined && !validString(projectId))
  ) {
    warnings.push(`${CONFIG} requires nonempty database/projectId strings.`);
    return null;
  }
  return { database, projectId: projectId?.trim() };
}

function validString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !Array.from(value).some((char) => char < " " || char === "\x7f")
  );
}

async function readGitPath(cwd: string, arg: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", arg]);
  return result.code === 0 ? gitPath(result.stdout) : null;
}

function gitPath(stdout: string): Promise<string | null> {
  return absoluteRealPath(stdout.replace(/\n$/, ""));
}

async function absoluteRealPath(candidate: string): Promise<string | null> {
  return path.isAbsolute(candidate) ? realpath(candidate).catch(() => null) : null;
}

function git(cwd: string, args: string[]) {
  // Local metadata discovery needs neither provider credentials nor ambient Git overrides.
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: 5_000,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_ALLOW_PROTOCOL: "",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}
