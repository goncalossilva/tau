import {
  BorderedLoader,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  colorToOkhsl,
  Key,
  matchesKey,
  mixColors,
  okhslColor,
  rgbColor,
  type Color,
  type Component,
  type KeybindingsManager,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { createHash } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { getSupportedProvider, SUPPORTED_PROVIDERS } from "./providers.js";
import {
  formatCount,
  formatUsedPercent,
  isLiveUsageUnavailableError,
  parseISODate,
  readNumber,
  readObject,
  readString,
} from "./shared.js";
import type {
  LiveUsageAvailability,
  LiveUsageItem,
  LiveUsageMeter,
  LiveUsageSnapshot,
  RGB,
  SupportedProviderId,
  UsageProviderDefinition,
} from "./types.js";

const ALL_TAB_ID = "all";
const SESSION_ROOT = path.join(getAgentDir(), "sessions");
const RANGE_DAYS = [7, 30, 90] as const;
const FILE_CONCURRENCY = 16;

const DOW_NAMES: DowKey[] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const TOD_BUCKETS: { key: TodKey; label: string; from: number; to: number }[] = [
  { key: "after-midnight", label: "After midnight (0–5)", from: 0, to: 5 },
  { key: "morning", label: "Morning (6–11)", from: 6, to: 11 },
  { key: "afternoon", label: "Afternoon (12–16)", from: 12, to: 16 },
  { key: "evening", label: "Evening (17–21)", from: 17, to: 21 },
  { key: "night", label: "Night (22–23)", from: 22, to: 23 },
];

type HistoryProviderId = string;
type ModelKey = string;
type CwdKey = string;
type DowKey = string;
type TodKey = string;
type MeasurementMode = "sessions" | "messages" | "tokens";
type BreakdownView = "model" | "cwd" | "dow" | "tod";

type LiveUsageState =
  | { status: "loading" }
  | { status: "ok"; snapshot: LiveUsageSnapshot }
  | { status: "error"; error: string }
  | { status: "unavailable"; reason: string };

interface HistoricalActivity {
  identity?: string;
  date: Date;
  model: ModelKey;
  provider?: HistoryProviderId;
  messages: number;
  tokens: number;
  totalCost: number;
}

interface ParsedHistoricalFile {
  filePath: string;
  parentPath?: string;
  startedAt?: Date;
  cwd: CwdKey | null;
  models: Map<ModelKey, HistoryProviderId | undefined>;
  activities: HistoricalActivity[];
}

interface DayAgg {
  date: Date;
  dayKeyLocal: string;
  sessions: number;
  messages: number;
  tokens: number;
  totalCost: number;
  costByModel: Map<ModelKey, number>;
  sessionsByModel: Map<ModelKey, number>;
  messagesByModel: Map<ModelKey, number>;
  tokensByModel: Map<ModelKey, number>;
  sessionsByCwd: Map<CwdKey, number>;
  messagesByCwd: Map<CwdKey, number>;
  tokensByCwd: Map<CwdKey, number>;
  costByCwd: Map<CwdKey, number>;
  sessionsByTod: Map<TodKey, number>;
  messagesByTod: Map<TodKey, number>;
  tokensByTod: Map<TodKey, number>;
  costByTod: Map<TodKey, number>;
}

interface RangeAgg {
  days: DayAgg[];
  dayByKey: Map<string, DayAgg>;
  sessions: number;
  totalMessages: number;
  totalTokens: number;
  totalCost: number;
  modelCost: Map<ModelKey, number>;
  modelSessions: Map<ModelKey, number>;
  modelMessages: Map<ModelKey, number>;
  modelTokens: Map<ModelKey, number>;
  cwdCost: Map<CwdKey, number>;
  cwdSessions: Map<CwdKey, number>;
  cwdMessages: Map<CwdKey, number>;
  cwdTokens: Map<CwdKey, number>;
  dowCost: Map<DowKey, number>;
  dowSessions: Map<DowKey, number>;
  dowMessages: Map<DowKey, number>;
  dowTokens: Map<DowKey, number>;
  todCost: Map<TodKey, number>;
  todSessions: Map<TodKey, number>;
  todMessages: Map<TodKey, number>;
  todTokens: Map<TodKey, number>;
}

interface ProviderPalette {
  modelPalette: {
    modelColors: Map<ModelKey, Color>;
    otherColor: Color;
    orderedModels: ModelKey[];
  };
  cwdPalette: {
    cwdColors: Map<CwdKey, Color>;
    otherColor: Color;
    orderedCwds: CwdKey[];
  };
}

interface BreakdownTab {
  id: string;
  label: string;
  shortLabel: string;
  mode: "all" | "provider";
  liveProvider?: UsageProviderDefinition;
}

interface BreakdownData {
  tabs: BreakdownTab[];
  liveUsage: Map<SupportedProviderId, LiveUsageState>;
  allRanges: Map<number, RangeAgg>;
  providerRangesById: Map<HistoryProviderId, Map<number, RangeAgg>>;
}

type BreakdownProgressPhase = "scan" | "parse" | "finalize";

interface BreakdownProgressState {
  phase: BreakdownProgressPhase;
  foundFiles: number;
  parsedFiles: number;
  totalFiles: number;
  currentFile?: string;
}

function setBorderedLoaderMessage(loader: BorderedLoader, message: string) {
  // BorderedLoader currently stores its inner Loader on a private `loader` field, and that
  // Loader exposes `setMessage()`. Replace this cast once pi-coding-agent exposes a public
  // BorderedLoader message update API.
  const inner = (loader as unknown as { loader?: { setMessage?: (message: string) => void } })
    .loader;
  inner?.setMessage?.(message);
}

function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function weightedMix(colors: Array<{ color: Color; weight: number }>, fallback: Color): Color {
  let total = 0;
  let mixed: Color | undefined;
  for (const entry of colors) {
    if (!Number.isFinite(entry.weight) || entry.weight <= 0) continue;
    total += entry.weight;
    mixed = mixed ? mixColors(mixed, entry.color, entry.weight / total, "srgb") : entry.color;
  }
  return mixed ?? fallback;
}

function emptyChartColor(theme: Theme): Color {
  return mixColors(theme.colors.toolPendingBg, theme.colors.muted, 0.25);
}

function truncateUsageLine(theme: Theme, text: string, width: number): string {
  return truncateToWidth(text, width, theme.style("...", { fg: "text", bg: "toolPendingBg" }));
}

function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0.00";
  if (value >= 1) return `$${value.toFixed(2)}`;
  if (value >= 0.1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(4)}`;
}

function formatFetchedAt(value: Date): string {
  return value.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function abbreviatePath(input: string, maxWidth = 40): string {
  const home = os.homedir();
  let display = input;
  if (display.startsWith(home)) display = `~${display.slice(home.length)}`;
  if (display.length <= maxWidth) return display;

  const parts = display.split("/").filter(Boolean);
  if (parts.length <= 2) return display;

  const prefix = parts[0] ?? "~";
  for (let keep = parts.length - 1; keep >= 1; keep -= 1) {
    const tail = parts.slice(parts.length - keep);
    const candidate = `${prefix}/…/${tail.join("/")}`;
    if (candidate.length <= maxWidth || keep === 1) return candidate;
  }
  return display;
}

function padRight(text: string, width: number): string {
  const delta = width - visibleWidth(text);
  return delta > 0 ? text + " ".repeat(delta) : text;
}

function padLeft(text: string, width: number): string {
  const delta = width - visibleWidth(text);
  return delta > 0 ? " ".repeat(delta) + text : text;
}

function toLocalDayKey(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function localMidnight(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function addDaysLocal(date: Date, days: number): Date {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

function countDaysInclusiveLocal(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
}

function mondayIndex(date: Date): number {
  return (date.getDay() + 6) % 7;
}

function todBucketForHour(hour: number): TodKey {
  for (const bucket of TOD_BUCKETS) {
    if (hour >= bucket.from && hour <= bucket.to) return bucket.key;
  }
  return "after-midnight";
}

function todBucketLabel(key: TodKey): string {
  return TOD_BUCKETS.find((bucket) => bucket.key === key)?.label ?? key;
}

function parseSessionStartFromFilename(name: string): Date | undefined {
  const match = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/);
  if (!match) return undefined;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function normalizeHistoryProvider(value: unknown): HistoryProviderId | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatProviderShortLabel(providerId: string): string {
  const supported = getSupportedProvider(providerId);
  if (supported) return supported.shortLabel;
  if (providerId.length <= 12) return providerId;
  return providerId.slice(0, 12);
}

function formatProviderLabel(providerId: string): string {
  return getSupportedProvider(providerId)?.label ?? providerId;
}

function modelKeyFromParts(provider?: unknown, model?: unknown): ModelKey | undefined {
  const providerText = typeof provider === "string" ? provider.trim() : "";
  const modelText = typeof model === "string" ? model.trim() : "";
  if (!providerText && !modelText) return undefined;
  if (!providerText) return modelText || undefined;
  if (!modelText) return providerText;
  return `${providerText}/${modelText}`;
}

async function walkSessionFiles(
  root: string,
  startCutoff: Date,
  signal?: AbortSignal,
  onFound?: (found: number) => void,
) {
  const candidates: string[] = [];
  const olderFiles = new Set<string>();
  // The walk skips symlinks, so resolving the root gives us canonical paths for parent lookups.
  const stack = [await fs.realpath(root).catch(() => root)];

  while (stack.length > 0) {
    throwIfAborted(signal);
    const dir = stack.pop()!;
    let entries: Dirent[] = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const files: string[] = [];
    for (const entry of entries) {
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(filePath);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(filePath);
    }

    await forEachSessionFile(files, signal, async (filePath) => {
      // Resuming an old session updates its mtime, not its filename or start date.
      if ((await fs.stat(filePath)).mtime < startCutoff) {
        olderFiles.add(filePath);
        return;
      }
      candidates.push(filePath);
      if (candidates.length % 10 === 0) onFound?.(candidates.length);
    });
  }

  onFound?.(candidates.length);
  return { candidates, olderFiles };
}

async function forEachSessionFile(
  files: string[],
  signal: AbortSignal | undefined,
  visit: (filePath: string) => Promise<void>,
) {
  const pending = files.values();
  const workerCount = Math.min(FILE_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (const filePath of pending) {
        throwIfAborted(signal);
        await visit(filePath);
      }
    }),
  );
}

async function parseHistoricalFile(
  filePath: string,
  since: Date | "ancestry",
  signal?: AbortSignal,
): Promise<ParsedHistoricalFile> {
  const parsed: ParsedHistoricalFile = {
    filePath,
    cwd: null,
    models: new Map(),
    activities: [],
  };
  const stream = createReadStream(filePath, { encoding: "utf8", signal });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      throwIfAborted(signal);
      if (!line) continue;

      let entry: Record<string, unknown> | undefined;
      try {
        entry = readObject(JSON.parse(line));
      } catch {
        continue;
      }
      if (!entry) continue;

      const parent = entry.type === "session" ? entry.parentSession : undefined;
      if (typeof parent === "string" && parent) {
        const parentPath = path.resolve(path.dirname(filePath), parent);
        parsed.parentPath = await fs.realpath(parentPath).catch(() => parentPath);
      }
      if (since === "ancestry") break;

      if (entry.type === "session") {
        parsed.startedAt = parseISODate(readString(entry.timestamp)) ?? parsed.startedAt;
        if (typeof entry.cwd === "string" && entry.cwd) parsed.cwd = entry.cwd;
        continue;
      }

      if (entry.type === "model_change") {
        const model = modelKeyFromParts(entry.provider, entry.modelId);
        if (model) parsed.models.set(model, normalizeHistoryProvider(entry.provider));
        continue;
      }

      const activity = parseHistoricalActivity(entry);
      if (!activity) continue;
      if (activity.provider) parsed.models.set(activity.model, activity.provider);
      if (activity.date < since) continue;

      // Forks preserve identity/content but can rechain parents and compaction boundaries.
      if (readString(entry.id)) {
        activity.identity = createHash("sha256")
          .update(
            JSON.stringify([
              entry.type,
              entry.id,
              entry.timestamp,
              entry.type === "message"
                ? entry.message
                : entry.type === "usage"
                  ? [entry.kind, entry.provider, entry.model, entry.usage]
                  : [entry.summary, entry.usage],
            ]),
          )
          .digest("hex");
      }
      parsed.activities.push(activity);
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (since !== "ancestry") {
    parsed.startedAt ??= parseSessionStartFromFilename(path.basename(filePath));
  }
  return parsed;
}

function parseHistoricalActivity(entry: Record<string, unknown>): HistoricalActivity | undefined {
  const message = entry.type === "message" ? readObject(entry.message) : undefined;
  const isSummary = entry.type === "compaction" || entry.type === "branch_summary";
  const isUsage = entry.type === "usage";
  if (!message && !isSummary && !isUsage) return undefined;
  if (message && typeof message.role !== "string") return undefined;

  const messageTimestamp = readNumber(message?.timestamp);
  const date =
    messageTimestamp !== undefined
      ? new Date(messageTimestamp)
      : parseISODate(readString(entry.timestamp));
  if (!date || !Number.isFinite(date.getTime())) return undefined;

  const isAssistant = message?.role === "assistant";
  const isTool = message?.role === "toolResult";
  const usage = readObject(
    isSummary || isUsage ? entry.usage : isAssistant || isTool ? message?.usage : undefined,
  );
  const cost = readObject(usage?.cost);
  const components = ["input", "output", "cacheRead", "cacheWrite"] as const;
  const tokens =
    readNumber(usage?.totalTokens) ||
    components.reduce((sum, key) => sum + Math.max(0, readNumber(usage?.[key]) ?? 0), 0);
  const provider = normalizeHistoryProvider(
    isUsage ? entry.provider : isAssistant ? message?.provider : undefined,
  );
  const modelId = isUsage ? entry.model : (message?.responseModel ?? message?.model);
  const model =
    isUsage || isAssistant
      ? (modelKeyFromParts(provider, modelId) ?? "unknown")
      : isTool || isSummary
        ? "Tools/summaries"
        : "Other messages";

  return {
    date,
    provider,
    model,
    messages: message ? 1 : 0,
    tokens: Math.max(0, tokens),
    totalCost: Math.max(0, readNumber(cost?.total) ?? 0),
  };
}

function buildRangeAgg(days: number, now: Date): RangeAgg {
  const end = localMidnight(now);
  const start = addDaysLocal(end, -(days - 1));
  const daysOut: DayAgg[] = [];
  const dayByKey = new Map<string, DayAgg>();

  for (let index = 0; index < days; index += 1) {
    const date = addDaysLocal(start, index);
    const dayKeyLocal = toLocalDayKey(date);
    const day: DayAgg = {
      date,
      dayKeyLocal,
      sessions: 0,
      messages: 0,
      tokens: 0,
      totalCost: 0,
      costByModel: new Map(),
      sessionsByModel: new Map(),
      messagesByModel: new Map(),
      tokensByModel: new Map(),
      sessionsByCwd: new Map(),
      messagesByCwd: new Map(),
      tokensByCwd: new Map(),
      costByCwd: new Map(),
      sessionsByTod: new Map(),
      messagesByTod: new Map(),
      tokensByTod: new Map(),
      costByTod: new Map(),
    };
    daysOut.push(day);
    dayByKey.set(dayKeyLocal, day);
  }

  return {
    days: daysOut,
    dayByKey,
    sessions: 0,
    totalMessages: 0,
    totalTokens: 0,
    totalCost: 0,
    modelCost: new Map(),
    modelSessions: new Map(),
    modelMessages: new Map(),
    modelTokens: new Map(),
    cwdCost: new Map(),
    cwdSessions: new Map(),
    cwdMessages: new Map(),
    cwdTokens: new Map(),
    dowCost: new Map(),
    dowSessions: new Map(),
    dowMessages: new Map(),
    dowTokens: new Map(),
    todCost: new Map(),
    todSessions: new Map(),
    todMessages: new Map(),
    todTokens: new Map(),
  };
}

const emptyRangeCache = new Map<number, { dayKey: string; range: RangeAgg }>();

function addToMap<K>(map: Map<K, number>, key: K, value: number): void {
  if (value !== 0) map.set(key, (map.get(key) ?? 0) + value);
}

function getEmptyRange(days: number, now = new Date()): RangeAgg {
  const dayKey = toLocalDayKey(localMidnight(now));
  const cached = emptyRangeCache.get(days);
  if (cached?.dayKey === dayKey) return cached.range;

  const range = buildRangeAgg(days, now);
  emptyRangeCache.set(days, { dayKey, range });
  return range;
}

function addSessionToRange(
  range: RangeAgg,
  session: ParsedHistoricalFile,
  models: Iterable<ModelKey>,
): void {
  if (!session.startedAt) return;
  const day = range.dayByKey.get(toLocalDayKey(session.startedAt));
  if (!day) return;

  range.sessions += 1;
  day.sessions += 1;
  for (const model of models) {
    addToMap(day.sessionsByModel, model, 1);
    addToMap(range.modelSessions, model, 1);
  }
  if (session.cwd) {
    addToMap(day.sessionsByCwd, session.cwd, 1);
    addToMap(range.cwdSessions, session.cwd, 1);
  }
  const dow = DOW_NAMES[mondayIndex(session.startedAt)] ?? "Mon";
  const tod = todBucketForHour(session.startedAt.getHours());
  addToMap(range.dowSessions, dow, 1);
  addToMap(day.sessionsByTod, tod, 1);
  addToMap(range.todSessions, tod, 1);
}

function addActivityToRange(
  range: RangeAgg,
  activity: HistoricalActivity,
  cwd: CwdKey | null,
): void {
  const day = range.dayByKey.get(toLocalDayKey(activity.date));
  if (!day) return;

  range.totalMessages += activity.messages;
  range.totalTokens += activity.tokens;
  range.totalCost += activity.totalCost;
  day.messages += activity.messages;
  day.tokens += activity.tokens;
  day.totalCost += activity.totalCost;

  addToMap(day.messagesByModel, activity.model, activity.messages);
  addToMap(range.modelMessages, activity.model, activity.messages);
  addToMap(day.tokensByModel, activity.model, activity.tokens);
  addToMap(range.modelTokens, activity.model, activity.tokens);
  addToMap(day.costByModel, activity.model, activity.totalCost);
  addToMap(range.modelCost, activity.model, activity.totalCost);

  if (cwd) {
    addToMap(day.messagesByCwd, cwd, activity.messages);
    addToMap(range.cwdMessages, cwd, activity.messages);
    addToMap(day.tokensByCwd, cwd, activity.tokens);
    addToMap(range.cwdTokens, cwd, activity.tokens);
    addToMap(day.costByCwd, cwd, activity.totalCost);
    addToMap(range.cwdCost, cwd, activity.totalCost);
  }

  const dow = DOW_NAMES[mondayIndex(activity.date)] ?? "Mon";
  const tod = todBucketForHour(activity.date.getHours());
  addToMap(range.dowMessages, dow, activity.messages);
  addToMap(range.dowTokens, dow, activity.tokens);
  addToMap(range.dowCost, dow, activity.totalCost);
  addToMap(day.messagesByTod, tod, activity.messages);
  addToMap(day.tokensByTod, tod, activity.tokens);
  addToMap(day.costByTod, tod, activity.totalCost);
  addToMap(range.todMessages, tod, activity.messages);
  addToMap(range.todTokens, tod, activity.tokens);
  addToMap(range.todCost, tod, activity.totalCost);
}

function sortMapByValueDesc<K extends string>(
  map: Map<K, number>,
): Array<{ key: K; value: number }> {
  return [...map.entries()]
    .map(([key, value]) => ({ key, value }))
    .sort((left, right) => right.value - left.value);
}

function preferredPopularityMap<K>(options: {
  cost: Map<K, number>;
  tokens: Map<K, number>;
  messages: Map<K, number>;
  sessions: Map<K, number>;
  totalTokens: number;
  totalMessages: number;
}): Map<K, number> {
  const costSum = [...options.cost.values()].reduce((sum, value) => sum + value, 0);
  if (costSum > 0) return options.cost;
  if (options.totalTokens > 0) return options.tokens;
  if (options.totalMessages > 0) return options.messages;
  return options.sessions;
}

function metricValuesForKind<K>(
  kind: GraphMetric["kind"],
  options: {
    sessions: Map<K, number>;
    messages: Map<K, number>;
    tokens: Map<K, number>;
    totalSessions: number;
    totalMessages: number;
    totalTokens: number;
  },
): { values: Map<K, number>; total: number } {
  if (kind === "tokens") {
    return { values: options.tokens, total: options.totalTokens };
  }
  if (kind === "messages") {
    return { values: options.messages, total: options.totalMessages };
  }
  return { values: options.sessions, total: options.totalSessions };
}

function providerColor(theme: Theme, color: RGB): Color {
  const source = colorToOkhsl(rgbColor(color.r, color.g, color.b));
  const reference = colorToOkhsl(theme.colors.accent);
  // Keep the provider hue, but match the active theme's brightness and restraint.
  return okhslColor(source.h, Math.min(source.s, reference.s), reference.l);
}

function buildProviderModelPalette(theme: Theme, color: RGB): readonly Color[] {
  const base = providerColor(theme, color);
  const { h, s, l } = colorToOkhsl(base);
  const lightnessRange = (theme.appearance === "dark" ? 1 : 0) - l;
  return [
    base,
    okhslColor(h + 16, s * 0.85, l + lightnessRange * 0.3),
    okhslColor(h - 12, s * 0.7, l + lightnessRange * 0.6),
  ];
}

function chooseModelPalette(
  range30: RangeAgg,
  paletteColors: readonly Color[],
  otherColor: Color,
  topN = 4,
): ProviderPalette["modelPalette"] {
  const popularity = preferredPopularityMap({
    cost: range30.modelCost,
    tokens: range30.modelTokens,
    messages: range30.modelMessages,
    sessions: range30.modelSessions,
    totalTokens: range30.totalTokens,
    totalMessages: range30.totalMessages,
  });

  const orderedModels = sortMapByValueDesc(popularity)
    .slice(0, topN)
    .map((entry) => entry.key);
  const modelColors = new Map<ModelKey, Color>();

  for (let index = 0; index < orderedModels.length; index += 1) {
    const model = orderedModels[index];
    const color = paletteColors[index % paletteColors.length] ?? otherColor;
    if (model) modelColors.set(model, color);
  }

  return {
    modelColors,
    otherColor,
    orderedModels,
  };
}

function chooseCwdPalette(
  range30: RangeAgg,
  paletteColors: readonly Color[],
  otherColor: Color,
  topN = 4,
): ProviderPalette["cwdPalette"] {
  const popularity = preferredPopularityMap({
    cost: range30.cwdCost,
    tokens: range30.cwdTokens,
    messages: range30.cwdMessages,
    sessions: range30.cwdSessions,
    totalTokens: range30.totalTokens,
    totalMessages: range30.totalMessages,
  });

  const orderedCwds = sortMapByValueDesc(popularity)
    .slice(0, topN)
    .map((entry) => entry.key);
  const cwdColors = new Map<CwdKey, Color>();
  for (let index = 0; index < orderedCwds.length; index += 1) {
    const cwd = orderedCwds[index];
    if (cwd) cwdColors.set(cwd, paletteColors[index % paletteColors.length] ?? otherColor);
  }

  return {
    cwdColors,
    otherColor,
    orderedCwds,
  };
}

function buildDowPalette(theme: Theme): Map<DowKey, Color> {
  const colors = theme.colors;
  const palette = [
    colors.mdLink,
    colors.success,
    colors.accent,
    colors.syntaxVariable,
    mixColors(colors.success, colors.syntaxVariable, 0.5),
    colors.warning,
    colors.error,
  ];
  return new Map(DOW_NAMES.map((day, index) => [day, palette[index]!]));
}

function buildTodPalette(theme: Theme): Map<TodKey, Color> {
  const colors = theme.colors;
  return new Map([
    ["after-midnight", colors.accent],
    ["morning", colors.warning],
    ["afternoon", colors.success],
    ["evening", colors.mdLink],
    ["night", colors.syntaxString],
  ]);
}

function dayMixedColor(
  day: DayAgg,
  colorMap: Map<string, Color>,
  otherColor: Color,
  mode: MeasurementMode,
  view: BreakdownView,
): Color {
  if (view === "dow") {
    const dowKey = DOW_NAMES[mondayIndex(day.date)] ?? "Mon";
    return colorMap.get(dowKey) ?? otherColor;
  }

  let weights: Map<string, number>;
  if (view === "tod") {
    weights =
      mode === "tokens"
        ? day.tokens > 0
          ? day.tokensByTod
          : day.messages > 0
            ? day.messagesByTod
            : day.sessionsByTod
        : mode === "messages"
          ? day.messages > 0
            ? day.messagesByTod
            : day.sessionsByTod
          : day.sessionsByTod;
  } else if (view === "cwd") {
    weights =
      mode === "tokens"
        ? day.tokens > 0
          ? day.tokensByCwd
          : day.messages > 0
            ? day.messagesByCwd
            : day.sessionsByCwd
        : mode === "messages"
          ? day.messages > 0
            ? day.messagesByCwd
            : day.sessionsByCwd
          : day.sessionsByCwd;
  } else {
    weights =
      mode === "tokens"
        ? day.tokens > 0
          ? day.tokensByModel
          : day.messages > 0
            ? day.messagesByModel
            : day.sessionsByModel
        : mode === "messages"
          ? day.messages > 0
            ? day.messagesByModel
            : day.sessionsByModel
          : day.sessionsByModel;
  }

  const parts: Array<{ color: Color; weight: number }> = [];
  let otherWeight = 0;
  for (const [key, weight] of weights.entries()) {
    const color = colorMap.get(key);
    if (color) parts.push({ color, weight });
    else otherWeight += weight;
  }
  if (otherWeight > 0) parts.push({ color: otherColor, weight: otherWeight });

  return weightedMix(parts, otherColor);
}

interface GraphMetric {
  kind: "sessions" | "messages" | "tokens";
  denom: number;
}

function graphMetricForRange(range: RangeAgg, mode: MeasurementMode): GraphMetric {
  if (mode === "tokens") {
    const maxTokens = Math.max(0, ...range.days.map((day) => day.tokens));
    if (maxTokens > 0) return { kind: "tokens", denom: Math.log1p(maxTokens) };
    mode = "messages";
  }

  if (mode === "messages") {
    const maxMessages = Math.max(0, ...range.days.map((day) => day.messages));
    if (maxMessages > 0) {
      return { kind: "messages", denom: Math.log1p(maxMessages) };
    }
    mode = "sessions";
  }

  const maxSessions = Math.max(0, ...range.days.map((day) => day.sessions));
  return { kind: "sessions", denom: Math.log1p(maxSessions) };
}

function weeksForRange(range: RangeAgg): number {
  const start = range.days[0]?.date;
  const end = range.days[range.days.length - 1]?.date;
  if (!start || !end) return 0;
  const gridStart = addDaysLocal(start, -mondayIndex(start));
  const gridEnd = addDaysLocal(end, 6 - mondayIndex(end));
  const totalGridDays = countDaysInclusiveLocal(gridStart, gridEnd);
  return Math.ceil(totalGridDays / 7);
}

function renderGraphLines(
  theme: Theme,
  range: RangeAgg,
  colorMap: Map<string, Color>,
  otherColor: Color,
  mode: MeasurementMode,
  options?: { cellWidth?: number; gap?: number },
  view: BreakdownView = "model",
  weeks?: number,
): string[] {
  const start = range.days[0]?.date;
  const end = range.days[range.days.length - 1]?.date;
  if (!start || !end) return [];

  const gridStart = addDaysLocal(start, -mondayIndex(start));
  if (weeks === undefined) {
    const gridEnd = addDaysLocal(end, 6 - mondayIndex(end));
    const totalGridDays = countDaysInclusiveLocal(gridStart, gridEnd);
    weeks = Math.ceil(totalGridDays / 7);
  }

  const cellWidth = Math.max(1, Math.floor(options?.cellWidth ?? 1));
  const gap = Math.max(0, Math.floor(options?.gap ?? 1));
  const block = "█".repeat(cellWidth);
  const gapString = " ".repeat(gap);
  const emptyColor = emptyChartColor(theme);
  const emptyCell = theme.style(block, { fg: emptyColor });

  const metric = graphMetricForRange(range, mode);
  const denom = metric.denom;
  const labelByRow = new Map<number, string>([
    [0, "Mon"],
    [2, "Wed"],
    [4, "Fri"],
  ]);

  const lines: string[] = [];
  for (let row = 0; row < 7; row += 1) {
    const label = labelByRow.get(row);
    let line = label ? `${padRight(label, 3)} ` : "    ";

    for (let week = 0; week < weeks; week += 1) {
      const cellDate = addDaysLocal(gridStart, week * 7 + row);
      const inRange = cellDate >= start && cellDate <= end;
      const columnGap = week < weeks - 1 ? gapString : "";
      if (!inRange) {
        line += " ".repeat(cellWidth) + columnGap;
        continue;
      }

      const key = toLocalDayKey(cellDate);
      const day = range.dayByKey.get(key);
      const value =
        metric.kind === "tokens"
          ? (day?.tokens ?? 0)
          : metric.kind === "messages"
            ? (day?.messages ?? 0)
            : (day?.sessions ?? 0);

      if (!day || value <= 0) {
        line += emptyCell + columnGap;
        continue;
      }

      const hue = dayMixedColor(day, colorMap, otherColor, mode, view);
      const intensity = 0.2 + 0.8 * clamp01(denom > 0 ? Math.log1p(value) / denom : 0);
      const color = intensity === 1 ? hue : mixColors(emptyColor, hue, intensity);
      line += theme.style(block, { fg: color }) + columnGap;
    }

    lines.push(line);
  }

  return lines;
}

function renderDowDistributionLines(
  theme: Theme,
  range: RangeAgg,
  mode: MeasurementMode,
  dowColors: Map<DowKey, Color>,
  width: number,
): string[] {
  const metric = graphMetricForRange(range, mode);
  const { values: perDow, total } = metricValuesForKind(metric.kind, {
    sessions: range.dowSessions,
    messages: range.dowMessages,
    tokens: range.dowTokens,
    totalSessions: range.sessions,
    totalMessages: range.totalMessages,
    totalTokens: range.totalTokens,
  });

  const dayWidth = 3;
  const pctWidth = 4;
  const valueWidth = metric.kind === "tokens" ? 10 : 8;
  const showValue = width >= dayWidth + 1 + 10 + 1 + pctWidth + 1 + valueWidth;
  const fixedWidth = dayWidth + 1 + 1 + pctWidth + (showValue ? 1 + valueWidth : 0);
  const barWidth = Math.max(1, width - fixedWidth);
  const emptyColor = emptyChartColor(theme);

  const lines: string[] = [];
  for (const dow of DOW_NAMES) {
    const value = perDow.get(dow) ?? 0;
    const share = total > 0 ? value / total : 0;
    let filled = share > 0 ? Math.round(share * barWidth) : 0;
    if (share > 0) filled = Math.max(1, filled);
    filled = Math.min(barWidth, filled);
    const empty = Math.max(0, barWidth - filled);

    const color = dowColors.get(dow) ?? theme.colors.muted;
    const filledBar = filled > 0 ? theme.style("█".repeat(filled), { fg: color }) : "";
    const emptyBar = empty > 0 ? theme.style("█".repeat(empty), { fg: emptyColor }) : "";
    const pct = padLeft(`${Math.round(share * 100)}%`, pctWidth);

    const stats = `${pct}${showValue ? ` ${padLeft(formatCount(value), valueWidth)}` : ""}`;
    lines.push(`${padRight(dow, dayWidth)} ${filledBar}${emptyBar} ${theme.fg("text", stats)}`);
  }

  return lines;
}

function formatModelLabel(modelKey: string, stripProvider: boolean): string {
  if (!stripProvider) return modelKey;
  const index = modelKey.indexOf("/");
  return index === -1 ? modelKey : modelKey.slice(index + 1);
}

function renderModelTable(
  theme: Theme,
  range: RangeAgg,
  metric: GraphMetric,
  maxRows = 8,
  options?: { stripProvider?: boolean },
): string[] {
  const { values: perModel, total } = metricValuesForKind(metric.kind, {
    sessions: range.modelSessions,
    messages: range.modelMessages,
    tokens: range.modelTokens,
    totalSessions: range.sessions,
    totalMessages: range.totalMessages,
    totalTokens: range.totalTokens,
  });

  const sorted = sortMapByValueDesc(perModel);
  const rows = sorted.slice(0, maxRows);
  const labels = rows.map((row) => formatModelLabel(row.key, options?.stripProvider ?? false));
  const valueWidth = metric.kind === "tokens" ? 10 : 8;
  const modelWidth = Math.min(52, Math.max("model".length, ...labels.map((label) => label.length)));

  const lines: string[] = [];
  lines.push(
    `${padRight("model", modelWidth)}  ${padLeft(metric.kind, valueWidth)}  ${padLeft("cost", 10)}  ${padLeft("share", 6)}`,
  );
  lines.push(
    `${"-".repeat(modelWidth)}  ${"-".repeat(valueWidth)}  ${"-".repeat(10)}  ${"-".repeat(6)}`,
  );

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const label = labels[index] ?? row.key;
    const value = perModel.get(row.key) ?? 0;
    const cost = range.modelCost.get(row.key) ?? 0;
    const share = total > 0 ? `${Math.round((value / total) * 100)}%` : "0%";
    lines.push(
      `${padRight(label.slice(0, modelWidth), modelWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
    );
  }

  if (sorted.length === 0) lines.push(theme.fg("muted", "(no model data found)"));
  return lines;
}

function renderCwdTable(theme: Theme, range: RangeAgg, metric: GraphMetric, maxRows = 8): string[] {
  const { values: perCwd, total } = metricValuesForKind(metric.kind, {
    sessions: range.cwdSessions,
    messages: range.cwdMessages,
    tokens: range.cwdTokens,
    totalSessions: range.sessions,
    totalMessages: range.totalMessages,
    totalTokens: range.totalTokens,
  });

  const sorted = sortMapByValueDesc(perCwd);
  const rows = sorted.slice(0, maxRows);
  const labels = rows.map((row) => abbreviatePath(row.key, 40));
  const valueWidth = metric.kind === "tokens" ? 10 : 8;
  const cwdWidth = Math.min(
    42,
    Math.max("directory".length, ...labels.map((label) => label.length)),
  );

  const lines: string[] = [];
  lines.push(
    `${padRight("directory", cwdWidth)}  ${padLeft(metric.kind, valueWidth)}  ${padLeft("cost", 10)}  ${padLeft("share", 6)}`,
  );
  lines.push(
    `${"-".repeat(cwdWidth)}  ${"-".repeat(valueWidth)}  ${"-".repeat(10)}  ${"-".repeat(6)}`,
  );

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const label = labels[index] ?? row.key;
    const value = perCwd.get(row.key) ?? 0;
    const cost = range.cwdCost.get(row.key) ?? 0;
    const share = total > 0 ? `${Math.round((value / total) * 100)}%` : "0%";
    lines.push(
      `${padRight(label.slice(0, cwdWidth), cwdWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
    );
  }

  if (sorted.length === 0) lines.push(theme.fg("muted", "(no directory data found)"));
  return lines;
}

function renderDowTable(range: RangeAgg, metric: GraphMetric): string[] {
  const { values: perDow, total } = metricValuesForKind(metric.kind, {
    sessions: range.dowSessions,
    messages: range.dowMessages,
    tokens: range.dowTokens,
    totalSessions: range.sessions,
    totalMessages: range.totalMessages,
    totalTokens: range.totalTokens,
  });
  const valueWidth = metric.kind === "tokens" ? 10 : 8;
  const dowWidth = 5;

  const lines: string[] = [];
  lines.push(
    `${padRight("day", dowWidth)}  ${padLeft(metric.kind, valueWidth)}  ${padLeft("cost", 10)}  ${padLeft("share", 6)}`,
  );
  lines.push(
    `${"-".repeat(dowWidth)}  ${"-".repeat(valueWidth)}  ${"-".repeat(10)}  ${"-".repeat(6)}`,
  );

  for (const dow of DOW_NAMES) {
    const value = perDow.get(dow) ?? 0;
    const cost = range.dowCost.get(dow) ?? 0;
    const share = total > 0 ? `${Math.round((value / total) * 100)}%` : "0%";
    lines.push(
      `${padRight(dow, dowWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
    );
  }

  return lines;
}

function renderTodTable(range: RangeAgg, metric: GraphMetric): string[] {
  const { values: perTod, total } = metricValuesForKind(metric.kind, {
    sessions: range.todSessions,
    messages: range.todMessages,
    tokens: range.todTokens,
    totalSessions: range.sessions,
    totalMessages: range.totalMessages,
    totalTokens: range.totalTokens,
  });

  const valueWidth = metric.kind === "tokens" ? 10 : 8;
  const todWidth = 22;

  const lines: string[] = [];
  lines.push(
    `${padRight("time of day", todWidth)}  ${padLeft(metric.kind, valueWidth)}  ${padLeft("cost", 10)}  ${padLeft("share", 6)}`,
  );
  lines.push(
    `${"-".repeat(todWidth)}  ${"-".repeat(valueWidth)}  ${"-".repeat(10)}  ${"-".repeat(6)}`,
  );

  for (const bucket of TOD_BUCKETS) {
    const value = perTod.get(bucket.key) ?? 0;
    const cost = range.todCost.get(bucket.key) ?? 0;
    const share = total > 0 ? `${Math.round((value / total) * 100)}%` : "0%";
    lines.push(
      `${padRight(bucket.label, todWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
    );
  }

  return lines;
}

function rangeSummary(range: RangeAgg, days: number, mode: MeasurementMode): string {
  const costPart = formatUsd(range.totalCost);

  if (mode === "tokens") {
    return `Last ${days} days: ${formatCount(range.sessions)} sessions started · ${formatCount(range.totalTokens)} tokens · ${costPart}`;
  }
  if (mode === "messages") {
    return `Last ${days} days: ${formatCount(range.sessions)} sessions started · ${formatCount(range.totalMessages)} messages · ${costPart}`;
  }
  return `Last ${days} days: ${formatCount(range.sessions)} sessions started · ${costPart}`;
}

function historySemanticsText(tab: BreakdownTab): string {
  if (tab.mode === "all") {
    return "history: sessions = files started; messages/usage = unique activity by date, including tools and summaries";
  }
  return "history: sessions = files started using this provider; messages = assistant entries; usage = unique attributed activity by date";
}

async function getLiveUsageAvailability(
  provider: UsageProviderDefinition,
  ctx: ExtensionContext,
): Promise<LiveUsageAvailability> {
  if (provider.getLiveUsageAvailability) {
    return provider.getLiveUsageAvailability(ctx);
  }

  return ctx.modelRegistry.getProviderAuthStatus(provider.id).configured
    ? { available: true }
    : { available: false, reason: "no auth configured" };
}

async function getLiveUsageAvailabilityMap(
  ctx: ExtensionContext,
): Promise<Map<SupportedProviderId, LiveUsageAvailability>> {
  const entries = await Promise.all(
    SUPPORTED_PROVIDERS.map(
      async (provider) => [provider.id, await getLiveUsageAvailability(provider, ctx)] as const,
    ),
  );
  return new Map(entries);
}

function getLiveAvailableProviders(
  availabilityByProvider: ReadonlyMap<SupportedProviderId, LiveUsageAvailability>,
): Set<SupportedProviderId> {
  const providers = new Set<SupportedProviderId>();
  for (const [providerId, availability] of availabilityByProvider.entries()) {
    if (availability.available) providers.add(providerId);
  }
  return providers;
}

function buildInitialLiveUsage(
  providers: readonly UsageProviderDefinition[],
  availabilityByProvider: ReadonlyMap<SupportedProviderId, LiveUsageAvailability>,
): Map<SupportedProviderId, LiveUsageState> {
  const liveUsage = new Map<SupportedProviderId, LiveUsageState>();
  for (const provider of providers) {
    const availability = availabilityByProvider.get(provider.id);
    if (!availability?.available) {
      liveUsage.set(provider.id, {
        status: "unavailable",
        reason: availability?.reason ?? "no auth configured",
      });
    }
  }
  return liveUsage;
}

async function fetchLiveUsageForProvider(
  provider: UsageProviderDefinition,
  availabilityByProvider: ReadonlyMap<SupportedProviderId, LiveUsageAvailability>,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<LiveUsageState> {
  const availability = availabilityByProvider.get(provider.id);
  if (!availability?.available) {
    return { status: "unavailable", reason: availability?.reason ?? "no auth configured" };
  }

  try {
    const snapshot = await provider.fetchLiveUsage(ctx, signal);
    return { status: "ok", snapshot };
  } catch (error) {
    if (isLiveUsageUnavailableError(error)) {
      return { status: "unavailable", reason: error.message };
    }
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function fetchLiveUsage(
  providers: readonly UsageProviderDefinition[],
  availabilityByProvider: ReadonlyMap<SupportedProviderId, LiveUsageAvailability>,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<Map<SupportedProviderId, LiveUsageState>> {
  throwIfAborted(signal);
  const entries = await Promise.all(
    providers.map(
      async (provider) =>
        [
          provider.id,
          await fetchLiveUsageForProvider(provider, availabilityByProvider, ctx, signal),
        ] as const,
    ),
  );
  return new Map(entries);
}

function buildTabs(
  historyProviderIds: Set<HistoryProviderId>,
  liveAvailableProviders: ReadonlySet<string>,
): BreakdownTab[] {
  const tabs: BreakdownTab[] = [
    { id: ALL_TAB_ID, label: "All providers", shortLabel: "all", mode: "all" },
  ];
  const added = new Set<string>();

  for (const provider of SUPPORTED_PROVIDERS) {
    if (!historyProviderIds.has(provider.id) && !liveAvailableProviders.has(provider.id)) continue;
    tabs.push({
      id: provider.id,
      label: provider.label,
      shortLabel: provider.shortLabel,
      mode: "provider",
      liveProvider: provider,
    });
    added.add(provider.id);
  }

  const historyOnly = [...historyProviderIds].filter((providerId) => !added.has(providerId));
  historyOnly.sort((left, right) => left.localeCompare(right));
  for (const providerId of historyOnly) {
    tabs.push({
      id: providerId,
      label: formatProviderLabel(providerId),
      shortLabel: formatProviderShortLabel(providerId),
      mode: "provider",
    });
  }

  return tabs;
}

async function computeBreakdown(
  availabilityByProvider: ReadonlyMap<SupportedProviderId, LiveUsageAvailability>,
  signal?: AbortSignal,
  onProgress?: (update: Partial<BreakdownProgressState>) => void,
): Promise<BreakdownData> {
  const now = new Date();
  const allRanges = new Map<number, RangeAgg>();
  for (const days of RANGE_DAYS) allRanges.set(days, buildRangeAgg(days, now));

  const providerRangesById = new Map<HistoryProviderId, Map<number, RangeAgg>>();

  const range90 = allRanges.get(90)!;
  const start90 = range90.days[0]?.date ?? addDaysLocal(localMidnight(now), -89);

  onProgress?.({
    phase: "scan",
    foundFiles: 0,
    parsedFiles: 0,
    totalFiles: 0,
    currentFile: undefined,
  });
  const { candidates, olderFiles } = await walkSessionFiles(
    SESSION_ROOT,
    start90,
    signal,
    (found) => onProgress?.({ phase: "scan", foundFiles: found }),
  );

  onProgress?.({
    phase: "parse",
    foundFiles: candidates.length,
    parsedFiles: 0,
    totalFiles: candidates.length,
    currentFile: candidates[0] ? path.basename(candidates[0]) : undefined,
  });

  const filesByPath = new Map<string, ParsedHistoricalFile>();

  let parsedFiles = 0;
  await forEachSessionFile(candidates, signal, async (filePath) => {
    let parsed = await parseHistoricalFile(filePath, start90, signal);
    filesByPath.set(parsed.filePath, parsed);
    // Follow only known session files, claiming each older header once across workers and forks.
    while (parsed.parentPath && olderFiles.delete(parsed.parentPath)) {
      parsed = await parseHistoricalFile(parsed.parentPath, "ancestry", signal);
      filesByPath.set(parsed.filePath, parsed);
    }

    parsedFiles += 1;
    onProgress?.({
      phase: "parse",
      parsedFiles,
      totalFiles: candidates.length,
      currentFile: path.basename(filePath),
    });
  });

  onProgress?.({ phase: "finalize", currentFile: undefined });

  const getProviderRanges = (provider: HistoryProviderId): Map<number, RangeAgg> => {
    let ranges = providerRangesById.get(provider);
    if (!ranges) {
      ranges = new Map(RANGE_DAYS.map((days) => [days, buildRangeAgg(days, now)]));
      providerRangesById.set(provider, ranges);
    }
    return ranges;
  };

  const lineageByPath = new Map<string, string>();
  const seenByLineage = new Map<string, Set<string>>();
  const addParsedFile = (file: ParsedHistoricalFile): string => {
    throwIfAborted(signal);
    const existing = lineageByPath.get(file.filePath);
    if (existing) return existing;
    // Mark before following parents so malformed ancestry cycles cannot recurse forever.
    lineageByPath.set(file.filePath, file.filePath);
    const parent = file.parentPath ? filesByPath.get(file.parentPath) : undefined;
    const lineage = parent ? addParsedFile(parent) : (file.parentPath ?? file.filePath);
    lineageByPath.set(file.filePath, lineage);

    if (file.startedAt && range90.dayByKey.has(toLocalDayKey(file.startedAt))) {
      for (const range of allRanges.values()) {
        addSessionToRange(range, file, file.models.keys());
      }
      const providerModels = new Map<HistoryProviderId, Set<ModelKey>>();
      for (const [model, provider] of file.models) {
        if (!provider) continue;
        let models = providerModels.get(provider);
        if (!models) {
          models = new Set();
          providerModels.set(provider, models);
        }
        models.add(model);
      }
      for (const [provider, models] of providerModels) {
        for (const range of getProviderRanges(provider).values()) {
          addSessionToRange(range, file, models);
        }
      }
    }

    let seen = seenByLineage.get(lineage);
    if (!seen) {
      seen = new Set();
      seenByLineage.set(lineage, seen);
    }
    for (const activity of file.activities) {
      throwIfAborted(signal);
      if (!range90.dayByKey.has(toLocalDayKey(activity.date))) continue;
      if (activity.identity) {
        if (seen.has(activity.identity)) continue;
        seen.add(activity.identity);
      }
      for (const range of allRanges.values()) addActivityToRange(range, activity, file.cwd);
      if (activity.provider) {
        for (const range of getProviderRanges(activity.provider).values()) {
          addActivityToRange(range, activity, file.cwd);
        }
      }
    }
    return lineage;
  };

  // Parents own inherited activity; if one is gone, prefer the oldest surviving copy.
  const files = [...filesByPath.values()].sort(
    (left, right) =>
      (left.startedAt?.getTime() ?? 0) - (right.startedAt?.getTime() ?? 0) ||
      left.filePath.localeCompare(right.filePath),
  );
  for (const file of files) addParsedFile(file);

  const liveAvailableProviders = getLiveAvailableProviders(availabilityByProvider);

  return {
    tabs: buildTabs(new Set(providerRangesById.keys()), liveAvailableProviders),
    liveUsage: buildInitialLiveUsage(SUPPORTED_PROVIDERS, availabilityByProvider),
    allRanges,
    providerRangesById,
  };
}

function renderUsageMeterBar(
  theme: Theme,
  providerId: SupportedProviderId,
  meter: LiveUsageMeter,
  width: number,
): string {
  const barWidth = Math.max(10, Math.min(32, width));
  const filled = Math.min(barWidth, Math.max(0, Math.round((barWidth * meter.usedPercent) / 100)));
  const empty = Math.max(0, barWidth - filled);
  const provider = getSupportedProvider(providerId);
  const color = provider ? providerColor(theme, provider.color) : theme.colors.muted;
  const bar =
    theme.style("█".repeat(filled), { fg: color }) +
    theme.style("█".repeat(empty), { fg: emptyChartColor(theme) });
  return truncateUsageLine(theme, bar, width);
}

function formatUsageHeader(
  plan: string | undefined,
  fetchedAt: Date | undefined,
): {
  title: string;
  fetched?: string;
} {
  return {
    title: `Usage${plan ? ` · ${plan}` : ""}`,
    fetched: fetchedAt ? `fetched ${formatFetchedAt(fetchedAt)}` : undefined,
  };
}

function renderUsageHeader(
  theme: Theme,
  plan: string | undefined,
  fetchedAt: Date | undefined,
): string {
  const header = formatUsageHeader(plan, fetchedAt);
  let text = theme.bold(header.title);
  if (header.fetched) text += `  ${theme.fg("muted", header.fetched)}`;
  return text;
}

type ResolvedLiveUsageState =
  | { kind: "ok"; snapshot: LiveUsageSnapshot }
  | { kind: "loading"; message: string }
  | { kind: "message"; message: string; tone: "muted" | "error" };

function resolveLiveUsageState(
  tab: BreakdownTab,
  liveState: LiveUsageState | undefined,
): ResolvedLiveUsageState {
  if (!tab.liveProvider) {
    return { kind: "message", message: "History only · no live quota integration", tone: "muted" };
  }
  if (!liveState) {
    return {
      kind: "message",
      message: "Select this tab to load live quota data on demand.",
      tone: "muted",
    };
  }
  if (liveState.status === "loading") {
    return { kind: "loading", message: "loading..." };
  }
  if (liveState.status === "unavailable") {
    return { kind: "message", message: `History only · ${liveState.reason}`, tone: "muted" };
  }
  if (liveState.status === "error") {
    return { kind: "message", message: `Usage unavailable · ${liveState.error}`, tone: "error" };
  }
  return { kind: "ok", snapshot: liveState.snapshot };
}

function formatLiveUsageItemLine(item: LiveUsageItem, theme?: Theme): string {
  if (item.kind === "meter") {
    const label = item.windowLabel ? `${item.label} (${item.windowLabel})` : item.label;
    let text = `${label}: ${formatUsedPercent(item.usedPercent)}`;
    if (item.detail) text += ` · ${item.detail}`;
    if (item.resetDescription) {
      const reset = theme ? theme.fg("muted", item.resetDescription) : item.resetDescription;
      text += ` · ${reset}`;
    }
    return text;
  }

  const value = theme ? theme.bold(item.value) : item.value;
  return `${item.label}: ${value}${item.detail ? ` · ${item.detail}` : ""}`;
}

function renderLiveUsageLines(
  theme: Theme,
  tab: BreakdownTab,
  liveState: LiveUsageState | undefined,
  width: number,
): string[] {
  if (tab.mode === "all") return [];

  const resolved = resolveLiveUsageState(tab, liveState);
  if (resolved.kind === "loading") {
    return [`${theme.bold("Usage")} ${theme.fg("muted", resolved.message)}`];
  }

  const lines: string[] = [
    renderUsageHeader(
      theme,
      resolved.kind === "ok" ? resolved.snapshot.plan : undefined,
      resolved.kind === "ok" ? resolved.snapshot.fetchedAt : undefined,
    ),
  ];
  if (resolved.kind === "message") {
    lines.push(theme.fg(resolved.tone, resolved.message));
    return lines;
  }

  for (const item of resolved.snapshot.items) {
    lines.push("");
    lines.push(formatLiveUsageItemLine(item, theme));
    if (item.kind === "meter" && tab.liveProvider) {
      lines.push(renderUsageMeterBar(theme, tab.liveProvider.id, item, width));
    }
  }

  return lines;
}

function renderNonInteractiveSummary(data: BreakdownData): string {
  const lines: string[] = ["Usage"];
  const allRange = data.allRanges.get(30)!;
  lines.push(`All providers · ${rangeSummary(allRange, 30, "tokens")}`);
  lines.push(
    `  ${historySemanticsText({ id: ALL_TAB_ID, label: "All providers", shortLabel: "all", mode: "all" })}`,
  );

  for (const tab of data.tabs) {
    if (tab.mode !== "provider") continue;
    lines.push("");
    lines.push(tab.label);

    const liveState = tab.liveProvider ? data.liveUsage.get(tab.liveProvider.id) : undefined;
    const resolved = resolveLiveUsageState(tab, liveState);
    if (resolved.kind === "ok") {
      const header = formatUsageHeader(resolved.snapshot.plan, resolved.snapshot.fetchedAt);
      lines.push(`  ${header.title}${header.fetched ? `  ${header.fetched}` : ""}`);
      for (const item of resolved.snapshot.items) {
        lines.push(`  ${formatLiveUsageItemLine(item)}`);
      }
    } else if (resolved.kind === "loading") {
      lines.push(`  Usage ${resolved.message}`);
    } else {
      lines.push(`  ${resolved.message}`);
    }

    const range = data.providerRangesById.get(tab.id)?.get(30);
    if (range) lines.push(`  ${rangeSummary(range, 30, "tokens")}`);
    lines.push(`  ${historySemanticsText(tab)}`);
  }

  return lines.join("\n");
}

class UsageBreakdownComponent implements Component {
  private readonly data: BreakdownData;
  private readonly tui: TUI;
  private readonly onDone: () => void;
  private readonly loadLiveUsage: (
    provider: UsageProviderDefinition,
    signal?: AbortSignal,
  ) => Promise<LiveUsageState>;
  private readonly liveUsageRequests = new Map<SupportedProviderId, Promise<void>>();
  private readonly liveUsageControllers = new Map<SupportedProviderId, AbortController>();
  private closing = false;
  private tabIndex = 0;
  private rangeIndex = 1;
  private measurement: MeasurementMode = "tokens";
  private view: BreakdownView = "model";
  private viewportWidth?: number;
  private cachedWidth?: number;
  private cachedLines?: string[];
  private scrollOffset = 0;
  private viewportHeight = 0;
  private maxScroll = 0;

  constructor(
    data: BreakdownData,
    tui: TUI,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    onDone: () => void,
    loadLiveUsage: (
      provider: UsageProviderDefinition,
      signal?: AbortSignal,
    ) => Promise<LiveUsageState>,
  ) {
    this.data = data;
    this.tui = tui;
    this.onDone = onDone;
    this.loadLiveUsage = loadLiveUsage;
    this.ensureLiveUsageLoaded();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  handleInput(data: string): void {
    if (this.closing) return;
    if (
      matchesKey(data, Key.escape) ||
      matchesKey(data, Key.ctrl("c")) ||
      data.toLowerCase() === "q"
    ) {
      void this.close();
      return;
    }

    const width = Math.min(
      this.viewportWidth ?? this.tui.terminal.columns - 2,
      this.tui.terminal.columns - 2,
    );
    if (width < 24 || this.tui.terminal.rows < 7) return;

    const scrollActions = [
      ["tui.altScreen.pageUp", -this.viewportHeight],
      ["tui.altScreen.pageDown", this.viewportHeight],
      ["tui.altScreen.halfPageUp", -Math.max(1, Math.floor(this.viewportHeight / 2))],
      ["tui.altScreen.halfPageDown", Math.max(1, Math.floor(this.viewportHeight / 2))],
      ["tui.altScreen.lineUp", -1],
      ["tui.altScreen.lineDown", 1],
      ["tui.altScreen.top", -Infinity],
      ["tui.altScreen.bottom", Infinity],
    ] as const;
    for (const [action, delta] of scrollActions) {
      if (!this.keybindings.matches(data, action)) continue;
      this.scrollOffset = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + delta));
      this.tui.requestRender();
      return;
    }

    if (
      matchesKey(data, Key.tab) ||
      matchesKey(data, Key.shift("tab")) ||
      data.toLowerCase() === "t"
    ) {
      const order: MeasurementMode[] = ["sessions", "messages", "tokens"];
      const index = Math.max(0, order.indexOf(this.measurement));
      const direction = matchesKey(data, Key.shift("tab")) ? -1 : 1;
      this.measurement = order[(index + order.length + direction) % order.length] ?? "tokens";
      this.scrollOffset = 0;
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (
      matchesKey(data, Key.left) ||
      matchesKey(data, Key.right) ||
      data.toLowerCase() === "h" ||
      data.toLowerCase() === "l"
    ) {
      const direction = matchesKey(data, Key.left) || data.toLowerCase() === "h" ? -1 : 1;
      this.rangeIndex = (this.rangeIndex + RANGE_DAYS.length + direction) % RANGE_DAYS.length;
      this.scrollOffset = 0;
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (data === "[" || data === "]" || data.toLowerCase() === "p" || data.toLowerCase() === "n") {
      const direction = data === "[" || data.toLowerCase() === "p" ? -1 : 1;
      this.tabIndex = (this.tabIndex + this.data.tabs.length + direction) % this.data.tabs.length;
      this.scrollOffset = 0;
      this.ensureLiveUsageLoaded();
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    if (
      matchesKey(data, Key.up) ||
      matchesKey(data, Key.down) ||
      data.toLowerCase() === "j" ||
      data.toLowerCase() === "k"
    ) {
      const views: BreakdownView[] = ["model", "cwd", "dow", "tod"];
      const index = views.indexOf(this.view);
      const direction = matchesKey(data, Key.up) || data.toLowerCase() === "k" ? -1 : 1;
      this.view = views[(index + views.length + direction) % views.length] ?? "model";
      this.scrollOffset = 0;
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    const rangeByKey: Record<string, number> = { "1": 0, "2": 1, "3": 2 };
    if (Object.hasOwn(rangeByKey, data)) {
      this.rangeIndex = rangeByKey[data]!;
      this.scrollOffset = 0;
      this.invalidate();
      this.tui.requestRender();
    }
  }

  render(width: number): string[] {
    const height = this.tui.terminal.rows;
    const innerWidth = Math.max(0, width - 2);
    this.viewportWidth = innerWidth;
    const viewport = this.renderViewport(innerWidth, Math.max(0, height - 2));
    return ["", ...viewport, ""].slice(0, height).map((line) => {
      const inset = width > 0 ? ` ${line}` : "";
      const padding = " ".repeat(Math.max(0, width - visibleWidth(inset)));
      return (
        this.theme.style(inset, { fg: "text", bg: "toolPendingBg" }) +
        this.theme.bg("toolPendingBg", padding)
      );
    });
  }

  private renderViewport(width: number, height: number): string[] {
    // Four chrome rows plus at least one document row.
    if (height < 5 || width < 24) {
      this.viewportHeight = 0;
      return ["q close · resize", "Usage needs 26×7"]
        .slice(0, height)
        .map((line) => truncateUsageLine(this.theme, line, width));
    }
    const document = this.renderDocument(width);
    const body = document.slice(2);
    this.viewportHeight = height - 4;
    this.maxScroll = Math.max(0, body.length - this.viewportHeight);
    this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
    const visible = body.slice(this.scrollOffset, this.scrollOffset + this.viewportHeight);
    const keys = (action: "pageUp" | "pageDown") =>
      this.keybindings.getKeys(`tui.altScreen.${action}`).join("/") || "unbound";
    return [
      ...document.slice(0, 2),
      ...visible,
      truncateUsageLine(
        this.theme,
        this.theme.fg("muted", `${keys("pageUp")}/${keys("pageDown")} scroll`),
        width,
      ),
      truncateUsageLine(
        this.theme,
        this.theme.fg(
          "muted",
          `q close · ${this.scrollOffset + 1}–${this.scrollOffset + visible.length}/${body.length}`,
        ),
        width,
      ),
    ];
  }

  private async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    for (const controller of this.liveUsageControllers.values()) {
      controller.abort();
    }
    await Promise.allSettled(this.liveUsageRequests.values());
    this.onDone();
  }

  private ensureLiveUsageLoaded(): void {
    const tab = this.data.tabs[this.tabIndex];
    const provider = tab?.liveProvider;
    if (!provider) return;

    const current = this.data.liveUsage.get(provider.id);
    if (current && current.status !== "loading") return;
    if (this.liveUsageRequests.has(provider.id)) return;

    const controller = new AbortController();
    this.liveUsageControllers.set(provider.id, controller);
    this.data.liveUsage.set(provider.id, { status: "loading" });
    this.invalidate();
    this.tui.requestRender();

    const request = this.loadLiveUsage(provider, controller.signal)
      .then((state) => {
        if (controller.signal.aborted) return;
        this.data.liveUsage.set(provider.id, state);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        this.data.liveUsage.set(provider.id, {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.liveUsageRequests.delete(provider.id);
        this.liveUsageControllers.delete(provider.id);
        if (!controller.signal.aborted) {
          this.invalidate();
          this.tui.requestRender();
        }
      });

    this.liveUsageRequests.set(provider.id, request);
  }

  private renderDocument(width: number): string[] {
    if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

    const tab = this.data.tabs[this.tabIndex]!;
    const selectedDays = RANGE_DAYS[this.rangeIndex]!;
    const range =
      tab.mode === "all"
        ? this.data.allRanges.get(selectedDays)!
        : (this.data.providerRangesById.get(tab.id)?.get(selectedDays) ??
          getEmptyRange(selectedDays));
    const theme = this.theme;
    const colors = theme.colors;
    const paletteColors = [
      colors.accent,
      colors.mdLink,
      colors.success,
      colors.warning,
      colors.error,
    ];
    const otherColor = colors.muted;
    const paletteRange =
      tab.mode === "all"
        ? this.data.allRanges.get(30)!
        : (this.data.providerRangesById.get(tab.id)?.get(30) ?? getEmptyRange(30));
    const palette: ProviderPalette = {
      modelPalette: chooseModelPalette(
        paletteRange,
        tab.liveProvider ? buildProviderModelPalette(theme, tab.liveProvider.color) : paletteColors,
        otherColor,
        tab.mode === "all" ? 4 : 3,
      ),
      cwdPalette: chooseCwdPalette(paletteRange, paletteColors, otherColor),
    };
    const dowColors = buildDowPalette(theme);
    const todColors = buildTodPalette(theme);
    const liveState = tab.liveProvider ? this.data.liveUsage.get(tab.liveProvider.id) : undefined;
    const metric = graphMetricForRange(range, this.measurement);

    const providerBadge = theme.bold(`[${tab.shortLabel}]`);
    const rangeTab = (days: number, index: number): string =>
      index === this.rangeIndex
        ? theme.style(`[${days}d]`, { fg: "text", bold: true })
        : theme.fg("muted", ` ${days}d `);
    const metricTab = (mode: MeasurementMode, label: string): string =>
      mode === this.measurement
        ? theme.style(`[${label}]`, { fg: "text", bold: true })
        : theme.fg("muted", ` ${label} `);
    const viewTab = (candidate: BreakdownView, label: string): string =>
      candidate === this.view
        ? theme.style(`[${label}]`, { fg: "text", bold: true })
        : theme.fg("muted", ` ${label} `);

    const header =
      `${theme.bold("Usage")}  ${providerBadge}${theme.fg("muted", ` ${this.tabIndex + 1}/${this.data.tabs.length}`)}  ` +
      `${rangeTab(7, 0)}${rangeTab(30, 1)}${rangeTab(90, 2)}  ` +
      `${metricTab("sessions", "sess")}${metricTab("messages", "msg")}${metricTab("tokens", "tok")}  ` +
      `${viewTab("model", "model")}${viewTab("cwd", "cwd")}${viewTab("dow", "dow")}${viewTab("tod", "tod")}`;

    const lines: string[] = [];
    const compactHeader = `${theme.bold("Usage")}  ${providerBadge} [${selectedDays}d] [${this.measurement === "sessions" ? "sess" : this.measurement === "messages" ? "msg" : "tok"}] [${this.view}]`;
    lines.push(
      truncateUsageLine(theme, visibleWidth(header) <= width ? header : compactHeader, width),
    );
    const navigation = theme.fg(
      "muted",
      "[/] provider · ←/→ range · ↑/↓ view · tab metric · q to close",
    );
    lines.push(truncateUsageLine(theme, navigation, width));
    if (visibleWidth(compactHeader) > width) lines.push(compactHeader);
    if (visibleWidth(navigation) > width) lines.push(navigation);
    lines.push(`${theme.bold(tab.label)}  ${theme.fg("muted", historySemanticsText(tab))}`);
    lines.push("");

    const liveLines = renderLiveUsageLines(theme, tab, liveState, width);
    if (liveLines.length > 0) {
      lines.push(...liveLines);
      lines.push("");
    }

    const graphDescriptor =
      this.view === "dow" ? `share of ${metric.kind} by weekday` : `${metric.kind}/day`;
    lines.push(
      `${rangeSummary(range, selectedDays, metric.kind)}${theme.fg("muted", `   (graph: ${graphDescriptor})`)}`,
    );
    lines.push("");

    let activeColorMap: Map<string, Color>;
    let activeOtherColor = otherColor;
    const legendItems: string[] = [];
    const stripProvider = tab.mode === "provider";

    if (this.view === "model") {
      activeColorMap = palette.modelPalette.modelColors;
      activeOtherColor = palette.modelPalette.otherColor;
      for (const model of palette.modelPalette.orderedModels) {
        const color = activeColorMap.get(model);
        if (color)
          legendItems.push(
            `${theme.style("█", { fg: color })} ${theme.fg("text", formatModelLabel(model, stripProvider))}`,
          );
      }
      legendItems.push(
        `${theme.style("█", { fg: activeOtherColor })} ${theme.fg("text", "other")}`,
      );
    } else if (this.view === "cwd") {
      activeColorMap = palette.cwdPalette.cwdColors;
      activeOtherColor = palette.cwdPalette.otherColor;
      for (const cwd of palette.cwdPalette.orderedCwds) {
        const color = activeColorMap.get(cwd);
        if (color)
          legendItems.push(
            `${theme.style("█", { fg: color })} ${theme.fg("text", abbreviatePath(cwd, 30))}`,
          );
      }
      legendItems.push(
        `${theme.style("█", { fg: activeOtherColor })} ${theme.fg("text", "other")}`,
      );
    } else if (this.view === "dow") {
      activeColorMap = dowColors;
      for (const dow of DOW_NAMES) {
        const color = activeColorMap.get(dow);
        if (color) legendItems.push(`${theme.style("█", { fg: color })} ${theme.fg("text", dow)}`);
      }
    } else {
      activeColorMap = todColors;
      for (const { key: tod } of TOD_BUCKETS) {
        const color = activeColorMap.get(tod);
        if (color)
          legendItems.push(
            `${theme.style("█", { fg: color })} ${theme.fg("text", todBucketLabel(tod))}`,
          );
      }
    }

    let graphLines: string[];
    if (this.view === "dow") {
      graphLines = renderDowDistributionLines(theme, range, this.measurement, dowColors, width);
    } else {
      const maxScale = selectedDays === 7 ? 4 : selectedDays === 30 ? 3 : 2;
      const weeks = weeksForRange(range);
      const leftMargin = 4;
      const gap = 1;
      const graphArea = Math.max(1, width - leftMargin);
      const idealCellWidth = Math.floor((graphArea + gap) / Math.max(1, weeks)) - gap;
      const cellWidth = Math.min(maxScale, Math.max(1, idealCellWidth));
      graphLines = renderGraphLines(
        theme,
        range,
        activeColorMap,
        activeOtherColor,
        this.measurement,
        { cellWidth, gap },
        this.view,
        weeks,
      );
    }

    const tableLines =
      this.view === "model"
        ? renderModelTable(theme, range, metric, 8, { stripProvider })
        : this.view === "cwd"
          ? renderCwdTable(theme, range, metric, 8)
          : this.view === "dow"
            ? renderDowTable(range, metric)
            : renderTodTable(range, metric);

    if (this.view === "dow") {
      for (const line of graphLines) lines.push(truncateUsageLine(theme, line, width));
    } else {
      const graphWidth = Math.max(0, ...graphLines.map((line) => visibleWidth(line)));
      const separator = 2;
      const legendWidth = width - graphWidth - separator;
      const showSideLegend = legendWidth >= 22;

      if (showSideLegend) {
        const legendTitle =
          this.view === "model"
            ? "Top models (30d palette):"
            : this.view === "cwd"
              ? "Top directories (30d palette):"
              : "Time of day:";
        const legendBlock = [theme.fg("muted", legendTitle), ...legendItems];
        const maxLegendRows = graphLines.length;
        let legendLines = legendBlock.slice(0, maxLegendRows);
        if (legendBlock.length > maxLegendRows) {
          const remaining = legendBlock.length - (maxLegendRows - 1);
          legendLines = [
            ...legendBlock.slice(0, maxLegendRows - 1),
            theme.fg("muted", `+${remaining} more`),
          ];
        }
        while (legendLines.length < graphLines.length) legendLines.push("");

        const padRightAnsi = (value: string, targetWidth: number): string => {
          const currentWidth = visibleWidth(value);
          return currentWidth >= targetWidth
            ? value
            : value + " ".repeat(targetWidth - currentWidth);
        };

        for (let index = 0; index < graphLines.length; index += 1) {
          const left = padRightAnsi(graphLines[index] ?? "", graphWidth);
          const right = truncateUsageLine(
            theme,
            legendLines[index] ?? "",
            Math.max(0, legendWidth),
          );
          lines.push(truncateUsageLine(theme, left + " ".repeat(separator) + right, width));
        }
      } else {
        for (const line of graphLines) lines.push(truncateUsageLine(theme, line, width));
        lines.push("");
        const legendTitle =
          this.view === "model"
            ? "Top models (30d palette):"
            : this.view === "cwd"
              ? "Top directories (30d palette):"
              : "Time of day:";
        lines.push(theme.fg("muted", legendTitle));
        lines.push(...legendItems);
      }
    }

    lines.push("");
    lines.push(...tableLines);

    this.cachedWidth = width;
    this.cachedLines = [
      ...lines.slice(0, 2),
      ...lines.slice(2).flatMap((line) => wrapTextWithAnsi(line, width)),
    ];
    return this.cachedLines;
  }
}

export default function usageBreakdownExtension(pi: ExtensionAPI) {
  pi.registerCommand("usage", {
    description:
      "Interactive Pi usage breakdown with an all-providers historical view plus live quota details for supported providers",
    handler: async (_args, ctx: ExtensionContext) => {
      const liveUsageAvailability = await getLiveUsageAvailabilityMap(ctx);

      if (ctx.mode !== "tui") {
        const [data, liveUsage] = await Promise.all([
          computeBreakdown(liveUsageAvailability, undefined),
          fetchLiveUsage(SUPPORTED_PROVIDERS, liveUsageAvailability, ctx, undefined),
        ]);
        data.liveUsage = liveUsage;
        pi.sendMessage(
          {
            customType: "usage",
            content: renderNonInteractiveSummary(data),
            display: true,
          },
          { triggerTurn: false },
        );
        return;
      }

      let aborted = false;
      const data = await ctx.ui.custom<BreakdownData | null>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, "Analyzing usage…");
        const startedAt = Date.now();
        const progress: BreakdownProgressState = {
          phase: "scan",
          foundFiles: 0,
          parsedFiles: 0,
          totalFiles: 0,
        };

        const renderMessage = (): string => {
          const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
          if (progress.phase === "scan") {
            return `Analyzing usage… scanning (${formatCount(progress.foundFiles)} files) · ${elapsed}s`;
          }
          if (progress.phase === "parse") {
            return `Analyzing usage… parsing (${formatCount(progress.parsedFiles)}/${formatCount(progress.totalFiles)}) · ${elapsed}s`;
          }
          return `Analyzing usage… finalizing · ${elapsed}s`;
        };

        let intervalId: NodeJS.Timeout | null = null;
        const stopTicker = () => {
          if (!intervalId) return;
          clearInterval(intervalId);
          intervalId = null;
        };

        setBorderedLoaderMessage(loader, renderMessage());
        intervalId = setInterval(() => {
          setBorderedLoaderMessage(loader, renderMessage());
        }, 500);

        loader.onAbort = () => {
          aborted = true;
          stopTicker();
          done(null);
        };

        computeBreakdown(liveUsageAvailability, loader.signal, (update) =>
          Object.assign(progress, update),
        )
          .then((result) => {
            stopTicker();
            if (!aborted) done(result);
          })
          .catch((error) => {
            stopTicker();
            if (!aborted) {
              console.error("usage: failed to analyze usage", error);
              done(null);
            }
          });

        return loader;
      });

      if (!data) {
        ctx.ui.notify(
          aborted ? "Cancelled" : "Failed to analyze usage",
          aborted ? "info" : "error",
        );
        return;
      }

      const allRange = data.allRanges.get(90)!;
      const hasHistory =
        allRange.sessions > 0 ||
        allRange.totalMessages > 0 ||
        allRange.totalTokens > 0 ||
        allRange.totalCost > 0;
      const hasLiveQuotaSources = [...liveUsageAvailability.values()].some(
        (availability) => availability.available,
      );
      if (!hasHistory && !hasLiveQuotaSources) {
        ctx.ui.notify("No live or historical usage data found.", "warning");
        return;
      }

      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) =>
          new UsageBreakdownComponent(data, tui, theme, keybindings, done, (provider, signal) =>
            fetchLiveUsageForProvider(provider, liveUsageAvailability, ctx, signal),
          ),
        {
          overlay: true,
          overlayOptions: { anchor: "bottom-center", width: "100%", maxHeight: "100%" },
        },
      );
    },
  });
}
