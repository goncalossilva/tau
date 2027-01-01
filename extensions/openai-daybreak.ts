import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { aborted } from "node:util";
import { lock } from "proper-lockfile";
import {
  BorderedLoader,
  ExtensionSelectorComponent,
  getAgentDir,
  VERSION,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "openai-daybreak";
const CODEX_CATALOG = "https://chatgpt.com/backend-api/codex/models";
const PROGRAMS = ["blue", "red", "standard"] as const;
const MODES = [...PROGRAMS, "auto"] as const;
const ARGUMENTS = [...MODES, "list"] as const;
const CYBER_PROGRAMS: Record<DaybreakProgram, string> = {
  blue: "daybreak_blue",
  red: "daybreak_red",
  standard: "standard",
};

type DaybreakProgram = (typeof PROGRAMS)[number];
type DaybreakMode = (typeof MODES)[number];
type CatalogEntry = {
  programs?: DaybreakProgram[];
  restriction?: "Enrollment required" | "Unavailable";
};
type Catalog = Map<string, CatalogEntry>;
type Selection = { controller: AbortController; switchingTo?: string };
type JsonObject = Record<string, unknown>;
type ModelInfo = NonNullable<ExtensionContext["model"]>;
type DaybreakConfig = {
  models: Record<string, DaybreakMode>;
};

function emptyConfig(): DaybreakConfig {
  return { models: Object.create(null) };
}

function getConfigPath(): string {
  return path.join(getAgentDir(), "openai-daybreak.json");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDaybreakSetting(value: string): DaybreakMode | undefined {
  const normalized = value.trim().toLowerCase();
  return MODES.find((mode) => mode === normalized);
}

function getDaybreakArgumentCompletions(
  prefix: string,
): Array<{ value: string; label: string }> | null {
  const trimmed = prefix.trim().toLowerCase();
  const matches = ARGUMENTS.filter((arg) => arg.startsWith(trimmed));
  if (!matches.length) return null;

  return matches.map((arg) => ({ value: arg, label: arg }));
}

function parseConfig(value: unknown): DaybreakConfig {
  if (!isObject(value) || !isObject(value.models)) return emptyConfig();

  const models: Record<string, DaybreakMode> = Object.create(null);
  for (const [key, rawMode] of Object.entries(value.models)) {
    const normalizedKey = key.trim();
    if (!normalizedKey || typeof rawMode !== "string") continue;
    if (key !== normalizedKey && Object.hasOwn(value.models, normalizedKey)) continue;

    const mode = parseDaybreakSetting(rawMode);
    if (!mode) continue;

    models[normalizedKey] = mode;
  }

  return { models };
}

async function loadConfig(): Promise<DaybreakConfig> {
  try {
    const raw = await readFile(getConfigPath(), "utf8");
    return parseConfig(JSON.parse(raw) as unknown);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[openai-daybreak] Failed to load config: ${message}`);
    }

    return emptyConfig();
  }
}

// Resolve the target before locking and renaming: aliases must share a lock, not lose their symlink.
async function resolveConfigPath(): Promise<string> {
  const configPath = getConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  try {
    return await realpath(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const entry = await lstat(configPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    // A regular file may have appeared since realpath; read it under the lock.
    if (entry?.isSymbolicLink())
      throw new Error("Cannot save through an unresolved configuration symlink");
    return path.join(await realpath(path.dirname(configPath)), path.basename(configPath));
  }
}

async function saveConfig(
  model: Pick<ModelInfo, "provider" | "id">,
  setting: DaybreakMode,
  onSaved: (config: DaybreakConfig) => void,
): Promise<void> {
  const configPath = await resolveConfigPath();
  let compromised: Error | undefined;
  const release = await lock(configPath, {
    realpath: false,
    retries: { retries: 10, factor: 1, minTimeout: 100, maxTimeout: 100 },
    // The library's default callback throws asynchronously and can terminate Pi.
    onCompromised: (error) => {
      compromised = error;
    },
  });
  let temporary: string | undefined;
  try {
    const raw = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return '{"models":{}}';
    });
    const current: unknown = JSON.parse(raw);
    if (!isObject(current) || !isObject(current.models)) {
      throw new Error("Configuration must be an object with a models object");
    }
    const next = { ...current, models: { ...current.models, [getExactModelKey(model)]: setting } };
    const nextConfig = parseConfig(next);
    if (compromised) throw compromised;
    const candidate = `${configPath}.${randomUUID()}.tmp`;
    const file = await open(candidate, "wx", 0o600);
    temporary = candidate;
    try {
      await file.writeFile(`${JSON.stringify(next, null, 2)}\n`, "utf8");
    } finally {
      await file.close();
    }
    // This is a cooperative mtime lease, not fencing against arbitrary OS pauses or lock removal.
    if (compromised) throw compromised;
    await rename(temporary, configPath);
    temporary = undefined;
    // Publication succeeded even if releasing the lock later fails.
    onSaved(nextConfig);
  } finally {
    try {
      if (temporary) await unlink(temporary);
    } finally {
      await release().catch((error: unknown) => {
        throw compromised ?? error;
      });
    }
  }
}

function isSupportedModel(model: ExtensionContext["model"]): model is ModelInfo {
  return (
    (model?.provider === "openai" &&
      model.api === "openai-responses" &&
      model.baseUrl === "https://api.openai.com/v1") ||
    (model?.provider === "openai-codex" &&
      model.api === "openai-codex-responses" &&
      model.baseUrl === "https://chatgpt.com/backend-api")
  );
}

async function catalogRequest(ctx: ExtensionContext, model: ModelInfo, signal: AbortSignal) {
  const registry = ctx.modelRegistry;
  // Pi owns any credential refresh. Cancel our wait, not the refresh itself.
  const auth = await Promise.race([registry.getApiKeyAndHeaders(model), aborted(signal, registry)]);
  if (!auth?.ok || !auth.apiKey || (auth.baseUrl && auth.baseUrl !== model.baseUrl)) return;

  let url = CODEX_CATALOG;
  const headers = new Headers({
    authorization: `Bearer ${auth.apiKey}`,
    accept: "application/json",
  });
  if (model.provider === "openai-codex") {
    // Use the same account as Pi's Codex transport, including after a token refresh.
    const parts = auth.apiKey.split(".");
    if (parts.length !== 3) return;
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    const account = isObject(claims) && claims["https://api.openai.com/auth"];
    const id = isObject(account) && account.chatgpt_account_id;
    if (typeof id !== "string" || !id.trim()) return;
    headers.set("chatgpt-account-id", id);
  } else {
    // Forward only the OpenAI routing headers, never arbitrary model headers to another host.
    if (process.env.OPENAI_ORG_ID) headers.set("openai-organization", process.env.OPENAI_ORG_ID);
    if (process.env.OPENAI_PROJECT_ID) headers.set("openai-project", process.env.OPENAI_PROJECT_ID);
    for (const [name, value] of Object.entries(auth.headers ?? {})) {
      const key = name.toLowerCase();
      if (key === "authorization" && value !== headers.get(key)) return;
      if (key !== "openai-organization" && key !== "openai-project") continue;
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    // Keep Sign in with ChatGPT and unrecognized credentials on their original API host.
    if (registry.isUsingOAuth(model) || !/^sk-(proj|svcacct)-/.test(auth.apiKey)) {
      url = `${model.baseUrl}/models`;
    }
  }

  // OpenAI also documents this catalog for project API keys in its Daybreak CLI guide.
  if (url === CODEX_CATALOG) {
    headers.set("originator", "pi");
    url += `?client_version=${VERSION.split("-")[0]}`;
  }
  // Scope the session cache to the credential and routing headers without retaining them.
  const key = createHash("sha256")
    .update(JSON.stringify([model.provider, url, ...headers]))
    .digest("hex");
  return { url, headers, key };
}

function parseCatalog(value: unknown): Catalog | undefined {
  if (!isObject(value)) return;
  // Codex and ChatGPT plans list models by slug; the API-key catalog lists them by ID.
  const models = value.models ?? value.data;
  if (!Array.isArray(models)) return;
  const catalog: Catalog = new Map();
  for (const model of models) {
    if (!isObject(model)) continue;
    const id = model.slug ?? model.id;
    // Model IDs appear verbatim in terminal output. Reject controls and malformed IDs.
    if (typeof id !== "string" || !/^[!-~]{1,256}$/.test(id)) continue;
    const entry = parseAccessPrograms(model.available_access_programs);
    // Duplicate rows without explicit choices must not erase a list, including an empty one.
    const previous = catalog.get(id);
    if (!entry.programs && (previous?.programs || previous?.restriction)) continue;
    catalog.set(id, entry);
  }
  return catalog;
}

function parseAccessPrograms(access: unknown): CatalogEntry {
  if (!isObject(access)) return {};
  const { cyber, daybreak_availability } = access;
  const programs =
    Array.isArray(cyber) && cyber.every((item) => typeof item === "string")
      ? PROGRAMS.filter((mode) => cyber.includes(CYBER_PROGRAMS[mode]))
      : undefined;

  // The status can explain a missing offer, but must never veto an explicit Blue or Red.
  if (programs?.some((mode) => mode !== "standard")) return { programs };
  if (daybreak_availability === "enrollment_required")
    return { programs, restriction: "Enrollment required" };
  // An empty list rules out all overrides. Missing metadata leaves availability unknown.
  if (programs || daybreak_availability === "unavailable_for_model")
    return { programs, restriction: "Unavailable" };
  return {};
}

function availableModes(entry?: CatalogEntry): DaybreakMode[] | undefined {
  if (entry?.programs) return [...entry.programs, "auto"];
  if (entry?.restriction) return ["standard", "auto"];
  return undefined;
}

function modeLabel(mode: DaybreakMode): string {
  return mode[0].toUpperCase() + mode.slice(1);
}

async function selectCatalogModel(
  ctx: ExtensionContext,
  current: ModelInfo,
  catalog: Catalog | undefined,
  signal: AbortSignal,
): Promise<ModelInfo | undefined> {
  if (!catalog) {
    notify(ctx, `Could not load the Daybreak catalog for ${current.provider}.`, "warning");
    return;
  }
  if (!catalog.size) {
    notify(ctx, `The Daybreak catalog for ${current.provider} returned no models.`, "warning");
    return;
  }

  const ids = [...catalog.keys()];
  if (!catalog.has(current.id)) ids.unshift(current.id);
  const width = Math.min(
    40,
    ids.reduce((max, id) => Math.max(max, id.length), 0),
  );
  const models = ids.map((id) => {
    const active = id === current.id;
    const model = active ? current : ctx.modelRegistry.find(current.provider, id);
    const { programs, restriction } = catalog.get(id) ?? {};
    const offered = programs
      ?.filter((mode) => mode !== "standard")
      .map(modeLabel)
      .join(", ");
    const missing = !restriction && !isSupportedModel(model) ? "Not available in Pi" : undefined;
    const blocked = restriction ?? missing;
    const detail = [offered || restriction || "Unknown", missing, active && "current"]
      .filter(Boolean)
      .join(" · ");
    const line = `${id.padEnd(width)}  ${detail}`;
    return { id, model, blocked, line, offered };
  });
  const available = models.filter((row) => !row.blocked && row.offered);
  const blocked = models.filter((row) => row.blocked);
  const unknown = models.filter((row) => !row.blocked && !row.offered);
  const rows = [...available, ...blocked, ...unknown];
  const summary =
    unknown.length === rows.length
      ? "Availability unknown"
      : `${available.length} of ${rows.length} available${unknown.length ? ` · ${unknown.length} unknown` : ""}`;
  const title = `Daybreak · ${current.provider} · ${summary}`;
  if (ctx.mode !== "tui") {
    const message = [title, "", ...rows.map(({ line }) => line)].join("\n");
    if (ctx.hasUI) ctx.ui.notify(message, "info");
    else if (ctx.mode === "print") console.log(message);
    else console.error(message);
    return;
  }

  // Keep Pi's selector open on blocked rows, including its cursor and scroll position.
  return ctx.ui.custom<ModelInfo | undefined>(
    (tui, theme, _kb, done) => {
      const choices = rows.map(({ line, blocked }) => (blocked ? theme.fg("dim", line) : line));
      const finish = (model?: ModelInfo) => {
        signal.removeEventListener("abort", cancel);
        done(model);
      };
      const cancel = () => finish();
      const choose = (choice: string) => {
        const row = rows[choices.indexOf(choice)];
        if (row.blocked) warnBlockedModel(ctx, row.id, row.blocked);
        else finish(row.model);
      };
      signal.addEventListener("abort", cancel, { once: true });
      return new ExtensionSelectorComponent(title, choices, choose, cancel, { tui });
    },
    { blocked: { kind: "question", message: title } },
  );
}

function warnBlockedModel(ctx: ExtensionContext, id: string, reason: string): void {
  const message =
    reason === "Not available in Pi" ? reason : `Daybreak ${reason.toLowerCase()} for this model`;
  notify(ctx, `${id}: ${message}.`, "warning");
}

function getExactModelKey(model: Pick<ModelInfo, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

function resolveDaybreak(
  config: DaybreakConfig,
  model: Pick<ModelInfo, "provider" | "id">,
): DaybreakMode {
  return config.models[getExactModelKey(model)] ?? config.models[model.id] ?? "auto";
}

function updateStatus(ctx: ExtensionContext, config: DaybreakConfig): void {
  if (!ctx.hasUI) return;
  const mode = isSupportedModel(ctx.model) ? resolveDaybreak(config, ctx.model) : "auto";
  ctx.ui.setStatus(
    STATUS_KEY,
    mode === "auto" ? undefined : ctx.ui.theme.fg("dim", `daybreak (${mode})`),
  );
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else if (type !== "info") console.error(message);
}

export default function openaiDaybreakExtension(pi: ExtensionAPI): void {
  let config = emptyConfig();
  const pending = new Set<Promise<void>>();
  const catalogs = new Map<string, Catalog>();
  let selection: Selection | undefined;

  async function loadCatalog(
    ctx: ExtensionContext,
    model: ModelInfo,
    controller: AbortController,
    showLoader: boolean,
  ) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    const request = catalogRequest(ctx, model, signal).catch(() => undefined);
    // Cover credential resolution on the first lookup, but don't flash a loader on cache hits.
    if (catalogs.size) {
      const auth = await request;
      if (!auth || signal.aborted) return;
      const cached = catalogs.get(auth.key);
      if (cached) return cached;
    }

    const lookup = request
      .then(async (auth) => {
        if (!auth || signal.aborted) return;
        const { url, headers, key } = auth;
        const response = await fetch(url, { headers, redirect: "error", signal });
        if (!response.ok) {
          await response.body?.cancel();
          return;
        }
        const catalog = parseCatalog(await response.json());
        if (!catalog || signal.aborted) return;
        catalogs.set(key, catalog);
        return catalog;
      })
      .catch(() => undefined);

    if (!showLoader || ctx.mode !== "tui") return lookup;
    return ctx.ui.custom<Catalog | undefined>((tui, theme, _kb, done) => {
      const loader = new BorderedLoader(tui, theme, "Checking Daybreak availability…");
      loader.onAbort = () => controller.abort();
      void lookup.then(done);
      return loader;
    });
  }

  async function chooseModel(
    ctx: ExtensionContext,
    current: ModelInfo,
    controller: AbortController,
  ) {
    const catalog = await loadCatalog(ctx, current, controller, true);
    if (controller.signal.aborted) return;
    const model = await selectCatalogModel(ctx, current, catalog, controller.signal);
    if (!model || controller.signal.aborted) return;

    // A different model can have its own project headers. Reuse only a matching catalog.
    const selected = await loadCatalog(ctx, model, controller, true);
    if (controller.signal.aborted) return;
    const entry = selected?.get(model.id);
    if (entry?.restriction) {
      warnBlockedModel(ctx, model.id, entry.restriction);
      return;
    }
    return { model, entry };
  }

  async function runCommand(args: string, ctx: ExtensionContext): Promise<void> {
    let model = ctx.model;
    if (!model) {
      notify(ctx, "No active model.", "warning");
      return;
    }
    selection?.controller.abort();
    const list = args.trim().toLowerCase() === "list";
    let setting = parseDaybreakSetting(args);
    if (setting !== "auto" && !isSupportedModel(model)) {
      notify(ctx, "Current model does not support Daybreak requests.", "warning");
      return;
    }
    if (!setting && !list && (args.trim() || ctx.mode !== "tui")) {
      notify(ctx, `Usage: /daybreak <${ARGUMENTS.join("|")}>`, "error");
      return;
    }

    let modes: DaybreakMode[] | undefined;
    if (setting !== "auto") {
      const controller = new AbortController();
      const operation: Selection = { controller };
      selection = operation;
      try {
        if (list) {
          const target = await chooseModel(ctx, model, controller);
          if (!target || controller.signal.aborted) return;
          model = target.model;
          modes = availableModes(target.entry);
        } else {
          const catalog = await loadCatalog(ctx, model, controller, !setting);
          if (controller.signal.aborted) return;
          modes = availableModes(catalog?.get(model.id));
        }
        if (!setting) {
          const current = resolveDaybreak(config, model);
          const selected = await ctx.ui.select(
            `Daybreak for ${getExactModelKey(model)} (current: ${current}${modes ? "" : "; availability unknown"})`,
            (modes ?? MODES).map(modeLabel),
            { signal: controller.signal },
          );
          if (selected === undefined || controller.signal.aborted) return;
          setting = parseDaybreakSetting(selected);
          if (!setting) return;
        }
        if (modes && !modes.includes(setting)) {
          notify(
            ctx,
            `Daybreak ${setting} is not available for ${getExactModelKey(model)} on this account.`,
            "warning",
          );
          return;
        }
        if (list && model.id !== ctx.model?.id) {
          // Both choices are confirmed. Pi emits model_select before setModel resolves.
          operation.switchingTo = getExactModelKey(model);
          const switched = await pi.setModel(model).catch(() => false);
          if (controller.signal.aborted) return;
          if (!switched) {
            notify(ctx, `Could not switch to ${operation.switchingTo}.`, "warning");
            return;
          }
        }
      } finally {
        if (selection === operation) selection = undefined;
      }
    }

    let saved = false;
    try {
      await saveConfig(model, setting, (nextConfig) => {
        config = nextConfig;
        saved = true;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (saved) updateStatus(ctx, config);
      notify(
        ctx,
        `${saved ? "Saved, but cleanup failed for" : "Failed to save"} ${getConfigPath()}: ${message}`,
        saved ? "warning" : "error",
      );
      return;
    }

    updateStatus(ctx, config);
    notify(
      ctx,
      setting === "auto"
        ? "Daybreak reset to auto"
        : `Daybreak set to ${setting}${modes ? "" : " (availability unknown)"}`,
      "info",
    );
  }

  pi.registerCommand("daybreak", {
    description: "Choose an OpenAI Daybreak program or browse models with /daybreak list",
    getArgumentCompletions: getDaybreakArgumentCompletions,
    handler: async (args, ctx) => {
      const operation = runCommand(args, ctx);
      pending.add(operation);
      try {
        await operation;
      } finally {
        pending.delete(operation);
      }
    },
  });

  pi.on("session_shutdown", async () => {
    selection?.controller.abort();
    await Promise.allSettled(pending);
    catalogs.clear();
  });

  pi.on("session_start", async (_event, ctx) => {
    catalogs.clear();
    config = await loadConfig();
    updateStatus(ctx, config);
  });

  pi.on("model_select", (event, ctx) => {
    if (event.source !== "set" || selection?.switchingTo !== getExactModelKey(event.model)) {
      selection?.controller.abort();
    }
    updateStatus(ctx, config);
  });

  pi.on("before_provider_request", (event, ctx) => {
    const model = ctx.model;
    if (!isSupportedModel(model)) return;

    const mode = resolveDaybreak(config, model);
    if (mode === "auto") return;

    const payload = event.payload;
    if (!isObject(payload) || payload.model !== model.id) return;
    const accessPrograms = payload.access_programs;
    if (accessPrograms !== undefined && !isObject(accessPrograms)) return;

    return {
      ...payload,
      access_programs: {
        ...accessPrograms,
        cyber: CYBER_PROGRAMS[mode],
      },
    };
  });
}
