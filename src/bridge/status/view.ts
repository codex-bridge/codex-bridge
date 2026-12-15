import { CodexAppServerClient, type AppServerThreadGoal } from "../../codex/client.js";
import type { CodexConfigSnapshot } from "../../codex/config-snapshot.js";
import { APP_SERVER_PROTOCOL_PROBE, listAppServerMethodCapabilities } from "../../codex/protocol-registry.js";
import type { SessionRecord } from "../../shared/types.js";
import { BridgeStore } from "../../store/index.js";
import { messageBodyPartText } from "../messages/content.js";
import { createMessage } from "../messages/factory.js";
import { actionRow, helpAction, sessionAction, statusViewAction } from "../messages/actions.js";
import type { MessageBodyPart, MessageSpec } from "../messages/types.js";
import {
  formatAccountUsageStatus,
  formatCompactNumber,
  formatContextWindow,
  formatElapsed,
  formatLoadedThreadsStatus,
  formatMcpServerStatus,
  formatMcpStartupFailureDetails,
  formatMcpStartupStatusCache,
  formatMcpToolCatalogStatus,
  formatModelCatalog,
  formatModelToolCallStatus,
  formatRuntimeClient,
  formatSkillsCatalog,
  formatStatusLimits,
  formatWorkspaceMessagesStatus,
  statusField as field,
} from "./formatters.js";
import { formatCompactDateTime } from "../sessions/menu-formatters.js";
import type { TokenUsageTracker } from "./token-usage.js";
import type { ModelRuntimeEvent } from "../runtime-state.js";
import { formatConfigRequirements, formatProviderCapabilities, formatServerDiagnostics } from "./capability-formatters.js";
import type { McpStartupTracker } from "./mcp-startup.js";

type GoalResult = { goal: AppServerThreadGoal | null; error: string | null };

export type StatusViewDependencies = {
  store: BridgeStore;
  codexClient: CodexAppServerClient;
  tokenUsageTracker: Pick<TokenUsageTracker, "get">;
  inFlightTurnIdByThread: Map<string, string>;
  mcpStartupStatus: Pick<McpStartupTracker, "forThread">;
  serviceNotices?: () => MessageSpec[];
  modelRuntimeEventByThread: Map<string, ModelRuntimeEvent>;
  isRuntimeConnected: () => boolean;
  getSessionDirectory: (session: SessionRecord) => string;
  readEffectiveConfigSnapshot: (directory: string) => Promise<{ snapshot: CodexConfigSnapshot | null; error: string | null }>;
  readSessionGoal: (session: SessionRecord) => Promise<GoalResult>;
};

export class StatusViewService {
  constructor(private readonly deps: StatusViewDependencies) {}

  async render(telegramChatId: string, full = false): Promise<MessageSpec> {
    const session = await this.deps.store.getActiveSession(telegramChatId);
    if (!session) {
      const text = this.deps.isRuntimeConnected()
        ? "No active session."
        : "Codex runtime is disconnected.\nNo active session.";
      return createMessage({
        kind: "system",
        scope: "global",
        titleLabel: "Codex status",
        body: [{ type: "text", text }],
        actions: actionRow(sessionAction(), helpAction())
      });
    }

    return this.renderSession(session, full);
  }

  async renderSession(session: SessionRecord, full = false): Promise<MessageSpec> {
    if (!this.deps.isRuntimeConnected()) {
      return this.renderDisconnected(session, full);
    }

    const directory = this.deps.getSessionDirectory(session);
    const client = this.deps.codexClient;
    const [threadStatus, accountStatus, rateLimitsStatus, pendingDecisions, goalResult, configState] = await Promise.all([
      client.readThreadStatus(session.codexThreadId, directory),
      client.readAccountStatus(),
      client.readRateLimitsStatus(),
      this.deps.store.listPendingDecisions(session.id),
      this.deps.readSessionGoal(session),
      this.deps.readEffectiveConfigSnapshot(directory)
    ]);
    const [capabilities, modelCatalog, mcpServerStatus, loadedThreadsStatus, skillsCatalog, accountUsageStatus, workspaceMessagesStatus] = full
      ? await Promise.all([
          client.readRuntimeCapabilities(),
          client.readModelCatalog(),
          client.readMcpServerStatus(),
          client.readLoadedThreadsStatus(session.codexThreadId),
          client.readSkillsCatalog(),
          client.readAccountUsageStatus(),
          client.readWorkspaceMessagesStatus()
        ])
      : [];

    const runtimeInfo = client.getRuntimeInfo();
    const configSnapshot = configState.snapshot;
    const inFlightTurnId = this.deps.inFlightTurnIdByThread.get(session.codexThreadId);
    const tokenUsage = threadStatus.contextLeftPercent != null ||
      threadStatus.contextUsedTokens != null || threadStatus.contextMaxTokens != null
      ? {
          leftPercent: threadStatus.contextLeftPercent,
          usedTokens: threadStatus.contextUsedTokens,
          maxTokens: threadStatus.contextMaxTokens
        }
      : this.deps.tokenUsageTracker.get(session.codexThreadId);
    const startupStatuses = this.deps.mcpStartupStatus.forThread(session.codexThreadId);
    const mcpStartupStatus = formatMcpStartupStatusCache(mcpServerStatus ?? null, startupStatuses);
    const body: MessageBodyPart[] = [field("State", inFlightTurnId ? "busy" : "idle")];
    if (pendingDecisions.length) body.push(field("Pending approvals", String(pendingDecisions.length)));
    if (tokenUsage) body.push(field("Context", formatContextWindow(tokenUsage)));
    if (mcpStartupStatus) body.push(field("MCP startup", mcpStartupStatus));
    if (runtimeInfo?.version) body.push(field("Version", runtimeInfo.version));
    if (accountStatus?.plan) body.push(field("Plan", accountStatus.plan));

    const limits = formatStatusLimits(rateLimitsStatus, threadStatus.model ?? configSnapshot?.model ?? "", full);
    if (limits.length) body.push(section("Limits"), ...limits);

    body.push(
      section("Current session"),
      field("Model", threadStatus.model ?? "unknown"),
      field("Provider", threadStatus.modelProvider ?? "unknown"),
      field("Reasoning", threadStatus.reasoningEffort ?? "unknown"),
      field("Tier", threadStatus.serviceTier ?? (threadStatus.serviceTierKnown ? "none (reported)" : "unknown"))
    );
    if (full || threadStatus.approvalPolicy) body.push(field("Approval", threadStatus.approvalPolicy ?? "unknown"));
    if (full || threadStatus.sandboxMode) body.push(field("Sandbox", threadStatus.sandboxMode ?? "unknown"));
    const modelRuntimeEvent = this.deps.modelRuntimeEventByThread.get(session.codexThreadId);
    if (modelRuntimeEvent) body.push(field("Model event", formatModelRuntimeEvent(modelRuntimeEvent)));
    if (full) {
      const threadName = threadStatus.threadName ?? session.displayName;
      if (threadName) body.push(field("Thread", threadName));
      body.push(field("Session ID", threadStatus.threadId));
      if (inFlightTurnId) body.push(field("Active turn", inFlightTurnId));
    }

    body.push(section("Effective config"));
    if (configSnapshot) {
      body.push(field("Model", configValue(configSnapshot, "model", configSnapshot.model)));
      body.push(field("Provider", configValue(configSnapshot, "model_provider", configSnapshot.modelProvider ?? "built-in default")));
      body.push(field("Reasoning", configValue(configSnapshot, "model_reasoning_effort", configSnapshot.reasoningEffort ?? "built-in default")));
      body.push(field("Tier", configValue(configSnapshot, "service_tier", configSnapshot.serviceTier ?? "built-in default")));
      if (full) {
        body.push(field("Summary", configValue(configSnapshot, "model_reasoning_summary", configSnapshot.reasoningSummary ?? "built-in default")));
        body.push(field("Approval", unknownConfigValue(configSnapshot.approvalPolicy)));
        body.push(field("Reviewer", configSnapshot.approvalsReviewer ?? "built-in default"));
        body.push(field("Sandbox", configSnapshot.sandboxPolicy?.type ?? "built-in default"));
        body.push(field("Personality", configSnapshot.personality ?? "built-in default"));
      }
    } else {
      body.push(field("Read", `failed (${configState.error ?? "unknown error"})`));
    }
    if (capabilities) {
      body.push(...formatProviderCapabilities(capabilities.provider), ...formatConfigRequirements(capabilities.requirements));
    }

    if (full || goalResult.goal || goalResult.error) {
      body.push(section("Goal"), ...this.formatGoalStatusLines(goalResult, full));
    }
    if (full) {
      body.push(section("Tools"));
      if (mcpServerStatus) body.push(field("MCP servers", formatMcpServerStatus(mcpServerStatus)));
      const failureDetails = formatMcpStartupFailureDetails(startupStatuses);
      if (failureDetails) body.push(field("MCP reconnect", failureDetails));
      if (mcpServerStatus) body.push(field("MCP tools", formatMcpToolCatalogStatus(mcpServerStatus)));
      body.push(field("Model tool calls", formatModelToolCallStatus(runtimeInfo?.version ?? null)));
      if (skillsCatalog) body.push(field("Skills", formatSkillsCatalog(skillsCatalog)));
      if (modelCatalog) body.push(field("Models", formatModelCatalog(modelCatalog)));

      if (accountStatus?.email || accountUsageStatus || workspaceMessagesStatus) {
        body.push(section("Account"));
        if (accountStatus?.email) body.push(field("Email", accountStatus.email));
        if (accountUsageStatus) body.push(field("Usage", formatAccountUsageStatus(accountUsageStatus)));
        if (workspaceMessagesStatus) body.push(field("Workspace messages", formatWorkspaceMessagesStatus(workspaceMessagesStatus)));
      }
      const notices = this.deps.serviceNotices?.() ?? [];
      if (notices.length) body.push(section("Service notices"));
      for (const notice of notices) {
        body.push(field(notice.title, notice.body.map(messageBodyPartText).join("\n")));
      }

      body.push(section("Runtime"));
      if (capabilities) body.push(...formatServerDiagnostics(capabilities.diagnostics));
      if (loadedThreadsStatus && !loadedThreadsStatus.activeLoaded) body.push(field("Loaded threads", formatLoadedThreadsStatus(loadedThreadsStatus)));
      const methods = listAppServerMethodCapabilities({ kind: "request" });
      body.push(field("Protocol", `baseline ${APP_SERVER_PROTOCOL_PROBE.codexCliVersion} · ${methods.length} requests · ${methods.filter((entry) => entry.evidence.productionReferences.length).length} referenced · ${methods.filter((entry) => entry.evidence.liveVerification).length} live verified`));
      body.push(...runtimeDetails(runtimeInfo));
    }
    return this.createResult(session, body, full, threadStatus.cwd || directory);
  }

  private renderDisconnected(session: SessionRecord, full: boolean): MessageSpec {
    const body: MessageBodyPart[] = [field("State", "disconnected")];
    const runtimeInfo = this.deps.codexClient.getRuntimeInfo();
    if (runtimeInfo?.version) body.push(field("Version", runtimeInfo.version));
    if (session.displayName) body.push(field("Thread", session.displayName));
    if (full) body.push(field("Session ID", session.codexThreadId), ...runtimeDetails(runtimeInfo));
    return this.createResult(session, body, full, this.deps.getSessionDirectory(session));
  }

  private formatGoalStatusLines(result: GoalResult, full: boolean): MessageBodyPart[] {
    if (result.error) return [field("Status", `unavailable: ${result.error}`)];
    if (!result.goal) return [field("Status", "none")];
    const goal = result.goal;
    const body = [
      field("Status", goal.status === "usageLimited" ? "usage limited" : goal.status === "budgetLimited" ? "budget limited" : goal.status),
      field("Objective", goal.objective)
    ];
    if (!full) return body;
    body.push(field("Used", `${formatCompactNumber(goal.tokensUsed)} tokens · ${formatElapsed(goal.timeUsedSeconds * 1_000)}`));
    if (goal.tokenBudget !== null) body.push(field("Budget", `${formatCompactNumber(goal.tokenBudget)} tokens`));
    body.push(field("Updated", formatCompactDateTime(goal.updatedAt * (goal.updatedAt < 10_000_000_000 ? 1_000 : 1))));
    return body;
  }

  private createResult(session: SessionRecord, body: MessageBodyPart[], full: boolean, directory: string): MessageSpec {
    return createMessage({
      kind: "system",
      titleLabel: "Codex status",
      session: { id: session.codexThreadId, directory },
      body,
      actions: actionRow(statusViewAction(full), helpAction())
    });
  }
}

function formatModelRuntimeEvent(event: ModelRuntimeEvent): string {
  if (event.kind === "rerouted") {
    const route = [event.fromModel, event.toModel].filter(Boolean).join(" -> ");
    return event.reason ? `${route || "rerouted"} (${event.reason})` : route || "rerouted";
  }
  return event.verifications.length > 0 ? event.verifications.join(", ") : "completed";
}

function runtimeDetails(info: ReturnType<CodexAppServerClient["getRuntimeInfo"]>): MessageBodyPart[] {
  const parts: MessageBodyPart[] = [];
  if (info?.userAgent && info.userAgent !== info.version) parts.push(field("Client", formatRuntimeClient(info.userAgent)));
  if (info?.codexHome) parts.push(field("Codex home", info.codexHome));
  const platform = [info?.platformFamily, info?.platformOs].filter(Boolean).join(" / ");
  if (platform) parts.push(field("Platform", platform));
  return parts;
}

const section = (text: string): MessageBodyPart => ({ type: "heading", text });
const configValue = (snapshot: CodexConfigSnapshot, key: string, value: string): string => {
  const origin = snapshot.origins?.[key]?.type;
  return origin ? `${value} (${origin})` : value;
};
const unknownConfigValue = (value: unknown): string => {
  if (value === null || value === undefined) return "built-in default";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "configured";
  }
};
