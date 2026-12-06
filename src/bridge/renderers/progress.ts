import { relative } from "node:path";

import type { AppServerProgressFileChange } from "../../codex/client.js";
import { createActivityMessage, createMessage } from "../messages/factory.js";
import { renderLegacyMessage } from "../messages/legacy-adapter.js";
import type { MessageBodyPart, MessageSpec } from "../messages/types.js";
import { formatSessionMarker } from "../../shared/session-tag.js";
import { formatActivityStatus } from "../../shared/activity-status.js";
import type {
  ProgressFailureReason,
  ProgressPhaseKind,
  ProgressPhaseMessageRecord,
  ProgressPhaseOperationGroup,
  ProgressPhaseState
} from "../../shared/types.js";
import { phaseActivityGroup, phaseTitle } from "../progress/lifecycle.js";
import { markdownToText } from "../../shared/markdown-text.js";

export type ProgressRenderEvent = {
  activity?: import("../../shared/types.js").ProgressActivity;
  label: string;
  toolName: string | null;
  target: string | null;
  input: string | null;
  inputPreview?: string;
  changes: AppServerProgressFileChange[] | null;
  failed: boolean;
  text: string;
  failureReason?: ProgressFailureReason | null;
};

export function formatProgressMessageLines(input: {
  directory: string;
  event: ProgressRenderEvent;
}): string[] {
  return renderLegacyMessage(createProgressHistoryMessageSpec(input)).split("\n");
}

type ProgressMessageInput = {
  directory: string;
  event: ProgressRenderEvent;
  phaseKind?: ProgressPhaseKind;
  // Opt in for active cards; history replay omits detailed inputs and diffs.
  includeLivePreview?: boolean;
};

export function createProgressMessageSpec(input: ProgressMessageInput): MessageSpec {
  return { ...buildProgressMessageSpec(input, createActivityMessage),
    activityGroup: phaseActivityGroup(input.phaseKind ?? input.event.activity?.kind ?? "system") };
}

export function createProgressHistoryMessageSpec(input: ProgressMessageInput): MessageSpec {
  return buildProgressMessageSpec(input, createMessage);
}

function buildProgressMessageSpec(input: ProgressMessageInput, create: typeof createMessage): MessageSpec {
  const session = { id: null, directory: input.directory };
  if (input.event.activity) return create({ kind: input.event.failed ? "failed" : "progress",
    titleLabel: phaseTitle(input.event.activity.kind), session,
    body: activityLines(input.event.activity).map(text => ({ type: "text" as const, text })) });
  if (input.event.label === "System") {
    return create({
      kind: "system",
      titleLabel: "System",
      session,
      body: input.event.failed
        ? [{ type: "text", text: `Failed · ${formatFailureReason(input.event.failureReason)}` }]
        : []
    });
  }
  if (input.event.changes?.length) {
    return create({
      kind: "edited",
      session,
      body: fileChangeBody({
        changes: input.event.changes,
        directory: input.directory,
        includeLivePreview: input.includeLivePreview
      })
    });
  }

  const subject = formatProgressSubject(input.event);
  const failedCall = input.event.failed &&
    (input.event.label === "Called" || input.event.label.startsWith("Called "));
  const body: MessageBodyPart[] = [{
    type: "text",
    text: failedCall ? formatCalledOperation({ name: subject, count: 1, failed: true }) : subject
  }];
  if (input.includeLivePreview && input.event.inputPreview) {
    body.push({ type: "code", text: input.event.inputPreview });
  } else if (input.event.input && input.event.input !== subject) {
    body.push({ type: "text", text: input.event.input });
  }
  if (input.event.failed) {
    const lines = input.event.label === "Run"
      ? runFailureLines(input.event.failureReason)
      : failedCall ? [`Error: ${formatFailureReason(input.event.failureReason)}`]
      : [`Step failed · ${formatFailureReason(input.event.failureReason)}`];
    body.push(...lines.map((text) => ({ type: "text" as const, text })));
  }
  return create({
    kind: input.event.failed ? "failed" : "progress",
    titleLabel: input.event.label,
    session,
    body
  });
}

export function createProgressPhaseSummarySpec(input: {
  directory: string;
  record: ProgressPhaseMessageRecord;
}): MessageSpec {
  return createActivityMessage({
    kind: input.record.phaseKind !== "thinking" && (input.record.state === "failed" || input.record.state === "step_failed") ? "failed" : "progress",
    titleLabel: phaseTitle(input.record.phaseKind),
    activityGroup: phaseActivityGroup(input.record.phaseKind),
    session: { id: input.record.sessionId, directory: input.directory },
    body: summaryLines(input.record).map((text) => ({ type: "text" as const, text }))
  });
}

function summaryLines(record: ProgressPhaseMessageRecord): string[] {
  const aggregate = record.aggregate;
  if (aggregate.activities?.length) return [
    ...aggregate.activities.flatMap(activityLines),
    ...(record.state === "interrupted" && record.phaseKind !== "thinking" ? ["Interrupted"] : [])
  ];
  const outcome = phaseOutcomeLine(record.state, record.failureReason);
  if (record.phaseKind === "called") {
    const lines = [aggregate.operations.length > 0
      ? aggregate.operations.map(formatCalledOperation).join(" → ")
      : eventCountLine(aggregate.eventCount)];
    if (record.state === "step_failed" || record.state === "failed") {
      lines.push(`Error: ${formatFailureReason(record.failureReason)}`);
    } else if (outcome) {
      lines.unshift(outcome);
    }
    return lines;
  }
  const lines = outcome ? [outcome] : [];
  if (record.phaseKind === "run") {
    const { updates, failed } = aggregate.run;
    // A persisted card already has one successfully sent preview; updates counts later edits.
    if (aggregate.summaryOnly && aggregate.itemCountReliable === false) {
      return ["Execution count unavailable", ...(failed > 0 ? [`Failed ×${failed}`] : [])];
    }
    const displayedUpdates = aggregate.summaryOnly ? (aggregate.items?.length ?? 0) : updates + 1;
    // Display policy: only explicit failures count as failed; all other displayed runs count as succeeded.
    const succeeded = Math.max(0, displayedUpdates - failed);
    const statistics = [
      `Run ×${displayedUpdates}`,
      `Succeeded ×${succeeded}`,
      ...(failed > 0 ? [`Failed ×${failed}`] : [])
    ].join(" · ");
    if (aggregate.summaryOnly) return [statistics];
    const runLines = record.state === "step_failed" || record.state === "failed"
      ? [statistics, ...runFailureLines(record.failureReason)]
      : [...(record.state === "completed" ? [] : lines), statistics];
    if (record.state === "step_failed") runLines.push("Task continued");
    return runLines;
  }
  if (record.phaseKind === "edited") {
    if (aggregate.fileEdits) {
      for (const edit of aggregate.fileEdits) {
        for (const file of edit.files) {
          const detail = edit.status === "completed"
            ? file.lineStatsAvailable ? ` (+${file.added} -${file.removed})` : ""
            : edit.status === "failed" ? " · Failed" : " · Unconfirmed";
          lines.push(`${formatProgressPath(file.path, record.directory)}${detail}`);
        }
      }
      return lines.length ? lines : ["File edit details unavailable."];
    }
    const files = Object.entries(aggregate.files);
    const totals = files.reduce((result, [, change]) => ({
      added: result.added + change.added,
      removed: result.removed + change.removed
    }), { added: 0, removed: 0 });
    const allLineStatsAvailable = files.every(([, change]) =>
      change.lineStatsAvailable ?? (change.added !== 0 || change.removed !== 0)
    );
    if (files.length > 0) {
      const counts = allLineStatsAvailable ? ` (+${totals.added} -${totals.removed})` : "";
      lines.push(`${files.length} file${files.length === 1 ? "" : "s"}${counts}.`);
      lines.push(...files.slice(0, 3).map(([path]) => path));
      if (files.length > 3) lines.push(`+${files.length - 3} more files`);
    }
    return lines.length ? lines : [eventCountLine(aggregate.eventCount)];
  }
  if (record.phaseKind === "explored") {
    const categories = Object.entries(aggregate.explored);
    if (categories.length > 0) {
      lines.push(categories.map(([name, count]) => `${name} ×${count}`).join(" · "));
    }
    return lines.length ? lines : [eventCountLine(aggregate.eventCount)];
  }
  return lines.length ? lines : [eventCountLine(aggregate.eventCount)];
}

function activityLines(activity: import("../../shared/types.js").ProgressActivity): string[] {
  if (activity.kind === "thinking") return [markdownToText(activity.lines.join("\n"))];
  const status = formatActivityStatus(activity.status);
  const heading = activity.name === phaseTitle(activity.kind) ? status : `${activity.name} · ${status}`;
  return [heading, ...activity.lines];
}

function formatCalledOperation({ name, count, failed }: ProgressPhaseOperationGroup): string {
  return `${name} ×${count}${failed ? " (failed)" : ""}`;
}

function eventCountLine(count: number): string {
  return `${count} event${count === 1 ? "" : "s"}`;
}

function phaseOutcomeLine(state: ProgressPhaseState, reason: ProgressFailureReason | null): string | null {
  switch (state) {
    case "phase_complete": return null;
    case "step_failed": return `Step failed · ${formatFailureReason(reason)}`;
    case "failed": return `Failed · ${formatFailureReason(reason)}`;
    case "interrupted": return "Interrupted";
    case "completed": return "Completed";
    case "active": return "Active";
  }
}

function formatFailureReason(reason: ProgressFailureReason | null | undefined): string {
  return (reason ?? "other_failure").replaceAll("_", " ");
}

function runFailureLines(reason: ProgressFailureReason | null | undefined): string[] {
  return [
    ...(reason && reason !== "other_failure" ? [`Reason: ${formatFailureReason(reason)}`] : [])
  ];
}

function fileChangeBody(input: {
  changes: AppServerProgressFileChange[];
  directory: string;
  includeLivePreview?: boolean;
}): MessageBodyPart[] {
  const totals = input.changes.reduce(
    (acc, change) => ({
      added: acc.added + change.added,
      removed: acc.removed + change.removed
    }),
    { added: 0, removed: 0 }
  );
  const formatCounts = (change: Pick<AppServerProgressFileChange, "added" | "removed" | "lineStatsAvailable">) =>
    change.lineStatsAvailable ? ` (+${change.added} -${change.removed})` : "";

  const allLineStatsAvailable = input.changes.every((change) => change.lineStatsAvailable);
  const body: MessageBodyPart[] = [];
  if (input.changes.length > 1) {
    body.push({
      type: "text",
      text: `${input.changes.length} files${allLineStatsAvailable ? ` (+${totals.added} -${totals.removed})` : ""}`
    });
  }
  for (const change of input.changes.slice(0, 3)) {
    body.push({ type: "text", text: `${formatProgressPath(change.path, input.directory)}${formatCounts(change)}` });
    if (input.includeLivePreview && change.diffPreview) body.push({ type: "code", text: change.diffPreview });
  }
  const omitted = input.changes.length - 3;
  if (omitted > 0) {
    body.push({ type: "text", text: `... ${omitted} more file${omitted === 1 ? "" : "s"}` });
  }
  return body;
}

function formatProgressSubject(event: {
  label: string;
  toolName: string | null;
  target: string | null;
  input: string | null;
}): string {
  if (event.label === "Explored") {
    return event.target ?? event.input ?? formatProgressToolName(event.toolName) ?? "search";
  }
  return (
    formatProgressToolName(event.toolName) ??
    event.target ??
    event.input ??
    "progress"
  );
}

function formatProgressToolName(toolName: string | null): string | null {
  if (!toolName) {
    return null;
  }
  const mcpMatch = toolName.match(/^mcp__([^_]+)__([A-Za-z0-9_:-]+)$/);
  if (mcpMatch) {
    return `${mcpMatch[1]}.${mcpMatch[2]}`;
  }
  return toolName;
}

function formatProgressPath(filePath: string, directory: string): string {
  const relativePath = filePath.startsWith("/")
    ? relative(directory, filePath)
    : filePath;
  if (relativePath && !relativePath.startsWith("..")) {
    return relativePath;
  }
  return formatSessionMarker(filePath);
}

export function formatStatusDetailPreview(raw: string): string {
  const lines = raw
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const sourceLines = lines.length > 0 ? lines : [raw.replace(/\s+/g, " ").trim()];
  const preview = sourceLines.slice(0, 7).map((line) =>
    line.length > 120 ? `${line.slice(0, 117)}...` : line
  );
  const omitted = Math.max(0, sourceLines.length - preview.length);
  if (omitted > 0) {
    preview.push(`... ${omitted} more line${omitted === 1 ? "" : "s"}`);
  }
  return preview.join("\n");
}
