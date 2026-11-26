import type {
  AppServerRateLimitBucket,
  AppServerRateLimitWindow,
  AppServerRateLimitsStatus
} from "../../codex/client.js";
import { logger } from "../../logging/logger.js";
import type { SessionRecord } from "../../shared/types.js";
import type { SessionProviderStateService } from "../sessions/provider-state.js";
import { createActivityMessage } from "../messages/factory.js";
import type { WorkflowAppend } from "../progress/workflow-sequence.js";
import type { BridgeMessageOperations } from "../messages/operations.js";
import { KeyedQueue } from "../../shared/keyed-queue.js";
import { truncateTemporaryMessageSpec } from "../messages/temporary.js";
import {
  getRateLimitLeftPercent,
  getRateLimitThreshold,
  getRateLimitWindowKey,
  isRateLimitResetDetected,
  summarizeRateLimitWindow,
  type RateLimitObservation
} from "./rate-limit-policy.js";

type RateLimitStore = Pick<{
  getSessionById: (sessionId: string) => Promise<SessionRecord | null>;
}, "getSessionById">;

export type RateLimitNotifierDependencies = {
  appendWorkflowMessage: WorkflowAppend;
  store: RateLimitStore;
  resolveNotificationSession: (threadId: string) => Promise<SessionRecord | null>;
  sessionProviderState: Pick<SessionProviderStateService, "resolveModelForRateLimit">;
  pickModelRateLimitBucket: (status: AppServerRateLimitsStatus, model: string) => AppServerRateLimitBucket | null;
  isSameRateLimitBucket: (left: AppServerRateLimitBucket, right: AppServerRateLimitsStatus) => boolean;
  formatRateLimitWindowLabel: (status: AppServerRateLimitsStatus | AppServerRateLimitBucket, kind: "primary" | "secondary") => string;
  formatRateLimitWindow: (window: AppServerRateLimitWindow) => string;
  getSessionDirectory: (session: SessionRecord) => string;
  sendMessageSpec: BridgeMessageOperations["sendMessageSpec"];
};

type Notice = {
  group: string;
  kind: "warning" | "reset";
  threshold: number | null;
  label: string;
  window: AppServerRateLimitWindow;
  fingerprint: string;
};
type Attempt = { lowestThreshold: number | null; reset: boolean };
const MAX_TRACKED = 2048;
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value!);
}

export class RateLimitNotifier {
  private readonly observations = new Map<string, RateLimitObservation>();
  private readonly attempted = new Map<string, Attempt>();
  private readonly pending = new Map<string, Map<string, Notice>>();
  private readonly deliveries = new KeyedQueue();
  private generation = 0;
  private readonly recentSessionByThread = new Map<string, { sessionId: string; updatedAt: number }>();

  constructor(private readonly deps: RateLimitNotifierDependencies) {}

  rememberSession(threadId: string, sessionId: string): void {
    remember(this.recentSessionByThread, threadId, { sessionId, updatedAt: Date.now() });
  }

  clearSessionRoutes(): void {
    this.generation++;
    this.recentSessionByThread.clear();
    this.pending.clear();
  }

  async handleRateLimitsUpdate(rateLimits: AppServerRateLimitsStatus, inFlightThreadIds: Iterable<string>): Promise<void> {
    const targetSessions = await this.resolveNotificationSessions(inFlightThreadIds);
    if (targetSessions.length === 0) return;

    const modelBucketTargets = new Map<string, { bucket: AppServerRateLimitBucket; label: string; sessions: SessionRecord[] }>();
    const accountTargets: SessionRecord[] = [];
    for (const session of targetSessions) {
      const model = await this.deps.sessionProviderState.resolveModelForRateLimit(session);
      const bucket = model ? this.deps.pickModelRateLimitBucket(rateLimits, model) : null;
      if (!bucket || this.deps.isSameRateLimitBucket(bucket, rateLimits)) {
        accountTargets.push(session);
        continue;
      }
      const existing = modelBucketTargets.get(bucket.limitId);
      if (existing) existing.sessions.push(session);
      else modelBucketTargets.set(bucket.limitId, {
        bucket,
        label: bucket.limitName ?? model ?? bucket.limitId,
        sessions: [session]
      });
    }

    for (const { bucket, label, sessions } of modelBucketTargets.values()) {
      await this.maybeNotifyThreshold(
        bucket.limitId,
        `${label} ${this.deps.formatRateLimitWindowLabel(bucket, "primary")}`,
        bucket.primary,
        sessions,
        "primary"
      );
      await this.maybeNotifyThreshold(
        bucket.limitId,
        `${label} ${this.deps.formatRateLimitWindowLabel(bucket, "secondary")}`,
        bucket.secondary,
        sessions,
        "secondary"
      );
    }

    if (accountTargets.length > 0) {
      await this.maybeNotifyThreshold(
        rateLimits.limitId,
        this.deps.formatRateLimitWindowLabel(rateLimits, "primary"),
        rateLimits.primary,
        accountTargets,
        "primary"
      );
      await this.maybeNotifyThreshold(
        rateLimits.limitId,
        this.deps.formatRateLimitWindowLabel(rateLimits, "secondary"),
        rateLimits.secondary,
        accountTargets,
        "secondary"
      );
    }
  }

  private async resolveNotificationSessions(inFlightThreadIds: Iterable<string>): Promise<SessionRecord[]> {
    const now = Date.now();
    const sessionIds = new Set<string>();
    for (const threadId of inFlightThreadIds) {
      const session = await this.deps.resolveNotificationSession(threadId);
      if (session) {
        sessionIds.add(session.id);
        this.rememberSession(threadId, session.id);
      }
    }
    for (const [threadId, recent] of this.recentSessionByThread) {
      if (now - recent.updatedAt > 60_000) {
        this.recentSessionByThread.delete(threadId);
        continue;
      }
      sessionIds.add(recent.sessionId);
    }
    const sessions = await Promise.all([...sessionIds].map((sessionId) => this.deps.store.getSessionById(sessionId)));
    return sessions.filter((session): session is SessionRecord => Boolean(session));
  }

  private async maybeNotifyThreshold(
    bucket: string, label: string, window: AppServerRateLimitWindow | null,
    targetSessions: SessionRecord[], slot: "primary" | "secondary"
  ): Promise<void> {
    if (!window) return;
    const leftPercent = getRateLimitLeftPercent(window);
    if (leftPercent === null) return;
    const threshold = getRateLimitThreshold(leftPercent, window.windowDurationMins);
    const resetsAt = getRateLimitWindowKey(window);
    const group = JSON.stringify([bucket, window.windowDurationMins ?? slot, resetsAt]);
    const previous = this.observations.get(group);
    const reset = isRateLimitResetDetected(previous ?? null, leftPercent);
    remember(this.observations, group, { leftPercent });
    for (const session of targetSessions) {
      const notices = this.pending.get(session.id) ?? new Map<string, Notice>();
      const pending = notices.get(group);
      const kind = reset || leftPercent === 100 && pending?.kind === "reset" ? "reset" : "warning";
      const notice: Notice = { group, kind, threshold, label, window,
        fingerprint: JSON.stringify([kind, threshold, label, this.deps.formatRateLimitWindow(window)]) };
      if ((kind === "reset" || threshold !== null) && this.shouldSend(session.telegramChatId, notice)) {
        if (pending?.fingerprint !== notice.fingerprint) remember(notices, group, notice);
        remember(this.pending, session.id, notices);
      } else {
        notices.delete(group);
        if (!notices.size) this.pending.delete(session.id);
      }
      if (kind === "warning" && threshold === 0 && notices.has(group)) {
        await this.deps.appendWorkflowMessage(session, () => this.deliver(
          session, session.telegramChatId, async () => {
            const current = await this.deps.resolveNotificationSession(session.codexThreadId);
            return current?.id === session.id && current.telegramChatId === session.telegramChatId;
          }, undefined, true));
      }
    }
  }

  private shouldSend(sourceId: string, notice: Notice): boolean {
    const previous = this.attempted.get(JSON.stringify([notice.group, sourceId]));
    if (notice.kind === "reset") return !previous?.reset;
    return notice.threshold !== null && (previous?.lowestThreshold == null || notice.threshold < previous.lowestThreshold);
  }

  private markAttempt(sourceId: string, notices: Notice[]): void {
    for (const notice of notices) {
      const key = JSON.stringify([notice.group, sourceId]);
      const previous = this.attempted.get(key);
      remember(this.attempted, key, {
        lowestThreshold: notice.kind === "warning" ? notice.threshold : previous?.lowestThreshold ?? null,
        reset: notice.kind === "reset" || previous?.reset === true
      });
    }
  }

  deliverBeforeActions(session: SessionRecord, sourceId: string, canSend: () => Promise<boolean>,
    signal?: AbortSignal): Promise<boolean> {
    return this.deliver(session, sourceId, canSend, signal);
  }

  private deliver(session: SessionRecord, sourceId: string, canSend: () => Promise<boolean>,
    signal?: AbortSignal, exhaustedOnly = false): Promise<boolean> {
    const generation = this.generation;
    return this.deliveries.run(sourceId, async () => {
      const pending = this.pending.get(session.id);
      if (!pending || signal?.aborted || generation !== this.generation) return false;
      const notices = [...pending.values()].filter(notice => this.shouldSend(sourceId, notice) &&
        (!exhaustedOnly || notice.kind === "warning" && notice.threshold === 0));
      if (!notices.length) return false;
      let attempted = false;
      const eligible = async () => {
        if (signal?.aborted || generation !== this.generation || !await canSend()) return false;
        return !signal?.aborted && generation === this.generation &&
          notices.every(notice => this.pending.get(session.id)?.get(notice.group) === notice);
      };
      const authorize = async () => {
        if (!await eligible()) return false;
        attempted = true;
        this.markAttempt(sourceId, notices);
        return true;
      };
      try {
        if (!await eligible()) return false;
        const sent = await this.deps.sendMessageSpec(sourceId, truncateTemporaryMessageSpec(createActivityMessage({
          kind: "system", titleLabel: "Rate limit",
          session: { id: session.id, directory: this.deps.getSessionDirectory(session) },
          body: notices.map(notice => ({ type: "text", text: `${notice.label}: ${notice.kind === "reset" ? "limit reset. " :
            notice.threshold === 0 ? "limit exhausted. " : ""}${this.deps.formatRateLimitWindow(notice.window)}` }))
        })), { disable_notification: true, canSend: authorize, deliverySignal: signal });
        if (sent && generation === this.generation) {
          attempted = true;
          this.markAttempt(sourceId, notices);
        }
        if (attempted) logger.info("bridge.rate_limit.notification", { sessionId: session.id, chatId: sourceId,
          windows: notices.map(notice => ({ kind: notice.kind, label: notice.label, threshold: notice.threshold,
            window: summarizeRateLimitWindow(notice.window) })) });
        return sent !== null;
      } catch (error) {
        if (!signal?.aborted) logger.warn("bridge.rate_limit.delivery_failed", { sessionId: session.id, error: String(error) });
        return false;
      } finally {
        // Only an actual attempt consumes notices; cancellation keeps the latest snapshot.
        if (attempted && generation === this.generation) {
          for (const notice of notices) if (pending.get(notice.group) === notice) pending.delete(notice.group);
          if (!pending.size && this.pending.get(session.id) === pending) this.pending.delete(session.id);
        }
      }
    });
  }
}
