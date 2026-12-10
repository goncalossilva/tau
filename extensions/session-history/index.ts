import {
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { link, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { ingestFile, openArchive } from "./archive.js";
import { defaultDatabase, resolveProject, type ResolvedProject } from "./project.js";
import { assertPrivateRoute } from "./storage.mjs";
import { registerHistoryTools } from "./tools.js";

type Archive = Awaited<ReturnType<typeof startArchive>>;
type Header = { id: string; cwd: string; timestamp?: string };
type Binding = {
  database: string;
  projectId: string;
  checkout: string;
  gitRoot: string | null;
  ambiguous?: true;
};

export default function sessionHistory(pi: ExtensionAPI) {
  // Tau's temporary child files are deleted by their owner and are not an archive source.
  if (process.env.TAU_SUBAGENT_CHILD === "1" || process.env.TAU_SESSION_HISTORY_DISABLE === "1")
    return;
  pi.registerFlag("history-trust-root", {
    type: "string",
    description:
      "Allow session-history settings from this absolute shared project root for this run",
  });
  let archive: Archive | undefined;
  let disabled: Error | undefined;
  let pending = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const result = pending.then(work);
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const close = () => {
    archive?.db.close();
    archive = undefined;
    disabled = undefined;
  };
  const ensure = async (ctx: ExtensionContext) => {
    if (disabled) throw disabled;
    if (!archive)
      try {
        archive = await startArchive(ctx, pi);
      } catch (error) {
        disabled = error instanceof Error ? error : new Error(String(error));
        throw disabled;
      }
    return archive;
  };
  const capture = (_event: unknown, ctx: ExtensionContext) =>
    serialize(async () => {
      if (!disabled) await (await ensure(ctx)).capture(ctx);
    });
  pi.on("session_start", (_event, ctx) =>
    serialize(async () => {
      close();
      await ensure(ctx);
    }),
  );
  pi.on("turn_end", capture);
  pi.on("agent_settled", capture);
  pi.on("session_tree", capture);
  pi.on("session_compact", capture);
  pi.on("session_info_changed", capture);
  pi.on("session_shutdown", (_event, ctx) =>
    serialize(async () => {
      try {
        await archive?.capture(ctx);
      } finally {
        close();
      }
    }),
  );
  registerHistoryTools(pi, (ctx) => serialize(async () => (await ensure(ctx)).database));
}

async function startArchive(ctx: ExtensionContext, pi: ExtensionAPI) {
  const agentDir = path.resolve(getAgentDir());
  const approved = pi.getFlag("history-trust-root");
  const project = await resolveProject(
    ctx.cwd,
    agentDir,
    ctx.isProjectTrusted(),
    typeof approved === "string" ? approved : undefined,
  );
  if (project.activeError)
    throw new Error(`Cannot safely resolve history settings. ${project.activeError}`);
  if (project.warning) warn(ctx, project.warning);
  const current = ctx.sessionManager.getSessionFile();
  if (current) {
    const [reserved, destination] = await Promise.all([
      canonical(path.resolve(current)),
      canonical(project.database),
    ]);
    // A reserved name may not exist yet. Refuse even a case/canonical spelling variant
    // rather than probing the filesystem by creating Pi's file.
    const key = (name: string) => name.normalize("NFD").toUpperCase();
    if (
      ["", "-wal", "-shm", "-journal"].some((suffix) => key(destination + suffix) === key(reserved))
    )
      throw new Error("History database is reserved for the active Pi session file");
  }
  assertPrivateRoute(marker(agentDir, "cwd", project.checkout));
  const db = openArchive(project.database);
  try {
    const database = db.location()!;
    const global = database === (await canonical(defaultDatabase(agentDir)));
    const resolveSource = sourceRouter(agentDir, ctx.cwd, project, hash(database), global);
    await rememberCheckout(agentDir, bindingFor(project, hash(database), project.projectId));
    // Pi constructs the public header in newSession(), before it creates the file.
    const header = ctx.sessionManager.getHeader();
    if (
      current &&
      header &&
      header.cwd === ctx.cwd &&
      !lstatSync(current, { throwIfNoEntry: false })
    )
      await resolveSource(header.cwd, header, true);
    let lastCaptureWarning: string | undefined;
    const capture = async (owner: ExtensionContext) => {
      const file = owner.sessionManager.getSessionFile();
      if (!file) return;
      let message: string | undefined;
      try {
        const damage = await ingestFile(
          db,
          file,
          async (cwd, header) => {
            const source = await resolveSource(cwd, header);
            if (!source)
              message =
                "The active session belongs to another or unresolved archive; its records were not copied here.";
            return source;
          },
          owner.sessionManager.getSessionId(),
        );
        if (damage)
          message = `${damage.issues} damaged record(s), first at byte ${damage.firstIssue.offset}: ${damage.firstIssue.reason}`;
      } catch (error) {
        // Retry only this source on the next capture; existing history remains readable.
        message = error instanceof Error ? error.message : String(error);
      }
      if (message && message !== lastCaptureWarning)
        warn(owner, `${path.basename(file)}: ${message}`);
      lastCaptureWarning = message;
    };
    const files = await discover(agentDir, ctx, pi.getSettings().sessionDir);
    let failed = 0,
      first = "";
    for (const file of files) {
      if (file === current) continue;
      try {
        const damage = await ingestFile(db, file, resolveSource);
        if (damage)
          warn(
            ctx,
            `${path.basename(file)}: ${damage.issues} damaged record(s), first at byte ${damage.firstIssue.offset}: ${damage.firstIssue.reason}`,
          );
      } catch (error) {
        if (!failed++)
          first = `${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`;
      }
      await setImmediate();
    }
    if (failed) warn(ctx, `${failed} source(s) could not be indexed. ${first}`);
    await capture(ctx);
    return { db, database, capture };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The runtime cwd chooses the open database. A source header never chooses a write destination. */
function sourceRouter(
  agentDir: string,
  ownerCwd: string,
  owner: ResolvedProject,
  database: string,
  global: boolean,
) {
  const liveRoute = bindingFor(owner, database, owner.projectId);
  const known = new Map<string, ResolvedProject>([[ownerCwd, owner]]);
  const inspect = async (cwd: string) => {
    if (!known.has(cwd)) known.set(cwd, await resolveProject(cwd, agentDir));
    return known.get(cwd)!;
  };
  return async (cwd: string, header: Header, fresh = false) => {
    const original = marker(agentDir, "session", [header.id, cwd, header.timestamp ?? null]);
    let binding = await loadBinding(original);
    if (!binding) {
      const source = await inspect(cwd);
      const sameRoot = owner.root !== null && source.root === owner.root;
      const proposed = bindingFor(source, database, sameRoot ? owner.projectId : source.projectId);
      if (sameRoot) await rememberCheckout(agentDir, proposed);
      const hint = fresh ? undefined : await checkoutHint(agentDir, await canonical(cwd));
      if (hint?.ambiguous) return undefined;
      if (source.missingDirectory) {
        // A missing child alone does not establish that the project (and its override) is gone.
        let parent = cwd;
        let ancestor = source;
        while (ancestor.missingDirectory && parent !== path.dirname(parent)) {
          parent = path.dirname(parent);
          ancestor = await inspect(parent);
        }
        if (hint) {
          const surviving = await canonical(parent);
          if (surviving === hint.checkout || surviving.startsWith(hint.checkout + path.sep)) {
            const ourRoot = ancestor.root === owner.root;
            if (
              !ancestor.root ||
              (!ourRoot && (!global || ancestor.hasProjectConfig !== false)) ||
              !sameRoute(
                hint,
                bindingFor(ancestor, database, ourRoot ? owner.projectId : ancestor.projectId),
              )
            )
              return undefined;
          }
          binding = hint;
        } else if (ancestor.hasProjectConfig !== false || !global) return undefined;
      } else {
        // A stale hint for a different checkout cannot classify an unseen, already-written file.
        if (hint && !sameRoute(proposed, hint)) return undefined;
        if (!sameRoot && (!global || source.hasProjectConfig !== false)) return undefined;
      }
      binding ??= proposed;
      if (binding.database !== database) return undefined;
      binding = await publish(original, binding);
    }
    if (binding.ambiguous || binding.database !== database) return undefined;
    return {
      projectId: binding.projectId,
      checkout: binding.checkout,
      branch: cwd === ownerCwd && sameRoute(liveRoute, binding) ? owner.branch : null,
    };
  };
}

function bindingFor(project: ResolvedProject, database: string, projectId: string): Binding {
  return {
    database,
    projectId,
    checkout: project.checkout,
    gitRoot: project.gitCheckout ? project.root : null,
  };
}

/** Git checkout hints cover descendants; outside Git a config covers only the exact cwd. */
async function checkoutHint(agentDir: string, cwd: string) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const hint = await loadBinding(marker(agentDir, "cwd", dir));
    if (hint && (cwd === dir || hint.gitRoot !== null || hint.ambiguous)) return hint;
    if (dir === path.dirname(dir)) return undefined;
  }
}

function sameRoute(a: Binding, b: Binding) {
  return (
    a.database === b.database &&
    a.projectId === b.projectId &&
    a.checkout === b.checkout &&
    a.gitRoot === b.gitRoot
  );
}

/** A single checkout hint cannot date unseen evidence across a change of route. */
async function rememberCheckout(agentDir: string, value: Binding) {
  const file = marker(agentDir, "cwd", value.checkout);
  const prior = (await loadBinding(file)) ?? (await publish(file, value));
  if (!prior.ambiguous && !sameRoute(prior, value))
    await publish(file, { ...prior, ambiguous: true }, true);
}

function marker(agentDir: string, kind: string, key: unknown) {
  return path.join(agentDir, "history", "routes", `${kind}-${hash(JSON.stringify(key))}`);
}
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
async function loadBinding(file: string): Promise<Binding | undefined> {
  try {
    const data = JSON.parse(await readFile(assertPrivateRoute(file), "utf8"));
    if (
      !data ||
      typeof data.database !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.database) ||
      typeof data.projectId !== "string" ||
      !data.projectId ||
      typeof data.checkout !== "string" ||
      !path.isAbsolute(data.checkout) ||
      !(
        data.gitRoot === null ||
        (typeof data.gitRoot === "string" && path.isAbsolute(data.gitRoot))
      ) ||
      !(data.ambiguous === undefined || data.ambiguous === true)
    )
      throw new Error("Invalid private history route");
    return data as Binding;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function publish(file: string, value: Binding, replace = false): Promise<Binding> {
  const tmp = `${file}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  try {
    if (replace) await rename(tmp, file);
    else await link(tmp, file);
  } catch (error) {
    if (replace || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return (await loadBinding(file))!;
  } finally {
    await rm(tmp, { force: true });
  }
  return value;
}

// Pi can reserve a file that does not exist yet, including through an aliased parent.
async function canonical(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(await canonical(path.dirname(file)), path.basename(file));
  }
}

function warn(ctx: ExtensionContext, message: string) {
  const text = `Session history: ${message}`.replace(/\p{Cc}/gu, " ");
  if (ctx.hasUI) ctx.ui.notify(text, "warning");
  else process.stderr.write(`${text}\n`);
}

/** An external --session file implicitly supplies its parent as getSessionDir(). That alone
 * is not authorization to archive sibling downloads. Scan only profile-owned or configured roots. */
async function discover(agentDir: string, ctx: ExtensionContext, setting: string | undefined) {
  const root = path.join(agentDir, "sessions");
  const dirs = new Set<string>();
  const configured = process.env.PI_CODING_AGENT_SESSION_DIR || setting;
  if (configured) {
    const selected = SettingsManager.inMemory({ sessionDir: configured }).getSessionDir();
    const actual = ctx.sessionManager.getSessionDir();
    if (actual && selected && path.resolve(actual) === path.resolve(selected)) dirs.add(actual);
  }
  const list = async (dir: string) =>
    readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR")
        warn(ctx, `Cannot list ${dir}: ${error.code}`);
      return [];
    });
  const files = new Set<string>();
  for (const entry of await list(root)) {
    if (entry.isDirectory() || entry.isSymbolicLink()) dirs.add(path.join(root, entry.name));
    else if (entry.isFile() && entry.name.endsWith(".jsonl"))
      files.add(path.join(root, entry.name));
  }
  for (const dir of dirs)
    for (const entry of await list(dir))
      if (entry.isFile() && entry.name.endsWith(".jsonl")) files.add(path.join(dir, entry.name));
  return files;
}
