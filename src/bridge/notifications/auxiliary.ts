import type {
  AppServerRateLimitsStatus,
  AppServerTokenUsageEvent
} from "../../codex/client.js";
import type { AppServerModelRuntimeEvent } from "../../codex/notification-events.js";
import { createMessage } from "../messages/factory.js";
import { helpAction } from "../messages/actions.js";
import type { DecisionRecord, SessionRecord } from "../../shared/types.js";
import { BridgeStore } from "../../store/index.js";
import type { RateLimitNotifier } from "./rate-limit-notifier.js";
import type { TokenUsageTracker } from "../status/token-usage.js";
import type { StatusRuntimeState } from "../status/runtime-state.js";
import type { WorkflowAppend } from "../progress/workflow-sequence.js";

export type NotificationAuxiliaryDependencies = {
  appendWorkflowMessage: WorkflowAppend;
  store: BridgeStore;
  isApprovalPending: (requestId: string) => boolean;
  statusRuntimeState: Pick<StatusRuntimeState, "statusMessageBySession">;
  modelRuntimeEventByThread: Map<string, Omit<AppServerModelRuntimeEvent, "threadId"> & { updatedAt: number }>;
  tokenUsageTracker: Pick<TokenUsageTracker, "remember">;
  recentResolvedMcpBySession: Map<string, number>;
  resolveNotificationSession: (threadId: string) => Promise<SessionRecord | null>;
  rateLimitNotifier: Pick<RateLimitNotifier, "handleRateLimitsUpdate">;
  getInFlightThreadIds: () => Iterable<string>;
  refreshSessionStatus: (session: SessionRecord) => Promise<void>;
  getSessionDirectory: (session: SessionRecord) => string;
  sendLongSpec: (chatId: string, messageSpec: ReturnType<typeof createMessage>) => Promise<void>;
  clearDecisionMessageActions: (decision: DecisionRecord) => Promise<void>;
  syncBatchDecisionMessageForSessionId: (sessionId: string) => Promise<void>;
};

export class NotificationAuxiliaryService {
  constructor(private readonly deps: NotificationAuxiliaryDependencies) {}

  /** Local tokens belong to a connection; expiring them never answers an upstream request. */
  async reconcileClosedRequests(): Promise<void> {
    const sessions = new Set<string>();
    for (const decision of await this.deps.store.listOpenDecisions()) {
      if (this.deps.isApprovalPending(decision.approvalId)) continue;
      const stale = await this.deps.store.resolveDecision(decision.id, "stale");
      if (!stale) continue;
      await this.deps.clearDecisionMessageActions(stale);
      sessions.add(decision.sessionId);
    }
    for (const sessionId of sessions) await this.deps.syncBatchDecisionMessageForSessionId(sessionId);
  }

  async handleQueueChanged(threadId: string): Promise<void> {
    const session = await this.deps.resolveNotificationSession(threadId);
    if (!session || !this.deps.statusRuntimeState.statusMessageBySession.has(session.id)) return;
    await this.deps.refreshSessionStatus(session);
  }

  async handleRateLimits(rateLimits: AppServerRateLimitsStatus): Promise<void> {
    await this.deps.rateLimitNotifier.handleRateLimitsUpdate(rateLimits, this.deps.getInFlightThreadIds());
  }

  rememberModelRuntimeEvent(event: AppServerModelRuntimeEvent): void {
    this.deps.modelRuntimeEventByThread.set(event.threadId, {
      kind: event.kind,
      fromModel: event.fromModel,
      toModel: event.toModel,
      reason: event.reason,
      verifications: event.verifications,
      updatedAt: Date.now()
    });
  }

  async rememberTokenUsage(usage: AppServerTokenUsageEvent): Promise<void> {
    this.deps.tokenUsageTracker.remember(usage);
    const session = await this.deps.resolveNotificationSession(usage.threadId);
    if (session) await this.deps.refreshSessionStatus(session);
  }

  async handleResolvedRequest(requestId: string): Promise<void> {
    const decision = await this.deps.store.getDecisionByApprovalId(requestId);
    if (decision?.kind === "mcpServer/elicitation/request") {
      const session = await this.deps.store.getSessionById(decision.sessionId);
      if (session) {
        this.deps.recentResolvedMcpBySession.set(session.id, Date.now());
        const messageSpec = createMessage({
          kind: "system",
          session: { id: session.id, directory: this.deps.getSessionDirectory(session) },
          body: [{ type: "text", text: "MCP request resolved." }],
          actions: [helpAction()]
        });
        await this.deps.appendWorkflowMessage(session, () => this.deps.sendLongSpec(decision.telegramChatId, messageSpec),
          { sourceId: decision.telegramChatId });
      }
    }
    if (decision?.state === "pending" || decision?.state === "awaitingInput") {
      const expired = await this.deps.store.resolveDecision(decision.id, "stale");
      await this.deps.clearDecisionMessageActions(expired ?? { ...decision, state: "stale" });
      await this.deps.syncBatchDecisionMessageForSessionId(decision.sessionId);
    }
  }
}
