# Branch terminals

`/branch` forks the selected conversation without switching the current session. Inside tmux, `--branch-tmux-layout` chooses `window`, `split-right`, or `split-down`; a `/branch` argument overrides that setting.

`--branch-term` takes precedence over tmux and accepts a Bash launcher template. Use unquoted `{cwd}` and `{session}` placeholders for path arguments. `{command}` supplies a single command-string argument, suitable for a launcher's command option or `bash -c`. Do not add shell quotes around placeholders; they are already quoted. If neither `{session}` nor `{command}` appears, the fork path is appended. The launcher runs in the session's working directory with the current environment.

Tmux, `{command}`, and manual resume commands carry the configured `PI_CODING_AGENT_DIR` profile and pass `--session-dir` when the branch uses custom storage, so `/new` in the launched Pi keeps using the same storage. `{session}` and the appended path supply only the absolute session file path. If your launcher builds its own Pi command from that path, supply any profile or storage overrides yourself.

A failed launcher produces a recovery command. Reloading or closing the original Pi session stops observing launcher failures but does not close user-owned terminals.
