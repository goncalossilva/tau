# telegram (prototype)

A pi extension + local daemon that lets you interact with pi via a Telegram bot.

## Install

When working from a source checkout, install dependencies from the repository root:

```bash
npm install
```

## Config

Bot token lookup order:

1. `TAU_TELEGRAM_BOT_TOKEN`
2. macOS Keychain (`service=pi.telegram`, `account=bot-token`)
3. Legacy fallback: `~/.pi/agent/telegram/config.json`

The config file is still used for pairing state:

```json
{
  "pairedChatId": 123456789
}
```

Set `TAU_TELEGRAM_DISABLE=1` to disable this extension for a process. Pi’s automatic terminal resume (OSC 7577) does not preserve that environment variable: a paired session can reconnect after a terminal restart. If it must stay disconnected, disable Telegram in the Pi profile or turn off automatic resume for that invocation. Subagent children are excluded automatically.

### Internal launch environment

The extension passes Pi's `PI_CODING_AGENT_DIR` and `TAU_TELEGRAM_PI_ENTRYPOINT` to the daemon. The daemon uses its own Node executable and that entrypoint to start headless sessions with the same Pi installation and agent directory. It sets `TAU_TELEGRAM_DISABLE=1` for those sessions because it mirrors them directly. `TAU_TELEGRAM_STARTUP=1` requests a private IPC readiness handshake and is removed before launching headless sessions. These launch variables are not user configuration.

## Usage (in pi)

- Pair Telegram globally (starts the daemon and registers this window session):

```text
/telegram pair
```

First time:

- pi will ask for the bot token and save it to macOS Keychain (or the config file on non-macOS systems)
- pi will show a 6-digit PIN

- Status:

```text
/telegram status
```

- Unpair globally (revokes Telegram pairing, disconnects attached windows, and terminates headless sessions):

```text
/telegram unpair
```

## Usage (in Telegram)

- `/pin 123456` – complete global pairing
- `/sessions` – list sessions
- `/session new [path]` – create a new headless session in `/path`, `~/path`, or the system temp directory if omitted; if the directory does not exist, the bot asks you to reply `Yes` to create it
- `/session N` – switch active session and replay unread replies (or the latest completed reply if none are unread)
- `/session quit` – quit the current headless session
- `/session quit N` – quit a specific headless session
- `/unpair` – unpair Telegram and terminate headless sessions
- `/esc` – abort current run in the active session
- plain text – send to the active session (queued as follow-up if the agent is busy, or held until compaction finishes)

## Notes

- Attached interactive pi windows appear in Telegram `/sessions` as `[window]` sessions.
- `/session new [path]` creates daemon-owned `[headless]` sessions.
- If `/session new [path]` targets a missing directory, the bot asks you to reply `Yes` to create it; any other reply cancels.
- Headless sessions are owned by the daemon and are terminated on `/unpair` or daemon shutdown.
- Headless prompts have a 30-second acceptance timeout. Cancelling before acknowledgement or timing out closes the session without retrying. History is kept, but work may already have started.
- Switching to a session replays unread replies, not just the latest one.
- Inactive-session activity notifications are deduped for the same session until you switch sessions, a different session notifies, or the cooldown elapses.
- The daemon is started on-demand by `/telegram pair`, auto-restarts when a paired window opens, and stays alive while paired so Telegram can create headless sessions even when no windows are connected.
- Failed automatic starts wait 5 seconds, then 20 seconds, then 60 seconds between attempts, repeating the 60-second cooldown. Windows share startup ownership and cooldown state in the agent directory. Reconnect checks run every 3 seconds, so retries start on the first check after the cooldown. `/telegram pair` bypasses the delay but joins an existing startup instead of launching another daemon.
- Unpaired windows do not read credentials or probe the daemon in the background. Paired windows reconnect to a running daemon without reading credentials. Only the daemon reads its token during automatic startup; failed or cancelled startup processes are stopped before another attempt can begin.
- Output mirrored to Telegram is the final assistant result after Pi finishes a prompt, including Pi errors after retries are exhausted.
  - For short assistant messages we try Telegram `Markdown` formatting; if Telegram rejects it, we fall back to plain text.
  - Long messages and errors are sent as plain text chunks.
  - Whole-run cancellation, including `/esc` during tools or retry backoff, appends one `Run aborted` notice while retaining available partial text and error details. This applies to both window and headless sessions. Pi's retry-only cancellation (`abortRetry()`, including native retry Escape) does not currently report whole-run cancellation.
- The `telegram_send_file` tool is available while this session is connected to a paired chat.
  - It sends `.jpg`, `.jpeg`, `.png`, and `.webp` images as Telegram photos (up to 10 MB), and other files as documents (up to 50 MB).
  - Use `asDocument=true` when exact image bytes should be preserved instead of Telegram photo display/compression.
  - Files from inactive sessions are queued until you select their originating session. The tool reports these as queued, not sent; pending attachments count as unread and trigger the usual session activity notice.
  - Queuing preserves a snapshot of the file, so later edits or deletion do not change the attachment. Each session can hold up to 20 pending files totaling 50 MB in memory. Queues are cleared when the Pi session changes, its window disconnects, or the daemon stops; they do not survive daemon restarts.
  - Failed queued uploads remain available for retry on the next selection. An upload already in progress finishes before the daemon announces a different active session.
  - The tool can upload any local file readable by pi and should only be used when the user explicitly requests it.
  - Updated file sending requires both the updated daemon and extension; restart an already-running daemon and reload Pi after upgrading.
- System/daemon messages are sent in italics with a `⚙️` prefix; warnings use `⚠️`.
- When a session starts compacting, Telegram receives `⚙️ Session N compacting`.
- Messages sent during compaction are queued and delivered after compaction finishes.
- While the active session is busy, the daemon sends Telegram `typing…` chat actions periodically.
