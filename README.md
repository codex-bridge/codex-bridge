# Codex Bridge

[Simplified Chinese](README.zh-CN.md)

Codex Bridge lets you continue the same local Codex sessions from a browser,
Telegram, or Slack. It runs beside Codex CLI, connects through the official
Codex App Server protocol, and coordinates which client currently controls each
session.

The project is designed for self-hosted, single-user or trusted-team use. Codex
still owns authentication, models, permissions, skills, MCP servers, and project
configuration. Bridge only adds more ways to reach the local runtime.

Codex Bridge has been developed since March 2026 and went through more than 650
commits before its first public release.

## What it does

- Continues existing Codex sessions from a LAN browser, Telegram, or Slack.
- Switches projects and sessions without interrupting work already running.
- Shows replies, workflow activity, approvals, questions, MCP input requests,
  and supported attachments.
- Sends local files requested from Codex back to the current Telegram chat/Topic
  or Slack thread. See [file delivery](docs/file-delivery.md).
- Coordinates session ownership so clients do not silently drive the same
  session at once.
- Stores Bridge routing state and message metadata in a local SQLite database.

## Supported clients

| Client | Main use | Current support |
| --- | --- | --- |
| Web | Primary workbench | Projects, sessions, messages, image uploads, approvals, and connection takeover. |
| Telegram | Mobile and parallel sessions | Multiple sessions in one group through separate topics, plus private chats, images, optional audio transcription, summaries, and approvals. |
| Slack | Team chat | Thread-aware routing, approvals, images, and optional voice transcription. |

Web can run by itself. Telegram and Slack are optional adapters. All enabled
clients share one Bridge process and one Codex runtime.

A Telegram group with Topics enabled can chat with multiple sessions at the same
time: each topic selects and controls its own session. Ownership is enforced per
session, not across the entire group.

## Compatibility

Codex App Server schemas are version-specific. The Bridge baseline verified on
2026-12-12 UTC is:

**Latest verified Codex CLI baseline: `0.177.3`.**

| Component | Supported range | Verified version |
| --- | --- | --- |
| Codex CLI | `>=0.177.3 <0.178.0` (recommended) | `0.177.3` |
| Node.js | `>=22.23.5 <23` | `22.23.5` |
| Yarn | `4.8.x` | `4.8.1` |

Use the Node and Yarn versions pinned in `package.json`. The recommended Codex
range follows the verified `0.177` protocol family; only `0.177.3` was tested.
Older versions and other providers are not covered by a blanket compatibility
guarantee. See [verification scope and known limits](docs/codex-compatibility.md)
and [runtime setup](docs/operations.md#pm2-lifecycle).

Official references: [install Codex CLI](https://developers.openai.com/codex/cli/)
and [Codex App Server](https://developers.openai.com/codex/app-server/).

## Security model

The Web UI has no user-account or internet-facing authentication layer. Bind it
to loopback or a trusted LAN address. Use your own VPN for remote access, and do
not expose Bridge directly to the public internet.

Report vulnerabilities through the process described in
[SECURITY.md](SECURITY.md).

Browser connection rights and Codex session ownership are separate. Only one
browser window holds the Web connection at a time, and only the client that owns
a session can read its conversation or act on it.

## Prerequisites

- Codex CLI installed and authenticated for the OS user that runs Bridge.
- On macOS/Linux, a running local Codex daemon (the default connection).
  Windows uses an independent App Server through stdio.
- Git.
- The Node and Yarn versions pinned in `package.json`; Volta is recommended.
- At least one enabled client: Web, Telegram, or Slack.

## Set up with Codex

For guided setup instead of the manual steps below, clone this repository, open
Codex in its directory, and paste:

<details>
<summary>Copy the setup prompt</summary>

```text
Help me configure and run Codex Bridge so I can chat with Codex in a browser.
Read README.md, package.json, .env.example, and docs/operations.md first; use
the repository's Windows helpers when applicable.

Check my OS, the pinned Node/Yarn versions, and Codex CLI compatibility and
authentication. On macOS/Linux, use the default shared-daemon connection and
check that the local Codex daemon is running; on Windows, keep stdio. Explain
missing startup prerequisites instead of silently changing the connection mode.
Reuse my existing Codex configuration; if login or a credential
is needed, guide me through it without asking me to paste secrets into chat.
Install missing project dependencies and build both the backend and Web UI.

Configure Web only, with Telegram and Slack disabled. Use .env for a direct
start or .env.bridge for the repository's process helpers. Default to
127.0.0.1:8787; ask before enabling LAN access. Never expose this unauthenticated
service to the public internet. Preserve existing configuration and data; ask
before changing a running installation, installing system tools, or modifying
firewall, certificate trust, or autostart settings.

Start Bridge without launching a duplicate instance, keep it running after
setup, and check /api/web/health and that the Web page loads. Report any blocker
instead of claiming success from the health endpoint alone. Give me the exact
URL and stop/restart instructions, and open the page if possible. Explain how
to connect this browser window, add a project directory, and create or select
a session and explicitly take control so I can send my first message.
```

</details>

## Quick start: Web only

1. Install Codex CLI using the [official instructions](https://developers.openai.com/codex/cli/),
   run `codex`, and complete authentication. On macOS/Linux, ensure the shared
   daemon is running before starting Bridge:

   ```bash
   codex app-server daemon start
   codex app-server daemon version
   ```

   Windows uses stdio by default. To use an independent App Server on macOS/Linux,
   set `CODEX_TRANSPORT=stdio`. See [connection setup and migration](docs/operations.md#codex-connection).

2. Clone this repository and enter its directory:

   ```bash
   git clone https://github.com/codex-bridge/codex-bridge.git
   cd codex-bridge
   ```

3. Install dependencies and build the backend and Web UI:

   ```bash
   corepack yarn install --immutable
   corepack yarn build
   ```

4. Copy the example configuration. It enables only the Web workbench on
   `127.0.0.1:8787`:

   ```bash
   cp .env.example .env
   ```

5. Start Bridge:

   ```bash
   corepack yarn start
   ```

6. Open <http://127.0.0.1:8787/>.

For LAN access, change `WEB_HOST` to the machine's LAN IP or `0.0.0.0`, then
open the same port from another trusted device. Current host validation accepts
IP addresses and `localhost`, not custom DNS hostnames.

## Use the Web workbench

1. Connect this browser window to the Bridge service.
2. Add an existing project directory from the Bridge machine.
3. Create or select a session, then explicitly take control.
4. Send a message, upload images, or respond to approval, question and MCP cards.

Only one browser window holds the Web connection at a time. Another window can
explicitly take over; the previous window loses access. Session selection stays
in the URL across refreshes without silently claiming control. The session menu
also lets you release ownership back to external Codex when Bridge permits it.

## Conversation behavior

- Switching sessions does not interrupt accepted work. A session has one
  controlling entry at a time across Web, Slack threads and Telegram topics.
- Acquiring a session restores up to five recent user/assistant messages.
  Temporary progress statistics are not a complete conversation archive.
- Go / Next buttons in Slack and Telegram leave a standalone User message in the
  conversation. Typed messages and reflected Codex inputs are not echoed twice.
- Shared-mode reconnects restore running sessions and eligible idle sessions used
  within the last 24 hours. Selection and saved messages count as usage. Older idle
  sessions wait for explicit activation; existing subscriptions do not expire on a timer.
- Web retains live workflow activity. Slack and Telegram show phase-end
  summaries, with Run limited to execution statistics, and coalesces Working
  status changes at a minimum 30-second interval; the clock does not refresh
  continuously.
- Quota reminders are tracked separately by reset time. Ordinary updates are
  combined before Actions; exhausted limits are reported immediately.
- Consecutive subdued Slack and Telegram workflow records share a Worklog card with counts
  for earlier phases and details for the latest phase. Hook, quota and other
  notices retain their contents in separate Status cards. The first entry is sent
  immediately; Telegram delivery pressure delays later updates. Replies and interactive
  prompts remain separate. Restart freezes old temporary cards and drops their pending updates;
  new events open fresh cards with fresh statistics. Conversation and task state
  are retained.
- Successful automatic approval reviews stay quiet. Review problems, approval
  requests and questions remain visible. MCP connection status appears as a
  separate subdued message before Actions, once per changed session state.
  Codex release reminders also appear before eligible Actions.

## Enable Telegram or Slack

Use `.env` for direct starts, or `.env.bridge` with the PM2 and Windows service
helpers.

Detailed setup:

- [Telegram bot setup](docs/telegram-setup.md)
- [Slack app setup](docs/slack-setup.md)

Telegram:

- Set `TELEGRAM_BOT_TOKEN`.
- Optionally restrict access with `TELEGRAM_ALLOWED_CHAT_IDS`.

Slack:

- Set `SLACK_ENABLED=true`.
- Set `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, and `SLACK_SIGNING_SECRET`.
- Optionally restrict channels with `SLACK_ALLOWED_CHANNEL_IDS`.

For optional voice/audio transcription on either Telegram or Slack, set
`OPENAI_API_KEY` and optionally `AUDIO_TRANSCRIPTION_MODEL` (default:
`gpt-4o-mini-transcribe`). This uses a separate transcription API, independently
of Codex CLI authentication. Image input does not require this key. The setup
guides document supported file types and size limits.

Models, providers, reasoning effort, approval policy, sandbox, service tier,
personality, skills, MCP, and feature flags remain Codex configuration. Set them
in `~/.codex/config.toml` or the trusted project's `.codex/config.toml`.

## Windows setup

Run these helpers from the repository root with Windows PowerShell 5.1 or newer:

```powershell
.\scripts\windows\win-install-codex-cli.ps1
.\scripts\windows\win-install-bridge-dependencies.ps1
Copy-Item .env.example .env.bridge
.\scripts\windows\win-start-bridge.ps1
```

Additional helpers:

- `win-update-and-build.ps1`: fast-forward the checkout and rebuild.
- `win-start-and-enable-autostart.ps1`: start Bridge and create or update the
  current user's logon task without starting a duplicate process.
- `win-stop-and-disable-autostart.ps1`: stop this checkout's Bridge process and
  remove its logon task.

## Run in the background

On macOS or Linux, PM2 is an optional process manager. Copy the configuration to
`.env.bridge`, install PM2 separately, then run:

```bash
corepack yarn pm2:start
corepack yarn pm2:status
corepack yarn pm2:logs
```

Use `corepack yarn pm2:restart`, `corepack yarn pm2:stop`, or `corepack yarn
pm2:delete` for lifecycle operations. Do not run two Bridge instances with the
same Telegram or Slack credentials.

## Update an installation

```bash
git pull --ff-only
corepack yarn install --immutable
corepack yarn build
```

Restart the service only after the build succeeds. On Windows, the equivalent
helper is `scripts/windows/win-update-and-build.ps1`; it builds but does not
restart Bridge.

The default connection on macOS/Linux is now shared-daemon. Existing implicit
stdio installations should follow the [connection migration steps](docs/operations.md#codex-connection)
before restarting; explicit `CODEX_TRANSPORT=stdio` preserves the old mode.

If Node changes or startup reports a `NODE_MODULE_VERSION` mismatch, run:

```bash
corepack yarn native:rebuild
```

## Data and backups

Runtime data is stored under the ignored `workspaces/` directory by default.
Preserve the SQLite database and needed attachments before moving or replacing
an installation.

Bridge creates an integrity-checked SQLite backup before destructive migrations.
Inspect pending migrations without changing the database:

```bash
corepack yarn db:migrate --database /absolute/path/bridge.sqlite --dry-run
```

Keep any reported migration backup until runtime acceptance is complete.

## More documentation

- [Web API and behavior](docs/web-api.md)
- [Operations and adapter configuration](docs/operations.md)
- [Development and protocol verification](docs/development.md)

## License

[MIT](LICENSE)

Contributions are accepted under the same license; see
[CONTRIBUTING.md](CONTRIBUTING.md).

Codex Bridge is an independent community project. It is not affiliated with,
endorsed by, or sponsored by OpenAI.
