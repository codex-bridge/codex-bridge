import { setTimeout as sleep } from "node:timers/promises";
import type { Bot } from "grammy";
import { parseTelegramAddress } from "../shared/telegram-address.js";

export const telegramRefreshPolicy = { typingEnabled: false, progressMode: "summary", workingIntervalMs: 20_000 } as const;

type Clock = { now: () => number; sleep: (ms: number, signal?: AbortSignal) => Promise<void> };
type Limits = { botPerSecond: number; groupPerMinute: number; chatIntervalMs: number; backgroundIntervalMs: number };
type Waiter = { chatId: string; sessionId: string; signal: AbortSignal; resolve: (ready: boolean) => void; abort: () => void };
const ACTIVITY_SOFT_LIMIT = 12;

export type TelegramWriteMetadata = {
  method?: string; sourceId?: string; topicId?: number | null; sessionId?: string; messageKind?: string; operation?: string; messageId?: string;
};
export type TelegramWriteRecord = {
  id: number; admittedAt: number; startedAt: number | null; finishedAt: number | null;
  chatId: string; sourceId: string; topicId: number | null; sessionId: string | null; messageKind: string | null;
  method: string; operation: string;
  outcome: "admitted" | "sending" | "succeeded" | "rejected" | "cancelled" | "unknown";
  errorCode: number | null; retryAfter: number | null; messageId: string | null;
};
export type TelegramDeliverySnapshot = {
  now: number; windowMs: number; limits: Limits & { activitySoftLimit: number };
  bot: { lastSecond: number; lastMinute: number; cooldownUntil: number };
  chats: Array<{ chatId: string; lastMinute: number; waitMs: number; activityDelayMs: number }>;
  records: TelegramWriteRecord[];
};

/** Runtime-only budgets shared by every transport using this Bot. Counts raw
 * write attempts, including rejected formats and retries, before network I/O.
 * Telegram's FAQ specifies 1/s per chat, 20/min in groups and ~30/s broadcast.
 * Edits conservatively use the same budget; these are ceilings, not promises.
 */
export class TelegramDeliveryBudget {
  private readonly records: TelegramWriteRecord[] = [];
  private nextRecordId = 0;
  private readonly chatCooldown = new Map<string, number>();
  private botCooldown = 0;
  private readonly backgroundAt = new Map<string, number>();
  private readonly lastServed = new Map<string, number>();
  private sequence = 0;
  private readonly waiters: Waiter[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly clock: Clock = { now: () => Date.now(), sleep: (ms, signal) => sleep(ms, undefined, { signal }) },
    private readonly limits: Limits = { botPerSecond: 25, groupPerMinute: 18, chatIntervalMs: 1_000, backgroundIntervalMs: 1_000 }) {}

  /** Called at the raw API boundary, once per actual attempt. */
  async acquire(chatId: string, signal?: AbortSignal, metadata?: TelegramWriteMetadata): Promise<TelegramWriteRecord> {
    while (true) {
      signal?.throwIfAborted();
      const record = this.tryAdmit(chatId, metadata);
      if (record) return record;
      await this.clock.sleep(this.waitMs(chatId), signal);
    }
  }

  tryAcquire(chatId: string): boolean {
    return this.tryAdmit(chatId) !== null;
  }

  tryAdmit(chatId: string, metadata: TelegramWriteMetadata = {}): TelegramWriteRecord | null {
    if (this.waitMs(chatId) > 0) return null;
    const now = this.clock.now();
    const record: TelegramWriteRecord = {
      id: ++this.nextRecordId, admittedAt: now, startedAt: null, finishedAt: null,
      chatId, sourceId: metadata.sourceId ?? chatId, topicId: metadata.topicId ?? null,
      sessionId: metadata.sessionId ?? null, messageKind: metadata.messageKind ?? null,
      method: metadata.method ?? "unclassified", operation: metadata.operation ?? "write",
      outcome: "admitted", errorCode: null, retryAfter: null, messageId: metadata.messageId ?? null
    };
    this.records.push(record);
    return record;
  }

  markStarted(record: TelegramWriteRecord): void {
    record.startedAt = this.clock.now(); record.outcome = "sending";
  }

  finish(record: TelegramWriteRecord, outcome: TelegramWriteRecord["outcome"], errorCode: number | null = null,
    retryAfter: number | null = null): void {
    record.finishedAt = this.clock.now(); record.outcome = outcome; record.errorCode = errorCode; record.retryAfter = retryAfter;
  }

  snapshot(chatId?: string): TelegramDeliverySnapshot {
    const now = this.clock.now();
    this.prune(now);
    const selected = this.records.filter(record => chatId === undefined || record.chatId === chatId);
    const chats = chatId === undefined ? [...new Set(selected.map(record => record.chatId))] : [chatId];
    return { now, windowMs: 60_000, limits: { ...this.limits, activitySoftLimit: ACTIVITY_SOFT_LIMIT },
      bot: { lastSecond: this.records.filter(record => record.admittedAt > now - 1_000).length,
        lastMinute: this.records.length, cooldownUntil: this.botCooldown },
      chats: chats.map(id => ({ chatId: id, lastMinute: selected.filter(record => record.chatId === id).length,
        waitMs: this.waitMs(id, now), activityDelayMs: this.activityDelay(id, now) })),
      records: selected.map(record => ({ ...record })) };
  }

  /** Activity merges above twelve writes/minute; hard admission remains unchanged. */
  activityDelay(chatId: string, now = this.clock.now()): number {
    this.waitMs(chatId, now);
    const requests = this.records.filter(record => record.chatId === chatId);
    const until = chatId.startsWith("-") && requests.length >= ACTIVITY_SOFT_LIMIT
      ? requests[requests.length - ACTIVITY_SOFT_LIMIT]!.admittedAt + 60_000 : 0;
    return Math.max(0, until - now, this.botCooldown - now);
  }

  observeRateLimit(chatId: string, seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const until = this.clock.now() + seconds * 1_000;
    this.chatCooldown.set(chatId, Math.max(this.chatCooldown.get(chatId) ?? 0, until));
    // The API does not identify the quota's scope. Conservatively share cooldown.
    this.botCooldown = Math.max(this.botCooldown, until);
    this.schedule();
  }

  /** Wait outside notification/workflow/physical-chat queues. No payload is
   * retained here; owners keep only their latest state and re-read it on admission.
   */
  waitForRefresh(sourceId: string, sessionId: string, signal: AbortSignal): Promise<boolean> {
    const target = parseTelegramAddress(sourceId);
    if (!target || signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const waiter: Waiter = { chatId: target.chatId, sessionId, signal, resolve, abort: () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        signal.removeEventListener("abort", waiter.abort);
        resolve(false); this.schedule();
      } };
      this.waiters.push(waiter);
      signal.addEventListener("abort", waiter.abort, { once: true });
      this.schedule();
    });
  }

  private waitMs(chatId: string, now = this.clock.now()): number {
    this.prune(now);
    const botRequests = this.records.filter(record => record.admittedAt > now - 1_000);
    const requests = this.records.filter(record => record.chatId === chatId);
    const last = requests.at(-1);
    return Math.max(0, this.botCooldown - now, (this.chatCooldown.get(chatId) ?? 0) - now,
      botRequests.length >= this.limits.botPerSecond ? botRequests[0]!.admittedAt + 1_000 - now : 0,
      chatId.startsWith("-") && requests.length >= this.limits.groupPerMinute ? requests[0]!.admittedAt + 60_000 - now : 0,
      last === undefined ? 0 : last.admittedAt + this.limits.chatIntervalMs - now);
  }

  private prune(now: number): void {
    const cutoff = now - 60_000;
    while (this.records.length && this.records[0]!.admittedAt <= cutoff) this.records.shift();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.waiters.length) return;
    const now = this.clock.now();
    const due = (entry: Waiter) => Math.max(this.waitMs(entry.chatId), (this.backgroundAt.get(entry.chatId) ?? -Infinity) + this.limits.backgroundIntervalMs - now);
    const ready = this.waiters.filter(entry => due(entry) <= 0);
    // Round robin between sessions, while retaining FIFO within each session.
    const sessionKey = (entry: Waiter) => `${entry.chatId}:${entry.sessionId}`;
    const next = ready.reduce<Waiter | undefined>((oldest, entry) => !oldest ||
      (this.lastServed.get(sessionKey(entry)) ?? 0) < (this.lastServed.get(sessionKey(oldest)) ?? 0) ? entry : oldest, undefined);
    if (next) {
      this.waiters.splice(this.waiters.indexOf(next), 1);
      next.signal.removeEventListener("abort", next.abort);
      this.backgroundAt.set(next.chatId, now);
      this.lastServed.set(sessionKey(next), ++this.sequence);
      next.resolve(true);
      this.schedule();
      return;
    }
    this.timer = setTimeout(() => { this.timer = null; this.schedule(); }, Math.max(1, Math.min(...this.waiters.map(due))));
    this.timer.unref();
  }
}

const budgets = new WeakMap<Bot, TelegramDeliveryBudget>();
export function telegramBudgetFor(bot: Bot): TelegramDeliveryBudget {
  let budget = budgets.get(bot);
  if (!budget) { budget = new TelegramDeliveryBudget(); budgets.set(bot, budget); }
  return budget;
}

export function setTelegramBudget(bot: Bot, budget: TelegramDeliveryBudget): void { budgets.set(bot, budget); }
