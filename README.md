# Codex Bridge

[Simplified Chinese](README.zh-CN.md)

Codex Bridge lets you continue the same local Codex sessions from Telegram
or a browser. It runs beside Codex CLI, connects through the official
Codex App Server protocol, and coordinates which client currently controls each
session.

![Telegram group with separate topics for Codex sessions. The Search API topic shows a worklog, test results and Go, Next and Help buttons.](docs/images/telegram-topics.png)

*Simulated conversations with fictional projects. [Set up group topics](docs/telegram-setup.md#group-topics) to work on multiple sessions in parallel.*

The project is designed for self-hosted, single-user or trusted-team use. Codex
still owns authentication, models, permissions, skills, MCP servers, and project
configuration. Bridge only adds more ways to reach the local runtime.

Codex Bridge has been developed since March 2026 and went through more than 650
commits before its first public release.

## What it does

- Continues existing Codex sessions from Telegram or a LAN browser.
- Switches projects and sessions without interrupting work already running.
- Shows replies, workflow activity, approvals, questions, MCP input requests,
  and supported attachments.
- Sends local files requested from Codex back to the current Telegram chat
  or topic. See [file delivery](docs/file-delivery.md).
- Coordinates session ownership so clients do not silently drive the same
  session at once.
- Stores Bridge routing state and message metadata in a local SQLite database.

## Supported clients

| Client | Main use | Current support |
| --- | --- | --- |
| Telegram | Chat and parallel sessions | Private chats, group topics, images, optional audio transcription, summaries and approvals. |
| Web | Browser workbench | Projects, sessions, messages, image uploads, approvals and connection takeover. |

Follow the [Telegram setup guide](docs/telegram-setup.md) to connect a bot.
Telegram and Web can run independently or share one Bridge process and Codex runtime.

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
- Enable Telegram, Web or both.

## Set up with Codex

For guided setup instead of the manual steps below, clone this repository, open
Codex in its directory, and paste:

<details>
<summary>Copy the setup prompt</summary>

```text
Help me configure and run Codex Bridge so I can chat with Codex on Telegram.
Read README.md, docs/telegram-setup.md, docs/operations.md, package.json and
.env.example first. Use the Windows helpers when applicable.

Check my OS, the pinned Node/Yarn versions, and Codex CLI compatibility and
authentication. On macOS/Linux, use the default shared-daemon connection and
check that the local Codex daemon is running; on Windows, keep stdio. Explain
missing startup prerequisites instead of silently changing the connection mode.
Reuse my existing Codex configuration; if login or a credential
is needed, guide me through it without asking me to paste secrets into chat.
Install missing project dependencies and build both the backend and Web UI.

Guide me through BotFather and entering TELEGRAM_BOT_TOKEN locally. Help me
restrict TELEGRAM_ALLOWED_CHAT_IDS to my chat before starting. Explain that an
empty list allows every chat. Never print the token. Use .env for direct starts
or .env.bridge for the repository's process helpers. If Web is enabled, keep
it on loopback unless I approve LAN access. Never expose it to the public internet.
Preserve existing configuration and data. Ask before changing a running installation,
installing system tools or changing firewall, certificate trust or autostart settings.

Start a single Bridge instance and check for app.telegram.ready. Guide me through
/help and /sessions, then have me confirm a reply in the same chat or topic.
Distinguish service startup from a verified conversation. Report any blockers
and tell me how to stop and restart Bridge.
```

</details>

## Quick start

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

4. For a fresh installation, copy the example configuration.

   ```bash
   cp .env.example .env
   ```

   Follow [Telegram setup](docs/telegram-setup.md) to create a bot, set
   `TELEGRAM_BOT_TOKEN` and restrict `TELEGRAM_ALLOWED_CHAT_IDS`. A blank
   allowlist accepts every chat. Set `WEB_ENABLED=false` for Telegram alone.
   For Web alone, leave the example unchanged.

5. Start Bridge:

   ```bash
   corepack yarn start
   ```

6. If you enabled Telegram, send `/help`, then `/sessions`. Select or create a
   session and confirm that your first reply arrives in the same chat or topic.
   For Web, follow the steps below.

## Use the Web workbench

If Web is enabled, open <http://127.0.0.1:8787/>.

For LAN access, change `WEB_HOST` to the machine's LAN IP or `0.0.0.0`, then
open the same port from another trusted device. Current host validation accepts
IP addresses and `localhost`, not custom DNS hostnames.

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
  controlling entry at a time across Telegram chats, topics and Web.
- Acquiring a session restores up to five recent user/assistant messages.
  Temporary progress statistics are not a complete conversation archive.
- Send `go` or `g` to continue within the agreed scope. Send `next` or `n` to
  ask for a progress summary, options and a recommendation before proceeding.
  Use either shortcut on its own, in any letter case.
- Go / Next buttons in Telegram leave a standalone User message in the
  conversation. Typed messages and reflected Codex inputs are not echoed twice.
- Shared-mode reconnects restore running sessions and eligible idle sessions used
  within the last 24 hours. Selection and saved messages count as usage. Older idle
  sessions wait for explicit activation; existing subscriptions do not expire on a timer.
- Web shows live workflow activity. Telegram shows phase summaries and limits
  Run to execution statistics. Working combines routine changes at least 30
  seconds apart and skips clock-only refreshes.
- Quota reminders are tracked separately by reset time. Ordinary updates are
  combined before Actions; exhausted limits are reported immediately.
- Consecutive subdued Telegram workflow records share a Worklog card with counts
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

## Enable Telegram

| Approve a command once | [Receive a file from Codex](docs/file-delivery.md) |
| --- | --- |
| ![Simulated approval to start a local test server, with Approve Once, Decline and Cancel options.](docs/images/telegram-approval.png) | ![Simulated request for release notes and the PDF returned in the same topic.](docs/images/telegram-file.png) |

Use `.env` for direct starts or `.env.bridge` for PM2 and the Windows helpers.
Follow [Telegram bot setup](docs/telegram-setup.md) for BotFather, chat IDs,
group topics, supported attachments and size limits.

- Set `TELEGRAM_BOT_TOKEN` and restrict access with `TELEGRAM_ALLOWED_CHAT_IDS`.
- For voice notes and audio files, set `OPENAI_API_KEY` and optionally
  `AUDIO_TRANSCRIPTION_MODEL` (default `gpt-4o-mini-transcribe`). Transcription
  uses a separate API from Codex CLI authentication. Images require no extra key.

Models, providers, reasoning effort, approval policy, sandbox, service tier,
personality, skills, MCP, and feature flags remain Codex configuration. Set them
in `~/.codex/config.toml` or the trusted project's `.codex/config.toml`.

## Windows setup

Run these helpers from the repository root with Windows PowerShell 5.1 or newer:

```powershell
.\scripts\windows\win-install-codex-cli.ps1
.\scripts\windows\win-install-bridge-dependencies.ps1
Copy-Item .env.example .env.bridge
# Configure Telegram in .env.bridge before starting.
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
same Telegram bot token.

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
