import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  getAgentDir,
  type AppKeybinding,
  CustomEditor,
  type AgentToolResult,
  type EditToolDetails,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Loader,
  stripTerminalSequences,
  Text,
  truncateToWidth,
  visibleWidth,
  type AutocompleteProvider,
  type Component,
  type EditorComponent,
  type Focusable,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type TUI,
} from "@earendil-works/pi-tui";

// --- Constants ---

const CONFIG_FILE = "tool-display-mode.json";
const MODES = ["collapsed", "expanded", "minimal"] as const;
const INITIAL_MODE = MODES[0];
const ACTIVITY_WIDGET = "tool-display-activity";

// These are current Pi built-in tool output messages, used only because grep/find/ls
// do not expose structured zero-result details yet.
const GREP_NO_MATCHES_OUTPUT = "No matches found"; // core/tools/grep.ts
const FIND_NO_MATCHES_OUTPUT = "No files found matching pattern"; // core/tools/find.ts
const LS_EMPTY_DIRECTORY_OUTPUT = "(empty directory)"; // core/tools/ls.ts

// PowerShell is intentionally omitted because Tau does not officially support Windows.
const TOOL_NAMES = ["read", "bash", "write", "edit", "grep", "find", "ls", "websearch"] as const;

// --- Types ---

type Mode = (typeof MODES)[number];
type ToolName = (typeof TOOL_NAMES)[number];
type AnyToolRenderContext = Parameters<NonNullable<ToolRenderers["renderResult"]>>[3];
type JsonObject = Record<string, unknown>;
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type WorkingIndicator = NonNullable<Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]>;
type ActivitySource = "subagent" | "review";
type ActivityAction = { label: string; onClick: () => void };
type Activity = { text: string; action?: ActivityAction };
type ActivityState = { text: string; idle: boolean; parts: Activity[] };

type ToolDisplayModeConfig = {
  mode: Mode;
};

type CustomEditorLike = EditorComponent &
  Partial<Focusable> &
  Partial<Pick<CustomEditor, "embedWorkingStatus" | "setWorkingStatusIndicator">> & {
    actionHandlers?: Map<AppKeybinding, () => void>;
    onEscape?: () => void;
    onCtrlD?: () => void;
    onPasteImage?: () => void;
    onExtensionShortcut?: (data: string) => boolean;
    isShowingAutocomplete?: () => boolean;
  };

// --- Config ---

function emptyConfig(): ToolDisplayModeConfig {
  return { mode: INITIAL_MODE };
}

function getConfigPath(): string {
  return path.join(getAgentDir(), CONFIG_FILE);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMode(value: string): value is Mode {
  return (MODES as readonly string[]).includes(value);
}

function parseMode(value: unknown): Mode | undefined {
  if (typeof value !== "string") return undefined;

  const normalized = value.trim().toLowerCase();
  return isMode(normalized) ? normalized : undefined;
}

function parseConfig(value: unknown): ToolDisplayModeConfig {
  if (!isObject(value)) return emptyConfig();

  return {
    mode: parseMode(value.mode) ?? INITIAL_MODE,
  };
}

async function loadConfig(): Promise<ToolDisplayModeConfig> {
  try {
    const raw = await readFile(getConfigPath(), "utf8");
    return parseConfig(JSON.parse(raw) as unknown);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tool-display-mode] Failed to load config: ${message}`);
    }

    return emptyConfig();
  }
}

async function saveConfig(config: ToolDisplayModeConfig): Promise<void> {
  const configPath = getConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

// --- Tool rendering ---

function createToolDisplayRenderers(
  name: ToolName,
  base: ToolRenderers,
  getMode: () => Mode | undefined,
): ToolRenderers {
  const renderCall = base.renderCall;
  return {
    ...base,

    renderCall:
      (name === "bash" || name === "write" || name === "edit") && renderCall
        ? (args, theme, context) => {
            const previous = context.lastComponent;
            const component =
              previous instanceof MinimalCallComponent
                ? previous
                : new MinimalCallComponent(previous, getMode, theme, name);
            component.nativeComponent = renderCall(args, theme, {
              ...context,
              lastComponent: component.nativeComponent,
            });
            component.expanded = context.expanded;
            component.theme = theme;
            return component;
          }
        : renderCall,

    renderResult(result, options, theme, context) {
      const mode = getMode();
      const renderer = base.renderResult;
      const previous = context.lastComponent;

      // Explicit expansion (including HTML export) always reveals the delegated output.
      if (mode === "minimal" && !options.expanded) {
        const component =
          previous instanceof MinimalResultComponent
            ? previous
            : new MinimalResultComponent(previous);
        component.nativeComponent = renderer?.(result, options, theme, {
          ...context,
          lastComponent: component.nativeComponent,
        });
        component.summary.setPaddingX(base.renderShell === "self" ? context.outputPad : 0);
        component.summary.setText(formatMinimalResult(name, result, options, theme, context));
        return component;
      }

      const expanded = mode === "expanded" || options.expanded;
      return (
        renderer?.(result, { ...options, expanded }, theme, {
          ...context,
          expanded,
          lastComponent:
            previous instanceof MinimalResultComponent ? previous.nativeComponent : previous,
        }) ?? emptyComponent()
      );
    },
  };
}

// --- Display mode ---

function nextMode(currentMode: Mode): Mode {
  const index = MODES.indexOf(currentMode);
  return MODES[(index + 1) % MODES.length] ?? INITIAL_MODE;
}

function applyMode(ctx: ExtensionContext, mode: Mode): void {
  if (!ctx.hasUI) return;

  ctx.ui.setToolsExpanded(mode === "expanded");
}

function showModeChange(ctx: ExtensionContext, mode: Mode): void {
  if (!ctx.hasUI) return;

  ctx.ui.notify(`Tool output: ${mode}`, "info");
}

function reportSaveError(ctx: ExtensionContext, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (ctx.hasUI) {
    ctx.ui.notify(`Failed to save ${getConfigPath()}: ${message}`, "error");
    return;
  }

  console.warn(`[tool-display-mode] Failed to save config: ${message}`);
}

// --- Minimal rendering ---

class MinimalCallComponent implements Component {
  expanded = false;

  constructor(
    public nativeComponent: Component | undefined,
    private readonly getMode: () => Mode | undefined,
    public theme: Theme,
    private readonly name: ToolName,
  ) {}

  render(width: number): readonly string[] {
    if (width <= 0) return [];
    const lines = this.nativeComponent?.render(width) ?? [];
    // Read the mode here: switching between collapsed modes need not rerun renderCall.
    if (this.getMode() !== "minimal" || this.expanded || lines.length <= 1) return lines;

    // Edit's native box has padding before its file header.
    const first = lines.findIndex((line) => stripVTControlCharacters(line).trim());
    if (first < 0) return [];
    const header = lines[first]!;
    if (!lines.slice(first + 1).some((line) => stripVTControlCharacters(line).trim()))
      return [header];

    const hidden = lines.length - first - 1;
    let hint = this.theme.fg(
      "muted",
      this.name === "bash" ? ` … (+${hidden} ${plural(hidden, "line")})` : " …",
    );
    if (visibleWidth(hint) >= width) hint = this.theme.fg("muted", "…");
    return [truncateToWidth(header, width - visibleWidth(hint), "") + hint];
  }

  invalidate(): void {
    this.nativeComponent?.invalidate();
  }
}

class MinimalResultComponent implements Component {
  readonly summary = new Text("", 0, 0);

  constructor(public nativeComponent: Component | undefined) {}

  render(width: number): readonly string[] {
    return this.summary.render(width);
  }

  invalidate(): void {
    this.summary.invalidate();
    this.nativeComponent?.invalidate();
  }
}

function formatMinimalResult(
  name: ToolName,
  result: AgentToolResult<any>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: AnyToolRenderContext,
): string {
  if (context.isError) {
    return theme.fg("error", lastNonEmptyLine(textOutput(result)) ?? "error");
  }

  if (options.isPartial) {
    return theme.fg("muted", "running...");
  }

  let summary: string;
  switch (name) {
    case "bash":
    case "websearch":
      summary = textSummary(result);
      break;
    case "read":
      summary = readSummary(result);
      break;
    case "write":
      summary = writeSummary(context.args);
      break;
    case "edit":
      summary = editSummary(result);
      break;
    case "grep":
      summary = grepSummary(result);
      break;
    case "find":
      summary = resultsSummary(result, "path");
      break;
    case "ls":
      summary = resultsSummary(result, "entry");
      break;
  }

  return theme.fg("muted", `↳ ${summary}`);
}

function textSummary(result: AgentToolResult<any>): string {
  const text = textOutput(result).trim();
  if (!text || text === "(no output)") return "no output";

  const details = result.details as { truncation?: { outputLines?: number } } | undefined;
  const lines = details?.truncation?.outputLines ?? countLines(text);
  return `${lines} ${plural(lines, "line")}`;
}

function readSummary(result: AgentToolResult<any>): string {
  if (result.content.some((content) => content.type === "image")) {
    return "image";
  }

  const details = result.details as { truncation?: { outputLines?: number } } | undefined;
  const lines =
    details?.truncation?.outputLines ?? countLines(stripTrailingNotice(textOutput(result)));

  return `${lines} ${plural(lines, "line")}`;
}

function writeSummary(args: unknown): string {
  if (!isObject(args) || typeof args.content !== "string") return "done";
  const lines = countLines(args.content);
  return `${lines} ${plural(lines, "line")}`;
}

function editSummary(result: AgentToolResult<any>): string {
  const diff = (result.details as EditToolDetails | undefined)?.diff;
  if (typeof diff !== "string") return "done";

  // Pi's structured diff prefixes changed lines with a sign and line number.
  const added = diff.match(/^\+ *\d+ /gm)?.length ?? 0;
  const removed = diff.match(/^- *\d+ /gm)?.length ?? 0;
  return added || removed ? `+${added} -${removed} ${plural(added + removed, "line")}` : "done";
}

function grepSummary(result: AgentToolResult<any>): string {
  const text = stripTrailingNotice(textOutput(result)).trim();
  if (!text || text === GREP_NO_MATCHES_OUTPUT) {
    return "0 lines";
  }

  const lines = text.split("\n").filter(Boolean);
  const matchLines = lines.filter((line) => /:\d+: /.test(line));
  const count = matchLines.length > 0 ? matchLines.length : lines.length;
  return `${count} ${plural(count, "line")}`;
}

function resultsSummary(result: AgentToolResult<any>, noun: string): string {
  const text = stripTrailingNotice(textOutput(result)).trim();
  if (!text || text === FIND_NO_MATCHES_OUTPUT || text === LS_EMPTY_DIRECTORY_OUTPUT) {
    return `0 ${plural(0, noun)}`;
  }

  const count = text.split("\n").filter(Boolean).length;
  return `${count} ${plural(count, noun)}`;
}

function textOutput(result: AgentToolResult<any>): string {
  return result.content
    .filter((content) => content.type === "text")
    .map((content) => content.text ?? "")
    .join("\n");
}

function stripTrailingNotice(text: string): string {
  return text.replace(/\n\n\[[\s\S]*\]$/, "");
}

function countLines(text: string): number {
  if (text.length === 0) return 0;

  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

function lastNonEmptyLine(text: string): string | undefined {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : singular === "entry" ? "entries" : `${singular}s`;
}

function emptyComponent(): Container {
  return new Container();
}

// --- Editor ---

/** Adapt public Loader output to CustomEditor's native border layout. Check parity on Pi upgrades. */
class BackgroundWorkingIndicator extends Loader implements WorkingIndicator {
  readonly kind = "working";

  dispose(): void {
    this.stop();
  }

  renderInBorder(width: number): string {
    const line = super.render(width + 2)[1] ?? "";
    return truncateToWidth(
      line.startsWith(" ") ? line.slice(1).trimEnd() : line.trimEnd(),
      width,
      "",
    );
  }

  renderSpinnerInBorder(width: number): string {
    return truncateToWidth(this.getRenderedIndicator(), width, "");
  }
}

class ToolDisplayEditor implements EditorComponent, Focusable {
  readonly actionHandlers: Map<AppKeybinding, () => void>;
  private readonly customBase: CustomEditorLike;
  private fallbackFocused = false;
  private fallbackOnEscape?: () => void;
  private fallbackOnCtrlD?: () => void;
  private fallbackOnPasteImage?: () => void;
  private fallbackOnExtensionShortcut?: (data: string) => boolean;
  private nativeIndicator: WorkingIndicator | undefined;
  private backgroundIndicator: BackgroundWorkingIndicator | undefined;
  private backgroundMessage: string | undefined;
  private workingMessage: string | undefined;
  private activityBorder: string | undefined;

  constructor(
    private readonly base: EditorComponent,
    private readonly appKeybindings: KeybindingsManager,
    private readonly cycleMode: () => void,
    private readonly tui: TUI,
    private readonly getActivity: () => ActivityState | undefined,
    private readonly setWorkingMessage: (message?: string) => void,
    private readonly statusColor: (text: string) => string,
  ) {
    this.customBase = base as CustomEditorLike;
    this.actionHandlers = this.customBase.actionHandlers ?? new Map();
  }

  get focused(): boolean {
    return this.customBase.focused ?? this.fallbackFocused;
  }

  set focused(value: boolean) {
    this.fallbackFocused = value;
    if ("focused" in this.customBase) this.customBase.focused = value;
  }

  get onSubmit(): ((text: string) => void) | undefined {
    return this.base.onSubmit;
  }

  set onSubmit(handler: ((text: string) => void) | undefined) {
    this.base.onSubmit = handler;
  }

  get onChange(): ((text: string) => void) | undefined {
    return this.base.onChange;
  }

  set onChange(handler: ((text: string) => void) | undefined) {
    this.base.onChange = handler;
  }

  get wantsKeyRelease(): boolean | undefined {
    return this.base.wantsKeyRelease;
  }

  get embedWorkingStatus(): boolean {
    return (
      this.customBase.embedWorkingStatus === true &&
      typeof this.customBase.setWorkingStatusIndicator === "function"
    );
  }

  setWorkingStatusIndicator(
    indicator: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0],
  ): void {
    this.nativeIndicator = indicator;
    this.refreshActivity();
  }

  refreshActivity(): boolean {
    const activity = this.embedWorkingStatus ? this.getActivity() : undefined;
    const nativeWorking = this.nativeIndicator?.kind === "working";
    const foregroundMessage = activity && nativeWorking ? `Working, ${activity.text}` : undefined;
    if (foregroundMessage !== this.workingMessage) {
      this.workingMessage = foregroundMessage;
      this.setWorkingMessage(foregroundMessage);
    }

    const backgroundMessage = activity?.idle && !this.nativeIndicator ? activity.text : undefined;
    if (backgroundMessage) {
      if (!this.backgroundIndicator) {
        this.backgroundIndicator = new BackgroundWorkingIndicator(
          this.tui,
          this.statusColor,
          this.statusColor,
          backgroundMessage,
        );
      } else if (backgroundMessage !== this.backgroundMessage) {
        this.backgroundIndicator.setMessage(backgroundMessage);
      }
    } else {
      this.backgroundIndicator?.dispose();
      this.backgroundIndicator = undefined;
    }
    this.backgroundMessage = backgroundMessage;
    this.customBase.setWorkingStatusIndicator?.(this.nativeIndicator ?? this.backgroundIndicator);
    return Boolean(activity && (nativeWorking || this.backgroundIndicator));
  }

  disposeActivity(): void {
    const hadBackground = this.backgroundIndicator !== undefined;
    this.backgroundIndicator?.dispose();
    this.backgroundIndicator = undefined;
    this.backgroundMessage = undefined;
    if (this.workingMessage !== undefined) {
      this.workingMessage = undefined;
      this.setWorkingMessage();
    }
    if (hadBackground) this.customBase.setWorkingStatusIndicator?.(undefined);
  }

  get borderColor(): ((str: string) => string) | undefined {
    return this.base.borderColor;
  }

  set borderColor(handler: ((str: string) => string) | undefined) {
    this.base.borderColor = handler;
  }

  get onEscape(): (() => void) | undefined {
    return this.customBase.onEscape ?? this.fallbackOnEscape;
  }

  set onEscape(handler: (() => void) | undefined) {
    this.fallbackOnEscape = handler;
    if ("onEscape" in this.customBase) this.customBase.onEscape = handler;
  }

  get onCtrlD(): (() => void) | undefined {
    return this.customBase.onCtrlD ?? this.fallbackOnCtrlD;
  }

  set onCtrlD(handler: (() => void) | undefined) {
    this.fallbackOnCtrlD = handler;
    if ("onCtrlD" in this.customBase) this.customBase.onCtrlD = handler;
  }

  get onPasteImage(): (() => void) | undefined {
    return this.customBase.onPasteImage ?? this.fallbackOnPasteImage;
  }

  set onPasteImage(handler: (() => void) | undefined) {
    this.fallbackOnPasteImage = handler;
    if ("onPasteImage" in this.customBase) this.customBase.onPasteImage = handler;
  }

  get onExtensionShortcut(): ((data: string) => boolean) | undefined {
    return this.customBase.onExtensionShortcut ?? this.fallbackOnExtensionShortcut;
  }

  set onExtensionShortcut(handler: ((data: string) => boolean) | undefined) {
    this.fallbackOnExtensionShortcut = handler;
    if ("onExtensionShortcut" in this.customBase) this.customBase.onExtensionShortcut = handler;
  }

  getText(): string {
    return this.base.getText();
  }

  setText(text: string): void {
    this.base.setText(text);
  }

  addToHistory(text: string): void {
    this.base.addToHistory?.(text);
  }

  insertTextAtCursor(text: string): void {
    this.base.insertTextAtCursor?.(text);
  }

  getExpandedText(): string {
    return this.base.getExpandedText?.() ?? this.base.getText();
  }

  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.base.setAutocompleteProvider?.(provider);
  }

  isShowingAutocomplete(): boolean {
    return this.customBase.isShowingAutocomplete?.() ?? false;
  }

  setPaddingX(padding: number): void {
    this.base.setPaddingX?.(padding);
  }

  setAutocompleteMaxVisible(maxVisible: number): void {
    this.base.setAutocompleteMaxVisible?.(maxVisible);
  }

  render(width: number): readonly string[] {
    const embedded = this.refreshActivity();
    const lines = this.base.render(width);
    this.activityBorder = embedded ? lines[0] : undefined;
    return lines;
  }

  invalidate(): void {
    this.backgroundIndicator?.invalidate();
    this.base.invalidate();
  }

  handleInput(data: string): void {
    if (this.appKeybindings.matches(data, "app.tools.expand")) {
      this.cycleMode();
      return;
    }

    this.base.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left" && event.y === 0 && this.activityBorder) {
      const border = stripTerminalSequences(this.activityBorder);
      for (const { action } of this.getActivity()?.parts ?? []) {
        if (!action || !hitsLabel(border, action.label, event.x)) continue;
        action.onClick();
        return { handled: true };
      }
    }
    return this.base.handleMouse?.(event);
  }
}

function isActivityAction(value: unknown, text: string): value is ActivityAction {
  return (
    isObject(value) &&
    typeof value.label === "string" &&
    value.label.length > 0 &&
    text.startsWith(value.label) &&
    typeof value.onClick === "function"
  );
}

// Use the rendered border, since Pi can clip the message or show only the spinner.
function hitsLabel(text: string, label: string, column: number): boolean {
  const index = text.indexOf(label);
  if (index < 0) return false;
  const start = visibleWidth(text.slice(0, index));
  return column >= start && column < start + visibleWidth(label);
}

export default function toolDisplayModeExtension(pi: ExtensionAPI): void {
  let mode: Mode = INITIAL_MODE;
  let installedEditorFactory: EditorFactory | undefined;
  let previousEditorFactory: EditorFactory | undefined;
  let editor: ToolDisplayEditor | undefined;
  let context: ExtensionContext | undefined;
  let sessionKey: string | undefined;
  let activityView: object | undefined;
  let requestRender: (() => void) | undefined;
  let promptActive = false;
  let compacting = false;
  const activities = new Map<ActivitySource, Activity>();

  pi.registerToolRenderer((name, next) => {
    const renderers = next();
    if (!renderers?.renderResult || !(TOOL_NAMES as readonly string[]).includes(name))
      return renderers;

    // Restored rows resolve before session_start. Read the mode when rendering.
    return createToolDisplayRenderers(name as ToolName, renderers, () =>
      context ? mode : undefined,
    );
  });

  const getActivity = (): ActivityState | undefined => {
    if (
      !context ||
      !activityView ||
      context.ui.getEditorComponent() !== installedEditorFactory ||
      context.ui.getToolsExpanded() ||
      promptActive ||
      compacting
    )
      return undefined;
    const parts = [activities.get("subagent"), activities.get("review")].filter(
      (part) => part !== undefined,
    );
    if (!parts.length) return undefined;
    return { text: parts.map((part) => part.text).join(", "), idle: context.isIdle(), parts };
  };

  const refreshEditorActivity = (): boolean => {
    if (context && context.ui.getEditorComponent() !== installedEditorFactory) {
      editor?.disposeActivity();
      editor = undefined;
    }
    return editor?.refreshActivity() ?? false;
  };

  const refreshActivity = (): void => {
    refreshEditorActivity();
    requestRender?.();
  };

  pi.events.on("tau:activity", (data) => {
    if (!context || !isObject(data) || data.sessionKey !== sessionKey) return;
    if (data.source !== "subagent" && data.source !== "review") return;
    if (data.text !== undefined && typeof data.text !== "string") return;
    const text =
      typeof data.text === "string"
        ? stripVTControlCharacters(data.text).replace(/\s+/g, " ").trim()
        : undefined;
    const changed = activities.get(data.source)?.text !== (text || undefined);
    if (text) {
      const action = isActivityAction(data.action, text) ? data.action : undefined;
      activities.set(data.source, { text, action });
    } else activities.delete(data.source);
    data.handled = refreshEditorActivity();
    if (changed) requestRender?.();
  });
  pi.on("agent_start", refreshActivity);
  pi.on("agent_settled", refreshActivity);
  pi.on("ui_prompt_start", () => {
    promptActive = true;
    refreshActivity();
  });
  pi.on("ui_prompt_end", () => {
    promptActive = false;
    refreshActivity();
  });
  pi.on("session_before_compact", () => {
    compacting = true;
    refreshActivity();
  });
  const finishCompaction = (): void => {
    compacting = false;
    refreshActivity();
  };
  pi.on("session_compact", finishCompaction);
  pi.on("session_compact_failed", finishCompaction);

  const setMode = (ctx: ExtensionContext, next: Mode): void => {
    mode = next;
    applyMode(ctx, mode);
    refreshActivity();
    showModeChange(ctx, mode);

    void saveConfig({ mode }).catch((error) => reportSaveError(ctx, error));
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    mode = (await loadConfig()).mode;
    context = ctx.mode === "tui" ? ctx : undefined;

    applyMode(ctx, mode);

    if (installedEditorFactory && ctx.ui.getEditorComponent() === installedEditorFactory) return;

    sessionKey =
      ctx.sessionManager.getSessionFile() ?? `session:${ctx.sessionManager.getSessionId()}`;
    previousEditorFactory = ctx.ui.getEditorComponent();
    installedEditorFactory = (tui, theme, keybindings) => {
      editor?.disposeActivity();
      const baseEditor =
        previousEditorFactory?.(tui, theme, keybindings) ??
        new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      editor = new ToolDisplayEditor(
        baseEditor,
        keybindings,
        () => setMode(ctx, nextMode(mode)),
        tui,
        getActivity,
        (message) => ctx.ui.setWorkingMessage(message),
        (text) =>
          (
            baseEditor.borderColor ??
            ctx.ui.theme.getThinkingBorderColor(ctx.thinkingLevel ?? "off")
          )(text),
      );
      return editor;
    };
    ctx.ui.setEditorComponent(installedEditorFactory);
    if (ctx.mode === "tui") {
      ctx.ui.setWidget(ACTIVITY_WIDGET, (tui) => {
        const owner = {};
        activityView = owner;
        requestRender = () => tui.requestRender();
        return {
          // Observe native redraws for expansion changes and replacement editors without polling.
          render() {
            if (activityView === owner) refreshEditorActivity();
            return [];
          },
          invalidate() {},
          dispose() {
            if (activityView !== owner) return;
            activityView = undefined;
            requestRender = undefined;
            editor?.disposeActivity();
          },
        };
      });
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    activityView = undefined;
    editor?.disposeActivity();
    if (context) context.ui.setWidget(ACTIVITY_WIDGET, undefined);
    context = undefined;
    sessionKey = undefined;
    activities.clear();
    promptActive = false;
    compacting = false;
    requestRender = undefined;
    editor = undefined;
    if (ctx.hasUI && ctx.ui.getEditorComponent() === installedEditorFactory) {
      ctx.ui.setEditorComponent(previousEditorFactory);
    }

    installedEditorFactory = undefined;
    previousEditorFactory = undefined;
  });
}
