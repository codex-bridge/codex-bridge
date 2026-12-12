# Development and protocol verification

This document covers local development, tests, and Codex App Server compatibility
checks.

## Toolchain

Use the Node and Yarn versions pinned in `package.json`.

```bash
corepack yarn install --immutable
corepack yarn check:language
corepack yarn check
corepack yarn check:protocol-evidence
corepack yarn lint
corepack yarn test
corepack yarn build
```

`check:language` keeps backend, Web implementation, scripts, tests, and code
configuration in English. When the future i18n layer introduces dedicated
locale resources, narrow the check only around that explicit resource boundary;
ordinary source files remain English.

`yarn dev` runs the TypeScript entry point once. `yarn dev:watch` uses the tsx
watcher and requires an environment that allows its IPC socket.

## Web-only tmux workflow

On macOS, the repository provides a contributor convenience script:

```bash
corepack yarn web-dev:start
corepack yarn web-dev:status
corepack yarn web-dev:attach
corepack yarn web-dev:stop
```

It runs `web:watch` and `dev:watch` in separate tmux windows, disables Telegram
and Slack, uses `workspaces/web-dev.sqlite`, and binds to `127.0.0.1:51049` by
default. Override the listener with `WEB_DEV_HOST` or `WEB_DEV_PORT` before
starting. The helper never uses PM2 or starts automatically after reboot.

### HTTPS notification testing

System notifications need a secure context and browser permission. Use a certificate
trusted by the test browser. To generate a short-lived, self-signed development
certificate (requires OpenSSL with `req -addext` support):

```bash
corepack yarn web-dev:tls <LAN-IP>
corepack yarn web-dev:stop
WEB_DEV_HOST=<LAN-IP> \
WEB_DEV_TLS_CERT_FILE=./workspaces/web-dev-tls/cert.pem \
WEB_DEV_TLS_KEY_FILE=./workspaces/web-dev-tls/key.pem \
corepack yarn web-dev:start
```

This uses the same development port over HTTPS. The helper does not install a CA,
change a trust store, overwrite existing certificates, or touch the production
listener. Generated keys stay in ignored `workspaces/`. A self-signed certificate
still needs explicit client trust; clicking through a warning is not a reliable
way to enable notifications. Prefer your existing trusted certificate or a local
development CA. `OPENSSL_BIN` may select a compatible OpenSSL executable.

Use the bell button to enable notifications. Browser permission, the OS notification
settings, and background-page scheduling still apply. A suspended or closed page
does not receive live events; the notification worker does not keep SSE alive.

## Browser fixture

To exercise the workbench without real Codex sessions or a production database:

```bash
corepack yarn web:build
node --import tsx tests/fixtures/web-workbench-server.ts
```

The fixture binds a random loopback port and uses an in-memory database and fake
runtime. Sending `approval` creates test decision cards; `native-question` and
`questions` exercise native and asynchronous question controls. `activities`
runs the actual progress service with controlled events. Service notices can be
exercised with `service-warning`, `thread-warning`, `mcp-failed` and `mcp-ready`.
Other text demonstrates Markdown and SSE behavior. Set `WEB_FIXTURE_HOST`,
`WEB_FIXTURE_PORT` and `WEB_FIXTURE_STATIC_ROOT` to use an explicit test listener
and built frontend; never reuse a production database for this fixture.

## Quick-action user input

Slack and Telegram Go / Next buttons request a local user-input echo. After
preflight and configuration checks, the normal input route displays a standalone
`User` transcript block in the original conversation before issuing start/steer.
Local Preparing/Working starts only after these checks and the input echo, so it
cannot precede the button's User record; rejected checks create neither panel.
The shared transcript renderer supplies the directory and Markdown body; this
message is not activity and closes a preceding Worklog/Status group. Ordinary
typed messages and Web's existing optimistic user bubble do not request this echo.
Slack identifies callbacks by their trigger ID, rather than the shared Actions
card ID, so distinct clicks remain distinct while duplicate deliveries retain
the same identity. Existing stored input IDs suppress repeated successful routes.

Shared-daemon `clientUserMessageId` / native `clientId` filtering already suppresses
Bridge's own reflected inputs. No text-based deduplication is added, so another
client's identical `go` remains visible. A local echo is an input attempt, not a
claim that Codex accepted or completed a task; a subsequent dispatch error retains
that trace. Unknown echo delivery is logged without automatic resending and does
not cause another Codex submission. The normal accepted-input persistence remains
the only user-message database write. Local echoes retain captured session/lease
authorization through the existing workflow and transport path.

## Asynchronous question cancellation

Each live asynchronous question also has a `Cancel this choice` action, including
free-text questions. It uses the same session/source/lease-bound, one-use reply
token as the answer options. Cancellation is local: it consumes only that
question's tokens, sends no Codex input, creates no transcript entry, and does not
start, steer or interrupt a turn. Other questions remain answerable. Web uses an
explicit `dismiss-question` action, removes that question's controls after the
Bridge accepts it, and keeps the composer draft. The existing token endpoint
resolves the action on the server; client text cannot turn a cancellation into
an answer. Existing Telegram/Slack keyboards may remain visible after consumption,
but stale callbacks cannot send. The App's own question card follows its local
lifecycle; Bridge does not synchronize its skipped state.

Normal answer options still use the App's `send_user_message_question_reply`
text envelope, linking the original agent message ID and question index.
Server-trusted input parts carry this association; the visible transcript shows
only readable `Question` / `Answer` text. No public input field or database schema
is added for the envelope. The App can dismiss an answered question after the
reply is accepted; a pending steer does not yet resolve it. History/cache do not
restore old tokens, and unknown outcomes are not retried automatically. Native
blocking questions retain the separate `Skip questions` / empty-answers flow.

## Telegram input and API lifecycle

Telegram uses the official grammY runner with a maximum of 16 accepted updates at
a time, including updates waiting on the per-entry ordering middleware. The fetch
adapter also caps the initial batch to this limit. `sequentialize` uses the same
logical source identity as routing; it does not serialize all topics as one input
entry. The existing physical-chat output scheduler remains responsible for rate
limits. Shutdown stops polling and drains accepted updates before closing Bridge
and the database. No middleware timeout abandons a still-running business action.

Consecutive activity specs without actions share a card for the same session and
delivery-lease generation at every load level. `activityGroup` carries semantic
classification from the producer: execution phases use `worklog`, while notices
use `status`. Missing classification conservatively preserves notice content;
neither chat transport infers it from titles or message text. The optional
metadata is additive and does not change storage or configuration.
Run, Called, Edited, Explored, Viewed and Thinking are execution phases; Hook,
Plan, Waiting, Review, system notices, quotas, compaction and version reminders
retain their content as notices.

Worklog shows counts of earlier logical phases by label and the latest phase's
detail. An edit replaces its logical entry rather than incrementing that count;
an old entry's late update cannot replace the latest detail. Counts are phase
counts, independent of the Run/tool totals inside a phase. Unchanged rendered
cards skip the transport edit. The first entry remains a normal immediate send;
subsequent same-category entries share that physical card through logical IDs.
Worklog retains the existing temporary text truncation and bounded entry mapping.

Notices retain their ordered labeled bodies in a separate Status card. Appending
past the temporary body budget starts another card instead of truncating combined
notice content. Individual producers keep their own existing truncation/dedup
rules. Changing category closes the previous group so interleaved workflow and
notices cannot merge across each other. Replies, interactive specs, source/session/
lease changes and the existing 32-entry limit also close a group. Pressure only
delays buffered flushes; without pressure the existing next-tick flush applies.
Both categories use the same hard Telegram budget and known-card edit retry path;
status content waits for admission rather than disappearing through Worklog
compression. No new wait window, model summarization or persistent queue is added.
Codex version reminders use the same activity presentation: Slack renders context
text, and both chat transports merge a reminder with consecutive status notices before
Actions. Release checks, content, process-wide deduplication and delivery timing
are unchanged; no version-specific aggregation rule is needed.
The shared `bridge/messages/activity-coalescer.ts` owns logical entries, counts,
category/order boundaries, edit retries and volatile restart behavior. Telegram
supplies physical-chat pressure through its adapter; Slack uses next-tick flushes
without adopting Telegram's quotas. Slack retains context rendering and existing
`SlackThreadDelivery` continuation/replacement handling. A recovered physical
thread and its aliases share the same logical source, so a combined card follows
its existing message mapping rather than sending logical IDs to Slack. Files,
plain-text replies and interactive specs also close the preceding activity group.
Production Slack binds the same Bridge session/lease resolver; native and Bridge
IDs cannot split a valid group. Captured lease guards and cancellation signals
remain valid after buffer acceptance; transient producer admission guards need
not survive it. Known buffered writes recheck those durable guards before SDK
calls and rate-limit retries. Slack enqueue timing includes aggregation queue wait.
Both transports stop their buffers before shutdown, dropping pending temporary
updates instead of replaying them into the next process. No database migration or
new configuration is required.

Both production Telegram construction paths use `createTelegramMessageTransport`
to bind Bridge's delivery-context resolver. It canonicalizes Bridge Session IDs
and native Codex Thread IDs to the same session/lease key. Constructing a raw
transport without that resolver groups by the supplied ID and cannot safely
represent production identity or ownership behavior.

Temporary presentation belongs to one Bridge process. Constructing its progress
service discards only the previous `progress_phase_messages` bookkeeping, before
runtime recovery or notifications begin. This does not delete platform messages,
conversation records, session ownership, turn routes or approvals. Old cards stay
as last shown; unsent previews, pending summaries and counters may be lost. New
observations, including late completions, open fresh phases and aggregate normally.
Task recovery uses durable routing and Codex runtime state; missing presentation
records never imply task success or failure. Working and Compact already keep
their card identities in memory: after restart they create fresh cards when new
observations arrive, without reconstructing missed history or unknown timing.
Within a process, a transport reconnect is not a presentation reset. Telegram
rejects activity edits whose aggregate snapshots were lost on restart or eviction,
including real IDs that may anchor several logical entries. Standalone cards sent
in this process can still change from interactive to subdued presentation.

Startup initializes Bot identity with an explicit `getMe` and then removes the
webhook with `drop_pending_updates: false`. Each idempotent operation allows at
most three attempts for network failures, HTTP 429 or server errors. Local waits
are one and two seconds; server-directed waits up to five seconds are honored.
Longer backoff hints, authentication errors and other permanent errors fail
startup explicitly. Message sends do not inherit these retries.

Non-polling API calls have a 10-second abort timeout, starting after quota admission, and preserve caller
cancellation. `getUpdates` retains the runner's long-poll timeout and cancellation
signal. This does not introduce retries for unknown write outcomes. Explicit
Telegram foreground rate-limit rejection retries at most once after server-directed
backoff. Background refreshes instead remain pending and yield before retrying.

All transports using one Bot share an in-memory `TelegramDeliveryBudget`. Raw
send, edit, control-update and delete attempts (including format fallback and
retries) consume the same limits: 25 requests per rolling second per Bot, one
request per second per physical chat, and 18 requests per rolling minute per
group. Topics do not receive independent group quotas. These conservative
ceilings leave room below the [official FAQ](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this)
limits; Telegram can still impose other limits. A 429 shares its cooldown across
the Bot because the response does not identify the quota scope. Polling, reads
and callback acknowledgements do not consume the message-write budget.

Background edits of existing summaries share one admission every second per
physical chat, rotating between waiting sessions. This is not a separate request
quota: the Bot, physical-chat and group-minute write budgets still apply. Admission waits outside
notification, workflow and physical-chat queues. An admission overtaken by a
foreground write yields instead of waiting for quota while holding a workflow
lock. An already-started write completes its format fallback, with each attempt
charged, and remains cancellable. Unknown outcomes are never automatically retried.

Callback acknowledgement is disposable, starts independently, and keeps its
2-second abort bound. It no longer blocks business dispatch. Known failed approval
and question results use a shared in-entry notice; success uses the existing card
updates. Text edits, structured edits and button clearing treat the shared
`synced` no-change result as success. Actual errors propagate, and interaction
follow-up runs only after a confirmed successful write.

## Workflow message ordering

New chronological outputs use `ProgressService.appendWorkflowMessage` after producer
deduplication and before the transport write. `WorkflowSequence` serializes that
write with progress events and final-summary retries for the accepted turn route.
It ends the previous continuous phase and resets its preview cache. The session,
source and optional explicit turn must match the active route; missing context
never selects an unrelated turn. Message titles and activity styling do not define
these boundaries.

Compact notifications and manual replies, assistant/MCP conversation output,
approval/input cards, notices and errors use this path. Run RPCs outside the delivery
queue: a Compact request can itself need an approval card. Slack and Telegram wrap
only the actual interaction write; post-delivery follow-up runs outside the queue.
Web Compact results close the phase before returning, but HTTP responses and SSE
are separate channels and do not guarantee browser arrival order.

Existing item results update the original phase by native item/key, including late
results after a boundary. Turn-wide plan snapshots start a new occurrence after a
boundary. Working, typing and the fixed subagent overview retain their independent
update behavior. Deduplicated outputs and existing-card refreshes are not new
boundaries. Optional aggregate item metadata supports old database rows without a
migration; missing identities are never inferred from text or timing. Ending a
message phase does not complete or fail the Codex task.

The notification listener coalesces queued previews for consecutive progress of the
same type and explicit thread/turn. Every notification still executes in FIFO order
and reaches aggregation; only superseded active-card edits are omitted. Creating a
block is never omitted, even when its first preview has already been superseded:
subsequent edits require the platform message ID. The latest meaningful preview is
retained, and phase finalization still delivers the full summary. `Run` counts only
successfully displayed content, not received events or omitted previews.

Type changes, failures and chronological output stop preview coalescing. Explicit
metadata and panel-only updates do not split the visible sequence; unknown events
and missing turn IDs remain conservative barriers. A conditional producer such as
the account rate-limit notifier declares a boundary only when it actually writes
a notice. Reasoning deltas retain their stateful tracker and preview throttle.

Finalization persists the complete summary before releasing the phase, then defers
editing its existing card until that thread's foreground notification queue drains.
Replies and approvals therefore do not await old-card summary edits. Native late
results and retries still serialize with phase updates, re-read stored summaries
and only edit the original IDs. Waiting is cancellable on shutdown; persisted
pending summaries can retry within the same process and are discarded at process
restart. New block creation and new
chronological messages keep their order. In-flight writes cannot be preempted.
Old turns of one thread deliver summaries one at a time. A summary overtaken while
waiting at the transport stays pending for the next idle period; this scheduling
skip does not mark its destination unavailable.

Slack and Telegram default to summary-only workflow output. Active phases aggregate and
persist without a platform message ID. At the phase boundary or turn end, Bridge
creates one summary in workflow order, before the next chronological message.
Late results edit that summary rather than creating another block. Web
keeps its existing live previews. Both chat transports retain a Working panel with status
changes coalesced at a minimum thirty-second interval, without clock-only refreshes.
It omits typing; approvals, questions, conversation replies and Actions remain
available. Queue-count changes use the same interval and duplicate observations
do not refresh the clock. Completion cancels pending refreshes and finalizes the
existing panel without waiting for its change interval; write budgets still apply.

The shared Working default is thirty seconds. Error/recovery observations bypass
this interval and idle/background admission immediately, retaining bounded public
error details such as an overload reason alongside the reconnect message. Normal
changes start a new interval after a confirmed delivery; unchanged observations
do not move its deadline. Physical write queues and platform budgets still apply.
The generic stage renders once (`Working · 2s`); specific stages retain the
`Working · Thinking · 2s` form. Recent is omitted when its sole text already equals
the current stage. Ordered transitions and error details remain visible.

Working terminal edits keep a fixed in-memory snapshot after active status cleanup.
For transient delivery errors, Bridge retries only an existing message ID, at most
three more times after delays of 5, 15 and 30 seconds. Elapsed time, Recent and context
remain those of the original completion. A missing/forbidden message, known refusal,
ownership change, new turn/status or shutdown stops retries; no replacement card is
created. Authorization is checked again at physical delivery. Restart discards these
snapshots, and this mechanism does not replay conversation replies.

Codex 0.172.0 release builds hide the first Responses WebSocket retry notification.
Bridge cannot display an error it never receives and does not read Codex logs or
databases at runtime to infer retries. No retry countdown is guessed. For the next
incident, correlate the inbound `codex.notification` error metadata (thread, turn,
retry flag and public-detail counts), `bridge.notification.error`, notification
queue timing and transport delivery timing. The inbound metadata omits error
payloads and detail text and is logged before Bridge routing or deduplication.

Slack and Telegram display Run statistics at phase boundaries without script
previews. The summary policy can declare hidden phase kinds; these are marked
`suppressed` without a platform write, but neither current chat policy hides Run.
Suppressed records are not resent by late results; restart discards temporary
indexes without deleting existing chat messages. Web retains live Run output.

Stored summary-only Run counts use distinct upstream execution item IDs, not displayed
preview versions. Missing item identity makes the count unavailable rather than guessed.
Other transports retain the existing displayed-content counting rule. Events and
explicit failures continue to aggregate even when nothing is shown during a phase.

The summary's first send is claimed durably before I/O. Unknown send outcomes and
crashes during that first send are not automatically replayed. Known IDs retain
in-place final-delivery retries within the same process. Process restart freezes
old cards and drops unsent closed phases rather than recovering delivery. New summary
creation uses the chronological queue; old-card edits continue to wait outside it
for idle/background admission. Shared Telegram write budgets apply to both.

The Slack and Telegram summary policies contain no live-progress preview interval. Working
has an independent interval shared by summary and live display policies; progress
preview intervals belong only to the live TypeScript variant. Web keeps its
existing display behavior. First summary creation does not wait for the separate
background-edit admission.

Migration 019 makes the phase's platform message ID nullable, preserving existing
records and indexes. Existing on-disk databases get an automatic verified backup
before the table rebuild. The project scaffolder `yarn db:migration:create name`
creates and registers a migration without opening a database; review its body
before applying. No migration or production restart is performed by scaffolding.

`bridge.notification.timing` records application queue wait, handler processing
and total time by method/key, without payload text. Processing includes nested
transport time; do not add the two totals. Transport queue wait alone does not
measure the earlier application backlog. Platform rate backoff still applies,
and unknown write outcomes are never automatically replayed.

### Automatic approval review visibility

Automatic review start (`inProgress`) and approved completion notifications are
silent on all transports. Denied, timed-out, aborted, strict-review-required and
unknown outcomes remain visible. Manual review-mode content and actual approval
requests are unaffected. Silent observations do not split workflow phases or
supersede their previews.

Guardian warnings contain only a thread ID and message, with no review identity.
Bridge suppresses only the observed complete auto-approval success envelope with
known risk/authorization values. It does not infer an association from event
proximity or search arbitrary text for approval keywords. Changed formats remain
visible. This is a presentation rule, not a change to approval execution.

### Actions and delivery timing

Completed turns settle their internal route and lease before interactive Actions.
After status cleanup and recovery handling, the last phase is finalized first.
A summary without a platform message ID is first-sent before Actions; edits of
existing cards wait outside workflow queues and yield to pending Actions. The
schedule yields one timer tick with zero default delay. Network delivery runs
outside the Codex notification queue. Version reminders precede Actions without
triggering a synchronous version lookup.

Turn completion and history recovery share one pending request per thread and
destination, merging overlapping calls. A later explicit history recovery can
create fresh controls. New-turn and interaction receipts invalidate pending
Actions before entering the notification queue; a captured receipt guard also
covers the interval before Actions has been scheduled. Selection, ownership,
active-turn and pending-decision checks run again at the send boundary. Cancelled
requests cannot clear a newer request's state. Physical transport queues and
server-directed rate backoff still apply; in-flight requests are not preempted.
Unknown send outcomes are not automatically replayed.

`bridge.go_shortcut.scheduled` records the scheduling point. Both adapters use the
shared timing collector: `slack.delivery.timing` and `telegram.delivery.timing`.
Telegram records the logical entry, physical chat and topic, message kind, physical
queue wait, operation/total wall time, individual SDK-call time and retry wait.
These transport measurements start at the transport entry, excluding earlier
business orchestration and the shared message sender's logical-entry queue. Their
optional `failure` diagnostics retain bounded error types/codes, HTTP status,
retry hints and SDK cause chains. Messages, URLs, stacks and SDK payloads are not
copied into these diagnostics; established error/message log fields are retained
at existing call sites. Logging failures preserve the actual
delivery result; a skipped write is unconfirmed, not a successful send.

## Codex verification CLI

`yarn verify:codex` uses the configured Codex transport. Set
`CODEX_TRANSPORT=stdio` to start a separate app-server process. These read-only
checks do not use bot tokens, modify Bridge state, create threads or send turns.

```bash
corepack yarn verify:codex --scenario config --cwd /absolute/project/path
corepack yarn verify:codex --scenario session-inventory --cwd /absolute/project/path
corepack yarn verify:codex --scenario thread --cwd /absolute/project/path --thread-id <thread-id>
corepack yarn verify:codex --scenario provider-switch --cwd /absolute/project/path --provider <provider-id>
corepack yarn verify:codex --scenario protocol --cwd /absolute/project/path --json
```

Reports are the only default standard output, so `--json` is directly
machine-readable. Add `--verbose` to write app-server diagnostics to standard
error. The verifier does not write Bridge log files.

The `session-inventory` scenario compares active and archived threads with native
provider filtering and samples rows that omit a provider through read-only
`thread/read`. Use it to investigate visibility before changing Bridge filtering.

## Compatibility policy

Both README versions contain the recommended range and latest verified Codex CLI
baseline. [Compatibility scope](codex-compatibility.md) distinguishes real local
CLI checks, synthetic/controlled integration and browser evidence from remote
provider or platform validation. When Codex changes:

1. run `codex --version` and the protocol scenario;
2. review method-registry additions and removals;
3. run the complete project test suite;
4. exercise affected approvals, session history, and event rendering;
5. update both README compatibility tables together.

Official app-server schemas can be generated for the installed Codex version:

```bash
codex app-server generate-ts --out ./schemas
codex app-server generate-json-schema --out ./schemas
```

Generated artifacts are version-specific and should be treated as investigation
output unless the project explicitly decides to track them.

### Protocol evidence inventory

The compact `src/codex/protocol-evidence.generated.json` snapshot records four
independent facts: accepted runtime request names, generated types (including
experimental types), production source references, and explicitly verified live
requests. It stores method names and repository-relative paths, never raw RPC
payloads or credentials. Production references are static literals, including
type declarations; they do not prove an executable path or successful request.
The legacy `status` field is derived for compatibility and must not drive feature
availability decisions.

After changing protocol-related source references:

```bash
corepack yarn protocol:evidence:refresh
corepack yarn check:protocol-evidence
```

When adopting a new CLI baseline, update the registry version and run:

```bash
corepack yarn protocol:evidence:refresh --live
```

This generates experimental bindings in a temporary directory, discovers accepted
request names, and validates three read-only capability responses using an
independent app-server process. The generated directory is printed for inspection
and can be discarded afterwards. Baseline changes clear old live verification;
local-only refreshes preserve it. CI checks the source snapshot without needing
a Codex login or running a real turn.

### Runtime capabilities in Status

Status reads `server/diagnostics`, `configRequirements/read`, and
`modelProvider/capabilities/read` in parallel with a three-second request timeout.
Each result is independent: a missing method reports `unsupported`; other errors
or malformed responses report `unavailable`. Missing fields remain `unknown`,
and empty allowlists explicitly mean none are allowed.

Basic Status shows process memory, relevant managed restrictions, and reported
image-generation/Web-search support for the **configured provider**. Full Status
also shows diagnostic gauges and enabled required features. These global provider
bounds do not establish the abilities of an older session or its selected model.
They also do not indicate image-input support. Reads are fresh on every Status
request, so configuration changes do not reuse cached capabilities.

## Protocol baseline

Bridge uses the official JSON-RPC Codex App Server protocol. macOS/Linux default
to shared-daemon; Windows defaults to stdio. Core interactions include:

- `initialize` followed by `initialized`;
- `thread/list`, `thread/read`, `thread/start`, and `thread/resume`;
- `turn/start`, `turn/steer`, and `turn/interrupt`;
- streamed thread, turn, item, and account notifications;
- server-initiated approval and MCP elicitation requests.

`CODEX_TRANSPORT=shared-daemon` is the default local connection on macOS/Linux,
validated with an isolated native Codex 0.177.3 dual-client probe. Earlier dedicated
macOS Web/CLI tests used daemon 0.173.0 with CLI 0.172.0; upgrading the CLI to
0.173.0 also passed read-only shared-connection verification. The transport factory keeps JSON-RPC
initialization, requests, errors and notifications shared; stdio owns its child,
while shared-daemon connects over WebSocket to an existing private Unix socket.
The existing generic `websocket` option is still unimplemented and fails explicitly.

Use `CODEX_DAEMON_SOCKET` only to select an explicit local socket. Otherwise Bridge
runs the selected `CODEX_APP_SERVER_CMD app-server daemon version` to discover the
running instance. Bridge never starts, stops or upgrades that daemon, never falls
back to a separate writer, and rejects mismatched `CODEX_HOME`. The socket must
belong to the current user in a private directory. Windows remains stdio-only.
`CODEX_APP_SERVER_ARGS` is for stdio; leave it unset or blank in shared mode.
Explicit `CODEX_TRANSPORT=stdio` keeps the independent-child behavior on any
supported platform. See [connection setup and migration](operations.md#codex-connection).

The daemon already has its startup environment. Bridge does not inject its Codex
home `.env` into a running daemon. Auth/provider socket reconnection does not reload
that environment. Per-turn effective config is still read normally; an observed
provider mismatch is reported, not repaired by restarting the shared service.

Shared mode mirrors activity for subscribed sessions through the existing active
chat binding. Native `clientId` identifies Bridge's own user-input echoes. Other
clients' user messages and assistant replies can be displayed; external attachment
inputs currently appear as placeholders rather than downloaded media. Ordinary
approvals can be answered by another subscriber; `serverRequest/resolved` retires
the Bridge token and controls. Startup and connection recovery expire persisted
requests whose local tokens no longer exist; upstream replay creates a fresh
actionable request rather than retaining stale blockers. This does not answer
or cancel the upstream request. Automatic review may resolve safe commands
without human UI; use a dedicated test turn with `approvalsReviewer: "user"` to
verify manual approval interactions. Required-human checkpoints keep their capability
restrictions, and App-only user verification is left to the App. An unmapped
shared request is never automatically canceled or accepted just to clear it.

Native user messages may contain a `send_user_message_question_reply` envelope.
Live synchronization and both history readers use the same user-only decoder to
display each question and answer, omitting internal question item IDs and JSON
wrappers. Only complete envelopes with the known string fields are decoded;
ordinary prose, quoted examples, malformed JSON and unknown shapes remain text.
Attachment placeholders retain their existing policy. This presentation does not
alter upstream submissions, resolve requests or execute the selected answer.

User and assistant transcript bodies use the existing Markdown renderers in live
delivery and history replay; system transcript text remains literal. A shared
presentation decoder recognizes the complete known App file envelope and shows
only its request plus an in-card muted attachment footer. Images are counted;
ordinary file names stay literal. Local paths, generated headings and internal
instructions stay in stored text, outside the displayed body. Unknown layouts,
quoted examples and ordinary Markdown keep their text. Web history uses the same
decoder. Typed native attachments already described by that envelope do not add
duplicate placeholders; unrelated or unknown attachment parts retain them. User
request text is never searched for placeholders to remove. Rendering a file
notice does not read, download or resend its files. Web history/cache retains a
bounded original user-text identity for legacy messages without native item IDs;
two different uploads with the same visible request/count are not deduplicated.
The optional cache field is backward compatible; SQLite needs no migration.

A dropped shared connection does not establish task failure. Transport connection
and session activation are separate: ordinary `connect()` and read-only requests
never restore missing subscriptions. Automatic recovery uses bounded backoff,
checks current thread status without loading a runtime, and resumes running threads
plus eligible idle sessions used within the last 24 hours. Bridge supplies both
the current observable bindings and the idle-recovery policy; the protocol layer
does not read the database or define a second activity clock. Every recovery
refreshes those candidates and checks the current `sessions.latest_activity_at`
millisecond timestamp against an inclusive 24-hour window. This is usage time,
not strictly conversation time: selection, saved user/assistant messages and
discovery can update it. No new timestamp or schema is introduced. Existing
subscriptions have no expiry timer; only a later recovery rechecks eligibility.
It reads up to three recent turns to reconcile accepted work
and the current runtime, without replaying historical user/assistant text or process
statistics. Events received on
the new connection remain live and are delivered with native-identity deduplication.
It never retries writes with unknown outcomes. Explicitly opening/binding a session
still reads the latest five conversation messages; browser history loading and
merging are independent of Bridge-to-Codex recovery. Pending approvals may
be replayed by Codex with new local tokens. One unavailable subscription does not
block others; its recovery notice is sent once per changed error to the valid
binding. Recovery restores runtime state, not a gapless conversation log.
An explicitly expected connection close transitions to disconnected and logs at
info level. It still invalidates connection-local inputs and approvals and resets
subagent tracking, without sending a false subagent-failure notice. Unexpected
loss retains failed connection state and warning logs; shared Codex work may
continue independently.
After a full Bridge process restart, valid persisted bindings identify read-only
candidates: the selected session or accepted work for that exact binding, and
independently owned Web sessions. Recent eligible idle bindings can trigger
`thread/resume`; older idle bindings cannot. Running work has no age cutoff.
Unbound, inactive and archived sessions are not observed. Saved turn IDs identify
outcomes to check; they do not prove the runtime is running. An idle thread's known
terminal result settles its saved route through read-only history. If the result
is unavailable, Bridge retires only its local observation and shows `Observation
ended`, without claiming upstream success or failure or automatically continuing.
Ordinary session selection reads five recent dialogue messages without loading
the shared runtime. Sending or steering input prepares only its target; explicit
acquisition/recovery and compaction may also load that target. After reconnect,
an older idle session's future CLI/App activity may remain unseen until it is
explicitly activated again. Restoring a recent idle subscription does not replay
its last completed turn as a new lifecycle or revive an old unfinished history
snapshot when the resumed runtime is idle. Acquiring a running CLI session hydrates its active turn instead
of treating it as new work.
Running shared activity does not establish an independent writer conflict.
Dedupe caches remain in memory. Existing three-platform ownership rules remain
local to Bridge and cannot enforce an atomic exclusive lease against CLI.

A newly created external session can still have no rollout before its first turn;
Codex may reject `thread/resume` with `no rollout found` until history exists.
Preserve that upstream error rather than guessing a writer state or force-loading
it. Use a dedicated session for integration testing before changing production.

## Quiet MCP connection state

MCP startup/auth observations update the scoped tracker and logs as metadata,
without sending an immediate message or creating workflow boundaries. At the next
eligible Actions, the order is MCP status, an available Codex release reminder,
then Actions. The separate `MCP status` activity message precedes those controls.
It uses Slack context, Telegram footer and the existing Web activity styling,
keeps the session directory, and has no buttons. Actions itself has no MCP body.

Each session announces its full unavailable-server list once and announces a new
snapshot only when that list changes. Delivery identity follows the Codex thread
across chat entries; other sessions have independent snapshots. Repeated errors
with unchanged names do not resend. Initially healthy sessions are silent; after
an announced failure, full recovery is shown once as `MCP unavailable ×0`.
Multiple intermediate changes before Actions coalesce to the latest state.

Global/thread copies count each server once. Explicit local readiness overrides
global fallback; intermediate startup or OAuth receipts do not erase an incident.
Names are sorted and text is truncated to 800 visible characters, while the
fingerprint uses the full list and the count stays complete. Detailed reasons
remain available in Codex status. Tool failures, approvals and questions retain
their existing presentation.

Snapshots share Actions ownership, selection, active-turn and decision guards.
Cancellation or a state change before authorization keeps the snapshot eligible
for a later Actions; an authorized send with an ambiguous network outcome is not
replayed. Runtime cleanup clears the bounded in-memory delivery history, so a
restart may announce the current state again. History is not rewritten.

## Telegram Markdown tables

A live three-variant probe confirmed that Telegram's Rich Markdown folds a table
immediately following a paragraph into paragraph text. The same table preceded
by a blank line returns a native table block; Rich HTML tables also work.
The Telegram renderer uses the standard GFM AST to add that missing separator
before top-level table nodes. It does not rewrite cells, fenced code, escaped
pipes, already separated tables, stored Markdown or other platforms' rendering.
The existing GFM parser extensions are declared as direct pinned dependencies.
