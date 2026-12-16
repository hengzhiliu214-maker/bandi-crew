# Local Data Directory

Orbit is local-first. It stores product data on your machine under `~/.orbit`
and does not require a hosted service for workspaces, conversations, messages,
agent configuration, attachments, sessions, or terminal transcripts.

On Windows, the directory is usually:

```text
C:\Users\<you>\.orbit
```

On macOS and Linux, the directory is usually:

```text
/Users/<you>/.orbit
/home/<you>/.orbit
```

Orbit creates this directory when it first needs to persist local data. If it
does not exist yet, start Orbit once and create a workspace.

## What Is Stored

The data directory is organized by data type and workspace id:

```text
~/.orbit/
  workspaces/<workspace-id>/workspace.json
  workspaces/<workspace-id>/agents.json
  workspaces/<workspace-id>/agent-model-state.json
  workspaces/<workspace-id>/config.json
  conversations/<workspace-id>/conversations.json
  conversations/<workspace-id>/<conversation-id>/messages/manifest.json
  conversations/<workspace-id>/<conversation-id>/messages/<YYYY-MM-DD>.ndjson
  conversations/<workspace-id>/<conversation-id>/attachments/<attachment-id>.<ext>
  conversations/<workspace-id>/<conversation-id>/attachments/index.json
  sessions/<workspace-id>/<runtime>/<conversation-id>/<agent-id>.json
  transcripts/<workspace-id>/<conversation-id>/<agent-id>/<YYYY-MM-DD>-<sequence>.log
  tmp/attachments/<workspace-id>/<conversation-id>/<draft-id>/<draft-id>.<ext>
  last-active.json
```

`<runtime>` is one of `claude-code`, `codex`, or `codebuddy`. Session files
record the ACP session id and transport metadata used to resume that
employee's backend session. Attachments live under
`conversations/.../attachments` once a message is sent; uploads waiting in
the composer are drafts under `tmp/attachments` (one directory per draft) and
are removed when they are sent or deleted.

Attachments support images (`png`/`jpg`/`webp`) and files (`pdf`, `txt`,
`md`, and common code/config source files). Every other extension is rejected
at upload, including executables, shell scripts, and archives (`exe`, `sh`,
`bat`, `zip`, …); source and config files such as `js`, `py`, `rb`, and `php`
are accepted as text attachments. Each file is limited to 5 MB, a single
message carries at most 5 attachments, and their combined size is capped at
20 MB. Drafts that are neither sent nor deleted expire after one hour, and each
conversation keeps at most 20 pending drafts.

Stored attachment files are named `<attachment-id>.<ext>`, so the name you
picked is only kept in the message history. `attachments/index.json` maps each
id back to that display name so downloads and previews do not have to read the
whole conversation history. It is derived data: Orbit rebuilds a missing entry
from the message history, and history retention prunes entries whose messages
are gone.

`agent-model-state.json` caches, per digital employee, the model choices
reported through ACP session config options. Discovery probes write the
runtime's available choices but no current employee-session value; a current
value is written only when that employee's real ACP session reports it. It is
runtime-derived state, not user configuration: model preferences chosen in the
settings UI are stored in `agents.json`, and this cache is rewritten by Orbit
whenever discovery or a real run reports a fresh snapshot.

The built-in supervisor shares one internal id across every conversation, so
its entry is keyed `supervisor:<conversation-id>` instead of a bare employee id.
Events still report `agentId: "supervisor"`, so no conversation can overwrite
another conversation's supervisor snapshot.

These files can contain project paths, conversation content, uploaded
attachments, digital employee configuration, ACP session records, runtime
activity, and terminal output. Treat `~/.orbit` as private user data.

Orbit does not copy your source repository into `~/.orbit`; workspace metadata
stores a pointer to the project path.

## What Message Shards Persist

Each agent reply message persists the final reply text, the final run status
and error summary, a compact ordered process timeline (`processTimeline`), and
the final plan snapshot (`plan`). The process timeline retains runtime-explicit
narration (excluding the final body and capped at 20,000 characters) plus the
tool-call and failure counts for each adjacent tool group. Raw tool names,
inputs, results, and high-frequency run logs stay in server memory and the open
page, and are not written to `~/.orbit`. After a page refresh the reply card
restores the final body, plan, ordered process narration, and compact tool-group
summaries without restoring raw tool details.

## Single writer and damaged data

The server takes an exclusive `.orbit-writer.lock` in the resolved data root
before writable startup, including migration, observation snapshots and cleanup.
Changing the port or using a path alias does not bypass it. An occupied port
does not authorize stopping another process. Only matching owners release the
lock on exit. After a crash, check the lock's host, PID, start time and token,
stop all launchers and confirm no writer remains before moving the stale lock
aside. A timeout alone is not proof. Older builds do not honor this lock.

Legacy migration logs each move or retained source. Only empty source directories
are removed. Resolve conflicts manually before retrying. A missing state file
can initialize a store; malformed critical files instead raise `ORBIT_DATA`.
Keep the original and compare against a verified offline copy. An invalid
message index, missing/unlisted shard, duplicate ID or ambiguous legacy copy
blocks writable recovery. A missing index can be rebuilt from intact shards
alone. Readable rows remain available in partially damaged histories. Before an
append, edit, restart rewrite or retention deletion, Orbit checks the entire
conversation. A bad row or count mismatch blocks the mutation, including writes
to a new day. Repair from a verified independent copy before reopening.

An existing settings file must contain a recognized, correctly typed field.
Use explicit defaults to reset settings, not an empty JSON object. Both snapshot
operations check critical state records and indexed histories before publishing;
they do not repair missing indexes or normalize the source.

## Verified offline copy (source checkout)

With all instances stopped, use explicit paths to create and restore into
**new**, separate directories. Example with a disposable data root:

```bash
node --import tsx scripts/data-snapshot.ts create /tmp/orbit-source /tmp/orbit-snapshot
node --import tsx scripts/data-snapshot.ts restore /tmp/orbit-snapshot /tmp/orbit-check
```

The script checks SHA-256 and file inventory before publishing the directory.
It copies Orbit workspace, conversation, legacy channel, control, transcript,
ACP session and root configuration state, not the actual project directories.
It excludes drafts, writer locks, temporary files and common authentication
filenames. Symlinks in the selected tree are rejected. This is a local copy
of user data, not a sanitized export or a semantic repair. Verify conversations,
attachments and pending decisions in the restored root before switching.

## Back Up Data

Stop Orbit before copying the data directory so message shards, transcripts,
and configuration files are not changing while the backup is made.

Windows PowerShell:

```powershell
Copy-Item -Recurse -Force "$HOME\.orbit" "$HOME\orbit-backup"
```

macOS or Linux:

```bash
cp -a "$HOME/.orbit" "$HOME/orbit-backup"
```

For a release candidate, keep the backup until you have confirmed that the new
version starts, lists your workspaces, opens recent conversations, and can run a
small test task.

## Restore Data

Stop Orbit, then replace `~/.orbit` with the backup copy.

Windows PowerShell:

```powershell
Rename-Item "$HOME\.orbit" "$HOME\.orbit.before-restore"
Copy-Item -Recurse -Force "$HOME\orbit-backup" "$HOME\.orbit"
```

macOS or Linux:

```bash
mv "$HOME/.orbit" "$HOME/.orbit.before-restore"
cp -a "$HOME/orbit-backup" "$HOME/.orbit"
```

Start Orbit again and confirm the expected workspace and conversation appear.
If the restored data is not correct, stop Orbit and move
`~/.orbit.before-restore` back to `~/.orbit`.

## Delete Or Reset Local Data

Stop Orbit before deleting data.

To reset all Orbit local data, delete `~/.orbit`. This removes all Orbit
workspace metadata, conversations, messages, agent settings, uploaded
attachments, session records, and terminal transcripts. It does not delete your
source repositories.

To remove one workspace from the UI, use the workspace delete action in Orbit.
Deleting a workspace removes that workspace's Orbit metadata, conversations,
sessions, attachments, and transcripts from `~/.orbit`, but it does not delete
the project directory itself.

To remove one conversation, use the conversation delete action in Orbit. This
removes the conversation metadata, messages, attachments, sessions, and
transcripts for that conversation.

Message shards and terminal transcripts older than the retention window are
reclaimed at startup. When a message shard is removed, the attachments that
only it referenced are removed with it; attachments still referenced by a
retained shard are kept. Set `ORBIT_HISTORY_RETAIN_DAYS` and
`ORBIT_TRANSCRIPT_RETAIN_DAYS` to change the windows. The check runs only for a
conversation that actually lost a shard in that pass. Attachments already
orphaned from an earlier version are
reclaimed the next time that conversation loses a shard, not in a one-off
sweep. Deleting the conversation removes them immediately.

## Release Verification

Before Orbit 1.0, verify the local data directory behavior in the release
checklist:

- Ordinary restarts preserve messages, sessions, workspace config, agent
  config, attachments, and terminal transcripts.
- Failed startup does not corrupt `~/.orbit`.
- Crash or kill during running and queued work does not leave tasks permanently
  stuck after restart.
- Deleting a workspace or conversation removes only the intended Orbit data and
  does not delete the source repository.

## Observation and service diagnostics

The LaunchAgent sets `ORBIT_SERVICE_LOG=1`. The server writes only time,
process ID and a fixed diagnostic code to `service-logs/orbit.ndjson`
under the selected data root. There are two rotated files (.1 and .2);
each file has a 1 MiB limit. Raw stdout, stderr, prompts, error text and
environment data are not copied into these files. This is separate from
conversation history and the event ledger. Existing installed agents keep
their old settings until replaced.

In `control/v1`, the observer snapshot marks interrupted work unknown at
restart, subject to the same 24-hour and record-count retention as other
terminal observations. The append-only event ledger uses the same sequence
decoder for reads and allocation. A torn record with a complete numeric
field reserves its slot; an ambiguous, repeated, descending or unsafe
sequence blocks further allocation without rewriting history. Readers
report bad lines. A service-log rotation never rotates this ledger.
