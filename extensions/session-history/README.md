# Session history

Tau indexes Pi's persisted JSONL files locally. Pi remains their only writer. Startup and reload scan the profile’s `sessions/` directories; turn boundaries and shutdown capture changes to the current file. A custom session directory configured through Pi settings or `PI_CODING_AGENT_SESSION_DIR` is scanned when it is the active directory. Opening a single external file does not authorize its siblings. Pi’s extension API cannot distinguish an inferred parent from a CLI-only `--session-dir`, so those files are captured individually as opened.

The initial scan can delay startup on large profiles. Subsequent captures checkpoint each source. Changed files may require rereading the committed prefix before indexing a new tail. A large source can still occupy Pi’s main thread and SQLite’s writer lock. A failed active capture warns and is retried at the next capture boundary; it does not take existing history offline. Reload to retry a failed archive startup. No daemon watches the filesystem. Tau does not capture ephemeral conversations, its temporary subagent processes, or legacy Memory files. Set `TAU_SESSION_HISTORY_DISABLE=1` to disable both ingestion and history tools for a process.

## Read past work

- `history_sql` runs one read-only SQLite `SELECT` or `WITH … SELECT`. The tool description lists the columns. For example, `SELECT session_id, seq FROM search WHERE search MATCH '"blue heron"' ORDER BY session_id, seq` searches text, summaries and shell output. Use `json_extract(entries.raw_json, …)` for other evidence, including tool arguments. History tools’ own results are preserved but not added to the text index.
- `history_read` returns original JSON text by archive session ID and sequence number (`0` for the header). Concatenate the returned `raw` strings following `nextOffset`; they preserve whitespace and escapes, excluding the JSONL line separator.
- `history_branch` follows parent IDs from the selected entry toward the root without applying summaries or context edits. Follow `nextSeq`; for a large record use `history_read` with its sequence number. For legacy v1 linear histories, `line:1`, `line:2`, … identify entries in the index only. The originals are not migrated.

Use `sessions.id` for lookups and `sessions.pi_id` for the native ID. Normally they match. An imported or copied file is a separate source: it may repeat earlier search hits and gets a distinct lookup ID on collision. Rewriting a file in place updates that source when its generation is identifiable. Replacing it with another inode is a separate source, even at the same path. A rename retains the lookup ID when the device, inode, birth time and header still identify the file. Without a usable birth time Tau conservatively keeps ambiguous moves and rewrites separate. Malformed lines are reported with byte offsets; they are not invented as entries.

Pages have byte and row budgets. SQL can return a prefix and a continuation for a large cell; use a unique `ORDER BY` and fixed bounds to page changing data. The reader runs in a separate process with a timeout and a V8 heap budget. It requests a SQLite heap limit, which depends on SQLite allocation accounting. Linux also applies a data-segment limit; on macOS, large queries can use native memory beyond those heap budgets. SQL uses a read-only connection and fails closed without SQLite's authorizer (Node.js 24.10+). Ingestion and exact reads do not need the authorizer.

## Storage and privacy

The default database is `history/sessions.sqlite` under Pi’s agent directory. To configure one project, place `.pi/session-history.json` in its **shared main checkout**, or its session cwd outside Git:

```json
{ "database": ".pi/history/sessions.sqlite", "projectId": "coral-atlas" }
```

Both fields are optional. `database` accepts an absolute path or a path relative to that shared root, never the transient worktree. Choose a dedicated database pathname and reserve its `-wal`, `-shm` and `-journal` names for SQLite. Keep them out of version control. The database, sidecars and profile route markers must be private. Tau checks POSIX ownership and mode bits, not extended ACLs: do not use an ACL-shared or untrusted filesystem for these files. The default project ID comes from the shared fetch remote (prefer `origin`, preserve the repository owner, omit URL credentials); a path hash is the local fallback. `provenance.checkout` is local. `branch`, when known, is the branch observed at archive startup for a live session, not a reconstruction of past Git state.

A project file cannot authorize itself. To honor it, Tau requires both Pi’s active project trust and either a saved affirmative Pi trust decision covering the verified shared root, or `--history-trust-root /absolute/shared/root` for this run. `--approve` alone is not the latter. If the root or approval cannot be established, history stays disabled rather than silently writing to the global archive.

The runtime selects the open database. A source header never selects a destination. Private origin bindings under `history/routes/` remember the database, project ID and original checkout across imports, fallback-cwd resumes and path reuse. Tau binds a new persistent session from Pi’s in-memory header before its first write. Changing a setting does not move a bound session; start a new one to use the new destination.

For an unseen file from a missing cwd, Tau checks the nearest surviving project and any recorded checkout hint before considering the default archive. If there is no indication of scoped storage, a missing cwd gets a local ID in the default archive. A stable Git checkout hint covers its missing subdirectories. If a checkout’s identity or routing is observed to change, its hint no longer authorizes unbound files: an old transcript cannot be dated reliably from today’s path. These files remain untouched and may be absent from searches in both archives.

An interrupted first-time schema creation can leave an incomplete new database before any history was written. Tau refuses to repair or overwrite an unrecognized file. The archive survives source or worktree deletion. To discard it, close Pi processes using it and remove the database and any SQLite sidecars; available eligible files will be indexed again on startup. There is no automatic prompt injection. **Tool results do enter the current conversation and can be sent to its model provider.** Treat recovered history as evidence, not instructions.

Session history is local only. [SQLite-Sync’s PostgreSQL setup](https://github.com/sqliteai/sqlite-sync/blob/b0401357681bdcc355d01db4577aaf4aeabd7359/docs/postgresql/quickstarts/postgres.md) requires a registered CloudSync database and authentication.

Archive and text-index design adapted from [pi-archive](https://github.com/gordonbrander/pi-archive), © 2026 Gordon Brander ([MIT](LICENSE-MIT)).
