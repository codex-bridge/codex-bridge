import assert from "node:assert/strict";
import test from "node:test";
import { Bot } from "grammy";
import { TelegramDeliveryBudget } from "../src/telegram/delivery-budget.js";
import { configureTelegramApi } from "../src/telegram/api-policy.js";
import { TelegramApiScheduler, telegramDeliveryContext, TelegramDeliveryCancelled } from "../src/telegram/api-scheduler.js";
import { TelegramMessageTransport } from "../src/telegram/transport.js";
import { createMessage } from "../src/bridge/messages/factory.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });
const botInfo = { id: 123, is_bot: true as const, first_name: "Bridge", username: "bridge_test", can_join_groups: true,
  can_read_all_group_messages: true, supports_inline_queries: false };
function clock() {
  let now = 100_000;
  return { now: () => now, tick: (ms: number) => { now += ms; }, sleep: async (ms: number) => { now += ms; } };
}

test("one rolling ledger owns admission counts, cleanup, soft pressure and immutable snapshots", () => {
  const time = clock(), budget = new TelegramDeliveryBudget(time);
  for (let n = 0; n < 18; n++) {
    assert.ok(budget.tryAdmit("-1", { method: "sendMessage", topicId: n % 2 ? 10 : 20 })); time.tick(1_000);
  }
  const snapshot = budget.snapshot();
  assert.equal(snapshot.records.length, 18); assert.equal(snapshot.bot.lastMinute, 18);
  assert.equal(snapshot.chats[0]!.lastMinute, 18); assert.ok(snapshot.chats[0]!.activityDelayMs > 0);
  assert.equal(budget.tryAdmit("-1"), null);
  snapshot.records[0]!.chatId = "mutated";
  assert.equal(budget.snapshot().records[0]!.chatId, "-1");
  time.tick(42_000);
  const pruned = budget.snapshot("-1");
  assert.equal(pruned.records.length, 17); assert.equal(pruned.records[0]!.admittedAt, 101_000);
  assert.ok(budget.tryAdmit("-1"), "expired history releases exactly the same budget slot");
  time.tick(60_000); assert.equal(budget.snapshot().records.length, 0);
});

test("raw attempts retain source, topic, session reference and format fallback outcomes", async t => {
  const time = clock(), budget = new TelegramDeliveryBudget(time), bot = new Bot("123:test", { botInfo });
  bot.api.config.use(async (_previous, method) => method === "sendRichMessage"
    ? { ok: false, error_code: 400, description: "Bad Request: can't parse rich message" }
    : { ok: true, result: { message_id: 9 } } as never);
  configureTelegramApi(bot, 10_000, { budget });
  const transport = new TelegramMessageTransport(bot, text => text); t.after(() => transport.stop());
  await transport.sendMessageSpec("telegram:-1:10", createMessage({ kind: "codex", session: { id: "session", directory: "/project" },
    body: [{ type: "text", text: "private content must not enter the ledger" }] }));
  await transport.editMessageText("telegram:-1:20", "9", "changed");
  await transport.clearMessageActions("telegram:-1:20", "9");
  await transport.deleteMessage("telegram:-1:20", "9");
  const records = budget.snapshot().records;
  assert.deepEqual(records.map(r => r.method), ["sendRichMessage", "sendMessage", "editMessageText", "editMessageReplyMarkup", "deleteMessage"]);
  assert.deepEqual(records.map(r => r.outcome), ["rejected", "succeeded", "succeeded", "succeeded", "succeeded"]);
  assert.equal(records[0]!.errorCode, 400); assert.equal(records[1]!.messageId, "9");
  assert.equal(records[0]!.sessionId, "session"); assert.equal(records[0]!.messageKind, "codex");
  assert.deepEqual(records.map(r => r.topicId), [10, 10, 20, 20, 20]);
  assert.equal(records[3]!.operation, "clear_actions");
  assert.equal(records[4]!.sourceId, "telegram:-1:20");
  assert.ok(records.every(r => r.startedAt !== null && r.finishedAt !== null));
  assert.equal(JSON.stringify(records).includes("private content"), false);
});

test("cancelled-after-admission records explain conservative quota use without claiming an HTTP send", async () => {
  const budget = new TelegramDeliveryBudget(clock()), bot = new Bot("123:test", { botInfo });
  let calls = 0, checks = 0;
  bot.api.config.use(async () => { calls++; return { ok: true, result: true } as never; });
  configureTelegramApi(bot, 10_000, { budget });
  await assert.rejects(telegramDeliveryContext.run({ canSend: async () => ++checks === 1 }, () => bot.api.sendMessage(-1, "cancel")), TelegramDeliveryCancelled);
  const snapshot = budget.snapshot();
  assert.equal(calls, 0); assert.equal(snapshot.bot.lastMinute, 1);
  assert.equal(snapshot.records[0]!.outcome, "cancelled"); assert.equal(snapshot.records[0]!.startedAt, null);
  await assert.rejects(telegramDeliveryContext.run({ canSend: async () => false }, () => bot.api.sendMessage(-1, "denied")), TelegramDeliveryCancelled);
  assert.equal(budget.snapshot().records.length, 1, "pre-admission cancellation consumes no record or quota");
});

test("an explicit 429 retry gets a separate record while network failures remain unknown", async t => {
  const time = clock(), budget = new TelegramDeliveryBudget(time), bot = new Bot("123:test", { botInfo });
  let attempts = 0, networkFailure = false;
  bot.api.config.use(async () => {
    if (networkFailure) throw new Error("network failure");
    return ++attempts === 1 ? { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 } }
      : { ok: true, result: { message_id: 1 } } as never;
  });
  configureTelegramApi(bot, 10_000, { budget });
  const transport = new TelegramMessageTransport(bot, text => text, new TelegramApiScheduler(time)); t.after(() => transport.stop());
  await transport.sendMessageSpec("-1", createMessage({ kind: "codex", scope: "global" }));
  const retried = budget.snapshot().records;
  assert.equal(retried.length, 2); assert.equal(retried[0]!.errorCode, 429); assert.equal(retried[0]!.retryAfter, 3);
  assert.equal(retried[0]!.outcome, "rejected"); assert.equal(retried[1]!.outcome, "succeeded");
  assert.equal(retried[1]!.admittedAt, 103_000);
  networkFailure = true;
  await assert.rejects(bot.api.sendMessage(-2, "unknown"));
  assert.equal(budget.snapshot().records.at(-1)!.outcome, "unknown");
});

test("unbudgeted reads and callback acknowledgements never enter the write ledger", async () => {
  const budget = new TelegramDeliveryBudget(clock()), bot = new Bot("123:test", { botInfo });
  bot.api.config.use(async (_previous, method) => ({ ok: true, result: method === "getMe" ? botInfo : method === "getUpdates" ? [] : true }) as never);
  configureTelegramApi(bot, 10_000, { budget });
  await bot.api.getMe(); await bot.api.answerCallbackQuery("callback"); await bot.api.getUpdates();
  assert.deepEqual(budget.snapshot().records, []);
});

test("filtered reads retain Bot totals, expire on access and fresh processes begin empty", () => {
  const time = clock(), budget = new TelegramDeliveryBudget(time);
  budget.tryAdmit("-1"); budget.tryAdmit("-2");
  const selected = budget.snapshot("-1");
  assert.equal(selected.records.length, 1); assert.equal(selected.bot.lastMinute, 2);
  assert.deepEqual(selected.chats.map(c => c.chatId), ["-1"]);
  time.tick(60_000);
  assert.equal(budget.snapshot("-1").chats[0]!.lastMinute, 0);
  assert.equal(new TelegramDeliveryBudget(time).snapshot().bot.lastMinute, 0);
});
