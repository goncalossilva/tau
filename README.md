# Tau

Tau is a batteries-included distribution for [Pi](https://pi.dev), a brilliant coding agent by @badlogic that's barebones yet highly (and elegantly) extensible by design.

It takes Pi's minimal core and turns it into an opinionated, complete, polished experience, adding tools for web search, background agents, and session history to complement Pi's built-in tools, plus several useful skills and tasteful extensions, split into purpose-driven packages:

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
| `branch-term`                                 | `/branch`            |   ✓    |  ✓  | Fork the selected Pi conversation for a separate terminal or tmux pane.                                                   |
| `btw`                                         | `/btw`               |   ✓    |  ✓  | Run a one-off side request with read-only tools and no context persistence.                                               |
| `caffeinate`                                  | —                    |   ✓    |  ✓  | Prevent system sleep while the agent runs.                                                                                |
| `ghostty`                                     | —                    |   ✓    |  ✓  | Ghostty tab title enhancements while the agent is working, waiting, or idle.                                              |
| `git-diff-stats`                              | —                    |   ✓    |  ✓  | Status bar diff stats for local changes in the current repo.                                                              |
| `git-pr-status`                               | —                    |   ✓    |  ✓  | Status bar PR number and link for the current branch.                                                                     |
| `insights`                                    | `/insights`          |   ✓    |  ✓  | Analyze Pi sessions and suggest reusable instructions, templates, skills, and extensions.                                 |
| `stash`                                       | `alt+x`              |   ✓    |  ✓  | Stash the current message draft, send one message, then restore it.                                                       |
| `loop`                                        | `/loop`              |   ✓    |  ✓  | Repeat a prompt until the agent signals success.                                                                          |
| `notify`                                      | —                    |   ✓    |  ✓  | Terminal notification when the agent is waiting for input.                                                                |
| `fast`                                        | `/fast`              |   ✓    |  ✓  | Toggle fast processing for compatible models.                                                                             |
| `openai-verbosity`                            | `/verbosity`         |   ✓    |  ✓  | Set verbosity for supported GPT models.                                                                                   |
| [`review`](extensions/review/README.md)       | `/review`, `/triage` |   ✓    |  ✓  | Multi-focus review and PR feedback triage for PRs, branches, commits, and local changes, with integrated follow-up fixes. |
| [`sandbox`](extensions/sandbox/README.md)     | `/sandbox`           |   ✓    |  ✓  | OS-level sandboxing with runtime overrides and opt-in classifier approval.                                                |
| `session-history`                             | —                    |   ✓    |  ✓  | Archive and read exact Pi session records and branches; run read-only SQL on Node.js 24.10 or later.                      |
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

### Session history

Tau automatically archives existing and ongoing Pi session files. By default, projects share `history/sessions.sqlite` under Pi's agent directory. Pi still owns the original session files.

Ask the agent to look up past work. `history_sql` runs read-only SQL and can query the local FTS5 index (`search(text, session_id, seq)`). It requires Node.js 24.10 or later and rejects queries on earlier releases. Ingestion and paginated reads with `history_read` and `history_branch` work on all supported Node.js versions (24 or later).

To use a separate archive or override the project identity, set `database` or `projectId` in a trusted project's `.pi/session-history.json`. Both keys are optional. The shared root needs saved Pi trust or an explicit `--history-trust-root /absolute/shared/root` for this run, in addition to active project trust. `database` is a SQLite file path; a relative path is resolved from the shared main checkout in Git or the project directory outside Git. Git worktrees share the archive location and project identity. By default, Tau derives the identity from a credential-free Git remote when possible and uses a local identity otherwise.

The archive does not sync or automatically add past conversations to prompts. When the agent queries the archive, the retrieved content enters the current conversation and can be sent to its model provider. Tau leaves old `.agents/memory/` files untouched and does not import them. See the [session history guide](extensions/session-history/README.md) for query examples and storage boundaries.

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

## Acknowledgements

Some extensions and skills were inspired by prior work from other agent setups and Pi users:

- @mitsuhiko for `answer`, `btw`, `loop`, `openscad`, `sentry`, `update-changelog`, and `web-design`
- @badlogic for `sandbox` and `browser-tools`
- @mjakl for `stash`
- [Gordon Brander's pi-archive](https://github.com/gordonbrander/pi-archive) for `session-history`

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).
