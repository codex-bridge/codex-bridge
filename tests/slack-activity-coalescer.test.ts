import assert from "node:assert/strict";
import test from "node:test";
import type { WebClient } from "@slack/web-api";
import { SlackMessageTransport } from "../src/slack/transport.js";
import { createActivityMessage, createMessage } from "../src/bridge/messages/factory.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import { BridgeService } from "../src/bridge/service.js";
import { BridgeStore } from "../src/store/index.js";
import { testConfig } from "./bridge-test-config.js";
import { fixtureProgressService } from "./fixtures/progress-service.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });
const source = "slack:T:C:1.0001";
const activity = (label: string, text = label, group: "worklog" | "status" = "worklog", id = "session") =>
  createActivityMessage({ kind: "progress", titleLabel: label, activityGroup: group,
    session: { id, directory: "/project" }, body: [{ type: "text", text }] });
const reply = () => createMessage({ kind: "codex", session: { id: "session", directory: "/project" },
  body: [{ type: "text", text: "Done" }] });

function fixture(t: test.TestContext) {
  const writes: Array<{ operation: string; ts: string; thread?: string; text?: string; blocks?: unknown[] }> = [];
  let next = 0, revision = 1, allowed = true;
  const client = { chat: {
    postMessage: async (input: { thread_ts?: string; text: string; blocks: unknown[] }) => {
      const ts = `${++next}.0002`;
      writes.push({ operation: "send", ts, thread: input.thread_ts, text: input.text, blocks: input.blocks });
      return { channel: "C", ts, message: { thread_ts: input.thread_ts } };
    },
    update: async (input: { ts: string; text?: string; blocks?: unknown[] }) => {
      writes.push({ operation: "edit", ...input }); return { ok: true };
    },
    delete: async (input: { ts: string }) => { writes.push({ operation: "delete", ...input }); return { ok: true }; }
  } } as unknown as WebClient;
  const context = async (_source: string, id: string) => {
    const version = revision;
    return allowed ? { key: `${id}:${version}`, canSend: async () => allowed && version === revision } : null;
  };
  const transport = new SlackMessageTransport(client, null, undefined, context);
  t.after(() => transport.stop());
  return { transport, client, writes, context, renew: () => { revision++; }, revoke: () => { allowed = false; },
    send: (spec: MessageSpec, target = source) => transport.sendMessageSpec(target, spec) };
}

test("Slack aggregates phases, preserves Activity previews, and separates ordered Status from replies", async t => {
  const f = fixture(t);
  const ids = [];
  for (let index = 0; index < 20; index++) ids.push((await f.send(activity(index % 2 ? "Called" : "Run", `detail ${index}`)))!);
  assert.equal(ids[0]!.deferred, undefined);
  assert.ok(ids.slice(1).every(id => id.deferred));
  assert.equal(f.writes.length, 1);
  await f.send(activity("Hook", "stop · Completed", "status"));
  await f.send(activity("Rate limit", "weekly: 60% left", "status"));
  await f.send(reply());
  assert.deepEqual(f.writes.map(w => w.operation), ["send", "edit", "send", "edit", "send"]);
  assert.equal(f.writes[1]!.text, "Worklog · /project\nEarlier · Run ×10 · Called ×9\nLatest · Called\ndetail 19");
  assert.equal(f.writes[3]!.text, "Status · /project\nHook:\nstop · Completed\nRate limit:\nweekly: 60% left");
  assert.ok(JSON.stringify(f.writes[1]!.blocks).includes('"type":"context"'));
  assert.ok(f.writes.filter(w => w.operation === "send").every(w => w.thread === "1.0001"));
  assert.ok(!JSON.stringify(f.writes).includes("activity:"), "logical IDs never reach Slack");
});

test("Slack late edits and removals affect their shared card without crossing the reply boundary", async t => {
  const f = fixture(t);
  const first = (await f.send(activity("Run", "old detail")))!;
  const second = (await f.send(activity("Edited", "a.ts (+1 -0)")))!;
  await f.send(reply());
  const count = f.writes.length;
  assert.equal(await f.transport.editMessageSpec(source, first.message_id, activity("Run", "late detail")), true);
  assert.equal(f.writes.length, count, "hidden older details do not trigger an API write");
  assert.equal(await f.transport.editMessageSpec(source, second.message_id, activity("Edited", "a.ts (+2 -0)")), true);
  assert.equal(f.writes.at(-1)!.ts, first.message_id);
  assert.match(f.writes.at(-1)!.text!, /a.ts \(\+2 -0\)/);
  await f.transport.clearMessageActions(source, second.message_id, "must not replace a shared card");
  assert.ok(!JSON.stringify(f.writes).includes("must not replace"));
  assert.equal(await f.transport.deleteMessage(source, first.message_id), true);
  assert.equal(f.writes.at(-1)!.operation, "edit");
  assert.equal(f.writes.at(-1)!.text, "Edited · /project\na.ts (+2 -0)");
  await f.send(activity("Run", "new phase"));
  assert.equal(f.writes.at(-1)!.operation, "send");
});

test("Slack drops revoked buffered entries, isolates leases and threads, and freezes unknown restart cards", async t => {
  const f = fixture(t);
  const first = (await f.send(activity("Run")))!;
  const cancelled = new AbortController();
  const buffered = (await f.transport.sendMessageSpec(source, activity("Edited", "REVOKED DETAIL"), { deliverySignal: cancelled.signal }))!;
  cancelled.abort();
  await f.send(reply());
  assert.ok(!JSON.stringify(f.writes).includes("REVOKED DETAIL"));
  f.renew();
  assert.equal(await f.transport.editMessageSpec(source, first.message_id, activity("Run", "OLD LEASE")), false);
  await f.send(activity("Called"));
  await f.send(activity("Called"), "slack:T:C:2.0001");
  assert.equal(f.writes.at(-1)!.thread, "2.0001");
  f.revoke();
  assert.equal(await f.send(activity("Run", "NOT OWNER")), null);
  const restarted = new SlackMessageTransport(f.client, null, undefined, f.context); t.after(() => restarted.stop());
  assert.equal(await restarted.editMessageSpec(source, buffered.message_id, activity("Edited")), false);
  assert.equal(await restarted.editMessageSpec(source, first.message_id, activity("Run")), false);
  assert.ok(!JSON.stringify(f.writes).includes("activity:"));
});

test("the production Slack context resolver normalizes native and Bridge IDs and enforces handoff", async t => {
  const f = fixture(t), store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: source, codexThreadId: "native", pathKey: "/project" });
  await store.setActiveSession(source, session.id);
  store.claimSession(session.id, source);
  const bridge = new BridgeService(testConfig(":memory:"), store, {} as never);
  const transport = new SlackMessageTransport(f.client, null, undefined, bridge.captureActivityDeliveryContext.bind(bridge));
  t.after(() => transport.stop());
  const first = (await transport.sendMessageSpec(source, activity("Hook", "stop", "status", session.id)))!;
  await transport.sendMessageSpec(source, activity("Codex update", "new version", "status", "native"));
  await transport.sendMessageSpec(source, reply());
  assert.deepEqual(f.writes.map(w => w.operation), ["send", "edit", "send"]);
  assert.match(f.writes[1]!.text!, /Hook:\nstop\nCodex update:\nnew version/);
  store.requestSessionHandoff(session.id, "123", true);
  assert.equal(await transport.sendMessageSpec(source, activity("Run", "OLD OWNER", "worklog", session.id)), null);
  assert.equal(await transport.editMessageSpec(source, first.message_id, activity("Hook", "OLD OWNER", "status", session.id)), false);
  assert.ok(!JSON.stringify(f.writes).includes("OLD OWNER"));
});

test("Slack's actual transport policy defers live phases and emits Run statistics only at a phase boundary", async t => {
  const f = fixture(t), store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: source, codexThreadId: "thread", pathKey: "/project" });
  const specs: MessageSpec[] = [];
  const service = fixtureProgressService(store, (_id, spec) => { specs.push(spec); }, () => false,
    { getRefreshPolicy: () => f.transport.refreshPolicy });
  t.after(() => service.stop());
  const event = { threadId: "thread", itemId: "one", label: "Run", text: "SECRET SCRIPT BODY", completed: false,
    failed: false, toolName: "command", action: null, target: null, input: null, changes: null };
  await service.sendProgressMessage(session, event, "turn");
  await service.sendProgressMessage(session, { ...event, completed: true }, "turn");
  assert.equal(specs.length, 0);
  await service.clearProgressMessageForThread("thread", { turnId: "turn" });
  assert.equal(specs.length, 1);
  assert.deepEqual(specs[0]!.body, [{ type: "text", text: "Run ×1 · Succeeded ×1" }]);
  assert.ok(!JSON.stringify(specs).includes("SECRET SCRIPT BODY"));
});

test("Slack rechecks admission after a queued send is cancelled and never calls the SDK for it", async t => {
  let entered!: () => void, release!: () => void, calls = 0;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const client = { chat: { postMessage: async () => {
    calls++; entered(); await waiting;
    return { channel: "C", ts: "2", message: { thread_ts: "1.0001" } };
  } } } as unknown as WebClient;
  const transport = new SlackMessageTransport(client); t.after(() => transport.stop());
  const first = transport.sendMessageSpec(source, reply()); await started;
  let allowed = true;
  const second = transport.sendMessageSpec(source, reply(), { canSend: async () => allowed });
  allowed = false; release();
  assert.ok(await first);
  assert.equal(await second, null);
  assert.equal(calls, 1);
});
