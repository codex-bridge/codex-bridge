import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Bot, InputFile } from "grammy";
import type { WebClient } from "@slack/web-api";
import { TelegramMessageTransport } from "../src/telegram/transport.js";
import { configureTelegramApi } from "../src/telegram/api-policy.js";
import { TelegramDeliveryBudget } from "../src/telegram/delivery-budget.js";
import { sendSlackFile } from "../src/slack/file-delivery.js";
import type { OutgoingFile } from "../src/bridge/files/types.js";
import { FileSendRejected } from "../src/bridge/files/types.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });
const file: OutgoingFile = { name: "report.pdf", data: Buffer.from("exact file bytes"), caption: "Report", sessionId: "session" };

test("Telegram file uploads preserve Topic routing and share the raw-write budget and history", async t => {
  let now = 100_000;
  const budget = new TelegramDeliveryBudget({ now: () => now, sleep: async ms => { now += ms; } });
  const bot = new Bot("123:test");
  const calls: Array<{ method: string; payload: unknown }> = [];
  bot.api.config.use(async (_previous, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: { message_id: 90, document: { file_id: "tg-file" } } } as never;
  });
  configureTelegramApi(bot, 10_000, { budget });
  const transport = new TelegramMessageTransport(bot, text => text); t.after(() => transport.stop());
  assert.deepEqual(await transport.sendFile("telegram:-100001:42", file), { messageId: "90", fileId: "tg-file" });
  const payload = calls[0]!.payload as { chat_id: string; message_thread_id: number; document: InputFile; caption: string };
  assert.equal(calls[0]!.method, "sendDocument"); assert.equal(payload.chat_id, "-100001");
  assert.equal(payload.message_thread_id, 42); assert.ok(payload.document instanceof InputFile); assert.equal(payload.caption, "Report");
  const record = budget.snapshot().records[0]!;
  assert.equal(record.method, "sendDocument"); assert.equal(record.outcome, "succeeded"); assert.equal(record.topicId, 42);
  assert.equal(record.sessionId, "session"); assert.equal(record.messageKind, "file");
  assert.equal(JSON.stringify(record).includes("exact file bytes"), false);
  assert.equal(await transport.sendFile("telegram:-100001:42", file, { canSend: async () => false }), null);
  assert.equal(calls.length, 1);
  await Promise.all([
    transport.sendFile("telegram:-100001:42", { ...file, sessionId: "session-a" }),
    transport.sendFile("telegram:-100001:43", { ...file, sessionId: "session-b" })
  ]);
  assert.deepEqual(budget.snapshot().records.slice(-2).map(item => [item.chatId, item.topicId, item.sessionId]),
    [["-100001", 42, "session-a"], ["-100001", 43, "session-b"]]);
});

function slackFixture(t: TestContext) {
  const calls: string[] = []; const published: Array<Record<string, unknown>> = [];
  const client = { files: {
    getUploadURLExternal: async () => { calls.push("reserve"); return { ok: true, upload_url: "https://files.slack.test/upload", file_id: "F-file" }; },
    completeUploadExternal: async (input: Record<string, unknown>) => { calls.push("publish"); published.push(input); return { ok: true, files: [{ id: "F-file" }] }; },
    info: async () => ({ ok: true, file: { shares: { private: { C: [{ ts: "3.000", thread_ts: "1.000" }] } } } })
  } };
  t.mock.method(globalThis, "fetch", async (_url: unknown, input: RequestInit) => {
    calls.push("bytes"); assert.equal(Buffer.from(input.body as Uint8Array).toString(), "exact file bytes"); return new Response("OK");
  });
  return { client, calls, published };
}

test("Slack uploads privately before publishing to the fixed channel and parent thread", async t => {
  const f = slackFixture(t);
  assert.deepEqual(await sendSlackFile(f.client as unknown as WebClient, "slack:T:C:1.000", file,
    { target: () => ({ channelId: "C", threadTs: "1.000" }), canSend: async () => true, recover: async () => null }),
  { fileId: "F-file", messageId: "3.000" });
  assert.deepEqual(f.calls, ["reserve", "bytes", "publish"]);
  assert.deepEqual(f.published[0], { files: [{ id: "F-file", title: "report.pdf" }], channel_id: "C", thread_ts: "1.000", initial_comment: "Report" });
});

test("Slack rechecks a revoked route after byte upload and never publishes it", async t => {
  const f = slackFixture(t); let checks = 0;
  assert.equal(await sendSlackFile(f.client as unknown as WebClient, "slack:T:C:1.000", file,
    { target: () => ({ channelId: "C", threadTs: "1.000" }), canSend: async () => ++checks < 3, recover: async () => null }), null);
  assert.deepEqual(f.calls, ["reserve", "bytes"]);
});

test("confirmed missing Slack parents recover the existing file into a continuation without uploading twice", async t => {
  const f = slackFixture(t); let publishes = 0;
  f.client.files.completeUploadExternal = async input => {
    publishes++; f.published.push(input);
    if (publishes === 1) throw { data: { ok: false, error: "thread_not_found" } };
    return { ok: true, files: [{ id: "F-file" }] };
  };
  f.client.files.info = async () => ({ ok: true, file: { shares: { private: { C: [{ ts: "3.000", thread_ts: "2.000" }] } } } });
  await sendSlackFile(f.client as unknown as WebClient, "slack:T:C:1.000", file,
    { target: () => ({ channelId: "C", threadTs: "1.000" }), recover: async () => ({ channelId: "C", threadTs: "2.000" }) });
  assert.deepEqual(f.calls, ["reserve", "bytes"]); assert.equal(publishes, 2);
  assert.equal(f.published[1]!.thread_ts, "2.000");
});

test("Slack missing scope is actionable before sharing", async t => {
  const f = slackFixture(t);
  f.client.files.getUploadURLExternal = async () => { throw { data: { ok: false, error: "missing_scope" } }; };
  const context = { target: () => ({ channelId: "C", threadTs: "1.000" }), recover: async () => null };
  await assert.rejects(sendSlackFile(f.client as unknown as WebClient, "slack:T:C:1.000", file, context),
    error => error instanceof FileSendRejected && /files:write/.test(error.message));
  assert.equal(f.calls.length, 0);
});

test("a successful Slack share followed by an unreadable destination remains unknown", async t => {
  const f = slackFixture(t);
  f.client.files.info = async () => { throw { data: { ok: false, error: "missing_scope" } }; };
  await assert.rejects(sendSlackFile(f.client as unknown as WebClient, "slack:T:C:1.000", file,
    { target: () => ({ channelId: "C", threadTs: "1.000" }), recover: async () => null }),
  error => !(error instanceof FileSendRejected));
  assert.deepEqual(f.calls, ["reserve", "bytes", "publish"]);
  assert.equal(f.published.length, 1);
});

test("Slack does not confirm a file shared outside the expected thread or resend it", async t => {
  const f = slackFixture(t);
  f.client.files.info = async () => ({ ok: true, file: { shares: { private: { C: [{ ts: "3.000", thread_ts: "other-thread" }] } } } });
  await assert.rejects(sendSlackFile(f.client as unknown as WebClient, "slack:T:C:1.000", file,
    { target: () => ({ channelId: "C", threadTs: "1.000" }), recover: async () => null }), /not confirmed/);
  assert.deepEqual(f.calls, ["reserve", "bytes", "publish"]);
});
