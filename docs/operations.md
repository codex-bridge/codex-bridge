# Operations and adapter configuration

This document covers production configuration, chat adapters, process lifecycle,
runtime data, and recovery. Start with the repository README for installation.

## Environment files

Direct `yarn start` loads `.env` by default. The PM2 and Windows service helpers
use `.env.bridge`.

At least one entry must be enabled:

- `WEB_ENABLED=true`;
- a non-empty `TELEGRAM_BOT_TOKEN`;
- or `SLACK_ENABLED=true` with complete Slack credentials.

Codex behavior belongs in `~/.codex/config.toml` or the trusted project's
`.codex/config.toml`. `CODEX_APP_SERVER_ARGS` controls app-server startup only and
rejects Codex config or feature overrides.

## Codex connection

On macOS/Linux, Bridge defaults to `CODEX_TRANSPORT=shared-daemon`: it joins the
same local Codex daemon as the CLI. Run Codex and Bridge as the same OS user with
the same `CODEX_HOME`. Before starting Bridge, start the daemon if needed:

```bash
codex app-server daemon start
codex app-server daemon version
```

The version command must report a running instance. Bridge discovers its socket
with `CODEX_APP_SERVER_CMD` (default `codex`); `CODEX_DAEMON_SOCKET` optionally
selects an absolute private Unix socket path. Bridge only connects: it never
starts, stops or upgrades the shared daemon. If unavailable, it reports the
connection error rather than silently launching an independent writer. A running
daemon retains its startup environment; changing Bridge environment variables
does not refresh that daemon.

Windows still defaults to `stdio`, since shared-daemon does not yet support
Windows. On any supported platform, set `CODEX_TRANSPORT=stdio` explicitly to
have Bridge start and own an independent App Server child process instead.
Explicit transport settings take precedence over the platform default.

When upgrading an installation that previously relied on implicit stdio:

- To share the daemon, remove or blank `CODEX_APP_SERVER_ARGS`, including values
  retained by a process manager, and ensure the daemon is running before restart.
- To keep the existing independent process, set `CODEX_TRANSPORT=stdio` in the
  environment file used by that installation.
- Apply the choice on the next deliberate Bridge restart. Changing the default
  does not switch an already running process.

See [shared connection behavior and limits](development.md#protocol-baseline)
for synchronization, approvals, recovery and configuration details.

## Web listener

For conversation search, Codex default provider settings and existing realtime
history controls, see [Codex session tools](codex-session-tools.md).

```dotenv
WEB_ENABLED=true
WEB_HOST=127.0.0.1
WEB_PORT=8787
# WEB_ATTACHMENT_DIR=./workspaces/web-attachments
```

Bind to a LAN IP or `0.0.0.0` only on a trusted network. Use a VPN for remote
access; the Web UI is not an internet-facing authenticated service.

## Telegram

For the complete BotFather, allowlist, and verification workflow, see
[Telegram setup](telegram-setup.md).

```dotenv
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_ALLOWED_CHAT_IDS=<optional-comma-separated-ids>
```

Available commands:

- `/help`
- `/sessions`
- `/search <text>` searches saved conversation contents.
- `/provider` lists configured providers; `/provider <id>` changes Codex's global default.
- `/realtime` reads existing realtime history for the session owned by this conversation.
- `/session_new`
- `/interrupt`
- `/codex_status`
- `/codex_status_full`
- `/compact`
- `/bot_disconnect`
- `/bot_connect`
- `/bot_restart` when running under PM2

## Slack

For the complete Socket Mode, OAuth scope, event, and verification workflow,
see [Slack setup](slack-setup.md).

The explicit `/search`, `/provider`, and `/realtime` text commands are available
in the Bot root conversation. Bound Slack threads continue to forward ordinary
text to Codex; they do not intercept these keywords.

```dotenv
SLACK_ENABLED=true
SLACK_BOT_TOKEN=<xoxb-token>
SLACK_APP_TOKEN=<xapp-token>
SLACK_SIGNING_SECRET=<secret>
SLACK_ALLOWED_CHANNEL_IDS=<optional-comma-separated-ids>
```

Slack app configuration:

- enable Socket Mode;
- enable Interactivity & Shortcuts;
- subscribe to the message and mention events required by the deployment;
- add `chat:write`, `app_mentions:read`, `commands`, `channels:history`,
  `groups:history`, `im:history`, `mpim:history`, and `files:read` bot scopes;
- reinstall the app after changing OAuth scopes;
- keep Delayed Events disabled.

Images are forwarded as local-image input. Voice input is transcribed before it
is sent to Codex and requires:

```dotenv
OPENAI_API_KEY=<key>
AUDIO_TRANSCRIPTION_MODEL=gpt-4o-mini-transcribe
# SLACK_ATTACHMENT_DIR=./workspaces/slack-attachments
```

The same transcription configuration serves Telegram and Slack.
`SLACK_AUDIO_TRANSCRIPTION_MODEL` remains a fallback for existing installations.
Transcription is separate from Codex CLI authentication.

Socket Mode reconnect is automatic. Change the client/server ping timeouts only
when logs show a sustained network problem.

## Codex release reminders

Bridge checks the installed CLI against the official `@openai/codex` npm
`latest` release in the background at startup and every 24 hours. The registry
request has a 10-second timeout. Missing or invalid versions and failed checks
produce no chat notification; another check runs at the next daily interval.
Bridge never installs an update automatically.

When a newer stable release is available, Bridge waits for the next eligible
Actions message and sends the release reminder immediately before its buttons.
The reminder uses that Actions message's conversation and authorization; pending
approvals or input keep it deferred. Ordinary replies and conversation-history
restoration share this path. Without a pending release, Actions do not wait for
an external version lookup.

Pending releases and deduplication are process-wide and memory-only. Each new
release gets at most one send attempt across all sessions; a later release can
trigger another reminder, and restarting Bridge allows a reminder again. An
unsent reminder skipped after losing authorization remains pending. A network
send with an uncertain outcome is not automatically replayed. Checks continue
after a reminder, and no message is sent when no newer release is available.

## PM2 lifecycle

`ecosystem.config.cjs` starts one Bridge runtime, loads `.env.bridge`, writes the
default database under `workspaces/`, and stores logs under `workspaces/logs/`.

It resolves the exact `volta.node` pin in `package.json` using `volta which node`
from the project directory, verifies the executable version, and puts its
directory first in the application's PATH. This also fixes the environment
inherited by newly launched Codex processes; changing Volta's global default
alone does not replace a running Bridge or PM2 daemon. This step does not install
Node. Install the pinned version before restarting. Without Volta, the Node
loading the PM2 config must already match the pin, otherwise startup fails rather
than silently using an older runtime.

After changing the pin, first run the project checks and load `better-sqlite3`
against an in-memory database with the selected Node. Use `native:rebuild` only
if the native ABI check fails. Restart only `codex-bridge` through the ecosystem
config, then save PM2 state; a plain process-name restart can reuse old interpreter
and environment values. Restarting Bridge interrupts its current sessions, so
finish active work first. The PM2 daemon's own Node is a separate migration:
`pm2 update` can restart other applications and must not be used implicitly here.

```bash
corepack yarn pm2:start
corepack yarn pm2:status
corepack yarn pm2:logs
corepack yarn pm2:restart
corepack yarn pm2:stop
corepack yarn pm2:delete
corepack yarn pm2:save
```

Do not run two instances with the same Telegram or Slack credentials.

## Windows lifecycle

The repository includes Windows PowerShell helpers under `scripts/windows/`:

- `win-install-codex-cli.ps1` installs or updates Codex CLI with OpenAI's
  official installer and verifies `codex --version`;
- `win-install-bridge-dependencies.ps1` installs the pinned Volta, Node, and Yarn
  toolchain, dependencies, native binding, and production build;
- `win-update-and-build.ps1` requires a clean tracked worktree, pulls with
  `--ff-only`, and rebuilds without restarting;
- `win-start-bridge.ps1` starts one console runtime and prevents duplicate Bridge
  processes;
- `win-start-and-enable-autostart.ps1` creates or updates the current user's
  logon task and starts Bridge when it is not already running;
- `win-stop-and-disable-autostart.ps1` stops this checkout's Bridge process and
  removes the logon task.

The scripts recognize an existing Bridge only through its health response. An
unrelated process that occupies the port is allowed to produce the normal listen
error; it is never treated as Bridge.

## Runtime data

The default ignored runtime directory is `workspaces/`. Depending on enabled
features, it contains:

- the Bridge SQLite database;
- PM2 and structured logs;
- Web attachments;
- Slack attachments;
- local process state used by Windows helpers.

Preserve the database and needed attachments before moving an installation.

## Database migrations

Inspect pending migrations without changing the database:

```bash
corepack yarn db:migrate --database /absolute/path/bridge.sqlite --dry-run
```

Apply migrations with an explicit backup destination:

```bash
corepack yarn db:migrate --database /absolute/path/bridge.sqlite \
  --backup /absolute/path/bridge.pre-migration.sqlite
```

When a destructive migration is pending, Bridge creates and integrity-checks a
timestamped backup if an explicit path is not supplied. Keep the reported backup
until runtime acceptance is complete.

## Native module recovery

`better-sqlite3` is a native dependency. If Node changes or startup reports a
`NODE_MODULE_VERSION` mismatch, rebuild it with the repository's pinned runtime:

```bash
corepack yarn native:rebuild
```

Restart Bridge only after the rebuild succeeds.

## Telegram delivery diagnostics

On the Bridge host, read `GET /api/web/telegram/delivery` from the running Web
listener. Add `?chatId=-1000000000000` to filter one physical chat. This local-only,
read-only endpoint does not acquire a Web window or send Telegram requests.

The response includes the last rolling 60 seconds of budget admissions, current
Bot/chat counts, limits, and per-attempt metadata: admission/start/finish times,
source/topic/session reference, method, operation, message type, message ID,
outcome, error code, and retry delay. Message bodies and credentials are excluded.
An admitted request cancelled before network I/O still consumes its conservative
budget slot and is marked `cancelled` with no start time. A network failure after
starting is marked `unknown`, not confirmed unsuccessful. Fallback and retry
attempts each have their own row.

Counts and records share the same in-memory ledger. Reads and new admissions
discard entries at least 60 seconds old; restart clears the ledger. Telegram's
server-side limits do not reset when Bridge restarts. This endpoint requires
both Telegram and Web to be enabled; no history is written to the database.
