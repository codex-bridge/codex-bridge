import assert from "node:assert/strict";
import test from "node:test";
import { extractAssistantMessage } from "../src/codex/assistant-message.js";
import { AssistantReplyService, parseAssistantReplyCallback } from "../src/bridge/interactions/assistant-replies.js";
import { createTranscriptMessageSpec } from "../src/bridge/renderers/thread-history.js";
import { renderSlackMessageSpec } from "../src/slack/message-renderer.js";
import { renderTelegramMessageSpec } from "../src/telegram/message-renderer.js";
import { presentWebMessage } from "../src/web/message-presentation.js";
import { BridgeStore } from "../src/store/index.js";
import { LocalTimelineCache } from "../web/src/lib/cache.ts";
import { applyMessage, restoreHistory } from "../web/src/lib/timeline.ts";
import { normalizeFullThreadTurnsPage } from "../src/codex/thread-history.js";
import { CodexAppServerClient } from "../src/codex/client.js";
import { NotificationMessageService } from "../src/bridge/notifications/messages.js";
import { BridgeMessageOperations } from "../src/bridge/messages/operations.js";
import { extractCompletedAgentMessage } from "../src/codex/notification-events.js";
import { createAsyncQuestionReply, extractUserMessageText } from "../src/codex/user-message.js";
import { handleSlackTurnWorkflow } from "../src/slack/interactions/turn-workflow.js";
import { handleTelegramTurnWorkflow } from "../src/telegram/interactions/turn-workflow.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import { BridgeService } from "../src/bridge/service.js";

const questions = [{ title: "Choose direction", options: ["Go", "Next"] },
  { title: "Choose tone", options: ["Brief", "Detailed"] }, { title: "Any notes?", options: null }];
const item = { id: "question-call", type: "agentMessage", delivery: "async", phase: "final_answer",
  text: "Choose direction\n- Go\n- Next\n\nChoose tone\n- Brief\n- Detailed\n\nAny notes?", questions };

test("async reply encoding matches the native App identity and keeps the wire envelope out of visible text", () => {
  const reply = createAsyncQuestionReply('call-"native"', 1, 'Continue "this"?\nChoose a scope.', 'A\nB <&>');
  const wire = reply.inputParts[0]!.text;
  assert.ok(wire.startsWith("<send_user_message_question_reply>\n"));
  assert.ok(wire.endsWith("\n</send_user_message_question_reply>"));
  const values = JSON.parse(wire.split("\n")[1]!);
  assert.deepEqual(values, [{ questionItemId: '["request_user_input_async","call-\\"native\\"",1]',
    question: 'Continue "this"?\nChoose a scope.', answer: 'A\nB <&>' }]);
  assert.equal(reply.text, 'Question: Continue "this"?\nChoose a scope.\nAnswer: A\nB <&>');
  assert.equal(extractUserMessageText({ content: reply.inputParts }), reply.text);
  assert.ok(!reply.text.includes("questionItemId"));
});

test("asynchronous questions keep order and free text across live, full, paginated and legacy history", async () => {
  const live = extractAssistantMessage(item)!;
  const page = { data: [{ id: "turn", status: "completed", items: [item] }], nextCursor: null };
  const full = normalizeFullThreadTurnsPage(page, "t").turns[0]!.entries[0]!;
  const client = Object.assign(Object.create(CodexAppServerClient.prototype) as CodexAppServerClient, {
    connect: async () => {}, rememberThreadSettings: () => {}, requestKnownMethod: async () => page,
    request: async () => ({ initialMessages: [{ payload: { ...item, role: "assistant" } }] })
  });
  for (const message of [live, full, (await client.listRecentThreadMessages("t"))[0]!, (await client.resumeThread("t")).messages[0]!]) {
    assert.equal(message.delivery, "async"); assert.deepEqual(message.questions, questions);
  }
  const empty = extractAssistantMessage({ ...item, text: "" })!;
  assert.match(empty.text, /Choose direction\n- Go\n- Next/);
  assert.match(empty.text, /Any notes\?/);
  assert.equal(extractAssistantMessage({ ...item, questions: [{ title: "bad", options: [] }] })!.questions, undefined);
  assert.equal(extractAssistantMessage({ ...item, delivery: "future" })!.questions, undefined);
});

test("restricted replies never retain original questions or create choices", () => {
  for (const display of [{ version: 1, mode: "hide", replacement: { kind: "wellbeingPromptHelpline" } },
    { version: 1, mode: "block", reason: { kind: "cyber" } }, { version: 9, mode: "show" }]) {
    const message = extractAssistantMessage({ ...item, moderation: { moderated: true, display } })!;
    assert.equal(message.questions, undefined); assert.equal(message.delivery, undefined);
    assert.equal(JSON.stringify(message).includes("Choose direction"), false);
  }
});

test("short callbacks preserve full labels, bind session ownership and consume only the answered question", async (t) => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "t", pathKey: "/work", currentCwd: "/work" });
  let version = 1;
  const replies = new AssistantReplyService(() => version);
  const actions = replies.createActions(session, { role: "assistant", ...extractAssistantMessage(item)! });
  assert.equal(actions.length, 7); assert.deepEqual(actions.map(action => action.label),
    ["Go", "Next", "Cancel this choice", "Brief", "Detailed", "Cancel this choice", "Cancel this choice"]);
  const token = parseAssistantReplyCallback(actions[0]!.callback)!;
  assert.equal(token.length, 16);
  assert.equal(replies.resolve(token, session.id, "chat").text, "Question: Choose direction\nAnswer: Go");
  assert.throws(() => replies.resolve(token, "other-session", "chat"));
  assert.throws(() => replies.resolve(token, session.id, "another-chat"));
  version++; assert.throws(() => replies.resolve(token, session.id, "chat")); version--;
  replies.consume(token, session.id, "chat");
  for (const action of actions.slice(0, 3)) assert.throws(() => replies.resolve(parseAssistantReplyCallback(action.callback)!, session.id, "chat"));
  assert.equal(replies.resolve(parseAssistantReplyCallback(actions.find(action => action.label === "Brief")!.callback)!, session.id, "chat").text, "Question: Choose tone\nAnswer: Brief");
  const long = "A long choice 😀 ".repeat(100);
  const longActions = replies.createActions(session, { role: "assistant", ...extractAssistantMessage({ ...item,
    questions: [{ title: "Long choice", options: [long] }] })! });
  assert.ok(Buffer.byteLength(longActions[0]!.callback) < 64);
  assert.equal(replies.resolve(parseAssistantReplyCallback(longActions[0]!.callback)!, session.id, "chat").text, `Question: Long choice\nAnswer: ${long}`);
  replies.createActions(session, { role: "assistant", sourceItemId: item.id, text: "Blocked" });
  assert.throws(() => replies.resolve(parseAssistantReplyCallback(longActions[0]!.callback)!, session.id, "chat"));
});

test("cancelling one asynchronous question invalidates its choices and keeps other questions answerable", async t => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "t", pathKey: "/work" });
  const replies = new AssistantReplyService(() => 1);
  const actions = replies.createActions(session, { role: "assistant", ...extractAssistantMessage(item)! });
  const cancellations = actions.filter(action => action.label === "Cancel this choice");
  assert.equal(cancellations.length, 3, "free-text questions can also be cancelled");
  const cancel = cancellations[0]!;
  const token = parseAssistantReplyCallback(cancel.callback)!;
  const reply = replies.resolve(token, session.id, "chat");
  assert.equal(reply.kind, "dismiss");
  assert.equal(reply.text, undefined);
  assert.equal(reply.inputParts, undefined);
  assert.equal(cancel.execution?.type, "dismiss-question");
  assert.ok(Buffer.byteLength(cancel.callback) <= 64);
  assert.equal(cancel.sameRowAsPrevious, undefined, "cancellation has its own Telegram row");
  assert.equal(cancel.style, undefined, "a skipped choice is not a task interruption");
  assert.throws(() => replies.consume(token, session.id, "other"));
  replies.consume(token, session.id, "chat");
  for (const action of actions.filter(action => action.group === "Choose direction")) {
    assert.throws(() => replies.resolve(parseAssistantReplyCallback(action.callback)!, session.id, "chat"));
  }
  assert.equal(replies.resolve(parseAssistantReplyCallback(actions.find(action => action.label === "Brief")!.callback)!, session.id, "chat").text, "Question: Choose tone\nAnswer: Brief");
  assert.equal(replies.resolve(parseAssistantReplyCallback(cancellations[2]!.callback)!, session.id, "chat").kind, "dismiss");
  const renewed = replies.createActions(session, { role: "assistant", ...extractAssistantMessage(item)! });
  const stale = parseAssistantReplyCallback(renewed.find(action => action.label === "Cancel this choice")!.callback)!;
  replies.clear();
  assert.throws(() => replies.resolve(stale, session.id, "chat"));
});

for (const source of ["123", "slack:T:C:1"]) test(`local dismissal in ${source} never enters Codex routing`, async t => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: source, codexThreadId: "t", pathKey: "/work" });
  await store.setActiveSession(source, session.id);
  store.claimSession(session.id, source);
  const replies = new AssistantReplyService(id => store.getSessionLease(id)?.version);
  const actions = replies.createActions(session, { role: "assistant", ...extractAssistantMessage(item)! });
  const token = parseAssistantReplyCallback(actions.find(action => action.label === "Cancel this choice")!.callback)!;
  const before = await store.listRecentMessages(session.id, 10);
  const service = { store, assistantReplies: replies, ensureChatAllowed: async () => {}, getSessionDirectory: () => "/work",
    get incomingPreflightService() { assert.fail("local dismissal must bypass runtime preflight"); },
    get incomingTurnService() { assert.fail("local dismissal must never route a turn"); } };
  assert.deepEqual(await BridgeService.prototype.replyToAssistantOption.call(service as never, source, token), { routed: true });
  assert.deepEqual(await store.listRecentMessages(session.id, 10), before);
  assert.equal(replies.resolve(parseAssistantReplyCallback(actions.find(action => action.label === "Brief")!.callback)!, session.id, source).kind, "answer");
  assert.equal((await BridgeService.prototype.replyToAssistantOption.call(service as never, source, token)).routed, false);
});

test("three renderers share choice text and grouping while history and cache remain non-interactive", async (t) => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "t", pathKey: "/work", currentCwd: "/work" });
  const message = { role: "assistant" as const, ...extractAssistantMessage(item)! };
  const spec = createTranscriptMessageSpec({ directory: "/work", ...message });
  assert.deepEqual(spec.actions, [], "history presentation does not recreate live choices");
  spec.actions = new AssistantReplyService(() => 1).createActions(session, message);
  const telegram = renderTelegramMessageSpec(spec);
  assert.deepEqual(telegram.keyboard!.inline_keyboard.map(row => row.map(button => button.text)), [["Go", "Next"], ["Cancel this choice"], ["Brief", "Detailed"], ["Cancel this choice"], ["Cancel this choice"]]);
  assert.match(JSON.stringify(renderSlackMessageSpec("slack:T:C", spec, null)), /Choose direction/);
  const web = presentWebMessage(spec);
  assert.deepEqual(web.questions, questions);
  assert.equal(web.actions[0]!.execution.type, "send-text");
  const values = new Map<string, string>();
  const cache = new LocalTimelineCache({ getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); } });
  cache.save("t", session.id, [{ id: "live", origin: "live", message: web }]);
  const restored = cache.load("t", session.id);
  assert.deepEqual(restored[0]!.message.questions, questions); assert.deepEqual(restored[0]!.message.actions, []);
  assert.equal(JSON.stringify([...values.values()]).includes("reply:"), false);
  const history = restoreHistory([], { threadId: "t", sessionId: session.id, leaseVersion: 1, messages: [message] });
  assert.deepEqual(history[0]!.message.questions, questions); assert.deepEqual(history[0]!.message.actions, []);
  const restricted = { ...web, assistantDisplay: { version: 2, mode: "show" } } as unknown as typeof web;
  const safe = applyMessage([], { operation: "send", messageId: "r", threadId: "t", sessionId: session.id, leaseVersion: 1, message: restricted });
  assert.equal(JSON.stringify(safe).includes("Choose direction"), false);
  cache.save("t", session.id, safe);
  assert.equal(JSON.stringify(cache.load("t", session.id)).includes("Choose direction"), false);
});

test("choices survive explicit owner-turn transitions, but handoffs and disconnects never revive old tokens", async t => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: "123", codexThreadId: "t", pathKey: "/work" });
  store.claimSession(session.id, "123");
  const replies = new AssistantReplyService(id => store.getSessionLease(id)?.version);
  const create = () => replies.createActions(session, { role: "assistant", ...extractAssistantMessage(item)! });
  let actions = create();
  const first = parseAssistantReplyCallback(actions[0]!.callback)!, second = parseAssistantReplyCallback(actions.find(action => action.label === "Brief")!.callback)!;
  assert.equal(replies.preserveForTurnTransition(session.id, () => store.setSessionOwnerTurn(session.id, "123", "turn")), true);
  assert.equal(replies.resolve(first, session.id, "123").text, "Question: Choose direction\nAnswer: Go");
  assert.equal(replies.preserveForTurnTransition(session.id, () => store.clearSessionOwnerTurn(session.id, "turn")), true);
  replies.consume(first, session.id, "123");
  assert.equal(replies.preserveForTurnTransition(session.id, () => store.setSessionOwnerTurn(session.id, "123", "reply-turn")), true);
  assert.equal(replies.resolve(second, session.id, "123").text, "Question: Choose tone\nAnswer: Brief", "another question remains answerable in the next turn");
  replies.preserveForTurnTransition(session.id, () => store.clearSessionOwnerTurn(session.id, "reply-turn"));
  store.requestSessionHandoff(session.id, "slack:T:C:1", true);
  store.requestSessionHandoff(session.id, "123", true);
  replies.preserveForTurnTransition(session.id, () => store.setSessionOwnerTurn(session.id, "123", "later-turn"));
  assert.throws(() => replies.resolve(second, session.id, "123"), /no longer available/);
  actions = create();
  const fresh = parseAssistantReplyCallback(actions[0]!.callback)!;
  replies.clear(); assert.throws(() => replies.resolve(fresh, session.id, "123"), /no longer available/);
});

test("live notification delivery attaches choices once and keeps async questions out of MCP result classification", async (t) => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "t", pathKey: "/work", currentCwd: "/work" });
  const replies = new AssistantReplyService(() => 1), sent: MessageSpec[] = [];
  const operations = new BridgeMessageOperations({ sender: {
    requireTransport: () => ({ sendMessageSpec: async () => ({ message_id: "1" }) }),
    sendSpecAndGetLastMessage: async (_chat, spec) => { sent.push(spec); return { messageId: "1", text: "reply" }; }
  } as never, formatCodexTelegramHtml: () => null, getSessionDirectory: () => "/work", rememberLastAssistantMessage: () => {},
    createAssistantReplyActions: (session, message) => replies.createActions(session, message) });
  const recent = new Map([[session.id, Date.now()]]);
  const service = new NotificationMessageService({
    appendWorkflowMessage: (_session, operation) => operation(), store, assistantOutputByThread: new Map(), recentResolvedMcpBySession: recent,
    resolveNotificationSession: async () => session, resetTypingStatus: () => {}, clearRetryingRecovery: () => {},
    getSessionDirectory: () => "/work",
    sendLongSpec: async (_chat, spec) => { sent.push(spec); },
    sendTranscriptMessage: (session, message, thread) => operations.sendTranscriptMessage(session, message, thread) });
  const live = extractCompletedAgentMessage({ method: "item/completed", params: { threadId: "t", item } })!;
  await service.handleCompletedAgentMessage(live); await service.handleCompletedAgentMessage(live);
  assert.equal(sent.length, 1); assert.equal(sent[0]!.kind, "codex"); assert.equal(sent[0]!.actions.length, 7);
  const old = parseAssistantReplyCallback(sent[0]!.actions[0]!.callback)!;
  await service.handleCompletedAgentMessage({ ...live, questions: [{ title: "Updated choice", options: ["Different"] }] });
  assert.equal(sent.length, 2, "changed questions are not deduped by identical text");
  assert.throws(() => replies.resolve(old, session.id, "chat"));
  await service.handleCompletedAgentMessage({ threadId: "t", sourceItemId: "follow-up", text: "Still working" });
  assert.equal(sent[2]!.kind, "codex"); assert.equal(recent.size, 0);
});

test("Slack and Telegram resolve the same opaque callback without editing original question content", async () => {
  const calls: unknown[] = [];
  const token = "abcdefghijklmnop";
  const service = { replyToAssistantOption: async (chat: string, token: string) => {
    calls.push({ chat, token }); return { routed: true };
  } };
  await handleSlackTurnWorkflow({ action: `reply:${token}`, context: { platform: "slack", conversationId: "slack:T:C:1",
    surfaceId: "slack:T:C:1", sourceMessageId: "message" }, messageText: "Original question", openQueueModal: async () => {},
    service: service as never, transport: { editMessageSpec: async () => { assert.fail("original question must remain"); } } as never });
  await handleTelegramTurnWorkflow({ action: `reply:${token}`, callbackId: "callback",
    context: { platform: "telegram", conversationId: "chat", surfaceId: "chat" }, service: service as never,
    responder: { send: async () => { assert.fail("no duplicate acknowledgement message"); } } as never });
  assert.deepEqual(calls, [{ chat: "slack:T:C:1", token }, { chat: "chat", token }]);
  assert.equal(parseAssistantReplyCallback("reply:invalid"), null);
});
