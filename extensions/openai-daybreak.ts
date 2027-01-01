import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { aborted } from "node:util";
import { lock } from "proper-lockfile";
import {
  BorderedLoader,
  getAgentDir,
  VERSION,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "openai-daybreak";
const CODEX_CATALOG = "https://chatgpt.com/backend-api/codex/models";
const MODES = ["blue", "red", "standard", "auto"] as const;
const CYBER_PROGRAMS: Record<Exclude<DaybreakMode, "auto">, string> = {
  blue: "daybreak_blue",
  red: "daybreak_red",
  standard: "standard",
};

type DaybreakMode = (typeof MODES)[number];
type Catalog = Map<string, DaybreakMode[]>;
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
  const matches = MODES.filter((mode) => mode.startsWith(trimmed));
  if (!matches.length) return null;

  return matches.map((mode) => ({ value: mode, label: mode }));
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
      return { url: `${model.baseUrl}/models`, headers };
    }
  }

  // OpenAI also documents this catalog for project API keys in its Daybreak CLI guide.
  headers.set("originator", "pi");
  return { url: `${CODEX_CATALOG}?client_version=${VERSION.split("-")[0]}`, headers };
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
    if (typeof id !== "string") continue;
    const programs = model.available_access_programs;
    if (!isObject(programs)) continue;
    const { cyber, daybreak_availability } = programs;
    const unavailable =
      daybreak_availability === "enrollment_required" ||
      daybreak_availability === "unavailable_for_model";
    // An explicit empty list rules out every override. A missing list does not.
    const listed = Array.isArray(cyber) && cyber.every((item) => typeof item === "string");
    if (!listed && !unavailable) continue;
    catalog.set(
      id,
      MODES.filter((mode) => {
        if (mode === "auto") return true;
        if (unavailable && mode !== "standard") return false;
        return !listed || cyber.includes(CYBER_PROGRAMS[mode]);
      }),
    );
  }
  return catalog;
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
  let selection: AbortController | undefined;

  async function availableModes(
    ctx: ExtensionContext,
    model: ModelInfo,
    cancellation: AbortSignal,
  ) {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(5_000)]);
    try {
      const request = await catalogRequest(ctx, model, signal);
      if (!request || signal.aborted) return;
      const { url, headers } = request;
      // Scope the session cache to the actual credential and routing headers without retaining them.
      const key = createHash("sha256")
        .update(JSON.stringify([model.provider, url, ...headers]))
        .digest("hex");
      let catalog = catalogs.get(key);
      if (!catalog) {
        const response = await fetch(url, { headers, redirect: "error", signal });
        if (!response.ok) {
          await response.body?.cancel();
          return;
        }
        catalog = parseCatalog(await response.json());
        if (!catalog || signal.aborted) return;
        catalogs.set(key, catalog);
      }
      return catalog.get(model.id);
    } catch {
      // Discovery is advisory. Never infer a denial from an auth, transport, or decoding failure.
      return;
    }
  }

  async function applySetting(args: string, ctx: ExtensionContext): Promise<void> {
    const model = ctx.model;
    if (!model) {
      notify(ctx, "No active model.", "warning");
      return;
    }
    selection?.abort();
    let setting = parseDaybreakSetting(args);
    if (setting !== "auto" && !isSupportedModel(model)) {
      notify(ctx, "Current model does not support Daybreak requests.", "warning");
      return;
    }
    if (!setting && (args.trim() || ctx.mode !== "tui")) {
      notify(ctx, `Usage: /daybreak <${MODES.join("|")}>`, "error");
      return;
    }

    let modes: DaybreakMode[] | undefined;
    if (setting !== "auto") {
      const controller = new AbortController();
      selection = controller;
      try {
        const lookup = availableModes(ctx, model, controller.signal);
        if (setting) {
          modes = await lookup;
        } else {
          modes = await ctx.ui.custom<DaybreakMode[] | undefined>((tui, theme, _kb, done) => {
            const loader = new BorderedLoader(tui, theme, "Checking Daybreak availability…");
            loader.onAbort = () => controller.abort();
            void lookup.then(done);
            return loader;
          });
        }
        if (controller.signal.aborted) return;
        if (!setting) {
          const current = resolveDaybreak(config, model);
          const selected = await ctx.ui.select(
            `Daybreak for ${getExactModelKey(model)} (current: ${current}${modes ? "" : "; availability unknown"})`,
            (modes ?? MODES).map((mode) => mode[0].toUpperCase() + mode.slice(1)),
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
      } finally {
        if (selection === controller) selection = undefined;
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
    description: "Set the OpenAI Daybreak access program for the current model",
    getArgumentCompletions: getDaybreakArgumentCompletions,
    handler: async (args, ctx) => {
      const operation = applySetting(args, ctx);
      pending.add(operation);
      try {
        await operation;
      } finally {
        pending.delete(operation);
      }
    },
  });

  pi.on("session_shutdown", async () => {
    selection?.abort();
    await Promise.allSettled(pending);
    catalogs.clear();
  });

  pi.on("session_start", async (_event, ctx) => {
    catalogs.clear();
    config = await loadConfig();
    updateStatus(ctx, config);
  });

  pi.on("model_select", (_event, ctx) => {
    selection?.abort();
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
