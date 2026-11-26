# Files from Codex

In a bound Telegram chat/Topic or Slack thread, ask Codex to send a local file,
for example: "Create the report and send me the PDF here."

Bridge supplies a short discovery command for that conversation. Only when a
file is needed does Codex fetch the complete sending instructions. It then
provides a local path and an optional caption; Bridge chooses the destination
from its own turn route.
Files are delivered as ordinary attachments, without conversion or external
hosting. The first release accepts one regular file per call, up to 50,000,000
bytes, and an optional caption of at most 1000 UTF-16 code units. Web file
output and native image-preview selection are not included.

## Requirements

- Bridge and the Codex execution environment must be able to read the same file
  on the same host. An absolute path inside a remote/container environment is
  not automatically a file on the Bridge host.
- Telegram needs no new bot scope. Group and Topic permissions still apply.
- Slack needs `files:write` in addition to the documented input scopes. Reinstall
  the Slack app after adding it. `files:read` is used to confirm the shared file's
  destination.
- Codex must be permitted to call a loopback HTTP endpoint. Network-disabled
  sandboxes block this; use Codex's normal approval process when applicable.
  Bridge does not change global permissions or network settings.

## Conversation and retry behavior

The command context is scoped to an accepted turn and its controlling entry.
Normal turns and in-flight follow-up messages receive a context. Native queued
turns cannot carry a new application context through `thread/queue/add`; send a
normal follow-up after the queued turn starts to obtain its own command. Bridge
does not append internal instructions to queued user messages. A pending
handoff preserves the current turn's destination. Selection changes, ownership
transfer, turn completion/interruption, expiration, and restart invalidate it.
Never reuse a command context from another turn.

The command reads the runtime `CODEX_THREAD_ID` supplied by Codex and checks it
against the context's native thread ID. It does not accept a session-ID command
option or fall back to another environment variable. A missing or mismatched
identity is rejected before contacting Bridge. Bridge independently checks the
caller thread ID against the bearer context before reading the file or returning
a cached result. Concurrent sessions therefore keep separate contexts and
request-ID histories, including when their request IDs happen to match.

This is an accidental-misrouting check, not process authentication: a local
client can deliberately forge its environment or HTTP headers. The bearer
credential remains the authorization boundary in Bridge's trusted-host model.
After upgrading from a context format without a thread ID, start a new normal
turn or send a normal follow-up to receive the current context.

Telegram uploads participate in the same physical-group budget, chronological
API queue, and rolling delivery diagnostics as other Telegram writes. File
uploads have a longer network deadline than small message writes.

Slack uploads bytes privately, then rechecks authorization before sharing the
file. It resolves the existing thread-continuation mapping and attempts recovery
only after a definite `thread_not_found` rejection. It never silently drops the
thread destination to send at channel root. Share metadata must confirm the
expected channel/thread before Bridge reports `sent`; delayed or unavailable
metadata produces `unknown`, even if the file is already visible in Slack.

Use a unique request ID for each intentional send. Repeating the same request ID
and arguments in the same live context returns the existing result, including
concurrent calls, failures and unknown outcomes. Changing the arguments for an
existing ID returns a conflict. Deduplication is in memory; it does not survive
restart, and old contexts cannot authorize new requests after restart.

Possible outcomes are `sent`, `failed`, and `unknown`. Network timeouts or
unconfirmed share destinations are not proof of failure. Check the chat before
requesting another send; do not bypass deduplication with a new request ID.
Sending a file never changes session ownership or falls back to another chat.

## Local command and API

The entry point is `scripts/send-file.mjs`, executed with Bridge's Node binary.
The normal `additionalContext` includes only a short discovery sentence and a
shell-quoted command with a private context-file path:

```text
node /path/to/bridge/scripts/send-file.mjs --context /private/context.json --help
```

`--help` calls the read-only `GET /api/agent/files/instructions` endpoint and
prints the complete sending command, limits, and identity/retry/sandbox rules.
It requires the same bearer, caller-session check, and active turn as sending.
The detailed instructions enter the model's tool output only when requested
and still occupy context once read. The saving is in the default injection.
It does not read an outgoing file, upload, allocate a new context, consume a
request ID, or use Telegram/Slack write quota. Missing or expired authorization
is rejected rather than guessing another conversation. A failed help request
reports that no file was sent.

After reading the instructions, Codex can send:

```text
node /path/to/bridge/scripts/send-file.mjs --context /private/context.json --path /path/report.pdf --request-id report-1 --caption "Report"
```

On Windows, Bridge supplies the corresponding PowerShell invocation. There is
no global "current session" environment variable. Context credentials are stored
in private temporary files, not in command arguments or Bridge application logs.
They expire with their turn, have an additional 24-hour ceiling, and are removed
on normal cleanup/shutdown. Files left by an abrupt exit cannot authenticate to
a restarted Bridge.

Sending calls `POST /api/agent/files` on a separate, automatically allocated
loopback listener. It starts when Telegram or Slack is enabled, even with Web
disabled. It uses bearer authentication and does not acquire a Web window lease.
The endpoint accepts only these JSON fields:

```json
{
  "path": "/absolute/path/report.pdf",
  "caption": "Report",
  "requestId": "report-1"
}
```

It does not accept platform, channel, chat, Topic, or thread overrides. Calls
from browsers, cross-origin requests, invalid contexts, and oversized request
bodies are rejected. Bot tokens remain inside Bridge.

Both modes set the required `X-Bridge-Codex-Thread-Id` header from runtime
identity automatically. Supplying a bearer without this independent caller
field, or with a different thread ID, returns HTTP 403. That header is a
cross-check and does not select the destination or replace bearer authentication.
