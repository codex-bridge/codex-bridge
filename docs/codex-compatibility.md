# Codex compatibility and verification scope

The current protocol baseline is Codex CLI **0.177.3**, checked on **2026-12-12 UTC**.
Use the `0.177` family (`>=0.177.3 <0.178.0`) as the recommended range; only
`0.177.3` was exercised in this refresh. Retained compatibility code for older versions is not
evidence that every newer Bridge feature works on those versions.

## 0.177.3 integration scope

The experimental bindings contain 197 client requests, 90 notifications,
10 server requests and 19 ThreadItem kinds. Runtime discovery matched all 197
request names. Three read-only capability checks also validated responses.

Since 0.173.0, the inventory adds account voice settings reads and writes,
`fs/createUniqueDirectory`, `thread/environment/attach` and `thread/metadata/list`.
These experimental requests remain outside Bridge workflows. The new
`thread/sample/textDelta` event carries provisional sample text and stays out
of chat. Paginated history reads still work with the updated turn shape.

Bridge uses the explicit model from `config/read` when present. With no model
configured, it reads the complete visible `model/list` and requires a unique
default identifier. Each new turn reads the current configuration again.
An isolated native App Server with a local Responses fixture confirmed that
Bridge and a second client used the same default model for new and resumed
conversations. Subscription recovery also passed during an active turn.
Checks against the running shared daemon were read-only.

## 0.173 integration scope

The 0.173 refresh verified 192 client requests, 89 notifications, 10 server
requests and 19 ThreadItem kinds, unchanged from 0.172. Independent parser
discovery matched the generated experimental bindings. Isolated native 0.173
App Server checks validated config/list/capability reads and the optional
`fs/getMetadata.sizeBytes` response. A local fake Responses provider verified
two shared clients, native user-input echo suppression and subscription recovery
while a turn continued. After the CLI upgrade, config and thread-list reads also
passed against the already-running macOS 0.173 daemon without restarting it or
the production Bridge. No paid model or real chat-platform messages were sent.

Reviewed field changes include optional Hook `onFailure`, an OAuth startup target,
and a non-null assessment for explicit Guardian review. Bridge does not consume
the removed `client_search_provider` config hint. The dedicated startup OAuth
notification is not a new ordinary session notification.

`additionalContext` now explicitly preserves the current set when omitted or
null, replaces it when supplied, and clears it for `{}`. Bridge file-delivery
grants still expire at turn end, but old instruction text may remain when the
same session continues without a new file-delivery context. Context cleanup is
a separate follow-up; this refresh does not clear other clients' context or
claim to have fixed that behavior.

## Earlier integration evidence

In the 0.172 refresh, config/list/capability reads and streaming search were
exercised against an isolated CLI. Two deterministic local-model turns retained
one session while switching Sol to Astra from the latest configuration.
A temporary default-provider write succeeded; the existing thread retained its
original provider, so Bridge's provider compatibility checks remain necessary.
No production credentials, remote model, microphone or bot messages were used.

MCP environment isolation, cancellation/window takeover, error detail deduplication,
Web endpoint guards and next-turn configuration have automated regressions.
The browser fixture covers search, binding, provider controls and existing voice
history. New features are described in [Codex session tools](codex-session-tools.md).
The broader feature evidence below was originally established with 0.170;
this refresh does not claim to have repeated every real CLI approval scenario.

## Evidence

| Area | Verification | Boundary |
| --- | --- | --- |
| Protocol inventory | Official generated experimental bindings, independent app-server method discovery, and read-only response validation | A listed method does not prove Bridge implements it. |
| Replies and display restrictions | Live/history adapters, storage boundaries, cache handling and three client renderers | Restricted replies use synthetic upstream data; not a real remote moderation result. Existing stored messages cannot be retroactively certified. |
| Native questions | Real CLI, Bridge client/service, live Web transport and decision endpoint with a local deterministic model | Original question IDs and typed answers, explicit submission, interrupt expiry and no fabricated default consent; no remote provider is certified. |
| Asynchronous question choices | Real CLI and Bridge, ordinary text reply after turn completion, multi-question token tests and browser fixture | Choices are ordinary replies, not native RPC answers. Old history/cache does not recreate controls. |
| Command approval and Run | Real local CLI and Bridge with an explicitly accepted, harmless fixture command | This is ordinary command approval, not certification of every managed human-only policy or OS permission dialog. |
| Warnings and MCP failures | Scoped parser and status snapshots before Actions, real Bridge listener wiring with controlled events, root routing/authorization tests and browser fixture | Real remote MCP outages and Slack/Telegram API delivery were not triggered. |
| Plan, Hook, wait, image view, dynamic tools and Review | Actual progress service, SQLite storage, three renderers and browser fixture with controlled events | Not every real activity producer was exercised. Direct-child activity retains the bounded subagent-summary policy. |
| History and session restore | Real CLI and Bridge reading structured history before and after unsubscribe/resume | Uses temporary sessions. This does not establish that all external-writer contention has been fixed upstream. |

The final integration used an independent temporary `CODEX_HOME`, a temporary
working directory, in-memory Bridge storage, and a local Responses fixture.
It did not use production sessions, bot tokens, a remote model, or the user's
global Codex configuration. Local model-response timing is not a remote-model
performance measurement. Feature flags needed by that fixture were confined to
its temporary configuration; Bridge does not enable them globally.

The original 0.170 integration baseline finished with **953 passing tests**, plus type, lint,
language, protocol-evidence and build checks. Browser checks used an isolated
fixture at desktop and 390px widths. These are scoped compatibility checks,
not certification of every provider, operating system or network path.

## User-visible behavior and known limits

- Native questions use a dedicated form or chat choices/text, then one explicit
  submission. They are separate from approvals and MCP JSON input. Skip sends
  empty answers, not consent. The original connection must remain active.
- Asynchronous questions continue through the normal text-send flow. A task's
  ordinary start/end must not invalidate unused options. Ownership changes,
  consumed choices and disconnects still invalidate them.
- Native questions in Codex Default mode depend on upstream support and the
  `default_mode_request_user_input` feature. Bridge does not change the user's
  feature flags, collaboration mode or global approval defaults to expose them.
  Ordinary `Go` text does not answer a pending native RPC.
- Thread warnings stay with an authorized session. Global notices use service
  scope. Pending global notices push once service-wide at the next authorized
  conversation input, with that session directory and subdued activity styling;
  there is no historical-entry broadcast. Web also refreshes the service snapshot
  with the existing catalog poll, normally every 8 seconds. State is memory-only;
  failed/unknown writes do not block the conversation or retry automatically.
- Identical ordinary warning bodies deduplicate across configuration and generic
  warning methods. MCP failures/recoveries update scoped status; a separate
  subdued snapshot precedes Actions only when the session's unavailable list
  changes. Successful auto-approval reviews are silent; exceptional or unknown
  outcomes remain visible.
- MCP login success alone is not connection readiness. Reported readiness clears
  the corresponding unavailable state. Bridge does not reconnect or change
  configuration automatically.
- Activity types preserve chronological traces. Missing upstream starts or
  completions are not invented. Hook events without a turn ID are not assigned
  to an arbitrary task. Telegram hides Run phases and shows other phase summaries;
  Working has an independent change interval. Windows writable-path warnings
  remain unsupported.
- Internal tool outputs, Hook context/feedback, raw deltas and telemetry are
  not promoted to user messages. Plan and Review retain public content within
  the normal temporary-message length limit.
- Called live previews show supplied tool arguments as code, like Edited diffs,
  within the same 800-visible-character body limit. Detailed arguments are omitted
  from final phase summaries, phase records and restored history; missing inputs
  are not reconstructed.
- Resume requests use `excludeTurns: true`, including the legacy status-method
  fallback, to avoid deprecated full-history hydration. Bridge reads the latest
  five dialogue messages through structured pagination separately. Resume responses
  need not contain legacy `initialMessages`; Bridge does not require that old field.

## Rechecking a CLI upgrade

Use the pinned Node/Yarn toolchain. Read-only verification uses the configured
transport (shared-daemon by default on macOS/Linux); it does not send a turn or
alter Bridge state. Select `CODEX_TRANSPORT=stdio` and a temporary `CODEX_HOME`
for an independent, isolated App Server check:

```bash
codex --version
corepack yarn verify:codex --scenario protocol --cwd /absolute/test/project --json
corepack yarn check:protocol-evidence
corepack yarn check
corepack yarn lint
corepack yarn check:language
corepack yarn test
corepack yarn build
```

Review upstream field semantics and affected paths before extending the range.
Update the registry/evidence and both README tables together. Repeat affected
turn, approval and restore scenarios in an isolated environment; passing a
method inventory alone is insufficient. See [development](development.md) and
[probe and fixture behavior](../scripts/probes/README.md) for the maintained
commands and synthetic test entry points.

## Router form approvals (isolated 0.174.0 evidence)

Router-prefixed forms always require human structured input, including a prefilled
request on nonshared transport. The marker is a conservative routing guard, not
an authentication claim. Existing unmarked prefilled nonshared forms retain their
previous auto-accept behavior. The normal decision card retains the upstream,
tool, target/impact message and restricted schema options. Approval logs omit MCP
form payloads and responses; no persisted schema or database migration was added.

The opt-in `tests/native-router-elicitation.test.ts` connects the real Bridge
client and decision services to an isolated native Codex App Server. It uses a
temporary CODEX_HOME, in-memory database, synthetic Router upstream and an offline
model endpoint. It runs no model turn or real chat delivery. Build Router first,
then run from this repository:

```bash
APPIO_ROUTER_TEST_ROOT=/absolute/path/to/appio-test/workspaces/mcp-router \
  node --import tsx --test tests/native-router-elicitation.test.ts
```

Eight scenarios cover standard/stateless Accept, Decline and Cancel plus two
concurrent threads answered in reverse order. Wrong-session and duplicate input
are rejected, and waiting does not auto-approve. The test skips unless explicitly
configured; a skipped ordinary suite is not native acceptance evidence. This does
not certify real Google authorization/document permissions, every schema/client,
real Telegram/Slack UI delivery or the running shared daemon. No production
service restart or Google integration is part of this development change.
