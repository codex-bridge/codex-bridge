import assert from "node:assert/strict";
import test from "node:test";
import { TokenUsageTracker } from "../src/bridge/status/token-usage.js";
import { extractTokenUsageEvent } from "../src/codex/notification-events.js";
import { NotificationAuxiliaryService, type NotificationAuxiliaryDependencies } from "../src/bridge/notifications/auxiliary.js";
import type { SessionRecord } from "../src/shared/types.js";

test("token usage tracker stores formats and clears usage", () => {
  const tracker = new TokenUsageTracker();
  tracker.remember({ threadId: "thread", usedTokens: 12_500, maxTokens: 20_000, leftPercent: 37 });
  assert.equal(tracker.get("thread")?.usedTokens, 12_500);
  assert.equal(tracker.formatCompactUsage("thread"), " (12.5K used)");
  tracker.clear();
  assert.equal(tracker.get("thread"), null);
});

function notification(threadId = "thread", used = 413_000) {
  return { method: "thread/tokenUsage/updated", params: { threadId, turnId: "turn", tokenUsage: {
    last: { inputTokens: used - 3_000, cachedInputTokens: 400_000, outputTokens: 3_000, reasoningOutputTokens: 2_000, totalTokens: used },
    total: { inputTokens: 12_000_000, cachedInputTokens: 10_000_000, outputTokens: 300_000, reasoningOutputTokens: 100_000, totalTokens: 12_300_000 },
    modelContextWindow: 475_000
  } } };
}

test("current protocol uses last request totals and model window, never cumulative or extra cached tokens", () => {
  assert.deepEqual(extractTokenUsageEvent(notification()), {
    threadId: "thread", usedTokens: 413_000, maxTokens: 475_000, leftPercent: (62_000 / 475_000) * 100
  });
  const tracker = new TokenUsageTracker();
  tracker.remember(extractTokenUsageEvent(notification())!);
  assert.equal(tracker.formatContextUsage("thread"), "Context 87% used · 413K / 475K");
  const { params } = notification();
  assert.deepEqual(extractTokenUsageEvent({ method: "thread/tokenUsage/updated", params: {
    threadId: params.threadId, tokenUsage: { total: params.tokenUsage.total, modelContextWindow: 475_000 }
  } }), { threadId: "thread", usedTokens: null, maxTokens: 475_000, leftPercent: null });
});

test("context summaries decrease after compaction and remain isolated by thread", () => {
  const tracker = new TokenUsageTracker();
  tracker.remember(extractTokenUsageEvent(notification())!);
  tracker.remember(extractTokenUsageEvent(notification("other", 95_000))!);
  tracker.remember(extractTokenUsageEvent(notification("thread", 47_500))!);
  assert.equal(tracker.formatContextUsage("thread"), "Context 10% used · 47.5K / 475K");
  assert.equal(tracker.formatContextUsage("other"), "Context 20% used · 95K / 475K");
  tracker.clear();
  assert.equal(tracker.formatContextUsage("thread"), null);
});

test("context summaries distinguish missing, partial and zero usage without guessing a window", () => {
  const tracker = new TokenUsageTracker();
  assert.equal(tracker.formatContextUsage("thread"), null);
  const set = (usedTokens: number | null, maxTokens: number | null, leftPercent: number | null = null) => {
    tracker.remember({ threadId: "thread", usedTokens, maxTokens, leftPercent });
    return tracker.formatContextUsage("thread");
  };
  assert.equal(set(null, null), null);
  assert.equal(set(null, 475_000), null);
  assert.equal(set(0, 475_000), "Context 0% used · 0 / 475K");
  assert.equal(set(1_000, null), "Context 1K used");
  assert.equal(set(null, null, 25), "Context 75% used");
  assert.equal(set(-1, NaN), null);
  assert.equal(set(Infinity, 0), null);
});

test("flat usage events remain supported", () => {
  assert.deepEqual(extractTokenUsageEvent({ method: "thread/tokenUsage/updated", params: {
    threadId: "legacy", tokenUsage: { inputTokens: 5_000, maxTokens: 20_000 }
  } }), { threadId: "legacy", usedTokens: 5_000, maxTokens: 20_000, leftPercent: 75 });
});

test("token notifications store usage before refreshing only their resolved session", async () => {
  const tracker = new TokenUsageTracker();
  const refreshed: string[] = [];
  const service = new NotificationAuxiliaryService({
    tokenUsageTracker: tracker,
    resolveNotificationSession: async (threadId: string) => threadId === "thread" ? { id: "session", codexThreadId: threadId } as SessionRecord : null,
    refreshSessionStatus: async (session: SessionRecord) => {
      refreshed.push(session.id);
      assert.equal(tracker.formatContextUsage(session.codexThreadId), "Context 87% used · 413K / 475K");
    }
  } as NotificationAuxiliaryDependencies);
  await service.rememberTokenUsage(extractTokenUsageEvent(notification())!);
  await service.rememberTokenUsage(extractTokenUsageEvent(notification("unbound"))!);
  assert.deepEqual(refreshed, ["session"]);
});
