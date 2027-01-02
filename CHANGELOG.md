# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog 2.0.0](https://keepachangelog.com/en/2.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Telegram now sends the “compacting” notification when Tau starts summarizing a session, not after it finishes.

## [0.7.0] - 2027-01-01

### Added

- Use [`/beam`](https://github.com/goncalossilva/tau#beam) to send a complete session directly to another Pi instance and continue in its working directory.
- Use [`/daybreak`](https://github.com/goncalossilva/tau#daybreak) to choose a program per model for direct OpenAI and Codex requests. `/daybreak list` lets you check availability for your account and switch models.

## [0.6.0] - 2026-12-28

### Changed

- **Breaking:** To keep using [Tau's Guardian adapter](extensions/sandbox/README.md#classifier-fallback), replace `openai-codex/guardian` with `tau/openai-codex/guardian` in `sandbox.json` and reload Pi. Reselect it with `/sandbox classifier` on branches with a saved choice. The old ID now selects a Pi classifier only.
- `/usage` loads faster by skipping sessions untouched for 90 days while still counting recent activity in resumed sessions and forks.

## [0.5.1] - 2026-12-22

### Changed

- Pi 1.5.0 and newer can now show Tau release notes under **Extension Updates**. The first launch with a bundled changelog records the current version silently.
- `/insights` and Memory dreams now look up credentials only when making a model request. Cancelling either operation also stops waiting for credentials.

### Fixed

- Prevent a Pi classifier named `openai-codex/guardian` from receiving reviews intended for Tau’s Guardian during setup.
- Apply theme changes to custom tool results when expanding them from minimal mode.
- Reloading Pi or switching sessions now closes `/btw` results and prevents cancelled requests from reaching the provider.
- Use the main session's model headers for `/btw` and resolve credentials only once per model request.

## [0.5.0] - 2026-12-14

### Added

- Choose a model, thinking level, or transport for [compaction](README.md#compaction).
- Click the subagent count or Review progress in fullscreen mode to show or hide each set of details independently of other tool output.
- See how long each Review model and focus ran in saved sessions and HTML exports, including failed and cancelled reviews. ([#23](https://github.com/goncalossilva/tau/pull/23))

### Changed

- Stop an active loop from the `/loop` menu or with the displayed interrupt key without cancelling current or queued work.
- Review’s testing focus now asks for missing tests only when it can identify a realistic failure that existing tests would miss. ([#22](https://github.com/goncalossilva/tau/pull/22))
- Pi’s automatic terminal resume does not restore `--sandbox-config` or `TAU_TELEGRAM_DISABLE=1`. If you rely on either, [disable automatic resume for that invocation](extensions/sandbox/README.md).
- Use GPT-6.2 Sol after GPT-6 Luna in Websearch's OpenAI and Codex fallback lists.

### Fixed

- `/review` uses the selected model’s supported thinking levels for inherited settings and retries, and rejects an unsupported explicit level instead of silently running at another level.
- Let `/branch` and `/worktree switch` start from an empty session before Pi has created its storage directory. `/branch` launch and recovery commands preserve the selected Pi profile and session directory.
- Preserve Telegram messages and Review fix prompts when a local prompt starts at the same time.
- Paint the `/usage` dialog’s padding so the transcript no longer shows through at its edges.
- Rank Oracle releases numerically within capability tiers, including GPT-6.2 Astra/Sol, Claude Fable 5.2, and Gemini 4 Carbon/Neon/Argon. Exclude unknown model series.

## [0.4.3] - 2026-11-16

### Changed

- In print/JSON mode, shutdown ends active loops instead of leaving them active for resume.

### Fixed

- Preserve incoming Telegram messages during tree navigation and report when queued messages are discarded.
- Let active loops shut down cleanly without waiting for an abort confirmation.

## [0.4.2] - 2026-10-22

### Changed

- Start all Review focuses in parallel instead of waiting for the first focus on each model to finish.

## [0.4.1] - 2026-10-17

### Changed

- Minimal tool display limits Bash commands to one terminal row and replaces Write, Edit, and Websearch previews with line-count summaries. Expanding reveals the full content.

## [0.4.0] - 2026-10-16

### Added

- Configurable Review models, thinking levels, and focuses via `review.json`.
- Opt-in Sandbox permission review for main and subagent commands, using Pi classifiers or experimental Codex Guardian, with diagnostics.
- Sandbox automatically configures newly launched JVMs to use its authenticated network proxy.
- Opt-in Sandbox `allowAppleEvents` setting for macOS application launching, with isolation warnings and user-controlled configuration only.

### Changed

- **Breaking:** Requires Pi 1.3.0 or newer.
- **Breaking:** Custom `kimi-coding` base URLs in `models.json` must include `/v1` for Pi's new Chat Completions transport.
- Branch and Worktree use Pi's clipboard support in TUI mode.
- Sandbox lets macOS commands handle filesystem denials instead of interrupting them, while retaining OS restrictions and reviewing permissions only after failure.

### Fixed

- Avoid repeated Telegram Keychain polling and competing daemon launches while retaining automatic recovery after startup failures. ([#20](https://github.com/goncalossilva/tau/pull/20))
- Prevent loops from starting or continuing when their completion tool is unavailable.
- Let Review and Triage recover from rejected submit calls instead of treating them as completed submissions.
- Refresh repo memory and preserve extension instructions in Answer, Loop, and Subagent-triggered runs.
- Avoid duplicate Subagent follow-ups after reading completed answers. Batch unread reports into one parent continuation and identify them as internal evidence, not user requests.
- Preserve newer Sandbox policy changes when manually approving macOS service access.
- Prevent fabricated traversal diagnostics in command output from masking a command failure.
- Reject invalid Sandbox runtime policies before activation or session updates, including ineffective slash-ended deny globs.

### Removed

- **Breaking:** Sandbox no longer accepts Bash's `requestUnsandboxed` option. Commands cannot request a one-off escape from the sandbox.

## [0.3.1] - 2026-10-11

### Changed

- Adapt Usage charts, quota bars, and text to the active light or dark theme and terminal color capabilities.

### Fixed

- Resolve relative Sandbox filesystem rules and socket paths against the owning session's working directory, including session-only filesystem commands and inherited subagent policy. ([#12](https://github.com/goncalossilva/tau/issues/12))
- Keep Usage, Answer, BTW, and Insights panels bottom-aligned, including short views and resize hints.

## [0.3.0] - 2026-10-09

### Migration notes

- **Breaking:** Requires Pi 1.1.0 or newer.
- **Breaking:** Pi renamed the Azure provider from `azure-openai-responses` to `azure`. Update provider references in `auth.json` (or log in again), `models.json`, and `settings.json`, plus provider-qualified keys in Tau's `fast.json` and `openai-verbosity.json`. Merge conflicting preferences deliberately. The `azure-openai-responses` API identifier and `AZURE_OPENAI_*` environment variables are unchanged. Old Azure sessions fall back to another model when resumed and do not reuse their prompt cache.

### Added

- Subagent model and thinking recommendations, with partial overrides, custom tasks, explicit inheritance, and optional disabling of defaults. [See an example.](https://github.com/goncalossilva/.agents/commit/dcccf2ebf547b2fca22486d2888d9ad907952733)
- Websearch's `pi:openai` route supports ChatGPT subscriptions and API keys from Pi, tried after `pi:openai-codex` by default. ([#19](https://github.com/goncalossilva/tau/issues/19))

### Changed

- Prefer Haiku 5.5 and GPT-6 Luna for Answer extraction, Loop summaries, and Review deduplication.
- Use GPT-6 Luna and GPT-6.1 Sol as Websearch's Codex fallback models.
- Apply Tool Display modes to supported tools regardless of which extension provides them, including Sandbox Bash, without changing execution or approvals.
- Respect Pi's output padding in Websearch calls and results.
- Use Pi's configurable start/end navigation (Ctrl+Home/Ctrl+End by default) in Answer's question pane and the BTW, Insights, and Usage readers.
- In supporting terminals, Pi 1.1 reports native activity and approval-dialog titles, which can include commands, paths, and hosts. Set `PI_PROGRAM_STATUS=0` to disable terminal status reporting.
- Limit waiting-for-input notifications to native selection, confirmation, input, and editor dialogs. Custom screens such as loaders and dashboards stay silent.
- Handle nested tool calls with independently cancellable Sandbox approvals and Memory operations.
- Keep llama.cpp models available to isolated Review workers.
- Use native selection dialogs for Loop presets and Worktree lists. Worktree selection now opens a Switch/Archive menu instead of using the `a` shortcut to archive.
- Use native dialogs for one-command Sandbox approvals and omit the working-directory line.

### Fixed

- Keep Oracle discovery and generation in the reviewed repository, with matching resource policy and no ambient instruction files. ([#11](https://github.com/goncalossilva/tau/issues/11))
- Return Branch/Worktree command instructions and worktree listings as structured JSON events, without adding them to model context. ([#15](https://github.com/goncalossilva/tau/issues/15))
- Preserve Git index metadata during Review's scope and fingerprint checks.
- Correct Oracle ranking for current Claude and GPT-6 models, including Fable 5.1 and Sol 6.1.
- Recognize whole-run cancellation during tools and retry waits in Loop, Review, Subagent, and Telegram, preserving partial results and preventing unintended follow-up work.
- Preserve configured shell settings and inactive tools when customizing tool output. ([#17](https://github.com/goncalossilva/tau/issues/17))
- Preserve native MCP discovery instructions in Memory sessions and Subagent children.
- Keep Usage quotas and history reachable in scrollable overlays in both terminal modes.
- Keep BTW requests and replies fully readable in scrollable overlays, including long requests.
- Keep Insights reports and metadata readable with working paging controls in both terminal modes.
- Keep Answer questions and context readable independently of the answer editor, including during resizing.
- Revoke and join pending Sandbox network approvals when their Bash command ends, preventing stale permission changes and decisions leaking into later commands.
- Prevent Telegram prompts delayed by startup hooks from running after a reported timeout or cancellation, and honor native input dispositions without waiting for a new run. Unresolved acceptance closes the headless session while preserving saved history.
- Reject missing user-only conversation history in Branch and Worktree instead of silently opening an empty session.

## [0.2.0] - 2026-09-27

### Migration notes

- **Telegram:** Replace `PI_TELEGRAM_BOT_TOKEN` with `TAU_TELEGRAM_BOT_TOKEN` and `PI_TELEGRAM_DISABLE` with `TAU_TELEGRAM_DISABLE`.
- **Fast preferences:** In your agent directory, rename `openai-fast.json` to `fast.json`, or merge its `models` entries if `fast.json` already exists.
- **Websearch:** In custom `websearch.json` files, replace `firefox:openai-codex` and `chromium:openai-codex` with `pi:openai-codex`.

### Added

- Background subagents with model and thinking overrides, steering, and queued sandbox approvals.
- Per-command approval for agents and subagents to run Bash outside the sandbox, with access denied by default.
- `caffeinate` to prevent system sleep during agent runs while allowing the display to sleep.
- Fullscreen scrollbar and search colors for the Tau theme.
- The `github-pull-request` skill to create pull requests, check CI, address reviews, and prepare for merge.

### Changed

- **Breaking:** Renamed Tau environment variables to `TAU_*`.
- Replaced GPT-5.3-Codex-Spark with GPT-5.6 Luna for Answer, Loop, and Review ahead of Spark's retirement.
- Websearch tries another model when the preferred model is unavailable.
- Review and Subagent progress share the input box border, with expandable details.
- Escape requires confirmation before cancelling ongoing Review or Subagent work.
- Readiness notifications work in Supacode background sessions.
- **Breaking:** Extended `/fast` to Chat Completions models and renamed its configuration from `openai-fast.json` to `fast.json`.
- Limited `/verbosity` to supported GPT-5 and GPT-6 models, including Chat Completions.
- Improved sandbox support for Kotlin/Native and Java.
- Usage and Insights include Pi's background prompt-caching costs.

### Removed

- **Breaking:** Browser-backed ChatGPT Websearch, which could no longer complete browser verification. OpenAI search remains available through Pi's Codex credentials.

### Fixed

- Made Review apply scope and severity rules consistently across review types.
- Incorrect Oracle model ranking for GPT-6 Astra.
- Preserved shell settings in non-interactive sessions.
- Preserved shared defaults and concurrent sessions' changes when saving `/fast` and `/verbosity` preferences.
- Broken `ctrl+o` cycling and editor mouse controls, and incorrect Bash line counts in minimal mode.
- Drafts and results hidden or lost in narrow `/answer`, `/btw`, and Insights layouts. ([#13](https://github.com/goncalossilva/tau/issues/13))
- Preserved large pasted answers and reported failed question extraction in `/answer`.
- Made Insights follow the selected branch and retain final feedback from long conversations.
- Stopped scanning session history when Insights is cancelled.
- Respected custom provider settings in summaries and web searches.
- Review model lookup hangs and `/fix loop` continuing when no files change.
- Review cancellation failures during startup and retries, and stray reviewer shell commands.
- Review consuming the tool-expansion shortcut.
- Prevented extra readiness alerts after reviews.
- Loop restoring state from the wrong branch, continuing after agent errors, or treating cancelled context summaries as errors.
- Stopped Loop summaries when loops end and Git checks when sessions close.
- Kept pending Memory tasks until explicitly completed or abandoned.
- Preserved Memory log corrections and earlier dream summaries.
- Kept worktree conversations on the selected branch and available to resume.
- `/worktree list` selecting the wrong detached checkout.
- Honored cache exclusions in `.worktreeinclude`.
- Limited Websearch output to 2,000 lines or 50 KB, saving full results separately. ([#14](https://github.com/goncalossilva/tau/issues/14))
- Failed Gemini searches with Pi credentials and incomplete Codex results accepted as successful.
- Browser-backed Gemini searches failing on large response headers or returning partial answers without citations.
- Prevented PR details from showing for the wrong branch. ([#16](https://github.com/goncalossilva/tau/issues/16))
- Queued Telegram attachments until their originating session is selected.
- Telegram file sending becoming unavailable or staying enabled after switching conversation branches.
- Incorrect `/branch` launch options, conversation handoff, and recovery commands.
- Corrected Usage totals and model attribution, avoided double-counting fork history, and rejected invalid OpenRouter balances.
- Incorrect Ghostty titles and stuck compaction indicators in Ghostty and Telegram.
- Preserved stashed drafts across reloads without overwriting editor text.
- Sandbox retry failures, stale permission prompts, and lost session environment values.
- Missing sandbox status in agent context at startup.
- Stopped reporting sandbox startup errors and unrelated error output as file-access denials.
- Sandboxed file watching failures on macOS.

### Security

- Kept newer sandbox restrictions when approving filesystem requests.
- Blocked shell commands when required sandbox dependencies are missing.

## [0.1.6] - 2026-08-01

### Added

- `/insights` now outputs its report into a temporary file and shows the path after closing. ([#4](https://github.com/goncalossilva/tau/issues/4))
- Added paired-session Telegram file sending through `telegram_send_file`. Thanks @AfzalivE. ([#5](https://github.com/goncalossilva/tau/pull/5))
- Added per-session macOS Mach/XPC service approvals to the sandbox. Thanks @AfzalivE. ([#6](https://github.com/goncalossilva/tau/pull/6))

### Changed

- Updated Pi to 0.83.0 and migrated extensions to its model runtime and credential APIs.
- Enabled provider-side strict JSON Schema sampling for review and triage submissions when supported.
- Included nested model usage from the memory dream tool in Pi session totals.
- Allowed sandboxed macOS tools to query system DNS and network configuration by default.
- Included `/sandbox enable` and `/sandbox disable` state changes in agent context.
- Updated Oracle to prefer GPT-5.6 Sol and Claude Fable 5 when available.

### Fixed

- Sandboxed Git-over-SSH on macOS now works with the authenticated network proxy. ([upstream #385](https://github.com/anthropic-experimental/sandbox-runtime/pull/385))

## [0.1.5] - 2026-07-10

### Added

- Added environment-variable support in sandbox path settings.
- Allowed sandboxed commands to use the active SSH agent by default.
- Added security and testing review focuses, with `focus=` filtering for `/review` and `/fix`.
- Added message queueing while `/review` and `/fix` are running.
- Added `/fix loop` to keep fixing until reviews pass or progress stops.

### Changed

- Updated Pi to 0.80.6.
- Oracle checks now use the strongest available thinking setting by default.
- Moved extension config lookups to Pi's configured agent directory; `websearch.json` now lives under `~/.pi/agent` by default.
- Project sandbox config is now ignored until the project is trusted, with a warning when it is skipped.
- `/branch` and `/worktree` command cards no longer pollute model context.
- Improved websearch responsiveness when using browser sessions.
- Made `/fix` use findings from partial reviews instead of failing the whole run.
- Let `/fix` mark valid out-of-scope findings as deferred follow-up for the project backlog.
- Renamed the `interlude` extension and keybinding config to `stash`.
- Improved `/review` prompts to favor locally verifiable findings and lean-code quality checks.
- Improved `/review` output with run durations and clearer invalid-output excerpts.
- Relaxed sandbox defaults for common developer caches and trusted package/source domains.
- Allowed sandboxed commands to access OpenRouter by default.
- Improved sandbox defaults for Kotlin, Android, and Gradle workflows while protecting user-level Gradle config.
- Improved Python developer ergonomics by suppressing prompts for blocked `__pycache__` writes.

### Fixed

- Incidental macOS service lookups no longer interrupt otherwise successful sandboxed commands.
- Fixed `/review` resolving OpenRouter model IDs containing `/` to the wrong provider.
- Fixed Oracle model checks loading unrelated telegram extension resources.
- Fixed sandbox prompts when traversal commands skip protected read-denied directories.
- Fixed loop, notify, telegram, ghostty, and review extensions acting before retries or continuations had fully finished.
- Fixed TUI-only extension commands to avoid opening unsupported custom UI in RPC mode.
- Fixed telegram extension sessions going silent when Pi ended with an error.
- Fixed rare `/review` runs that could finish without usable findings and leave stray result files.
- Fixed `/sandbox off` still prompting for network access.

## [0.1.4] - 2026-05-09

### Added

- Added a sandbox `allowTempDirs` option, enabled by default, for platform temporary directory writes.

### Changed

- Replaced deprecated Telegram dependency with built-in Telegram Bot API client.
- Tightened compact tool rendering.
- Allowed `/fix context=...` to guide fix passes without forcing a fresh review.

### Removed

- Removed live Gemini CLI quota reporting because Pi no longer includes the Gemini CLI provider.

## [0.1.3] - 2026-05-04

### Added

- Added the `tool-display-mode` extension.

### Changed

- Improved npm package metadata.
- Updated npm package README taglines.
- Relaxed default sandbox settings for common coding workflows.

## [0.1.2] - 2026-04-29

### Changed

- Improved npm package READMEs with feature summaries and command descriptions.

## [0.1.1] - 2026-04-29

### Added

- Added the `tau-dark` Pi theme.

### Changed

- Allowed Oracle reviews to include scratch diff files such as `/tmp/review.diff`.

### Removed

- Removed the `answer` extension keyboard shortcut; use `/answer` instead.

## [0.1.0] - 2026-04-29

### Added

- Published the initial Tau package snapshot, based on `goncalossilva/.agents` as of 2026-04-29.
