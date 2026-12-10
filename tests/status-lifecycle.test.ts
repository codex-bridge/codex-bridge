import assert from "node:assert/strict";
import test from "node:test";
import type { WebClient } from "@slack/web-api";
import { StatusLifecycleService, type StatusLifecycleDependencies } from "../src/bridge/status/lifecycle.js";
import { renderLegacyMessage } from "../src/bridge/messages/legacy-adapter.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import type { SessionRecord } from "../src/shared/types.js";
import { renderSlackMessageSpec } from "../src/slack/message-renderer.js";
import { SlackMessageTransport } from "../src/slack/transport.js";
import { renderTelegramMessageSpec } from "../src/telegram/message-renderer.js";
import { logger } from "../src/logging/logger.js";
import { presentWebMessage } from "../src/web/message-presentation.js";
import { KeyedQueue } from "../src/shared/keyed-queue.js";
import { telegramRefreshPolicy } from "../src/telegram/delivery-budget.js";

const session = { id: "session", codexThreadId: "thread", telegramChatId: "slack:T:C:1" } as SessionRecord;

function fixture() {
  const sent: MessageSpec[] = [], edits: Array<{ id: string; spec: MessageSpec }> = [];
  let edit = async (): Promise<boolean> => true;
  const deps: StatusLifecycleDependencies = {
    getRefreshPolicy: () => ({ typingEnabled: true, progressIntervalMs: 5_000, workingIntervalMs: 5_000 }),
    store: { countPendingQueuedSubmissions: async () => 0, getSessionById: async () => session },
    statusMessageBySession: new Map(), statusStartedAtBySession: new Map(), statusLabelBySession: new Map(),
    statusDetailBySession: new Map(), statusLastEditAtBySession: new Map(), statusOpBySession: new Map(),
    sendMessageSpec: async (_chatId, spec) => { sent.push(spec); return { message_id: `status-${sent.length}` }; },
    editMessageSpec: async (_chatId, id, spec) => { edits.push({ id, spec }); return edit(); },
    getSessionDirectory: () => "/project", isCompactStatusUpdate: () => false,
    notifyCompactStarted: async () => {}, clearTypingState: () => {}, sendTypingOnce: async () => {}
  };
  return { lifecycle: new StatusLifecycleService(deps), deps, sent, edits,
    setEdit: (implementation: typeof edit) => { edit = implementation; } };
}

test("context-only changes use the Working interval and completion keeps the latest context", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  let context: string | null = null;
  f.deps.getContextUsage = thread => { assert.equal(thread, session.codexThreadId); return context; };
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.equal(f.sent[0]!.body.some(part => part.type === "text" && part.tone === "muted"), false);
  context = "Context 87% used · 413K / 475K";
  await f.lifecycle.refreshSessionStatus(session);
  t.mock.timers.tick(29_999); await new Promise(setImmediate);
  assert.equal(f.edits.length, 0);
  context = "Context 90% used · 427.5K / 475K";
  await f.lifecycle.refreshSessionStatus(session);
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.deepEqual(f.edits[0]!.spec.body.at(-1), { type: "text", tone: "muted", text: context });
  await f.lifecycle.refreshSessionStatus(session);
  t.mock.timers.tick(30_000); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1, "unchanged usage does not create recurring edits");
  context = "Context 10% used · 47.5K / 475K";
  await f.lifecycle.refreshSessionStatus(session);
  assert.equal(f.edits.length, 2);
  context = "Context 11% used · 52K / 475K";
  await f.lifecycle.clearSessionStatus(session);
  assert.deepEqual(f.edits.at(-1)!.spec.body.at(-1), { type: "text", tone: "muted", text: context });
});

test("Telegram summary-only progress retains Working with a thirty-second change interval", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  f.deps.waitForBackgroundRefresh = async (_source, _session, signal) => !signal.aborted;
  await f.lifecycle.setSessionStatus(session, "Working");
  assert.equal(f.sent.length, 1);
  for (const label of ["Thinking", "Running command", "Waiting"]) await f.lifecycle.setSessionStatus(session, label);
  t.mock.timers.tick(29_999); await new Promise(setImmediate);
  assert.equal(f.edits.length, 0);
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Waiting · 30s/);
  t.mock.timers.tick(60_000); await new Promise(setImmediate);
  await f.lifecycle.setSessionStatus(session, "Waiting");
  assert.equal(f.edits.length, 1, "unchanged status does not refresh the elapsed clock");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.setSessionStatus(session, "Running");
  await f.lifecycle.clearSessionStatus(session);
  t.mock.timers.tick(60_000); await new Promise(setImmediate);
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Done/);
  assert.equal(f.edits.length, 3, "completion cancels the pending status and bypasses its interval");
});

test("runtime Compact bypasses the Working interval and idle/background waits", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  f.deps.isCompactStatusUpdate = update => update.activity === "contextCompaction";
  let starts = 0;
  f.deps.notifyCompactStarted = async () => { starts++; };
  f.deps.isThreadBusy = () => true;
  f.deps.waitForThreadIdle = async () => assert.fail("Compact must not wait for thread idle");
  f.deps.waitForBackgroundRefresh = async () => assert.fail("Compact must not use background admission");
  await f.lifecycle.setSessionStatus(session, "Working");
  t.mock.timers.tick(1_000);
  await f.lifecycle.applyStatusUpdate(session, {
    threadId: "thread", kind: "running", activity: "contextCompaction", label: "Compacting", detail: null, detailMode: null
  });
  assert.equal(starts, 1);
  assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Compacting · 1s/);
  f.deps.isThreadBusy = () => false;
  await f.lifecycle.applyStatusUpdate(session, {
    threadId: "thread", kind: "running", label: "Thinking", detail: null, detailMode: null
  });
  assert.equal(f.edits.length, 1, "ordinary states still wait after Compact delivery");
});

test("shared Working windows keep ordered changes, including a return to the displayed state", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = undefined;
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  t.mock.timers.tick(5_000);
  await f.lifecycle.setSessionStatus(session, "Running command");
  await f.lifecycle.setSessionStatus(session, "Running command");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.setSessionStatus(session, "Working");
  t.mock.timers.tick(24_999); await settleStatus(f);
  assert.equal(f.edits.length, 0);
  t.mock.timers.tick(1); await settleStatus(f);
  const text = renderLegacyMessage(f.edits[0]!.spec);
  assert.match(text, /Working · 30s/);
  assert.match(text, /Recent: Thinking → Running command → Thinking → Working/);
  t.mock.timers.tick(60_000); await settleStatus(f);
  assert.equal(f.edits.length, 1, "no changes means no polling writes");
});

test("Done flushes unseen Recent immediately without waiting for the thirty-second window", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(3_000);
  await f.lifecycle.clearSessionStatus(session);
  assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Done · 3s\nRecent: Thinking → Running command/);
  assert.deepEqual(f.edits[0]!.spec.actions, []);
  t.mock.timers.tick(30_000); await settleStatus(f);
  assert.equal(f.edits.length, 1, "a cancelled timer cannot rewrite the final panel");
  await f.lifecycle.setSessionStatus(session, "Working");
  assert.doesNotMatch(renderLegacyMessage(f.sent[1]!), /Recent:/);
});

test("Done includes only changes not acknowledged by earlier successful updates", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  t.mock.timers.tick(30_000); await settleStatus(f);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Thinking/);
  assert.doesNotMatch(renderLegacyMessage(f.edits[0]!.spec), /Recent:/, "a single observation duplicates the current stage");
  await f.lifecycle.setSessionStatus(session, "Running command");
  await f.lifecycle.clearSessionStatus(session);
  const text = renderLegacyMessage(f.edits.at(-1)!.spec);
  assert.match(text, /Recent: Running command/);
  assert.doesNotMatch(text, /Thinking/);
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.clearSessionStatus(session);
  assert.doesNotMatch(renderLegacyMessage(f.edits.at(-1)!.spec), /Recent:/);
});

test("unsynchronized edits remain unseen and appear in the final Recent", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  await f.lifecycle.setSessionStatus(session, "Working");
  f.setEdit(async () => false);
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(30_000); await settleStatus(f);
  f.setEdit(async () => true);
  await f.lifecycle.clearSessionStatus(session);
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Done · 30s\nRecent: Running command/);
  assert.equal(f.sent.length, 1);
});

test("runtime interruption finalizes unseen Recent through the same terminal renderer", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Waiting");
  await f.lifecycle.clearAllSessionStatusMessages();
  const text = renderLegacyMessage(f.edits.at(-1)!.spec);
  assert.match(text, /Working · Interrupted/); assert.match(text, /Recent: Waiting/);
  t.mock.timers.tick(30_000); await settleStatus(f);
  assert.equal(f.edits.length, 1);
});

test("errors update Working immediately, deduplicate and restart the ordinary window at delivery", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  f.deps.isThreadBusy = () => true;
  f.deps.waitForThreadIdle = (_thread, signal) => new Promise(resolve => {
    if (signal.aborted) resolve(false);
    else signal.addEventListener("abort", () => resolve(false), { once: true });
  });
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(8_000);
  const error = { immediate: true, detail: "Issue · connection lost", detailMode: "replace" as const };
  await f.lifecycle.setSessionStatus(session, "Recovering", error);
  assert.equal(f.edits.length, 1, "urgent errors bypass foreground-idle and interval waits");
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Recent: Running command → Recovering \(Issue · connection lost\)/);
  t.mock.timers.tick(1_000);
  await f.lifecycle.setSessionStatus(session, "Recovering", error);
  await settleStatus(f);
  assert.equal(f.edits.length, 1);
  f.deps.isThreadBusy = () => false;
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(28_999); await settleStatus(f);
  assert.equal(f.edits.length, 1);
  t.mock.timers.tick(1); await settleStatus(f);
  assert.equal(f.edits.length, 2, "duplicate errors did not move the 38s deadline");
  assert.match(renderLegacyMessage(f.edits[1]!.spec), /Working · Running command · 38s/);
  assert.doesNotMatch(renderLegacyMessage(f.edits[1]!.spec), /connection lost/);
});

test("interaction urgency is event-owned and window content stays bounded", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = undefined;
  await f.lifecycle.setSessionStatus(session, "Working");
  for (let i = 0; i < 30; i++) await f.lifecycle.setSessionStatus(session, `Operation ${i} ${"x".repeat(40)}`);
  await f.lifecycle.setSessionStatus(session, "Waiting for answers", { immediate: true });
  assert.equal(f.edits.length, 1);
  const recent = f.edits[0]!.spec.body.find(part => part.type === "text" && part.text.startsWith("Recent:"));
  assert.ok(recent?.type === "text");
  assert.ok(Array.from(recent.text.replace(/^Recent: /, "")).length <= 240);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Waiting for answers/);
  await f.lifecycle.clearSessionStatus(session);
  t.mock.timers.tick(40_000); await settleStatus(f);
  await f.lifecycle.setSessionStatus(session, "Working");
  assert.doesNotMatch(renderLegacyMessage(f.sent[1]!), /Recent:/);
});

test("a refresh queued during delivery cannot restore an older state over a newer observation", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = undefined;
  await f.lifecycle.setSessionStatus(session, "Working");
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  f.setEdit(async () => { entered(); await blocked; return true; });
  t.mock.timers.tick(30_000);
  const delivering = f.lifecycle.setSessionStatus(session, "Running command");
  await ready;
  const newer = f.lifecycle.setSessionStatus(session, "Waiting");
  f.deps.store.countPendingQueuedSubmissions = async () => 2;
  const refresh = f.lifecycle.refreshSessionStatus(session);
  await new Promise(setImmediate);
  release(); await Promise.all([delivering, newer, refresh]);
  f.setEdit(async () => true);
  t.mock.timers.tick(30_000); await settleStatus(f);
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Waiting · 1m 0s/);
  assert.doesNotMatch(renderLegacyMessage(f.edits.at(-1)!.spec), /Recent:/, "the current Waiting stage is already visible");
});

test("queue-only changes refresh Working through the same interval", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let queued = 0;
  f.deps.store.countPendingQueuedSubmissions = async () => queued;
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  await f.lifecycle.setSessionStatus(session, "Working");
  queued = 2;
  await f.lifecycle.refreshSessionStatus(session);
  t.mock.timers.tick(29_999); await new Promise(setImmediate);
  assert.equal(f.edits.length, 0);
  queued = 3;
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Queued: 3/);
  t.mock.timers.tick(30_000);
  await f.lifecycle.refreshSessionStatus(session);
  assert.equal(f.edits.length, 1, "duplicate queue notifications do not refresh the clock");
  await f.lifecycle.clearSessionStatus(session);
  await f.lifecycle.refreshSessionStatus(session);
  assert.equal(f.sent.length, 1, "a queue change cannot recreate a closed Working panel");
});

test("deferred Working detail updates with an unchanged label survive and are not appended twice", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => ({ typingEnabled: false, progressIntervalMs: 5_000, workingIntervalMs: 20_000 });
  f.deps.waitForBackgroundRefresh = async (_source, _session, signal) => !signal.aborted;
  await f.lifecycle.setSessionStatus(session, "Running", { detail: "first", detailMode: "replace" });
  t.mock.timers.tick(1_000);
  await f.lifecycle.setSessionStatus(session, "Running", { detail: " second", detailMode: "append" });
  t.mock.timers.tick(19_000); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /first second/);
  assert.doesNotMatch(renderLegacyMessage(f.edits[0]!.spec), /second second/);
});

test("label changes share one throttle and refresh only the latest eligible status", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  t.mock.timers.tick(1_000);
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(1_000);
  await f.lifecycle.setSessionStatus(session, "Waiting");
  assert.equal(f.edits.length, 0);
  t.mock.timers.tick(3_000); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Waiting · 5s/);
  let current = true;
  await f.lifecycle.setSessionStatus(session, "Thinking", undefined, () => current);
  current = false;
  t.mock.timers.tick(5_000); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1);
});

test("completion cancels delayed status refreshes and cannot recreate an expired panel", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.clearSessionStatus(session);
  t.mock.timers.tick(10_000); await new Promise(setImmediate);
  assert.equal(f.sent.length, 1); assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Done/);
  await f.lifecycle.stop();
  await f.lifecycle.setSessionStatus(session, "Working");
  assert.equal(f.sent.length, 1);
});

test("a slow typing request never delays status notification handling", async () => {
  const f = fixture();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.deps.sendTypingOnce = () => blocked;
  await f.lifecycle.applyStatusUpdate(session, { threadId: "thread", kind: "running", label: "Working", detail: null, detailMode: null });
  assert.equal(f.sent.length, 1);
  release(); await f.lifecycle.stop();
});

test("runtime cleanup waits for an in-flight creation before closing the panel", async () => {
  const f = fixture();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const send = f.deps.sendMessageSpec;
  f.deps.sendMessageSpec = async (...args) => { entered(); await blocked; return send(...args); };
  const creating = f.lifecycle.setSessionStatus(session, "Working");
  await started;
  const closing = f.lifecycle.clearAllSessionStatusMessages();
  release(); await creating; await closing;
  assert.equal(f.sent.length, 1); assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Interrupted/);
  assert.equal(f.deps.statusMessageBySession.size, 0);
  await f.lifecycle.stop();
});

test("existing-panel refreshes wait outside foreground work and queue changes keep the latest label", async t => {
  let now = 100_000; t.mock.method(Date, "now", () => now);
  const f = fixture(), queue = new KeyedQueue();
  f.deps.isThreadBusy = thread => queue.hasPending(thread);
  f.deps.waitForThreadIdle = (thread, signal) => queue.waitForIdle(thread, signal);
  await f.lifecycle.setSessionStatus(session, "Working"); now += 6_000;
  let release!: () => void;
  const foreground = queue.run("thread", () => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(setImmediate);
  try {
    await f.lifecycle.setSessionStatus(session, "Thinking");
    await f.lifecycle.setSessionStatus(session, "Waiting");
    await f.lifecycle.refreshSessionStatus(session);
    assert.equal(f.edits.length, 0);
  } finally { release(); await foreground; }
  await new Promise(setImmediate);
  assert.equal(f.edits.length, 1); assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Waiting/);
  await f.lifecycle.stop();
});

test("stopping a panel with a queued refresh does not wait for foreground work", async () => {
  const f = fixture(), queue = new KeyedQueue();
  f.deps.isThreadBusy = thread => queue.hasPending(thread);
  f.deps.waitForThreadIdle = (thread, signal) => queue.waitForIdle(thread, signal);
  await f.lifecycle.setSessionStatus(session, "Working");
  let release!: () => void;
  const foreground = queue.run("thread", () => new Promise<void>(resolve => { release = resolve; }));
  await f.lifecycle.setSessionStatus(session, "Waiting");
  await f.lifecycle.stop();
  assert.equal(f.edits.length, 0);
  release(); await foreground;
});

test("Working preserves its ID and clock across repeated timeouts, retries identical detail and finalizes in place", async t => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const f = fixture();
  await f.lifecycle.setSessionStatus(session, "Working");
  f.setEdit(async () => { throw Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" }); });
  now += 10_000;
  await f.lifecycle.setSessionStatus(session, "Thinking", { detail: "**Planning**", detailMode: "replace" });
  assert.equal(f.sent.length, 1);
  assert.equal(f.deps.statusLastEditAtBySession.get(session.id), 100_000, "failed writes never move the confirmed-delivery clock");
  now += 1_000;
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.equal(f.edits.length, 1, "a pending edit is still throttled");
  now += 5_000;
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.equal(f.edits.length, 2, "identical detail retries after the throttle");
  f.setEdit(async () => true);
  now += 5_000;
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Thinking · 21s/);
  now += 5_000;
  await f.lifecycle.clearSessionStatus(session);
  assert.equal(f.sent.length, 1);
  assert.ok(f.edits.every(edit => edit.id === "status-1"));
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Done · 26s$/);
  assert.deepEqual(f.edits.at(-1)!.spec.actions, []);
  assert.equal(f.deps.statusMessageBySession.size, 0);
});

test("only a confirmed missing message is replaced, preserving elapsed time on Slack and Telegram", async t => {
  for (const error of [{ data: { error: "message_not_found" } },
    { error_code: 400, description: "Bad Request: message to edit not found" }]) {
    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    const f = fixture();
    await f.lifecycle.setSessionStatus(session, "Working");
    f.setEdit(async () => { throw error; });
    now += 12_000;
    await f.lifecycle.setSessionStatus(session, "Thinking");
    assert.equal(f.sent.length, 2);
    assert.match(renderLegacyMessage(f.sent[1]!), /Working · Thinking · 12s/);
    f.setEdit(async () => true);
    now += 5_000;
    await f.lifecycle.clearSessionStatus(session);
    assert.equal(f.edits.at(-1)!.id, "status-2");
    assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Done · 17s$/);
  }
});

test("permission failures, unavailable threads and false edit results never cause a Working replacement", async () => {
  for (const rejection of [false, { error_code: 403 }, { data: { error: "cant_update_message" } },
    { data: { error: "thread_not_found" } }, { data: { error: "missing_scope" } }, { statusCode: 503 }]) {
    const f = fixture();
    await f.lifecycle.setSessionStatus(session, "Working");
    f.setEdit(async () => { if (rejection === false) return false; throw rejection; });
    await f.lifecycle.setSessionStatus(session, "Thinking");
    assert.equal(f.sent.length, 1);
    assert.equal(f.deps.statusMessageBySession.get(session.id)?.messageId, "status-1");
    f.setEdit(async () => true);
    await f.lifecycle.clearSessionStatus(session);
    assert.equal(f.edits.at(-1)!.id, "status-1");
  }
});

test("Telegram unchanged acknowledgement counts as a synchronized Working edit", async t => {
  let now = 100_000; t.mock.method(Date, "now", () => now);
  const f = fixture();
  await f.lifecycle.setSessionStatus(session, "Working");
  f.setEdit(async () => { throw { error_code: 400, description: "Bad Request: message is not modified" }; });
  now += 5_000;
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.equal(f.sent.length, 1);
  assert.equal(f.edits.length, 1);
  assert.match(f.deps.statusMessageBySession.get(session.id)!.text, /Working · Thinking/);
});

test("a finalization timeout never sends another Working and the next turn starts fresh", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Thinking");
  f.setEdit(async () => { throw new Error("request timeout"); });
  await f.lifecycle.clearSessionStatus(session);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.edits[0]!.spec.actions, []);
  assert.equal(f.deps.statusMessageBySession.size, 0);
  await f.lifecycle.setSessionStatus(session, "Working");
  assert.equal(f.sent.length, 2);
});

test("terminal retries keep the same Working ID and frozen elapsed, Recent and context", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let context = "Context 40% used";
  f.deps.getContextUsage = () => context;
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(3_000);
  f.setEdit(async () => { throw { error_code: 502, description: "Bad Gateway" }; });
  await f.lifecycle.clearSessionStatus(session);
  const snapshot = structuredClone(f.edits[0]!.spec);
  assert.match(renderLegacyMessage(snapshot), /Done · 3s\nRecent: Thinking → Running command/);
  assert.equal(f.deps.statusMessageBySession.size, 0, "retry snapshot survives active-state cleanup");
  context = "Context 99% used";
  t.mock.timers.tick(4_999); await settleStatus(f);
  assert.equal(f.edits.length, 1);
  f.setEdit(async () => true);
  t.mock.timers.tick(1); await settleStatus(f);
  assert.deepEqual(f.edits.map(edit => edit.id), ["status-1", "status-1"]);
  assert.deepEqual(f.edits[1]!.spec, snapshot);
  t.mock.timers.tick(120_000); await settleStatus(f);
  assert.equal(f.edits.length, 2);
  assert.equal(f.sent.length, 1);
});

test("terminal delivery retries at 5, 15 and 30 seconds and then abandons the known ID", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Thinking");
  f.setEdit(async () => { throw new Error("request timeout"); });
  await f.lifecycle.clearSessionStatus(session);
  let attempts = 1;
  for (const delay of [5_000, 15_000, 30_000]) {
    t.mock.timers.tick(delay - 1); await settleStatus(f);
    assert.equal(f.edits.length, attempts);
    t.mock.timers.tick(1); await settleStatus(f);
    assert.equal(f.edits.length, ++attempts);
  }
  t.mock.timers.tick(120_000); await settleStatus(f);
  assert.equal(f.edits.length, 4);
  assert.equal(f.sent.length, 1);
});

for (const rejection of [false, { error_code: 400, description: "message to edit not found" },
  { error_code: 403, description: "Forbidden" }, { data: { error: "missing_scope" } },
  { error_code: 400, description: "message is not modified" }]) {
  test(`terminal delivery never recreates or retries a known refusal: ${JSON.stringify(rejection)}`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const f = fixture(); t.after(() => f.lifecycle.stop());
    await f.lifecycle.setSessionStatus(session, "Thinking");
    f.setEdit(async () => { if (rejection === false) return false; throw rejection; });
    await f.lifecycle.clearSessionStatus(session);
    t.mock.timers.tick(120_000); await settleStatus(f);
    assert.equal(f.edits.length, 1); assert.equal(f.sent.length, 1);
  });
}

for (const change of ["owner", "turn", "preparation", "status", "stop"] as const) {
  test(`terminal retry is cancelled after a change of ${change}`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const f = fixture(); t.after(() => f.lifecycle.stop());
    let authorized = true;
    f.deps.captureFinalizationContext = async () => ({ key: "lease-1", canSend: async () => authorized });
    await f.lifecycle.setSessionStatus(session, "Thinking");
    f.setEdit(async () => { throw new Error("request timeout"); });
    await f.lifecycle.clearSessionStatus(session);
    if (change === "owner") authorized = false;
    if (change === "turn") await f.lifecycle.beginTurn(session, "new-turn", true);
    if (change === "preparation") { f.lifecycle.beginPreparation(session, async () => true); await settleStatus(f); }
    if (change === "status") await f.lifecycle.setSessionStatus(session, "Working");
    if (change === "stop") await f.lifecycle.stop();
    t.mock.timers.tick(120_000); await settleStatus(f);
    assert.equal(f.edits.length, 1);
  });
}

test("a new status queued during finalization cancels the retry after the preceding write fails", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Thinking");
  let fail!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  f.setEdit(() => new Promise<boolean>((_resolve, reject) => {
    fail = () => reject(new Error("request timeout")); entered();
  }));
  const finishing = f.lifecycle.clearSessionStatus(session); await ready;
  const next = f.lifecycle.setSessionStatus(session, "Working");
  fail(); await finishing; await next;
  t.mock.timers.tick(120_000); await settleStatus(f);
  assert.equal(f.edits.length, 1);
  assert.equal(f.deps.statusMessageBySession.get(session.id)?.messageId, "status-2");
});

test("runtime interruption retries the same Interrupted snapshot", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Thinking");
  f.setEdit(async () => { throw new Error("network timeout"); });
  await f.lifecycle.clearAllSessionStatusMessages();
  f.setEdit(async () => true);
  t.mock.timers.tick(5_000); await settleStatus(f);
  assert.equal(f.edits.length, 2);
  assert.match(renderLegacyMessage(f.edits[1]!.spec), /Working · Interrupted/);
  assert.deepEqual(f.edits[0], f.edits[1]);
});

test("a terminal retry waiting inside transport rechecks ownership before its physical edit", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let authorized = true, release!: () => void;
  f.deps.captureFinalizationContext = async () => ({ key: "lease-1", canSend: async () => authorized });
  await f.lifecycle.setSessionStatus(session, "Thinking");
  let attempts = 0, writes = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.deps.editMessageSpec = async (_source, _id, _spec, options) => {
    if (++attempts === 1) throw new Error("request timeout");
    await blocked;
    if (options?.deliverySignal?.aborted || await options?.canSend?.() === false) return false;
    writes++; return true;
  };
  await f.lifecycle.clearSessionStatus(session);
  t.mock.timers.tick(5_000); await settleStatus(f);
  assert.equal(attempts, 2);
  authorized = false; release(); await settleStatus(f);
  assert.equal(writes, 0);
  t.mock.timers.tick(120_000); await settleStatus(f);
  assert.equal(attempts, 2);
});

test("stop aborts a terminal retry waiting inside transport", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.setSessionStatus(session, "Thinking");
  let attempts = 0, aborted = false;
  f.deps.editMessageSpec = async (_source, _id, _spec, options) => {
    if (++attempts === 1) throw new Error("request timeout");
    assert.ok(options?.deliverySignal);
    await new Promise<void>(resolve => options.deliverySignal!.addEventListener("abort", () => {
      aborted = true; resolve();
    }, { once: true }));
    assert.equal(await options.canSend?.(), false);
    return false;
  };
  await f.lifecycle.clearSessionStatus(session);
  t.mock.timers.tick(5_000); await settleStatus(f);
  await f.lifecycle.stop();
  assert.equal(aborted, true);
  t.mock.timers.tick(120_000); await settleStatus(f);
  assert.equal(attempts, 2);
});

test("Working omits Thinking summaries on every transport while recovery detail stays literal", async t => {
  let now = 100_000; t.mock.method(Date, "now", () => now);
  const f = fixture();
  await f.lifecycle.setSessionStatus(session, "Thinking", {
    detail: "**Planning separate acceptance scenario**", detailMode: "replace"
  });
  const spec = f.sent[0]!;
  assert.equal(spec.body.length, 1);
  const slack = renderSlackMessageSpec(session.telegramChatId, spec, null)[0];
  assert.equal(slack?.type, "markdown");
  assert.ok(slack?.type === "markdown" && !slack.text.includes("Planning"));
  const telegram = renderTelegramMessageSpec(spec);
  assert.ok(!telegram.markdown.includes("Planning"));
  assert.ok(!telegram.html.includes("Planning"));
  assert.equal(presentWebMessage(spec).body.length, 1);
  now += 5_000;
  await f.lifecycle.setSessionStatus(session, "Recovering", { detail: "Issue · `connection lost`", detailMode: "replace" });
  assert.deepEqual(f.edits[0]!.spec.body.at(-1), { type: "text", text: "Issue · `connection lost`" });
});

test("the Slack transport keeps one Working through an update timeout and completion", async t => {
  let now = 100_000, fail = false;
  t.mock.method(Date, "now", () => now);
  const posts: Array<Record<string, unknown>> = [], updates: Array<Record<string, unknown>> = [];
  const client = {
    conversations: { history: async () => ({ ok: true, messages: [{ ts: "1" }] }) },
    chat: {
      postMessage: async (payload: Record<string, unknown>) => {
        posts.push(payload);
        return { channel: "C", ts: "2", message: { thread_ts: "1" } };
      },
      update: async (payload: Record<string, unknown>) => {
        updates.push(payload);
        if (fail) throw new Error("The operation was aborted due to timeout");
        return { ok: true };
      }
    }
  } as unknown as WebClient;
  const transport = new SlackMessageTransport(client), f = fixture();
  f.deps.sendMessageSpec = async (chatId, spec, options) => {
    const sent = await transport.sendMessageSpec(chatId, spec, options);
    return sent ? { message_id: String(sent.message_id) } : null;
  };
  f.deps.editMessageSpec = (chatId, id, spec) => transport.editMessageSpec(chatId, id, spec);
  await f.lifecycle.setSessionStatus(session, "Thinking");
  fail = true;
  now += 10_000;
  await f.lifecycle.setSessionStatus(session, "Running command");
  fail = false;
  now += 6_000;
  await f.lifecycle.setSessionStatus(session, "Running command");
  now += 6_000;
  await f.lifecycle.clearSessionStatus(session);
  assert.equal(posts.length, 1);
  assert.equal(updates.length, 3);
  assert.ok(updates.every(payload => payload.ts === "2"));
  assert.match(String(updates.at(-1)?.text), /Working · Done · 22s$/);
});


test("synchronized unchanged Working edits and cleanup do not produce warning logs", async t => {
  const warnings: unknown[] = [];
  t.mock.method(logger, "warn", (...args: unknown[]) => { warnings.push(args); });
  const f = fixture();
  await f.lifecycle.setSessionStatus(session, "Working");
  f.setEdit(async () => { throw { error_code: 400, description: "Bad Request: message is not modified" }; });
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.clearSessionStatus(session);
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.clearAllSessionStatusMessages();
  assert.deepEqual(warnings, []);
  assert.equal(f.deps.statusMessageBySession.size, 0);
});

test("Working intervals start at confirmed delivery rather than time spent waiting to send", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const send = f.deps.sendMessageSpec;
  f.deps.sendMessageSpec = async (...args) => { entered(); await blocked; return send(...args); };
  const creating = f.lifecycle.setSessionStatus(session, "Working"); await ready;
  t.mock.timers.tick(15_000); release(); await creating;
  await f.lifecycle.setSessionStatus(session, "Thinking");
  t.mock.timers.tick(29_999); await new Promise(setImmediate);
  assert.equal(f.edits.length, 0, "the initial network wait does not consume the next update interval");
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Thinking · 45s/);
});

async function settleStatus(f: ReturnType<typeof fixture>): Promise<void> {
  await Promise.allSettled([...f.deps.statusOpBySession.values()]);
  await new Promise(setImmediate);
}

test("Preparing creates one panel without controls and activates immediately before ordinary throttled updates", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  f.deps.getRefreshPolicy = () => telegramRefreshPolicy;
  const preparing = f.lifecycle.beginPreparation(session, async () => true);
  await settleStatus(f);
  assert.equal(f.sent.length, 1);
  assert.match(renderLegacyMessage(f.sent[0]!), /Working · Preparing · 0s/);
  assert.deepEqual(f.sent[0]!.actions, []);
  preparing.finish(true); await settleStatus(f);
  assert.equal(f.sent.length, 1); assert.equal(f.edits.length, 1);
  assert.equal(f.edits[0]!.id, "status-1");
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · 0s/);
  assert.doesNotMatch(renderLegacyMessage(f.edits[0]!.spec), /Recent: Working/);
  assert.deepEqual(f.edits[0]!.spec.actions.map(action => action.callback), ["quick:interrupt"]);
  await f.lifecycle.setSessionStatus(session, "Thinking");
  await f.lifecycle.setSessionStatus(session, "Running command");
  t.mock.timers.tick(29_999); await new Promise(setImmediate);
  assert.equal(f.edits.length, 1);
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.equal(f.edits.length, 2);
  assert.match(renderLegacyMessage(f.edits[1]!.spec), /Running command/);
  assert.match(renderLegacyMessage(f.edits[1]!.spec), /Recent: Thinking → Running command/);
});

test("a real runtime status owns the panel before a late local preparation failure", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  const preparation = f.lifecycle.beginPreparation(session, async () => true);
  await settleStatus(f);
  await f.lifecycle.applyStatusUpdate(session, { threadId: "thread", kind: "running", label: "Thinking", detail: null, detailMode: null });
  preparation.finish(false); await settleStatus(f);
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Thinking/);
  assert.equal(f.edits.length, 1);
  await f.lifecycle.clearSessionStatus(session);
  preparation.finish(true); await settleStatus(f);
  assert.equal(f.sent.length, 1);
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Done/);
});

test("a rejected start finalizes a delivered Preparing panel without controls", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  const preparation = f.lifecycle.beginPreparation(session, async () => true);
  await settleStatus(f);
  preparation.finish(false); await settleStatus(f);
  assert.equal(f.sent.length, 1); assert.equal(f.edits.length, 1);
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Working · Start failed/);
  assert.deepEqual(f.edits[0]!.spec.actions, []);
  assert.equal(f.deps.statusMessageBySession.size, 0);
});

test("quick completion cancels a queued Preparing create and late acceptance cannot revive it", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const send = f.deps.sendMessageSpec;
  f.deps.sendMessageSpec = async (...args) => {
    entered(); await blocked;
    if (await args[2]?.canSend?.() === false) return null;
    return send(...args);
  };
  const preparation = f.lifecycle.beginPreparation(session, async () => true); await ready;
  const finished = f.lifecycle.clearSessionStatus(session);
  release(); await finished;
  preparation.finish(true); await settleStatus(f);
  assert.equal(f.sent.length, 0); assert.equal(f.edits.length, 0);
});

test("Preparing rechecks delivery permission after waiting for its send slot", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let current = true, release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const send = f.deps.sendMessageSpec;
  f.deps.sendMessageSpec = async (...args) => {
    entered(); await blocked;
    if (await args[2]?.canSend?.() === false) return null;
    return send(...args);
  };
  const preparation = f.lifecycle.beginPreparation(session, async () => current); await ready;
  current = false; release(); await settleStatus(f);
  preparation.finish(false); await settleStatus(f);
  assert.equal(f.sent.length, 0); assert.equal(f.edits.length, 0);
});

test("an in-flight Preparing create finishes before startup failure closes its known message ID", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const send = f.deps.sendMessageSpec;
  f.deps.sendMessageSpec = async (...args) => { const result = await send(...args); entered(); await blocked; return result; };
  const preparation = f.lifecycle.beginPreparation(session, async () => true); await ready;
  preparation.finish(false); release(); await settleStatus(f);
  assert.equal(f.sent.length, 1); assert.equal(f.edits.length, 1);
  assert.equal(f.edits[0]!.id, "status-1");
  assert.match(renderLegacyMessage(f.edits[0]!.spec), /Start failed/);
});

test("an unknown initial Working send is not automatically duplicated by activation or later status", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let attempts = 0;
  f.deps.sendMessageSpec = async () => { attempts++; throw new Error("network outcome unknown"); };
  const preparation = f.lifecycle.beginPreparation(session, async () => true);
  await settleStatus(f); preparation.finish(true); await settleStatus(f);
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.equal(attempts, 1);
  await f.lifecycle.clearSessionStatus(session);
  f.lifecycle.beginPreparation(session, async () => true); await settleStatus(f);
  assert.equal(attempts, 2, "a new turn has a new status generation");
});

test("foreign turn Working waits for confirmed content and retains its original clock and latest state", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.beginTurn(session, "foreign", false);
  await f.lifecycle.setSessionStatus(session, "Working");
  const spec = { kind: "user", session: { id: session.id } } as MessageSpec;
  assert.equal(f.lifecycle.observeDelivery(session.telegramChatId, { ...spec, kind: "working" }), undefined);
  const delivered = f.lifecycle.observeDelivery(session.telegramChatId, spec)!;
  t.mock.timers.tick(2_000);
  await f.lifecycle.setSessionStatus(session, "Running");
  assert.equal(f.sent.length, 0, "pending User does not authorize Working");
  delivered();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 1);
  assert.match(renderLegacyMessage(f.sent[0]!), /Working · Running · 2s/);
  delivered();
  await f.lifecycle.clearSessionStatus(session);
  assert.equal(f.sent.length, 1);
  assert.equal(f.edits.at(-1)!.id, "status-1");
  assert.match(renderLegacyMessage(f.edits.at(-1)!.spec), /Working · Done/);
});

test("native input keeps immediate Working even when submission finishes before turn started", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  const preparation = f.lifecycle.beginPreparation(session, async () => true);
  preparation.finish(true);
  await new Promise(setImmediate);
  await f.lifecycle.beginTurn(session, "native", false);
  await f.lifecycle.setSessionStatus(session, "Running");
  assert.equal(f.sent.length, 1);
  assert.equal(f.lifecycle.observeDelivery(session.telegramChatId, { kind: "user", session: { id: session.id } } as MessageSpec), undefined);
});

test("turn display receipts cannot authorize another turn, source, session or a disconnected runtime", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  const spec = { kind: "user", session: { id: session.id } } as MessageSpec;
  await f.lifecycle.beginTurn(session, "old", false);
  await f.lifecycle.setSessionStatus(session, "Working");
  const stale = f.lifecycle.observeDelivery(session.telegramChatId, spec)!;
  await f.lifecycle.beginTurn(session, "new", false);
  await f.lifecycle.setSessionStatus(session, "Thinking");
  stale();
  assert.equal(f.lifecycle.observeDelivery("another-source", spec), undefined);
  assert.equal(f.lifecycle.observeDelivery(session.telegramChatId, spec, "old"), undefined);
  assert.equal(f.lifecycle.observeDelivery(session.telegramChatId, { ...spec, session: { id: "another-session" } }), undefined);
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 0);
  const latest = f.lifecycle.observeDelivery(session.telegramChatId, spec)!;
  await f.lifecycle.clearAllSessionStatusMessages();
  latest();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 0);
});

test("no-User turns can show other content or urgent errors and empty completion discards the wait", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  await f.lifecycle.beginTurn(session, "empty", false);
  await f.lifecycle.setSessionStatus(session, "Working");
  await f.lifecycle.clearSessionStatus(session);
  assert.equal(f.sent.length, 0);
  await f.lifecycle.beginTurn(session, "approval", false);
  await f.lifecycle.setSessionStatus(session, "Working");
  f.lifecycle.observeDelivery(session.telegramChatId, { kind: "decision", session: { id: session.id } } as MessageSpec)!();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 1);
  await f.lifecycle.clearSessionStatus(session);
  await f.lifecycle.beginTurn(session, "error", false);
  await f.lifecycle.setSessionStatus(session, "Retrying", { immediate: true, detail: "Connection failed" });
  assert.equal(f.sent.length, 2, "urgent errors bypass missing User");
  assert.match(renderLegacyMessage(f.sent.at(-1)!), /Connection failed/);
});

test("receipt-triggered Working rechecks turn authorization at the actual send", async t => {
  const f = fixture(); t.after(() => f.lifecycle.stop());
  let allowed = false;
  f.deps.canDisplayTurn = async (_session, turnId) => { assert.equal(turnId, "revocable"); return allowed; };
  const send = f.deps.sendMessageSpec;
  f.deps.sendMessageSpec = async (source, spec, options) => await options?.canSend?.() === false ? null : send(source, spec, options);
  await f.lifecycle.beginTurn(session, "revocable", false);
  await f.lifecycle.setSessionStatus(session, "Working");
  f.lifecycle.observeDelivery(session.telegramChatId, { kind: "user", session: { id: session.id } } as MessageSpec, "revocable")!();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 0);
  allowed = true;
  await f.lifecycle.setSessionStatus(session, "Thinking");
  assert.equal(f.sent.length, 1, "authorization skips do not create uncertain delivery or block a later eligible send");
});
