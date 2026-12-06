import type {
  AppServerStatusUpdate,
  AppServerTurnLifecycleEvent
} from "../../codex/client.js";
import { logger } from "../../logging/logger.js";
import type { SessionRecord } from "../../shared/types.js";
import { BridgeStore } from "../../store/index.js";
import type { QueuedSubmissionService } from "../input/queued-submission.js";

export type NotificationTurnDependencies = {
  beginTurnDisplay?: (session: SessionRecord, turnId: string) => Promise<void>;
  preserveTurnLease?: (sessionId: string, change: () => boolean) => boolean;
  store: BridgeStore;
  promoteSessionHandoff: (session: SessionRecord) => Promise<void>;
  inFlightTurnIdByThread: Map<string, string>;
  assistantOutputByThread: Map<string, boolean>;
  errorSeenByThread: Map<string, boolean>;
  lastAssistantTelegramByThread: Map<string, { chatId: string; messageId: string; text: string }>;
  queuedSubmissionService: Pick<QueuedSubmissionService, "reconcileStartedSubmission">;
  resolveNotificationSession: (threadId: string) => Promise<SessionRecord | null>;
  trackUnmappedTurns?: boolean;
  applyStatusUpdate: (session: SessionRecord, update: AppServerStatusUpdate, canRefresh?: () => boolean) => Promise<void>;
  handleRecoveryTaskComplete: (session: SessionRecord) => Promise<boolean>;
  clearProgressMessageForThread: (threadId: string, options?: { terminal?: "completed" | "failed" | "interrupted"; turnId?: string }) => Promise<void>;
  scheduleGoShortcut: (session: SessionRecord, context?: { turnId?: string; canSend?: () => boolean }) => void;
  cancelGoShortcut: (threadId: string) => void;
  rememberRateLimitSession: (threadId: string, sessionId: string) => void;
  onTurnSettled?: (session: SessionRecord, event: AppServerTurnLifecycleEvent) => void;
};

export class NotificationTurnService {
  constructor(private readonly deps: NotificationTurnDependencies) {}

  /** Retire local observation when the runtime is idle but its old result is unknown. */
  async endObservation(threadId: string, turnId: string): Promise<void> {
    const active = this.deps.store.getActiveTurnRoute(threadId)?.turnId ?? this.deps.inFlightTurnIdByThread.get(threadId);
    if (active && active !== turnId) return;
    const session = await this.deps.resolveNotificationSession(threadId);
    const current = this.deps.store.getActiveTurnRoute(threadId)?.turnId ?? this.deps.inFlightTurnIdByThread.get(threadId)
      ?? (session ? this.deps.store.getSessionLease(session.id)?.ownerTurnId : null);
    if (current !== turnId) return;
    // Local route interruption is not an assertion about the upstream task result.
    this.deps.store.completeTurnRoute(turnId, "interrupted");
    if (this.deps.inFlightTurnIdByThread.get(threadId) === turnId) this.deps.inFlightTurnIdByThread.delete(threadId);
    this.deps.cancelGoShortcut(threadId);
    this.deps.assistantOutputByThread.delete(threadId);
    this.deps.errorSeenByThread.delete(threadId);
    this.deps.lastAssistantTelegramByThread.delete(threadId);
    if (!session) return;
    const clear = () => this.deps.store.clearSessionOwnerTurn(session.id, turnId);
    if (this.deps.preserveTurnLease) this.deps.preserveTurnLease(session.id, clear);
    else clear();
    await this.deps.applyStatusUpdate(session, { threadId, kind: "clear", label: "Observation ended", detail: null, detailMode: "replace" });
    await this.deps.clearProgressMessageForThread(threadId, { terminal: "interrupted", turnId });
    await this.deps.promoteSessionHandoff(session);
  }

  async handleStatusUpdate(
    statusUpdate: AppServerStatusUpdate,
    terminalTurnId?: string,
    terminalState?: AppServerTurnLifecycleEvent["terminalState"],
    terminalError?: string,
    canRefresh?: () => boolean,
    canSendActions?: () => boolean,
    endingSession?: SessionRecord | null
  ): Promise<void> {
    if (!this.deps.inFlightTurnIdByThread.has(statusUpdate.threadId)) {
      await this.deps.queuedSubmissionService.reconcileStartedSubmission(statusUpdate.threadId);
    }
    if (statusUpdate.kind === "clear" && terminalTurnId) {
      const activeRoute = this.deps.store.getActiveTurnRoute(statusUpdate.threadId);
      if (activeRoute && activeRoute.turnId !== terminalTurnId) {
        logger.info("bridge.turn.stale_terminal_status_ignored", {
          threadId: statusUpdate.threadId,
          terminalTurnId,
          activeTurnId: activeRoute.turnId
        });
        return;
      }
    }
    // A terminal lifecycle can retire the route used to authorize its remaining cleanup.
    const session = endingSession === undefined
      ? await this.deps.resolveNotificationSession(statusUpdate.threadId) : endingSession;
    if (!session) return;

    await this.deps.applyStatusUpdate(session, statusUpdate, canRefresh);
    if (statusUpdate.kind !== "clear") return;

    const recoveryContinues = await this.deps.handleRecoveryTaskComplete(session);
    const hadAssistantOutput = this.deps.assistantOutputByThread.get(statusUpdate.threadId) === true;
    const hadError = this.deps.errorSeenByThread.get(statusUpdate.threadId) === true;
    const compactionOnly = statusUpdate.activity === "contextCompaction";
    const offerActions = hadAssistantOutput || hadError || compactionOnly;
    logger.info("bridge.turn.settled", {
      threadId: statusUpdate.threadId, turnId: terminalTurnId ?? null,
      terminalState: terminalState ?? null, compactionOnly, hadAssistantOutput, hadError,
      recoveryContinues, actionsRequested: !recoveryContinues && offerActions
    });
    this.deps.assistantOutputByThread.delete(statusUpdate.threadId);
    this.deps.errorSeenByThread.delete(statusUpdate.threadId);
    if (!recoveryContinues) {
      // Capture the actual ending turn before Actions can accept a new user turn.
      const progressTurnId = terminalTurnId ?? this.deps.store.getActiveTurnRoute(statusUpdate.threadId)?.turnId
        ?? this.deps.inFlightTurnIdByThread.get(statusUpdate.threadId);
      try {
        // First sends establish chronological position; existing-card edits stay background work.
        await this.deps.clearProgressMessageForThread(statusUpdate.threadId, {
          terminal: terminalState ?? (hadError ? "failed" : "completed"),
          ...(progressTurnId ? { turnId: progressTurnId } : {})
        });
        if (offerActions) this.deps.scheduleGoShortcut(session, {
          ...(progressTurnId ? { turnId: progressTurnId } : {}), ...(canSendActions ? { canSend: canSendActions } : {})
        });
      } finally {
        if (terminalTurnId) this.deps.onTurnSettled?.(session, { threadId: statusUpdate.threadId,
          turnId: terminalTurnId, kind: "completed", terminalState, ...(terminalError ? { error: terminalError } : {}) });
      }
    } else {
      this.deps.cancelGoShortcut(statusUpdate.threadId);
      this.deps.lastAssistantTelegramByThread.delete(statusUpdate.threadId);
    }
  }

  async handleTurnLifecycle(turnLifecycle: AppServerTurnLifecycleEvent): Promise<SessionRecord | null> {
    if (turnLifecycle.kind === "started" && !this.deps.inFlightTurnIdByThread.has(turnLifecycle.threadId)) {
      await this.deps.queuedSubmissionService.reconcileStartedSubmission(turnLifecycle.threadId);
    }
    const session = await this.deps.resolveNotificationSession(turnLifecycle.threadId);
    if (!session && this.deps.trackUnmappedTurns === false) return null;
    if (session) {
      this.deps.rememberRateLimitSession(turnLifecycle.threadId, session.id);
    }
    if (turnLifecycle.kind === "started") {
      const previousRoute = this.deps.store.getActiveTurnRoute(turnLifecycle.threadId);
      if (previousRoute && previousRoute.turnId !== turnLifecycle.turnId) {
        await this.deps.clearProgressMessageForThread(turnLifecycle.threadId, {
          terminal: "interrupted",
          turnId: previousRoute.turnId
        });
      }
      this.deps.cancelGoShortcut(turnLifecycle.threadId);
      this.deps.inFlightTurnIdByThread.set(turnLifecycle.threadId, turnLifecycle.turnId);
      this.deps.assistantOutputByThread.set(turnLifecycle.threadId, false);
      this.deps.errorSeenByThread.set(turnLifecycle.threadId, false);
      this.deps.lastAssistantTelegramByThread.delete(turnLifecycle.threadId);
      if (session) {
        await this.deps.beginTurnDisplay?.(session, turnLifecycle.turnId);
        const ownerLease = this.deps.store.getSessionLease(session.id);
        const ownerBinding = ownerLease?.ownerBindingId
          ? this.deps.store.getSessionBindingById(ownerLease.ownerBindingId)
          : null;
        this.deps.store.recordTurnRoute({
          turnId: turnLifecycle.turnId,
          sessionId: session.id,
          codexThreadId: turnLifecycle.threadId,
          bindingId: ownerBinding?.id ?? null,
          sourceId: ownerBinding?.sourceId ?? session.telegramChatId
        });
      }
      return session;
    }

    if (this.deps.inFlightTurnIdByThread.get(turnLifecycle.threadId) === turnLifecycle.turnId) {
      this.deps.inFlightTurnIdByThread.delete(turnLifecycle.threadId);
    }
    this.deps.store.completeTurnRoute(turnLifecycle.turnId, turnLifecycle.terminalState ?? "interrupted");
    if (session) {
      const clear = () => this.deps.store.clearSessionOwnerTurn(session.id, turnLifecycle.turnId);
      if (this.deps.preserveTurnLease) this.deps.preserveTurnLease(session.id, clear);
      else clear();
      await this.deps.promoteSessionHandoff(session);
    }
    // Completed notifications also carry a clear status update. That path owns
    // visible cleanup; lifecycle bookkeeping performs no summary edit.
    return session;
  }
}
