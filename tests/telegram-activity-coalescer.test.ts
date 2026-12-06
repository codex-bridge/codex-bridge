import assert from "node:assert/strict";
import test from "node:test";
import { TelegramActivityCoalescer } from "../src/telegram/activity-coalescer.js";
import { TelegramDeliveryBudget, setTelegramBudget } from "../src/telegram/delivery-budget.js";
import { createTelegramMessageTransport, TelegramMessageTransport } from "../src/telegram/transport.js";
import { createActivityMessage, createMessage } from "../src/bridge/messages/factory.js";
import { renderLegacyMessage } from "../src/bridge/messages/legacy-adapter.js";
import { renderTelegramMessageSpec } from "../src/telegram/message-renderer.js";
import type { BridgeMessageOptions } from "../src/bridge/transport.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import type { Bot } from "grammy";
import { logger } from "../src/logging/logger.js";
import { VersionUpdateNotifier } from "../src/bridge/notifications/version-update.js";
import type { SessionRecord } from "../src/shared/types.js";

logger.configureOutput({ console: "none", file: false });
const activity = (label: string, text = label, id = "session") => createActivityMessage({
  kind: "progress", activityGroup: "worklog", titleLabel: label, session: { id, directory: "/project" }, body: [{ type: "text", text }]
});
const notice = (label: string, text = label, id = "session") => createActivityMessage({
  kind: "system", titleLabel: label, session: { id, directory: "/project" }, body: [{ type: "text", text }]
});
const reply = () => createMessage({ kind: "codex", session: { id: "session", directory: "/project" }, body: [{ type: "text", text: "Done" }] });

function fixture(t: test.TestContext, initialBusy = true) {
  let busy = initialBusy, allowed = true, revision = 1, nextId = 0;
  const writes: Array<{ source: string; id: string; spec: MessageSpec; edit: boolean }> = [];
  let beforeEdit = async () => {};
  let failSend = false;
  const coalescer = new TelegramActivityCoalescer({
    delay: () => busy ? 60_000 : 0,
    captureContext: async (_source, id) => {
      const captured = revision;
      return allowed ? { key: `${id}:${revision}`, canSend: async () => allowed && captured === revision } : null;
    },
    send: async (source, spec, options) => {
      if (await options?.canSend?.() === false) return null;
      if (failSend) throw new Error("unknown first send");
      const id = String(++nextId); writes.push({ source, id, spec, edit: false }); return { message_id: id };
    },
    edit: async (source, id, spec, options) => {
      await beforeEdit();
      if (await options?.canSend?.() === false) return false;
      writes.push({ source, id, spec, edit: true }); return true;
    }
  });
  t.after(() => coalescer.stop());
  return { coalescer, writes, busy: (value: boolean) => { busy = value; }, revoke: () => { allowed = false; },
    renew: () => { revision++; }, failSend: () => { failSend = true; }, beforeEdit: (callback: typeof beforeEdit) => { beforeEdit = callback; },
    send: (spec: MessageSpec, source = "telegram:-1:10", options?: BridgeMessageOptions) => coalescer.send(source, spec, options),
    edit: (id: string, spec: MessageSpec, source = "telegram:-1:10", options?: BridgeMessageOptions) => coalescer.edit(source, id, spec, options) };
}

test("twenty congested activity records become one card plus one edit before the reply", async t => {
  const f = fixture(t);
  for (let i = 0; i < 20; i++) await f.send(activity(i % 2 ? "Called" : "Run", `record ${i}`));
  assert.equal(f.writes.length, 1, "accepted entries do not each trigger an API edit");
  await f.send(reply());
  assert.deepEqual(f.writes.map(w => [w.id, w.edit]), [["1", false], ["1", true], ["2", false]]);
  const merged = f.writes[1]!.spec;
  assert.equal(merged.title, "Worklog · /project"); assert.equal(merged.presentation, "activity");
  const text = renderLegacyMessage(merged);
  assert.equal(text, "Worklog · /project\nEarlier · Run ×10 · Called ×9\nLatest · Called\nrecord 19");
  const rendered = renderTelegramMessageSpec(merged);
  assert.match(rendered.markdown, /^<footer>Worklog · \/project<br>Earlier · Run ×10 · Called ×9<br>Latest · Called<br>record 19/);
  assert.equal(rendered.html, text, "HTML fallback retains the same group spacing");
  assert.doesNotMatch(text, /record (?:[0-9]|1[0-8])(?:\n|$)/);
});

test("normal load merges consecutive activity immediately on the next flush and pressure changes retain the same card", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, false);
  const first = await f.send(activity("Run")), second = await f.send(activity("Called"));
  assert.equal(first!.message_id, "1"); assert.equal(first!.deferred, undefined);
  assert.match(second!.message_id, /^tg-activity:/); assert.equal(second!.deferred, true);
  assert.equal(f.writes.length, 1, "first entry is already visible; a following entry does not create another card");
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.equal(f.writes.length, 2); assert.equal(f.writes[1]!.id, "1");
  assert.match(renderLegacyMessage(f.writes[1]!.spec), /Earlier · Run ×1\nLatest · Called\nCalled/);
  f.busy(true);
  const third = await f.send(activity("Edited"));
  assert.match(third!.message_id, /^tg-activity:/); assert.equal(f.writes.length, 2);
  f.busy(false);
  await f.send(notice("Hook"));
  await f.send(reply());
  assert.equal(f.writes[2]!.id, "1");
  assert.equal(renderLegacyMessage(f.writes[2]!.spec), "Worklog · /project\nEarlier · Run ×1 · Called ×1\nLatest · Edited\nEdited");
  assert.equal(f.writes[3]!.spec.activityLabel, "Hook");
  assert.equal(f.writes[4]!.edit, false);
});

test("updates replace the latest detail without counting edits or reviving older details", async t => {
  const f = fixture(t);
  const first = await f.send(activity("Run", "Run ×3 · Succeeded ×3"));
  const second = await f.send(activity("Called", "old call detail"));
  await f.edit(second!.message_id, activity("Called", "latest call detail"));
  await f.edit(first!.message_id, activity("Run", "Run ×4 · Succeeded ×4"));
  assert.equal(f.writes.length, 1);
  await f.send(reply());
  assert.equal(renderLegacyMessage(f.writes[1]!.spec), "Worklog · /project\nEarlier · Run ×1\nLatest · Called\nlatest call detail");
  assert.doesNotMatch(renderLegacyMessage(f.writes[1]!.spec), /Run ×4|old call detail/);
  f.busy(false);
  await f.edit(first!.message_id, activity("Run", "another old detail"));
  assert.equal(f.writes.length, 3, "an invisible old detail change does not consume another API edit");
});

for (const busy of [false, true]) test(`workflow and status cards stay separate and chronological at ${busy ? "busy" : "normal"} load`, async t => {
  const f = fixture(t, busy);
  await f.send(activity("Run", "old command detail"));
  await f.send(activity("Called", "current tool detail"));
  const hook = await f.send(notice("Hook", "stop · Running"));
  await f.send(notice("Rate limit", "weekly: 60% left"));
  await f.edit(hook!.message_id, notice("Hook", "stop · Completed"));
  await f.send(activity("Edited", "changed.ts (+8 -1)"));
  await f.send(reply());
  const cards = new Map(f.writes.map(write => [write.id, renderLegacyMessage(write.spec)]));
  assert.equal(cards.size, 4);
  assert.equal(cards.get("1"), "Worklog · /project\nEarlier · Run ×1\nLatest · Called\ncurrent tool detail");
  assert.equal(cards.get("2"), "Status · /project\nHook:\nstop · Completed\nRate limit:\nweekly: 60% left");
  assert.equal(cards.get("3"), "Edited · /project\nchanged.ts (+8 -1)");
  assert.equal(cards.get("4"), "Codex · /project\nDone");
});

test("status rollover keeps every original notice instead of truncating a combined card", async t => {
  const f = fixture(t);
  const texts = Array.from({ length: 7 }, (_, i) => `notice ${i}: ${String(i).repeat(340)} END-${i}`);
  for (const text of texts) await f.send(notice("Information", text));
  await f.send(reply());
  const cards = new Map(f.writes.map(write => [write.id, renderLegacyMessage(write.spec)]));
  const content = [...cards.values()].join("\n");
  for (const text of texts) {
    assert.ok(content.includes(text));
    assert.equal(content.split(text).length - 1, 1);
  }
  assert.doesNotMatch(content, /Earlier|Latest|…/);
  assert.equal(cards.size, 5, "four bounded notice cards and the reply");
});

test("unknown activity retains details even when its title happens to look like a workflow type", async t => {
  const f = fixture(t);
  for (const text of ["first required notice", "second required notice"]) {
    await f.send(createActivityMessage({ kind: "progress", titleLabel: "Run", session: { id: "session", directory: "/project" },
      body: [{ type: "text", text }] }));
  }
  await f.send(reply());
  assert.equal(renderLegacyMessage(f.writes[1]!.spec), "Status · /project\nRun:\nfirst required notice\nRun:\nsecond required notice");
});

for (const busy of [false, true]) test(`version reminders join preceding activity before Actions at ${busy ? "busy" : "normal"} load`, async t => {
  const f = fixture(t, busy);
  const session = { id: "session", codexThreadId: "session", telegramChatId: "telegram:-1:10", pathKey: "/project" } as SessionRecord;
  const notifier = new VersionUpdateNotifier({
    readInstalledVersion: async () => "0.173.0", readLatestVersion: async () => "0.174.0",
    deliver: async (_session, source, update, canSend) => (await f.send(createActivityMessage({
      kind: "version-update", session: { id: session.id, directory: session.pathKey },
      body: [{ type: "text", text: `${update.baseline} → ${update.latest}` }]
    }), source, { canSend, disable_notification: true })) !== null
  });
  t.after(() => notifier.stop());
  await notifier.checkNow();
  await f.send(notice("Hook", "stop · Completed"));
  assert.equal(await notifier.deliverBeforeActions(session, session.telegramChatId, async () => true), true);
  assert.equal(f.writes.length, 1, "the version reminder does not send a separate card");
  await f.send(createMessage({ kind: "actions", session: { id: session.id, directory: session.pathKey },
    actions: [{ id: "go", label: "Go", callback: "go" }] }));
  assert.deepEqual(f.writes.map(write => [write.id, write.edit]), [["1", false], ["1", true], ["2", false]]);
  assert.equal(renderLegacyMessage(f.writes[1]!.spec), "Status · /project\nHook:\nstop · Completed\nCodex update available:\n0.173.0 → 0.174.0");
  assert.equal(f.writes[2]!.spec.kind, "actions");
  assert.equal(await notifier.deliverBeforeActions(session, session.telegramChatId, async () => true), false);
  assert.equal(f.writes.length, 3, "the release remains process-wide once-only after buffered acceptance");
});

for (const delay of [0, 60_000]) test(`restart freezes both physical and logical activity IDs at delay ${delay}`, async t => {
  let next = 0;
  const cards = new Map<string, string>();
  const make = () => new TelegramActivityCoalescer({
    delay: () => delay,
    send: async (_source, spec) => { const id = String(++next); cards.set(id, renderLegacyMessage(spec)); return { message_id: id }; },
    edit: async (_source, id, spec) => { cards.set(id, renderLegacyMessage(spec)); return true; }
  });
  const first = make();
  const physical = (await first.send("-1", activity("Run")))!.message_id;
  const logical = (await first.send("-1", activity("Called")))!.message_id;
  await first.boundary("-1");
  const frozen = cards.get(physical);
  assert.match(frozen!, /Earlier · Run ×1\nLatest · Called\nCalled/);
  await first.stop();
  const resumed = make();
  t.after(() => resumed.stop());
  assert.equal(await resumed.edit("-1", physical, activity("Run", "late completion")), false);
  assert.equal(await resumed.edit("-1", logical, activity("Called", "late completion")), false);
  assert.equal(cards.get(physical), frozen);
  const fresh = (await resumed.send("-1", activity("Run", "new observation")))!.message_id;
  assert.notEqual(fresh, physical);
  await resumed.send("-1", activity("Edited"));
  await resumed.boundary("-1");
  assert.match(cards.get(fresh)!, /Earlier · Run ×1\nLatest · Edited\nEdited/);
  assert.equal(cards.get(physical), frozen);
});

test("a standalone interactive card can finish as activity in the same runtime", async t => {
  const f = fixture(t, false);
  const working = reply();
  working.actions = [{ id: "interrupt", label: "Interrupt", callback: "interrupt" }];
  const sent = await f.send(working);
  assert.equal(await f.edit(sent!.message_id, notice("Working done")), true);
  assert.match(renderLegacyMessage(f.writes.at(-1)!.spec), /Working done/);
});

test("sequences cannot cross a reply, session, lease generation or topic", async t => {
  const f = fixture(t);
  await f.send(activity("Run")); await f.send(activity("Called")); await f.send(reply());
  await f.send(activity("Edited")); await f.send(notice("Compact", "Compacting", "other-session"));
  f.renew(); await f.send(activity("Run", "new lease", "other-session"));
  await f.send(activity("Called"), "telegram:-1:20");
  assert.equal(f.writes.filter(w => !w.edit).length, 6);
  assert.equal(f.writes.at(-1)!.source, "telegram:-1:20");
});

test("late edits still update the original card after a reply has closed it", async t => {
  const f = fixture(t);
  await f.send(activity("Run")); const compact = await f.send(notice("Compact started"));
  await f.send(reply()); f.busy(false);
  await f.edit(compact!.message_id, notice("Compact completed", "Elapsed 1m 42s"));
  assert.equal(f.writes.at(-1)!.id, "2"); assert.doesNotMatch(renderLegacyMessage(f.writes.at(-1)!.spec), /Run:/);
  assert.match(renderLegacyMessage(f.writes.at(-1)!.spec), /Elapsed 1m 42s/);
});

test("revoked and cancelled buffered entries never reach a later transport write", async t => {
  const f = fixture(t), controller = new AbortController();
  await f.send(activity("Run")); await f.send(activity("Called", "cancelled"), undefined, { deliverySignal: controller.signal });
  controller.abort(); await f.send(reply());
  assert.doesNotMatch(renderLegacyMessage(f.writes[1]!.spec), /cancelled/);
  const g = fixture(t);
  await g.send(activity("Run")); await g.send(activity("Called")); g.revoke();
  await g.coalescer.boundary("telegram:-1:10"); assert.equal(g.writes.length, 1);
  assert.equal(await g.send(activity("Edited")), null);
});

test("an admission guard can retire its producer state after buffered acceptance", async t => {
  const f = fixture(t); let pending = true;
  await f.send(notice("Hook"));
  const result = await f.send(notice("Rate limit", "weekly: 10% left"), undefined, { canSend: async () => pending });
  assert.ok(result); pending = false;
  await f.send(reply());
  assert.match(renderLegacyMessage(f.writes[1]!.spec), /weekly: 10% left/);
});

test("missing logical IDs never become numeric Telegram IDs or new sends", async t => {
  const f = fixture(t);
  assert.equal(await f.edit("tg-activity:expired", activity("Run")), false);
  f.failSend(); await assert.rejects(f.send(activity("Run")));
  assert.deepEqual(f.writes, []);
});

test("known-card edit retries keep the same physical identity after an unknown edit result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t); let edits = 0;
  await f.send(activity("Run")); await f.send(activity("Called"));
  f.beforeEdit(async () => { if (++edits === 1) throw new Error("unknown edit outcome"); });
  await f.coalescer.boundary("telegram:-1:10"); assert.equal(f.writes.length, 1);
  f.busy(false); t.mock.timers.tick(60_000); await new Promise(setImmediate);
  assert.equal(f.writes.length, 2); assert.equal(f.writes[1]!.id, "1"); assert.equal(f.writes[1]!.edit, true);
});

test("shutdown cancels buffer timers instead of replaying temporary activity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  await f.send(activity("Run")); await f.send(activity("Called"));
  await f.coalescer.stop(); f.busy(false); t.mock.timers.tick(120_000); await new Promise(setImmediate);
  assert.equal(f.writes.length, 1);
});

test("removing one logical entry never deletes other entries on the shared card", async t => {
  const f = fixture(t);
  const first = await f.send(activity("Run")), second = await f.send(activity("Called"));
  const removed: string[] = [];
  const remove = async (id: string) => { removed.push(id); return true; };
  await f.coalescer.remove("telegram:-1:10", first!.message_id, remove);
  await f.coalescer.remove("telegram:-1:10", first!.message_id, remove);
  await f.send(reply());
  assert.deepEqual(removed, []); assert.match(renderLegacyMessage(f.writes[1]!.spec), /Called/);
  assert.equal(await f.edit(first!.message_id, activity("Run")), false);
  assert.ok(f.coalescer.has("telegram:-1:10", second!.message_id));
});

test("buttons and critical replacements remain separate from a shared activity card", async t => {
  const f = fixture(t);
  const first = await f.send(activity("Run")); const second = await f.send(activity("Called"));
  const error = createMessage({ kind: "error", session: { id: "session", directory: "/project" }, body: [{ type: "text", text: "Connection lost" }] });
  await f.edit(second!.message_id, error);
  assert.equal(f.writes.at(-1)!.spec.kind, "error"); assert.equal(f.writes.at(-1)!.edit, false);
  await f.coalescer.remove("telegram:-1:10", first!.message_id, async () => true);
  assert.equal(await f.edit(second!.message_id, error), true);
  assert.equal(f.writes.at(-1)!.id, "2");
});

test("physical-group soft pressure is shared across topics and does not alter hard admission", () => {
  let now = 100_000;
  const budget = new TelegramDeliveryBudget({ now: () => now, sleep: async () => {} });
  for (let i = 0; i < 12; i++) { assert.equal(budget.tryAcquire("-1"), true); now += 1_000; }
  assert.ok(budget.activityDelay("-1") > 0); assert.equal(budget.activityDelay("-2"), 0);
  for (let i = 0; i < 6; i++) { assert.equal(budget.tryAcquire("-1"), true); now += 1_000; }
  assert.equal(budget.tryAcquire("-1"), false);
  now += 60_000; assert.equal(budget.activityDelay("-1"), 0);
});

for (const initialWrites of [0, 12]) test(`the Telegram transport performs three SDK writes for a ${initialWrites ? "congested" : "normal"} twenty-entry sequence and reply`, async t => {
  let now = 100_000, nextId = 0;
  const calls: Array<{ operation: string; id?: number; text: string }> = [];
  const bot = { api: {
    sendRichMessage: async (_chat: string, text: { markdown: string }) => { calls.push({ operation: "send", text: text.markdown }); return { message_id: ++nextId }; },
    editMessageText: async (_chat: string, id: number, text: { markdown: string }) => { calls.push({ operation: "edit", id, text: text.markdown }); return true; }
  } } as unknown as Bot;
  const budget = new TelegramDeliveryBudget({ now: () => now, sleep: async () => {} });
  for (let i = 0; i < initialWrites; i++) { budget.tryAcquire("-1"); now += 1_000; }
  setTelegramBudget(bot, budget);
  const transport = new TelegramMessageTransport(bot, text => text); t.after(() => transport.stop());
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) ids.push((await transport.sendMessageSpec("telegram:-1:10", activity(`Stage ${i}`)))!.message_id);
  await transport.sendMessageSpec("telegram:-1:10", reply());
  assert.deepEqual(calls.map(c => c.operation), ["send", "edit", "send"]);
  assert.equal(calls[1]!.id, 1); assert.ok(ids.slice(1).every(id => id.startsWith("tg-activity:")));
  assert.equal(await transport.editMessageText("telegram:-1:10", ids[1]!, "Unsafe unstructured replacement"), false);
  assert.equal(calls.length, 3);
});

test("large sequences roll over bounded cards and truncate text without model rewriting", async t => {
  const f = fixture(t);
  for (let i = 0; i < 33; i++) await f.send(activity(`Stage ${i}`, "x".repeat(100)));
  await f.send(reply());
  assert.equal(f.writes.filter(w => !w.edit).length, 3, "two activity anchors and one reply");
  for (const write of f.writes.filter(w => w.edit)) {
    assert.ok(Array.from(write.spec.body.map(p => p.type === "field" ? `${p.label} ${p.value}` : p.text).join("")).length <= 800);
  }
});

test("Bridge capture resolves both session identifiers and invalidates an old ownership lease", async t => {
  const { BridgeService } = await import("../src/bridge/service.js");
  const { BridgeStore } = await import("../src/store/index.js");
  const { testConfig } = await import("./bridge-test-config.js");
  const store = new BridgeStore(":memory:");
  const bridge = new BridgeService(testConfig(":memory:"), store, {} as never);
  t.after(async () => { await bridge.shutdown(); store.close(); });
  const session = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "thread", pathKey: "/project" });
  await store.setActiveSession("chat", session.id); store.claimSession(session.id, "chat");
  const direct = await bridge.captureActivityDeliveryContext("chat", session.id);
  const native = await bridge.captureActivityDeliveryContext("chat", "thread");
  assert.ok(direct); assert.equal(direct!.key, native!.key); assert.equal(await direct!.canSend(), true);
  store.requestSessionHandoff(session.id, "other", true);
  assert.equal(await direct!.canSend(), false);
  assert.equal(await bridge.captureActivityDeliveryContext("chat", session.id), null);
});

for (const initialWrites of [0, 12]) test(`production transport merges Bridge and native session IDs at ${initialWrites ? "busy" : "normal"} load`, async t => {
  const { BridgeService } = await import("../src/bridge/service.js");
  const { BridgeStore } = await import("../src/store/index.js");
  const { testConfig } = await import("./bridge-test-config.js");
  const store = new BridgeStore(":memory:");
  const bridge = new BridgeService(testConfig(":memory:"), store, {} as never);
  const source = "telegram:-1:10";
  const session = await store.upsertDiscoveredSession({ telegramChatId: source, codexThreadId: "native-thread", pathKey: "/project" });
  await store.setActiveSession(source, session.id); store.claimSession(session.id, source);
  assert.notEqual(session.id, session.codexThreadId, "production uses two distinct identifiers");
  let now = 100_000, nextId = 0;
  const calls: Array<{ operation: string; text: string }> = [];
  const bot = { api: {
    sendRichMessage: async (_chat: string, text: { markdown: string }) => { calls.push({ operation: "send", text: text.markdown }); return { message_id: ++nextId }; },
    editMessageText: async (_chat: string, _id: number, text: { markdown: string }) => { calls.push({ operation: "edit", text: text.markdown }); return true; }
  } } as unknown as Bot;
  const budget = new TelegramDeliveryBudget({ now: () => now, sleep: async () => {} });
  for (let i = 0; i < initialWrites; i++) { budget.tryAcquire("-1"); now += 1_000; }
  setTelegramBudget(bot, budget);
  const transport = createTelegramMessageTransport(bot, text => text, bridge);
  t.after(async () => { await transport.stop(); await bridge.shutdown(); store.close(); });
  const hook = notice("Hook", "stop · Completed", session.id);
  const first = await transport.sendMessageSpec(source, hook);
  await transport.sendMessageSpec(source, notice("Rate limit", "weekly: 86% left", session.id));
  const update = await transport.sendMessageSpec(source, createActivityMessage({ kind: "version-update",
    session: { id: session.codexThreadId, directory: session.pathKey }, body: [{ type: "text", text: "0.173.0 → 0.174.0" }] }));
  assert.equal(update!.deferred, true);
  assert.equal(calls.length, 1, "a native Thread ID must not open a separate update card");
  await transport.sendMessageSpec(source, createMessage({ kind: "actions", session: { id: session.id, directory: session.pathKey },
    actions: [{ id: "go", label: "Go", callback: "go" }] }));
  assert.deepEqual(calls.map(call => call.operation), ["send", "edit", "send"]);
  assert.match(calls[1]!.text, /Status · \/project<br>Hook:<br>stop · Completed<br>Rate limit:<br>weekly: 86% left<br>Codex update available:<br>0\.173\.0 → 0\.174\.0/);
  store.requestSessionHandoff(session.id, "other", true);
  assert.equal(await transport.editMessageSpec(source, first!.message_id, hook), false);
  assert.equal(await transport.sendMessageSpec(source, hook), null);
  assert.equal(calls.length, 3, "canonical identity retains the ownership guard");
});

test("stop cancels an in-flight buffer flush before draining its source queue", async () => {
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const coalescer = new TelegramActivityCoalescer({
    delay: () => 60_000, send: async () => ({ message_id: "1" }),
    edit: async (_source, _id, _spec, options) => {
      enter();
      await new Promise<void>(resolve => { options!.deliverySignal!.addEventListener("abort", () => resolve(), { once: true }); });
      return false;
    }
  });
  await coalescer.send("-1", activity("Run")); await coalescer.send("-1", activity("Called"));
  const flushing = coalescer.boundary("-1"); await entered;
  await coalescer.stop(); await flushing;
});
