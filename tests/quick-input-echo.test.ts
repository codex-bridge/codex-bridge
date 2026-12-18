import assert from "node:assert/strict";
import test from "node:test";
import { BridgeService } from "../src/bridge/service.js";
import { BridgeStore } from "../src/store/index.js";
import { IncomingTurnService } from "../src/bridge/input/turn.js";
import type { IncomingTextInput } from "../src/bridge/input/preflight.js";
import type { CodexAppServerClient } from "../src/codex/client.js";
import type { SendTurnOptions } from "../src/codex/turn-api.js";
import { KeyedQueue } from "../src/shared/keyed-queue.js";
import { createMessage } from "../src/bridge/messages/factory.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import { testConfig } from "./bridge-test-config.js";
import { handleSlackTurnWorkflow } from "../src/slack/interactions/turn-workflow.js";
import { handleTelegramTurnWorkflow } from "../src/telegram/interactions/turn-workflow.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });

for (const source of ["telegram:-1:10", "slack:T:C:1.0001"]) test(`production quick input renders one standalone User block before dispatch in ${source}`, async t => {
  const store = new BridgeStore(":memory:");
  const writes: Array<{ source: string; spec: MessageSpec }> = [];
  const calls: string[] = [];
  const dispatch = async (_thread: string, text: string) => {
    assert.equal(writes.filter(w => w.spec.kind === "user").at(-1)!.spec.body[0]!.type, "markdown");
    assert.equal(writes.filter(w => w.spec.kind === "user").at(-1)!.spec.body[0]!.text, text);
    calls.push(text); return { turnId: "turn" };
  };
  const client: Pick<CodexAppServerClient, "sendTurn" | "steerTurn"> = {
    sendTurn: (thread, text, _cwd, options) => {
      assert.match(options?.additionalContext?.["bridge.shortcut"]?.value ?? "", /within the confirmed scope/);
      return dispatch(thread, text);
    },
    steerTurn: (thread, _turn, text, _parts, _assert, _timeout, context) => {
      assert.match(context?.["bridge.shortcut"]?.value ?? "", /wait for confirmation without executing/);
      return dispatch(thread, text);
    }
  };
  const service = new BridgeService(testConfig(":memory:"), store, client as CodexAppServerClient);
  t.after(async () => { await service.shutdown(); store.close(); });
  service.registerMessageTransport({ name: "test", canHandle: chat => chat === source,
    sendMessageSpec: async (chat, spec) => { writes.push({ source: chat, spec }); return { message_id: String(writes.length) }; },
    sendMessage: async () => { throw new Error("expected a structured message"); },
    editMessageText: async () => true, clearMessageActions: async () => true, deleteMessage: async () => true,
    sendTyping: async () => {} });
  const session = await store.upsertDiscoveredSession({ telegramChatId: source, codexThreadId: "thread", pathKey: "/project" });
  await store.setActiveSession(source, session.id); store.claimSession(session.id, source);
  (service as unknown as { runtimeState: string }).runtimeState = "connected";
  const input = { telegramChatId: source, telegramMessageId: "click-1", text: "go", echoUserInput: true };
  assert.equal((await service.handleIncomingUserText(input)).routed, true);
  assert.equal((await service.handleIncomingUserText(input)).routed, true);
  assert.equal((await service.handleIncomingUserText({ ...input, telegramMessageId: "click-2", text: "next" })).routed, true);
  await new Promise(setImmediate);
  assert.equal(writes[0]!.spec.kind, "user", "the first visible message is the input, before Preparing/Working");
  assert.ok(writes.some(w => w.spec.kind === "working"));
  const echoed = writes.filter(w => w.spec.kind === "user");
  assert.deepEqual(calls, ["go", "next"]);
  assert.deepEqual(echoed.map(w => [w.source, w.spec.title, w.spec.body]), [
    [source, "User · /project", [{ type: "markdown", text: "go" }]],
    [source, "User · /project", [{ type: "markdown", text: "next" }]]
  ]);
  assert.ok(echoed.every(w => w.spec.presentation !== "activity" && w.spec.actions.length === 0));
  const stored = await store.listRecentMessages(session.id, 10);
  assert.equal(stored.length, 2);
  assert.deepEqual(new Map(stored.map(m => [m.telegramMessageId, m.text])), new Map([["click-1", "go"], ["click-2", "next"]]));
});

test("typed shortcuts carry only the matching conditional hint and keep the original text", async t => {
  const store = new BridgeStore(":memory:");
  const calls: Array<{ text: string; context: SendTurnOptions["additionalContext"] }> = [];
  const client: Pick<CodexAppServerClient, "sendTurn"> = {
    sendTurn: async (_thread, text, _cwd, options) => {
      calls.push({ text, context: options?.additionalContext });
      return { turnId: null };
    }
  };
  const service = new BridgeService(testConfig(":memory:"), store, client as CodexAppServerClient);
  t.after(async () => { await service.shutdown(); store.close(); });
  const session = await store.upsertDiscoveredSession({ telegramChatId: "123", codexThreadId: "thread", pathKey: "/project" });
  await store.setActiveSession("123", session.id);
  store.claimSession(session.id, "123");
  (service as unknown as { runtimeState: string }).runtimeState = "connected";
  const inputs: Pick<IncomingTextInput, "text" | "inputParts">[] = [
    ...[" GO ", "g", "\nNeXt ", "N", "go ahead", "what next", "next\ng"].map(text => ({ text })),
    { text: "g", inputParts: [{ type: "text", text: "g" }, { type: "localImage", path: "/image.png" }] },
    { text: "n", inputParts: [{ type: "text", text: "structured answer" }] }
  ];
  for (const [index, input] of inputs.entries()) {
    const result = await service.handleIncomingUserText({
      telegramChatId: "123", telegramMessageId: String(index), ...input
    });
    assert.equal(result.routed, true);
  }
  const texts = inputs.map(input => input.text);
  assert.deepEqual(calls.map(call => call.text), texts);
  // Several inputs can share a creation timestamp. Check each original message by ID.
  const stored = await store.listRecentMessages(session.id, 10);
  assert.equal(stored.length, texts.length);
  assert.deepEqual(new Map(stored.map(m => [m.telegramMessageId, m.text])), new Map(texts.map((text, i) => [String(i), text])));
  const [go, g, next, n, ...other] = calls.map(call => call.context);
  assert.deepEqual(go, g);
  assert.deepEqual(next, n);
  assert.equal(go?.["bridge.shortcut"]?.kind, "application");
  assert.match(go?.["bridge.shortcut"]?.value ?? "", /latest user input is "go" or "g" alone.*confirmed scope/);
  assert.equal(next?.["bridge.shortcut"]?.kind, "application");
  assert.match(next?.["bridge.shortcut"]?.value ?? "", /latest user input is "next" or "n" alone.*summarize progress.*list next steps.*recommend one with a reason.*wait for confirmation/);
  assert.ok(other.every(context => context === undefined));
});

test("preflight rejection does not create a quick-input echo", async t => {
  const store = new BridgeStore(":memory:");
  const service = new BridgeService(testConfig(":memory:"), store, {} as never);
  t.after(async () => { await service.shutdown(); store.close(); });
  const result = await service.handleIncomingUserText({ telegramChatId: "123", telegramMessageId: "click", text: "go", echoUserInput: true });
  assert.equal(result.routed, false);
  assert.equal(result.prompt?.kind, "error");
  assert.equal(await store.getActiveSession("123"), null);
});

for (const reject of [false, true]) test(`slow configuration ${reject ? "rejection" : "success"} never publishes Working before input`, async t => {
  const store = new BridgeStore(":memory:"), writes: MessageSpec[] = [];
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const service = new BridgeService(testConfig(":memory:"), store, {
    readCodexConfigSnapshot: async () => { entered(); await blocked; if (reject) throw new Error("401 INVALID_API_KEY"); return {}; },
    sendTurn: async () => { assert.equal(writes[0]!.kind, "user"); return { turnId: "turn" }; }
  } as never);
  t.after(async () => { release(); await service.shutdown(); store.close(); });
  service.registerMessageTransport({ name: "test", canHandle: chat => chat === "123",
    sendMessageSpec: async (_chat, spec) => { writes.push(spec); return { message_id: String(writes.length) }; },
    sendMessage: async () => { throw new Error("expected structured output"); }, editMessageText: async () => true,
    clearMessageActions: async () => true, deleteMessage: async () => true, sendTyping: async () => {} });
  const session = await store.upsertDiscoveredSession({ telegramChatId: "123", codexThreadId: "thread", pathKey: "/project" });
  await store.setActiveSession("123", session.id); store.claimSession(session.id, "123");
  (service as unknown as { runtimeState: string }).runtimeState = "connected";
  const pending = service.handleIncomingUserText({ telegramChatId: "123", telegramMessageId: "click", text: "go", echoUserInput: true });
  await started; await new Promise(setImmediate);
  assert.deepEqual(writes, [], "configuration checks do not create a premature status or input bubble");
  release(); const result = await pending; await new Promise(setImmediate);
  assert.equal(result.routed, !reject);
  if (reject) { assert.equal(result.prompt?.kind, "error"); assert.deepEqual(writes, []); }
  else { assert.equal(writes[0]!.kind, "user"); assert.ok(writes.some(w => w.kind === "working")); }
});

for (const failEcho of [false, true]) test(`input routing handles local echo ${failEcho ? "failure" : "success"} without duplicating a stale-steer fallback`, async t => {
  const store = new BridgeStore(":memory:"); t.after(() => store.close());
  const session = await store.upsertDiscoveredSession({ telegramChatId: "123", codexThreadId: "thread", pathKey: "/project" });
  const calls: string[] = [];
  const contexts: SendTurnOptions["additionalContext"][] = [];
  const client: Pick<CodexAppServerClient, "sendTurn" | "steerTurn"> = {
    steerTurn: async (_thread, _turn, _text, _parts, _assert, _timeout, context) => {
      contexts.push(context); calls.push("steer"); throw new Error("stale");
    },
    sendTurn: async (_thread, _text, _cwd, options) => {
      contexts.push(options?.additionalContext); calls.push("start"); return { turnId: "new-turn" };
    }
  };
  const sender = new IncomingTurnService({ store, turnRouteQueue: new KeyedQueue(),
    inFlightTurnIdByThread: new Map([["thread", "old-turn"]]), lastUserInputBySession: new Map(),
    rememberNotificationSession: () => {}, getSessionDirectory: () => "/project",
    echoUserInput: async () => { calls.push("echo"); if (failEcho) throw new Error("unknown echo write"); },
    codexClient: client as CodexAppServerClient,
    fileDelivery: { prepare: (_session: unknown, _source: string, turn?: string) => ({
      instruction: turn ?? "fresh", revoke: () => {}, bind: () => {}
    }) } as never,
    isStaleActiveTurnError: () => true, isMissingRuntimeThreadError: () => false, isActiveWriterConflictError: () => false,
    findProviderMismatch: async () => null, sessionHandoffCallback: () => "unused", sessionOwnershipService: {} as never,
    beginPreparation: () => ({ finish: () => {} }), createIncomingPromptSpec: () => createMessage({ kind: "system", scope: "global" }),
    createSessionActionSpec: () => createMessage({ kind: "system", scope: "global" }), sendLongSpec: async () => {}, refreshSessionStatus: async () => {} });
  assert.equal((await sender.route(session, { telegramChatId: "123", telegramMessageId: "click", text: "go", echoUserInput: true })).routed, true);
  assert.deepEqual(calls, ["echo", "steer", "start"]);
  assert.deepEqual(contexts.map(context => context?.["bridge.file-delivery"]?.value), ["old-turn", "fresh"]);
  assert.ok(contexts[0]?.["bridge.shortcut"]);
  assert.deepEqual(contexts[0]?.["bridge.shortcut"], contexts[1]?.["bridge.shortcut"]);
  calls.length = 0;
  await sender.route(session, { telegramChatId: "123", telegramMessageId: "typed", text: "go" });
  assert.deepEqual(calls, ["steer", "start"], "typed input has no redundant User block");
});

test("Go/Next adapters request an echo and Slack identifies each click rather than its Actions card", async () => {
  const inputs: Array<{ telegramChatId: string; telegramMessageId: string; text: string; echoUserInput?: boolean }> = [];
  const service = { handleIncomingUserText: async (input: typeof inputs[number]) => { inputs.push(input); return { routed: true }; } };
  for (const text of ["go", "next"] as const) {
    await handleSlackTurnWorkflow({ action: `quick:${text}`, context: { platform: "slack", conversationId: "slack:T:C:1",
      surfaceId: "slack:T:C:1", sourceMessageId: "same-card", triggerId: `click-${text}` }, messageText: null,
      openQueueModal: async () => {}, service: service as never, transport: {} as never });
    await handleTelegramTurnWorkflow({ action: `quick:${text}`, callbackId: `click-${text}`,
      context: { platform: "telegram", conversationId: "telegram:-1:10", surfaceId: "telegram:-1:10" },
      responder: {} as never, service: service as never });
  }
  assert.deepEqual(inputs.map(i => [i.telegramChatId, i.telegramMessageId, i.text, i.echoUserInput]), [
    ["slack:T:C:1", "slack-callback:click-go", "go", true], ["telegram:-1:10", "telegram-callback:click-go", "go", true],
    ["slack:T:C:1", "slack-callback:click-next", "next", true], ["telegram:-1:10", "telegram-callback:click-next", "next", true]
  ]);
});
