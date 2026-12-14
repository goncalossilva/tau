import { readFileSync } from "node:fs";
import path from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  compact,
  getAgentDir,
  getLatestCompactionEntry,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

const TRANSPORTS = ["auto", "sse", "websocket", "websocket-cached"] as const;

export default function compaction(pi: ExtensionAPI) {
  // Loop keeps its own fallback handler when this extension isn't loaded.
  pi.on("session_start", (_event, ctx) => {
    const session = ctx.sessionManager;
    pi.events.on("tau:compaction", (data) => {
      const request = data as { session: typeof session; handled: boolean };
      if (request?.session === session) request.handled = true;
    });
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (event.signal.aborted) return { cancel: true };
    restoreFileTracking(event);
    const request = { session: ctx.sessionManager, instructions: "", handled: false };
    pi.events.emit("tau:compaction", request);

    const settings = loadSettings(ctx);
    if (!settings && !request.instructions) return;
    const model = settings?.model ?? ctx.model;
    if (!model) return;
    try {
      const compaction = await compact(
        event.preparation,
        model,
        undefined,
        undefined,
        [event.customInstructions, request.instructions].filter(Boolean).join("\n\n"),
        event.signal,
        settings?.thinking ?? ctx.thinkingLevel,
        (model, context, options) =>
          ctx.modelRegistry.streamSimple(
            model,
            context,
            settings?.transport ? { ...options, transport: settings.transport } : options,
          ),
      );
      if (!compaction.summary.trim()) throw new Error("Empty summary");
      return { compaction };
    } catch (error) {
      if (event.signal.aborted) return { cancel: true };
      warn(ctx, `Compaction with ${model.provider}/${model.id} failed`, error);
    }
  });
}

function loadSettings(ctx: ExtensionContext) {
  const file = path.join(getAgentDir(), "compaction.json");
  try {
    return resolveSettings(JSON.parse(readFileSync(file, "utf8")), ctx);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(ctx, `Invalid ${file}`, error);
  }
}

function resolveSettings(value: unknown, ctx: ExtensionContext) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  const { model: id, thinking, transport: requested, ...extra } = value as Record<string, unknown>;
  const [unknownKey] = Object.keys(extra);
  if (unknownKey !== undefined) throw new Error(`Unknown field ${JSON.stringify(unknownKey)}`);
  if (id === undefined && thinking === undefined && requested === undefined) return;

  const transport = TRANSPORTS.find((candidate) => candidate === requested);
  if (requested !== undefined && !transport)
    throw new Error(`Expected transport to be one of ${TRANSPORTS.join(", ")}`);

  let model = ctx.model;
  if (id !== undefined) {
    const spec = typeof id === "string" && /^([^\s/]+)\/([^\s]+)$/.exec(id.trim());
    if (!spec) throw new Error("model must be an exact provider/model ID");
    model = ctx.modelRegistry.find(spec[1], spec[2]);
    if (!model) throw new Error(`Unknown model ${spec[0]}`);
  }
  if (!model) return;
  let level = ctx.thinkingLevel && clampThinkingLevel(model, ctx.thinkingLevel);
  if (thinking !== undefined) {
    const levels = getSupportedThinkingLevels(model);
    level = levels.find((candidate) => candidate === thinking);
    if (!level) throw new Error(`Expected thinking to be one of ${levels.join(", ")}`);
  }
  return { model, thinking: level, transport };
}

// Pi skips file lists from hook results, even those produced by its own compact().
function restoreFileTracking({ branchEntries, preparation }: SessionBeforeCompactEvent) {
  const previous = getLatestCompactionEntry(branchEntries);
  if (!previous?.fromHook || previous.summary !== preparation.previousSummary) return;
  const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
  if (!Array.isArray(details?.readFiles) || !Array.isArray(details.modifiedFiles)) return;
  for (const file of details.readFiles)
    if (typeof file === "string") preparation.fileOps.read.add(file);
  for (const file of details.modifiedFiles)
    if (typeof file === "string") preparation.fileOps.edited.add(file);
}

function warn(ctx: ExtensionContext, label: string, error: unknown) {
  const message = `${label}: ${error instanceof Error ? error.message : String(error)}. Using default compaction.`;
  if (ctx.hasUI) ctx.ui.notify(message, "warning");
  else console.warn(message);
}
