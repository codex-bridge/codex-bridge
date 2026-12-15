import assert from "node:assert/strict";
import test from "node:test";
import { RateLimitNotifier } from "../src/bridge/notifications/rate-limit-notifier.js";
import { getRateLimitThreshold } from "../src/bridge/notifications/rate-limit-policy.js";
import { formatRateLimitWindow, formatRateLimitWindowLabel, formatStatusLimits, isSameRateLimitBucket, pickModelRateLimitBucket } from "../src/bridge/status/formatters.js";
import type { AppServerRateLimitWindow, AppServerRateLimitsStatus } from "../src/codex/client.js";
import type { SessionRecord } from "../src/shared/types.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import type { BridgeMessageOptions } from "../src/bridge/transport.js";
import { renderLegacyMessage } from "../src/bridge/messages/legacy-adapter.js";
import { renderSlackMessageSpec } from "../src/slack/message-renderer.js";
import { renderTelegramMessageSpec } from "../src/telegram/message-renderer.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });
const resetA = Date.UTC(2030, 0, 1), resetB = Date.UTC(2030, 0, 2);
const session = { id: "session", codexThreadId: "thread", telegramChatId: "chat", pathKey: "/project" } as SessionRecord;
const window = (leftPercent: number, resetsAt: number | null = resetA, windowDurationMins = 300): AppServerRateLimitWindow =>
  ({ label: null, windowDurationMins, leftPercent, usedPercent: null, resetsAt });
const status = (primary: AppServerRateLimitWindow | null, secondary: AppServerRateLimitWindow | null = null): AppServerRateLimitsStatus =>
  ({ limitId: "codex", limitName: null, planType: null, primary, secondary, byLimitId: {}, resetCreditsAvailable: null });

test("status deduplicates account and model windows without losing distinct limits", () => {
  const limits = status(window(0));
  limits.byLimitId.codex = { ...status(window(0), window(60, resetB, 10080)), limitName: "gpt-test" };
  limits.byLimitId.spark = { ...status(window(90)), limitId: "spark", limitName: "Spark" };
  limits.resetCreditsAvailable = 0;
  const basic = formatStatusLimits(limits, "gpt-test", false);
  assert.deepEqual(basic.map(part => part.label), ["5h", "gpt-test weekly"]);
  assert.match(basic[0]!.value, /^0% left \(resets /);
  assert.match(basic[1]!.value, /^60% left \(resets /);
  assert.deepEqual(formatStatusLimits(limits, "gpt-5.3-codex-spark", true).map(part => part.label),
    ["5h", "Spark 5h", "Reset credits"]);
});

function fixture() {
  const sessions = new Map([[session.id, session]]), models = new Map<string, string>();
  const writes: Array<{ source: string; spec: MessageSpec; options?: BridgeMessageOptions }> = [];
  let beforeSend: (options?: BridgeMessageOptions) => Promise<void> = async () => {};
  let throwAfterAuthorization = false;
  let boundaries = 0;
  const notifier = new RateLimitNotifier({
    store: { getSessionById: async id => sessions.get(id) ?? null },
    resolveNotificationSession: async thread => [...sessions.values()].find(s => s.codexThreadId === thread) ?? null,
    sessionProviderState: { resolveModelForRateLimit: async s => models.get(s.id) ?? null },
    pickModelRateLimitBucket, isSameRateLimitBucket, formatRateLimitWindowLabel, formatRateLimitWindow,
    getSessionDirectory: s => s.pathKey,
    appendWorkflowMessage: async (_session, operation) => { boundaries++; return operation(); },
    sendMessageSpec: async (source, spec, options) => {
      await beforeSend(options);
      if (await options?.canSend?.() === false) return null;
      if (throwAfterAuthorization) throw new Error("unknown network outcome");
      writes.push({ source, spec, options }); return { message_id: String(writes.length) };
    }
  });
  return { notifier, writes, sessions, models, boundaries: () => boundaries,
    setBeforeSend: (callback: typeof beforeSend) => { beforeSend = callback; },
    failSend: () => { throwAfterAuthorization = true; },
    update: (value: AppServerRateLimitsStatus, threads = ["thread"]) => notifier.handleRateLimitsUpdate(value, threads),
    flush: (s = session, canSend = async () => true, signal?: AbortSignal) => notifier.deliverBeforeActions(s, s.telegramChatId, canSend, signal),
    text: () => writes.map(w => renderLegacyMessage(w.spec)).join("\n") };
}

for (const [duration, expected] of [[300, [50, 20, 10, 5, 0]], [10080, [90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 3, 2, 1, 0]]] as const) {
  test(`${duration}-minute windows use their own notification thresholds`, async () => {
    const f = fixture(), observed: number[] = [];
    for (let left = 100; left >= 0; left--) {
      const count = f.writes.length;
      await f.update(status(window(left, resetA, duration))); await f.flush();
      if (f.writes.length > count) observed.push(left);
    }
    assert.deepEqual(observed, [...expected]);
    assert.equal(getRateLimitThreshold(100, duration), null);
  });
}

test("ordinary snapshots coalesce before Actions without cutting the workflow", async () => {
  const f = fixture();
  for (const left of [49, 20, 11, 10]) await f.update(status(window(left)));
  assert.equal(f.writes.length, 0); assert.equal(f.boundaries(), 0);
  await f.flush();
  assert.equal(f.writes.length, 1); assert.match(f.text(), /5h: 10% left/);
  await f.flush(); assert.equal(f.writes.length, 1);
});

test("switching A/B/A retains independent state and never replays an old threshold", async () => {
  const f = fixture();
  for (const [left, reset] of [[22, resetA], [11, resetB], [22, resetA], [10, resetB], [11, resetB], [22, resetA]]) {
    await f.update(status(window(left!, reset!, 10080))); await f.flush();
  }
  assert.equal(f.writes.length, 3);
  assert.match(f.text(), /22% left/); assert.match(f.text(), /11% left/); assert.match(f.text(), /10% left/);
});

test("multiple quota groups are combined in one contextual low-emphasis message", async () => {
  const f = fixture();
  await f.update(status(window(49), window(89, resetB, 10080)));
  await f.flush();
  const spec = f.writes[0]!.spec;
  assert.equal(f.writes.length, 1); assert.equal(spec.title, "Rate limit · /project");
  assert.equal(spec.presentation, "activity"); assert.deepEqual(spec.actions, []);
  assert.match(f.text(), /5h: 49% left/); assert.match(f.text(), /weekly: 89% left/);
  assert.equal(renderSlackMessageSpec("slack:T:C", spec, null)[0]!.type, "context");
  assert.match(renderTelegramMessageSpec(spec).markdown, /^<footer>/);
  assert.equal(f.writes[0]!.options?.disable_notification, true);
});

test("minute-level reset jitter and slot changes cannot create another group", async () => {
  const f = fixture();
  await f.update(status(window(20, resetA + 1_000))); await f.flush();
  await f.update(status(null, window(20, resetA + 2_000))); await f.flush();
  assert.equal(f.writes.length, 1);
  await f.update(status(window(10, resetA + 3_000))); await f.flush();
  assert.equal(f.writes.length, 2);
});

test("recovery belongs to its own group and does not rearm already attempted thresholds", async () => {
  const f = fixture();
  await f.update(status(window(10))); await f.flush();
  await f.update(status(window(100, resetB))); await f.flush();
  assert.equal(f.writes.length, 1, "a different full window cannot establish recovery of A");
  await f.update(status(window(100))); await f.flush();
  assert.equal(f.writes.length, 2); assert.match(f.text(), /limit reset/);
  for (const left of [10, 100]) { await f.update(status(window(left))); await f.flush(); }
  assert.equal(f.writes.length, 2);
});

test("unreported intermediate warnings do not consume later notification thresholds", async () => {
  const f = fixture();
  await f.update(status(window(10)));
  await f.update(status(window(20))); await f.flush();
  assert.equal(f.writes.length, 1); assert.match(f.text(), /20% left/);
  await f.update(status(window(10))); await f.flush();
  assert.equal(f.writes.length, 2); assert.match(renderLegacyMessage(f.writes[1]!.spec), /10% left/);
});

test("exhaustion is immediate, deduplicated and does not wait for Actions", async () => {
  const f = fixture();
  await f.update(status(window(10)));
  await f.update(status(window(0)));
  assert.equal(f.writes.length, 1); assert.equal(f.boundaries(), 1);
  assert.match(f.text(), /5h: limit exhausted\. 0% left/);
  await f.update(status(window(0))); await f.flush();
  assert.equal(f.writes.length, 1);
});

test("a source is rechecked before immediate exhaustion delivery", async () => {
  const f = fixture();
  f.setBeforeSend(async () => { f.sessions.set(session.id, { ...session, telegramChatId: "other-chat" }); });
  await f.update(status(window(0)));
  assert.deepEqual(f.writes, []);
});

test("cancellation retains the pending snapshot and a changed waiting snapshot is deferred", async () => {
  const f = fixture(), controller = new AbortController();
  await f.update(status(window(20)));
  assert.equal(await f.flush(session, async () => false), false);
  controller.abort(); assert.equal(await f.flush(session, async () => true, controller.signal), false);
  f.setBeforeSend(async () => { await f.update(status(window(10))); });
  assert.equal(await f.flush(), false); assert.equal(f.writes.length, 0);
  f.setBeforeSend(async () => {}); await f.flush();
  assert.equal(f.writes.length, 1); assert.match(f.text(), /10% left/);
});

test("concurrent flushes and repeated upstream snapshots cannot duplicate a send", async () => {
  const f = fixture();
  await f.update(status(window(20)));
  await Promise.all([f.flush(), f.flush(), f.flush()]);
  await f.update(status(window(20))); await f.flush();
  assert.equal(f.writes.length, 1);
});

test("unknown sends consume their attempt and runtime cleanup cancels pending writes", async () => {
  const f = fixture();
  await f.update(status(window(20))); f.failSend(); await f.flush();
  f.setBeforeSend(async () => assert.fail("ambiguous sends must not be replayed"));
  await f.update(status(window(20))); await f.flush();
  const g = fixture();
  await g.update(status(window(20)));
  g.setBeforeSend(async () => { g.notifier.clearSessionRoutes(); });
  assert.equal(await g.flush(), false); assert.equal(g.writes.length, 0);
});

test("quota bucket IDs and duration distinguish independent limits with the same reset time", async () => {
  const f = fixture();
  await f.update(status(window(20))); await f.flush();
  await f.update({ ...status(window(20)), limitId: "other" }); await f.flush();
  await f.update(status(window(20, resetA, 10080))); await f.flush();
  assert.equal(f.writes.length, 3);
});

test("model buckets retain matching targets and recent sessions expire", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const f = fixture(), other = { ...session, id: "other", codexThreadId: "other-thread", telegramChatId: "other-chat" };
  f.sessions.set(other.id, other); f.models.set(session.id, "special");
  const value = status(window(49));
  value.byLimitId.special = { limitId: "special", limitName: "special", planType: null,
    primary: null, secondary: window(89, resetB, 10080) };
  await f.update(value, ["thread", "other-thread"]); await f.flush(); await f.flush(other);
  assert.equal(f.writes.length, 2);
  assert.match(renderLegacyMessage(f.writes[0]!.spec), /special weekly: 89%/);
  assert.doesNotMatch(renderLegacyMessage(f.writes[0]!.spec), /5h/);
  assert.match(renderLegacyMessage(f.writes[1]!.spec), /5h: 49%/);
  t.mock.timers.tick(60_001);
  await f.update(status(window(0)), []);
  assert.equal(f.writes.length, 2);
});

test("known chats without an active or recent session do not get quota notices", async () => {
  const f = fixture();
  await f.update(status(window(0)), []); await f.flush();
  assert.deepEqual(f.writes, []);
});

test("Bridge sends merged quota activity before Actions and keeps unrelated turns quiet", async t => {
  const { BridgeService } = await import("../src/bridge/service.js");
  const { BridgeStore } = await import("../src/store/index.js");
  const { testConfig } = await import("./bridge-test-config.js");
  const store = new BridgeStore(":memory:");
  const bridge = new BridgeService(testConfig(":memory:"), store, { listQueuedSubmissions: async () => [] } as never);
  t.after(async () => { await bridge.shutdown(); store.close(); });
  const bound = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "thread", pathKey: "/project" });
  await store.setActiveSession("chat", bound.id); store.claimSession(bound.id, "chat");
  const writes: MessageSpec[] = [];
  bridge.registerMessageTransport({ name: "fixture", canHandle: () => true,
    sendMessageSpec: async (_source, spec, options) => {
      if (await options?.canSend?.() === false) return null;
      writes.push(spec); return { message_id: String(writes.length) };
    }, sendMessage: async () => assert.fail("structured"), editMessageText: async () => true,
    deleteMessage: async () => true, clearMessageActions: async () => true, sendTyping: async () => {} });
  const internal = bridge as unknown as {
    handleAppServerNotification(event: { method: string; params: unknown }): Promise<void>;
    goShortcutService: { drain(): Promise<void> };
  };
  for (const turn of ["one", "two"]) {
    await internal.handleAppServerNotification({ method: "turn/started", params: { threadId: "thread", turn: { id: turn, status: "inProgress" } } });
    await internal.handleAppServerNotification({ method: "account/rateLimits/updated", params: {
      rateLimits: status(window(10), window(89, resetB, 10080)) } });
    assert.equal(writes.filter(w => w.title.startsWith("Rate limit")).length, turn === "one" ? 0 : 1);
    await internal.handleAppServerNotification({ method: "item/completed", params: { threadId: "thread", turnId: turn,
      item: { id: `reply-${turn}`, type: "agentMessage", text: "Done", phase: "final_answer" } } });
    await internal.handleAppServerNotification({ method: "turn/completed", params: { threadId: "thread", turn: { id: turn, status: "completed" } } });
    await internal.goShortcutService.drain();
  }
  assert.deepEqual(writes.filter(w => w.kind === "actions" || w.title.startsWith("Rate limit"))
    .map(w => w.title.split(" · ")[0]), ["Rate limit", "Actions", "Actions"]);
});
