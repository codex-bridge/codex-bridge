import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { NotificationApprovalService } from "../src/bridge/notifications/approval.js";
import { DecisionCommandService } from "../src/bridge/decisions/commands.js";
import { createDecisionMessageSpec } from "../src/bridge/decisions/formatters.js";
import { CodexAppServerClient } from "../src/codex/client.js";
import { logger } from "../src/logging/logger.js";
import { BridgeStore } from "../src/store/index.js";
import type { DecisionRecord, SessionRecord } from "../src/shared/types.js";
import { testConfig } from "./bridge-test-config.js";

// Explicit opt-in: only synthetic tools, no model request, shared daemon or real platform delivery.
const routerRoot = process.env.APPIO_ROUTER_TEST_ROOT;
test("native Codex -> Router -> synthetic upstream -> Bridge human decision", {
  skip: !routerRoot, timeout: 30_000,
}, async () => {
  logger.configureOutput({ console: "none", file: false });
  const root = await mkdtemp(join(tmpdir(), "bridge-native-elicitation-"));
  const home = join(root, "codex-home"); await mkdir(home);
  const registry = join(root, "registry.json");
  await writeFile(registry, JSON.stringify({ version: 1, servers: { synthetic: {
    transport: "stdio", command: process.execPath, args: [join(routerRoot!, "dist/test/elicitation-upstream.js")],
    elicitation: { stateless: true, timeoutMs: 5000 },
  } } }));
  await writeFile(join(home, "config.toml"), `model_provider="synthetic"\n[model_providers.synthetic]\nname="Synthetic offline"\nbase_url="http://127.0.0.1:9/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n[mcp_servers.router]\ncommand=${JSON.stringify(process.execPath)}\nargs=${JSON.stringify([join(routerRoot!, "dist/src/router.js"), "--config", registry])}\ntool_timeout_sec=15\n`);
  const previousHome = process.env.CODEX_HOME; process.env.CODEX_HOME = home;
  const client = new CodexAppServerClient({ ...testConfig(":memory:"), codexAppServerArgs: ["app-server", "--stdio"] });
  const store = new BridgeStore(":memory:");
  const cards: DecisionRecord[] = [], errors: unknown[] = [];
  const service = new NotificationApprovalService({
    store, codexClient: client, subagents: { route: () => null } as never, earlyApprovals: new Map(),
    appendWorkflowMessage: (_session, operation) => operation(),
    resolveNotificationSession: id => store.getSessionByThreadId(id),
    getSessionDirectory: session => session.pathKey, cancelGoShortcut: () => undefined,
    setSessionStatus: async () => undefined,
    sendDecisionMessage: async (session, decision) => {
      const card = createDecisionMessageSpec(session, decision, []);
      assert.match(JSON.stringify(card), /ALLOW_ONCE/);
      assert.doesNotMatch(JSON.stringify(card), /requestState|ALLOW_TOOL_ALWAYS/);
      cards.push(decision);
    },
    syncBatchDecisionMessage: async () => undefined, sendLongSpec: async () => undefined,
  });
  const commands = new DecisionCommandService({
    store, codexClient: client, sessionOwnershipService: { getSessionOwnershipPrompt: async () => null },
    decisionDelivery: { clearDecisionMessageActions: async () => undefined, syncBatchDecisionMessage: async () => undefined,
      syncBatchDecisionMessageForSessionId: async () => undefined },
    createMcpInputPromptSpec: () => { throw new Error("Native guard must not send a chat input prompt"); },
    sendLongSpec: async () => undefined,
  });
  const unsubscribe = client.onApprovalRequest(r => { void service.handleApprovalRequest(r).catch(e => errors.push(e)); });
  const start = performance.now(); let humanWaitMs = 0;
  try {
    await client.connect();
    for (const kind of ["standard", "stateless"]) {
      for (const action of ["accept", "decline", "cancel"] as const) {
        const thread = await client.requestKnownMethod("thread/start", { cwd: root, ephemeral: true }) as { thread: { id: string } };
        const session: SessionRecord = await store.upsertDiscoveredSession({ telegramChatId: "synthetic-chat",
          codexThreadId: thread.thread.id, pathKey: root, currentCwd: root, latestActivityAt: Date.now() });
        await store.setActiveSession("synthetic-chat", session.id);
        const target = `${kind}-${action}-test-document`;
        const before = cards.length;
        const call = client.requestKnownMethod("mcpServer/tool/call", { threadId: thread.thread.id,
          server: "router", tool: "call_write", arguments: { server: "synthetic", tool: "write", arguments: { kind, target } } }).then(result => ({ result }), error => ({ error }));
        for (let i = 0; i < 500 && cards.length === before && errors.length === 0; i++) await delay(10);
        assert.deepEqual(errors, []); assert.equal(cards.length, before + 1);
        const decision = cards.at(-1)!;
        assert.equal(decision.requiresUserInput, true);
        assert.match(decision.title, new RegExp(target));
        assert.equal(client.isApprovalPending(decision.approvalId), true);
        const wait = performance.now(); await delay(20); humanWaitMs += performance.now() - wait;
        assert.equal(client.isApprovalPending(decision.approvalId), true, "No auto-approval while waiting");
        const guard = { sessionId: session.id, threadId: thread.thread.id, assertCurrent: () => undefined };
        if (action === "accept") {
          const foreign = await commands.submitInput(decision.id, { approval_choice: "ALLOW_ONCE" }, { ...guard, sessionId: "another-session" });
          assert.equal(foreign.ok, false); assert.equal(client.isApprovalPending(decision.approvalId), true);
          assert.equal((await commands.handle(decision.id, "accept", undefined, guard)).ok, true);
          assert.equal((await commands.submitInput(decision.id, { approval_choice: "ALLOW_ONCE" }, guard)).ok, true);
          assert.equal((await commands.submitInput(decision.id, { approval_choice: "ALLOW_ONCE" }, guard)).ok, false);
        } else {
          assert.equal((await commands.handle(decision.id, action, undefined, guard)).ok, true);
        }
        const outcome = await call;
        if ("error" in outcome) throw outcome.error;
        const result = outcome.result as { isError?: boolean };
        if (action === "accept") { assert.notEqual(result.isError, true); assert.match(JSON.stringify(result), /applied/); }
        else { assert.equal(result.isError, true); assert.doesNotMatch(JSON.stringify(result), /applied/); }
        assert.equal(client.isApprovalPending(decision.approvalId), false);
      }
    }
    const pairs = await Promise.all(["left", "right"].map(async target => {
      const thread = await client.requestKnownMethod("thread/start", { cwd: root, ephemeral: true }) as { thread: { id: string } };
      const session = await store.upsertDiscoveredSession({ telegramChatId: "chat-" + target,
        codexThreadId: thread.thread.id, pathKey: root, currentCwd: root, latestActivityAt: Date.now() });
      await store.setActiveSession(session.telegramChatId, session.id);
      return { target, session };
    }));
    const before = cards.length;
    const calls = pairs.map(({ target, session }) => client.requestKnownMethod("mcpServer/tool/call", {
      threadId: session.codexThreadId, server: "router", tool: "call_write",
      arguments: { server: "synthetic", tool: "write", arguments: { kind: "stateless", target } }
    }).then(result => ({ result }), error => ({ error })));
    for (let i = 0; i < 500 && cards.length < before + 2 && errors.length === 0; i++) await delay(10);
    assert.deepEqual(errors, []); assert.equal(cards.length, before + 2);
    for (const { target, session } of pairs.toReversed()) {
      const decision = cards.slice(before).find(card => card.sessionId === session.id)!;
      assert.ok(decision); assert.match(decision.title, new RegExp(target));
      const guard = { sessionId: session.id, threadId: session.codexThreadId, assertCurrent: () => undefined };
      assert.equal((await commands.handle(decision.id, "accept", undefined, guard)).ok, true);
      assert.equal((await commands.submitInput(decision.id, { approval_choice: "ALLOW_ONCE" }, guard)).ok, true);
    }
    const outcomes = await Promise.all(calls);
    for (const [index, outcome] of outcomes.entries()) {
      assert.ok("result" in outcome); assert.match(JSON.stringify(outcome.result), new RegExp(pairs[index]!.target));
    }
    console.log(JSON.stringify({ nativeCodex: client.getRuntimeInfo(), scenarios: 8,
      wallMs: performance.now() - start, syntheticHumanWaitMs: humanWaitMs, sharedDaemonTouched: false }));
  } finally {
    unsubscribe(); await client.close(); store.close();
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    await promisify(execFile)("trash", [root]);
  }
});
