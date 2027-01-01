# Tau

Tau is a batteries-included distribution for [Pi](https://pi.dev), a brilliant coding agent by @badlogic that's barebones yet highly (and elegantly) extensible by design.

It takes Pi's minimal core and turns it into an opinionated, complete, polished experience, adding `websearch` and `subagent` tools to complement the default built-in tools, plus several useful skills and tasteful extensions, split into purpose-driven packages:

| Package            | Purpose         |
| ------------------ | --------------- |
| `tau-coding-agent` | Coding package. |
| `tau-all-agent`    | Full package.   |

## Install

[Install Pi](https://pi.dev/docs/latest#quick-start) 1.3.0 or newer, and then:

```bash
pi install npm:tau-coding-agent
# or
pi install npm:tau-all-agent
```

Project-local install allows you to pin Tau for everyone working on the project:

```bash
pi install -l npm:tau-coding-agent
```

## Agent configuration

The published packages do not include agent configuration; those files are highly personal.

Check out [goncalossilva/.agents](https://github.com/goncalossilva/.agents) for my `AGENTS.md`, `settings.json`, `sandbox.json`, etc.

## Extensions

| Extension                                     | Command              | Coding | All | Description                                                                                                               |
| --------------------------------------------- | -------------------- | :----: | :-: | ------------------------------------------------------------------------------------------------------------------------- |
| `answer`                                      | `/answer`            |   ✓    |  ✓  | Extract and interactively answer agent questions.                                                                         |
| [`beam`](#beam)                               | `/beam`              |   ✓    |  ✓  | Send a complete session directly to another Pi instance.                                                                  |
| `branch-term`                                 | `/branch`            |   ✓    |  ✓  | Fork the selected Pi conversation for a separate terminal or tmux pane.                                                   |
| `btw`                                         | `/btw`               |   ✓    |  ✓  | Run a one-off side request with read-only tools and no context persistence.                                               |
| `caffeinate`                                  | —                    |   ✓    |  ✓  | Prevent system sleep while the agent runs.                                                                                |
| `compaction`                                  | —                    |   ✓    |  ✓  | Choose a model, thinking level, or transport for compaction.                                                              |
| `ghostty`                                     | —                    |   ✓    |  ✓  | Ghostty tab title enhancements while the agent is working, waiting, or idle.                                              |
| `git-diff-stats`                              | —                    |   ✓    |  ✓  | Status bar diff stats for local changes in the current repo.                                                              |
| `git-pr-status`                               | —                    |   ✓    |  ✓  | Status bar PR number and link for the current branch.                                                                     |
| `insights`                                    | `/insights`          |   ✓    |  ✓  | Analyze Pi sessions and suggest reusable instructions, templates, skills, and extensions.                                 |
| `stash`                                       | `alt+x`              |   ✓    |  ✓  | Stash the current message draft, send one message, then restore it.                                                       |
| `loop`                                        | `/loop`              |   ✓    |  ✓  | Repeat a prompt until the agent signals success.                                                                          |
| `memory`                                      | `/memory`            |   ✓    |  ✓  | Opt-in project-local memory for learning and continuity across sessions.                                                  |
| `notify`                                      | —                    |   ✓    |  ✓  | Terminal notification when the agent is waiting for input.                                                                |
| `fast`                                        | `/fast`              |   ✓    |  ✓  | Toggle fast processing for compatible models.                                                                             |
| [`openai-daybreak`](#daybreak)                | `/daybreak`          |   ✓    |  ✓  | Select the OpenAI Daybreak access program for the current model.                                                          |
| `openai-verbosity`                            | `/verbosity`         |   ✓    |  ✓  | Set verbosity for supported GPT models.                                                                                   |
| [`review`](extensions/review/README.md)       | `/review`, `/triage` |   ✓    |  ✓  | Multi-focus review and PR feedback triage for PRs, branches, commits, and local changes, with integrated follow-up fixes. |
| [`sandbox`](extensions/sandbox/README.md)     | `/sandbox`           |   ✓    |  ✓  | OS-level sandboxing with runtime overrides and opt-in classifier approval.                                                |
| `subagent`                                    | —                    |   ✓    |  ✓  | Delegate work to background Pi agents, with configurable model and thinking recommendations.                              |
| `tool-display-mode`                           | `ctrl+o`             |   ✓    |  ✓  | Cycle tool output modes and combine background activity in the composer.                                                  |
| [`usage`](extensions/usage/README.md)         | `/usage`             |   ✓    |  ✓  | Historical provider usage breakdown with all-provider history and live quota snapshots.                                   |
| [`websearch`](extensions/websearch/README.md) | —                    |   ✓    |  ✓  | Web search via Gemini, OpenAI, or Claude, leveraging Pi or browser session credentials.                                   |
| `worktree`                                    | `/worktree`          |   ✓    |  ✓  | Create, list, and archive git worktrees, optionally opening them in a new terminal or tmux pane.                          |
| [`telegram`](extensions/telegram/README.md)   | `/telegram`          |   —    |  ✓  | Interact with Pi via a Telegram bot and local daemon.                                                                     |

Tool Display Mode applies to `read`, `bash`, `grep`, `find`, and `ls`, including extension-provided replacements. It changes rendering only. Execution and approval requirements are unchanged.

Open `/loop` to choose a preset. While a loop is active, choose **Stop looping** from the same menu to let current and queued work finish without starting another iteration. When the loop widget shows the interrupt key (**Esc** by default), pressing it and confirming **“Break active loop?”** does the same thing.

While Review or Subagent work is active, **Esc** retains its separate **“Cancel all ongoing work?”** prompt. **Enter** confirms cancellation. **Esc** again or **No** keeps the work running. One confirmation covers both extensions and the parent agent. Session cleanup remains unconditional. To stop only the loop in that case, use the `/loop` menu.

After confirmed cancellation, Review retains queued text and images for your next message instead of restarting the agent automatically.

### Beam

Run `/beam` in the sending Pi. It displays a single-use command and copies it to your clipboard when available. In the directory where you want to continue, check that `/beam` appears in the other Pi’s command list before pasting. Otherwise Pi may send the command to your model provider. You have two minutes to connect, then up to five minutes to transfer. Press Esc on either end to cancel.

The receiver opens a new session with the entire history, including alternate branches and the current position. If Pi is busy when the transfer finishes, open the saved copy with `/resume`. The original session stays intact. Beam does not sync working files or rewrite paths in the conversation.

Beam rejects histories over 256 MiB uncompressed or entries over 16 MiB. It also rejects terminal escape sequences other than text styling, so a received message can’t issue terminal commands.

Beam tries the sender’s IPv4 and IPv6 addresses in parallel. The connection is encrypted and direct, with no relay or persistent pairing. The receiver must be able to reach the sender’s temporary TCP port. If routing, NAT, or a firewall blocks it, try a shared network or VPN.

**Keep the command private.** Anyone with it can claim the session, including tool output and extension state. Only paste commands from a sender you trust.

### Compaction

To override how Pi summarizes conversations, create `compaction.json` in your Pi agent directory (normally `~/.pi/agent`):

```json
{
  "model": "openai-codex/gpt-6.2-sol",
  "thinking": "low",
  "transport": "sse"
}
```

All fields are optional:

- `model`: Exact `provider/model` ID. Defaults to the conversation model.
- `thinking`: A supported thinking level, including `off` where available. Defaults to the session level adjusted to what the selected model supports.
- `transport`: `auto`, `sse`, `websocket`, or `websocket-cached` for providers that support it. Use just `{ "transport": "sse" }` to avoid WebSockets for Codex summaries without changing normal requests.

Tau reads the file on each `/compact` or automatic compaction. A missing file or `{}` leaves Pi's defaults unchanged. Invalid settings or a failed summary trigger a warning and fall back to Pi's default compaction without the overrides.

### Daybreak

Run `/daybreak` to choose a program, or use `/daybreak blue`, `/daybreak red`, or `/daybreak standard`. Tau saves the preference for the current provider and model in `openai-daybreak.json` in your Pi agent directory. It applies only to direct OpenAI and Codex Responses requests.

Run `/daybreak list` to see how many models offer Daybreak for the current account or project. Models offering Blue or Red appear first. Use ↑/↓ to navigate and Enter to open a model’s program picker. Enter on a dimmed model explains why you can’t select it. Tau switches the session model only when you confirm a program. Esc in either picker leaves your model and preferences unchanged.

The picker and direct commands use the programs OpenAI explicitly lists for your account and model, even if the general availability status disagrees. Unavailable programs trigger a warning without changing your preference. If OpenAI doesn’t report availability or the lookup fails, Tau marks it as unknown and lets you choose. OpenAI still checks each request.

Tau fetches the catalog on demand and caches it for the session, separately for each account or project. Codex and OpenAI project keys use [OpenAI’s Codex catalog](https://help.openai.com/en/articles/20001607-using-daybreak-in-codex-cli) at `chatgpt.com`. Sign in with ChatGPT through `openai` uses `api.openai.com`.

`standard` explicitly requests standard safeguards. `/daybreak auto` resets the preference without checking the catalog and leaves requests unchanged, including any selection made elsewhere.

## Skills

| Skill                 | Coding | All | Description                                                                        |
| --------------------- | :----: | :-: | ---------------------------------------------------------------------------------- |
| `browser-tools`       |   ✓    |  ✓  | Interactive browser automation via Chrome DevTools Protocol.                       |
| `git-clean-history`   |   ✓    |  ✓  | Reimplement a branch on a fresh branch off `main` with a clean commit history.     |
| `git-commit`          |   ✓    |  ✓  | Tidy, focused commits with clear rationale in messages.                            |
| `github-pull-request` |   ✓    |  ✓  | Create and steward pull requests through CI, review, and merge.                    |
| `oracle`              |   ✓    |  ✓  | Second opinion from another LLM for debugging, refactors, design, or code reviews. |
| `sentry`              |   ✓    |  ✓  | Fetch and analyze Sentry issues, events, transactions, and logs.                   |
| `update-changelog`    |   ✓    |  ✓  | Update CHANGELOG.md following Keep a Changelog.                                    |
| `web-design`          |   ✓    |  ✓  | Distinctive, production-ready web interfaces.                                      |
| `homeassistant-ops`   |   —    |  ✓  | Operate a Home Assistant instance via REST/WebSocket APIs.                         |
| `openscad`            |   —    |  ✓  | Create and render OpenSCAD 3D models, export STL.                                  |

## Themes

| Theme      | Coding | All | Description                                                   |
| ---------- | :----: | :-: | ------------------------------------------------------------- |
| `tau-dark` |   ✓    |  ✓  | Pi's official dark theme with a calmer, more cohesive polish. |

## Development

```bash
npm install
npm run check

pi -e ./packages/tau-coding-agent
pi -e ./packages/tau-all-agent
```

The source package manifests reference local resources so `pi -e ./packages/...` works from this checkout. Installation applies [version-pinned sandbox runtime patches](patches/README.md), using Git. `npm run package` stages self-contained publishable packages under `dist/`, including private copies of the patched runtime.

Run `npm test` for all extension tests or `npm test -- <extension>` for one extension. Node test options can follow the extension name, for example `npm test -- <extension> --test-name-pattern=reload`. Tests compile into disposable build output and run with isolated home/config directories and no inherited credentials. See [AGENTS.md](AGENTS.md) for extension development and testing guidelines.

CI runs formatting, linting, compilation, extension tests, and package checks on macOS and Linux for pull requests and pushes to `main`.

## Publishing

All publishable packages share the same version. Release tags use the plain version number, for example `0.1.0`.

The GitHub Actions publish workflow stages packages under `dist/` and publishes in this order:

1. `tau-coding-agent`
2. `tau-all-agent`

Published packages contain their selected Tau resources and the patched sandbox runtime. Consumers do not need to run patch scripts.

Both packages ship the same [changelog](CHANGELOG.md). Pi 1.5.0 and newer record the version on first launch, then show new entries under **Extension Updates** on the next fresh launch after an update.

## Acknowledgements

Some extensions and skills were inspired by prior work from other agent setups and Pi users:

- @mitsuhiko for `answer`, `btw`, `loop`, `openscad`, `sentry`, `update-changelog`, and `web-design`
- @badlogic for `sandbox` and `browser-tools`
- @mjakl for `stash`
- @aalexren for `compaction`

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).
