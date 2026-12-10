import type { SessionRecord } from "../../shared/types.js";
import { logger } from "../../logging/logger.js";
import { classifyMessageEditError } from "../messages/edit-result.js";
import type { MessageSpec } from "../messages/types.js";
import type { ActivityDeliveryContext, BridgeMessageOptions } from "../transport.js";

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const;
type PendingFinal = {
  session: SessionRecord;
  messageId: string;
  spec: MessageSpec;
  guard: () => Promise<boolean>;
  controller: AbortController;
  retries: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** Retries only edits of known Working IDs. Snapshots and timers die with the process. */
export class WorkingFinalDelivery {
  private readonly pending = new Map<string, PendingFinal>();
  private readonly tasks = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly deps: {
    captureContext?: (session: SessionRecord) => Promise<ActivityDeliveryContext | null>;
    editMessageSpec: (source: string, id: string, spec: MessageSpec, options?: BridgeMessageOptions) => Promise<boolean>;
  }) {}

  async finish(session: SessionRecord, messageId: string, spec: MessageSpec): Promise<void> {
    this.cancel(session.id);
    if (this.stopped) return;
    const entry: PendingFinal = { session, messageId, spec, guard: async () => true,
      controller: new AbortController(), retries: 0 };
    this.pending.set(session.id, entry);
    const task = (async () => {
      if (this.deps.captureContext) {
        const context = await this.deps.captureContext(session);
        if (!context) { this.cancelIfCurrent(entry); return; }
        entry.guard = context.canSend;
      }
      await this.attempt(entry);
    })().catch(error => {
      this.cancelIfCurrent(entry);
      logger.warn("bridge.status.finalize_failed", { sessionId: session.id, messageId, error: String(error) });
    });
    await this.track(task);
  }

  cancel(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.controller.abort();
    this.pending.delete(sessionId);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const id of this.pending.keys()) this.cancel(id);
    await Promise.allSettled(this.tasks);
  }

  private current(entry: PendingFinal): boolean {
    return !this.stopped && !entry.controller.signal.aborted && this.pending.get(entry.session.id) === entry;
  }

  private cancelIfCurrent(entry: PendingFinal): void {
    if (this.pending.get(entry.session.id) === entry) this.cancel(entry.session.id);
  }

  private async attempt(entry: PendingFinal): Promise<void> {
    const canSend = async () => this.current(entry) && await entry.guard() && this.current(entry);
    if (!await canSend()) { this.cancelIfCurrent(entry); return; }
    try {
      await this.deps.editMessageSpec(entry.session.telegramChatId, entry.messageId, entry.spec,
        { canSend, deliverySignal: entry.controller.signal, purpose: "working-finalization" });
      // false means a known refusal, cancellation or unavailable destination.
      this.cancelIfCurrent(entry);
    } catch (error) {
      const result = classifyMessageEditError(error);
      if (!this.current(entry)) return;
      const delay = RETRY_DELAYS_MS[entry.retries];
      if (result !== "retryable" || delay === undefined) {
        this.cancelIfCurrent(entry);
        if (result !== "synced") logger.warn("bridge.status.finalize_abandoned", {
          sessionId: entry.session.id, messageId: entry.messageId, result, retries: entry.retries });
        return;
      }
      entry.retries++;
      logger.warn("bridge.status.finalize_deferred", { sessionId: entry.session.id,
        messageId: entry.messageId, retry: entry.retries, delayMs: delay, error: String(error) });
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        void this.track(this.attempt(entry).catch(failure => {
          this.cancelIfCurrent(entry);
          logger.warn("bridge.status.finalize_failed", { sessionId: entry.session.id,
            messageId: entry.messageId, error: String(failure) });
        }));
      }, delay);
      entry.timer.unref();
    }
  }

  private track(task: Promise<void>): Promise<void> {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
    return task;
  }
}
