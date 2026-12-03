import assert from "node:assert/strict";
import test from "node:test";
import { BridgeStore } from "../src/store/index.js";
import { fixtureProgressService } from "./fixtures/progress-service.js";
import { telegramRefreshPolicy } from "../src/telegram/delivery-budget.js";
import { renderLegacyMessage } from "../src/bridge/messages/legacy-adapter.js";
import type { ProgressNotificationEvent } from "../src/bridge/progress/service.js";

const event = (itemId: string, label = "Run", completed = false): ProgressNotificationEvent => ({
  threadId: "thread", itemId, label, completed, failed: false, text: "observed",
  toolName: label === "Called" ? "tools.inspect" : itemId, action: null, target: null, input: null, changes: null
});

for (const summaryOnly of [false, true]) {
  test(`restart freezes old progress and keeps task state (${summaryOnly ? "summary" : "live"})`, async t => {
    const store = new BridgeStore(":memory:");
    const session = await store.upsertDiscoveredSession({ telegramChatId: "telegram:-1:10", codexThreadId: "thread", pathKey: "/project" });
    const claim = store.claimSession(session.id, session.telegramChatId);
    const route = store.recordTurnRoute({ turnId: "turn", sessionId: session.id, codexThreadId: "thread",
      bindingId: claim.binding.id, sourceId: session.telegramChatId });
    const decision = await store.createOrReplacePendingDecision({ sessionId: session.id, telegramChatId: session.telegramChatId,
      approvalId: "approval", kind: "command", title: "Approve", summary: null, requiresUserInput: false });
    const dialogue = await store.addMessage({ sessionId: session.id, role: "user", text: "Continue", codexTurnId: "turn" });
    const writes: Array<{ id: string; text: string; edit: boolean }> = [];
    const create = () => fixtureProgressService(store, (id, spec, edit) => {
      writes.push({ id, text: renderLegacyMessage(spec), edit });
    }, () => false, summaryOnly ? { getRefreshPolicy: () => telegramRefreshPolicy } : {});
    const first = create();
    await first.sendProgressMessage(session, event("old-completed", "Called", true), "turn");
    await first.sendProgressMessage(session, event("crossing-restart"), "turn");
    const active = store.getActiveProgressPhaseMessage("thread", "turn")!;
    await first.stop();
    const before = [...writes];

    const resumed = create();
    t.after(async () => { await resumed.stop(); store.close(); });
    resumed.start();
    await resumed.retryPendingFinalDeliveries();
    assert.equal(store.getProgressPhaseMessage(active.id), null);
    assert.deepEqual(writes, before, "old summaries are neither retried nor edited");
    assert.deepEqual(store.getActiveTurnRoute("thread"), route);
    assert.equal((await store.getDecision(decision.id))?.state, "pending");
    assert.deepEqual(await store.listRecentMessages(session.id, 5), [dialogue]);
    assert.equal(store.getSessionLease(session.id)?.ownerBindingId, claim.binding.id);

    // A completion with a pre-restart identity is a new observation, not an edit
    // to the frozen phase. More observations aggregate in this runtime normally.
    await resumed.sendProgressMessage(session, event("crossing-restart", "Run", true), "turn");
    await resumed.sendProgressMessage(session, event("new", "Run", true), "turn");
    const fresh = store.getActiveProgressPhaseMessage("thread", "turn")!;
    assert.notEqual(fresh.id, active.id);
    assert.equal(fresh.aggregate.run.succeeded, 2);
    await resumed.clearProgressMessageForThread("thread", { turnId: "turn" });
    await resumed.retryPendingFinalDeliveries();
    assert.match(writes.at(-1)!.text, /Run ×2 · Succeeded ×2/);
    const after = writes.slice(before.length);
    assert.equal(after.filter(write => !write.edit).length, 1);
    assert.equal(after[0]!.edit, false, "the first post-restart write creates a card");
  });
}

test("restart drops pending, unknown and correction deliveries without changing task outcomes", async t => {
  const store = new BridgeStore(":memory:");
  const session = await store.upsertDiscoveredSession({ telegramChatId: "chat", codexThreadId: "thread", pathKey: "/project" });
  const first = fixtureProgressService(store, () => assert.fail("no transport write expected"), () => false,
    { getRefreshPolicy: () => telegramRefreshPolicy });
  for (const [index, state] of ["pending_finalization", "sending", "send_unknown", "correction_sent"].entries()) {
    const record = store.createProgressPhaseMessage({ sessionId: session.id, codexThreadId: "thread", turnId: `turn-${index}`,
      phaseKind: "called", sourceId: "chat", platformMessageId: index % 2 ? null : "old-card", directory: "/project", text: "old" });
    store.finalizeProgressPhaseMessage({ id: record.id, state: "phase_complete" });
    store.markProgressPhaseMessageDeliveryState({ id: record.id, deliveryState: state as "pending_finalization" | "sending" | "send_unknown" | "correction_sent",
      correctionMessageId: state === "correction_sent" ? "old-correction" : null });
  }
  await first.stop();
  const resumed = fixtureProgressService(store, () => assert.fail("restart must never replay old delivery"));
  t.after(async () => { await resumed.stop(); store.close(); });
  resumed.start();
  await resumed.clearAllProgressMessages();
  await resumed.retryPendingFinalDeliveries();
  assert.deepEqual(store.listPendingProgressPhaseFinalDelivery(), []);
  assert.deepEqual(store.listActiveProgressPhaseMessages(), []);
});
