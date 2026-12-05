import type { History, MessageEvent, MessageSpec } from "./protocol";
import { protectPresentedAssistantText } from "../../../src/shared/assistant-display";
import { assistantPresentation } from "../../../src/shared/assistant-questions";
import { createUserMessageBody } from "../../../src/shared/user-file-notice";
export type TimelineItem = { id: string; message: MessageSpec; origin: "history" | "live" | "local" | "cache";
  deliveryStatus?: "sending" | "accepted" | "unknown" | "refused"; openDecision?: boolean; userHistoryText?: string };
export function hasOpenDecision(item: TimelineItem): boolean {
  return item.openDecision !== false && !!item.message.decision && ["pending", "awaitingInput"].includes(item.message.decision.state);
}
export const TIMELINE_LIMIT = 200;
export function trimTimeline(items: TimelineItem[]): TimelineItem[] { return items.slice(-TIMELINE_LIMIT); }
export function dialogueText(message: MessageSpec): string {
  return message.body.filter((part) => part.type === "text" || part.type === "markdown").map((part) => part.text).join("\n");
}
export function isDialogue(message: MessageSpec): boolean { return message.kind === "user" || message.kind === "codex"; }
function historyBody(message: History["messages"][number]): MessageSpec["body"] {
  return message.role === "user" ? createUserMessageBody(message.text) : [{ type: "markdown", text: message.text }];
}
function protectMessage(message: MessageSpec, previous?: MessageSpec): MessageSpec {
  const presented = protectPresentedAssistantText("", message.assistantDisplay, previous?.assistantDisplay);
  if (!presented.assistantDisplay && !message.questions && !message.assistantDelivery) return message;
  const metadata = assistantPresentation({ ...presented, delivery: message.assistantDelivery, questions: message.questions });
  return { ...message, assistantDisplay: presented.assistantDisplay,
    questions: metadata.questions, assistantDelivery: metadata.delivery,
    ...(presented.assistantDisplay && presented.assistantDisplay.mode !== "show"
      ? { body: [{ type: "text", text: presented.text }], actions: [] } : {}) };
}
export function historyBoundaryIndex(items: TimelineItem[]): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (items[index]?.origin === "history" || items[index]?.origin === "cache") return index;
  }
  return -1;
}
function hasVisibleMessageContent(message: MessageSpec): boolean {
  if (message.decision) return true;
  if (message.actions.length) return true;
  return message.body.some((part) => part.type === "field"
    ? Boolean(part.label.trim() || part.value.trim())
    : Boolean(part.text.trim()));
}
export function restoreHistory(items: TimelineItem[], history: History): TimelineItem[] {
  // Prefer native IDs; legacy history anchors on contiguous role/text pairs.
  // Keep interleaved stats/cards in place.
  const known = new Map(items.flatMap((item) => item.message.sourceItemId
    ? [[item.message.sourceItemId, item.message] as const] : []));
  const messages = history.messages.slice(-5).map((message) => {
    if (message.role !== "assistant") return message;
    const displayed = protectPresentedAssistantText(message.text, message.assistantDisplay,
      message.sourceItemId ? known.get(message.sourceItemId)?.assistantDisplay : undefined);
    const base = { ...message, questions: undefined, delivery: undefined };
    return { ...base, ...displayed, ...assistantPresentation({ ...message, ...displayed }) };
  });
  const byId = new Map(messages.flatMap((message) => message.sourceItemId ? [[message.sourceItemId, message] as const] : []));
  items = items.flatMap((item) => {
    const authoritative = item.message.sourceItemId ? byId.get(item.message.sourceItemId) : undefined;
    if (authoritative) return [{ ...item, ...(authoritative.role === "user" ? { userHistoryText: authoritative.text } : {}), message: protectMessage({ ...item.message,
      body: historyBody(authoritative), actions: [],
      questions: authoritative.questions, assistantDelivery: authoritative.delivery,
      assistantDisplay: authoritative.assistantDisplay }) }];
    return [{ ...item, message: protectMessage(item.message) }];
  });
  const dialogues = items.filter((item) => isDialogue(item.message) && !["sending", "unknown", "refused"].includes(item.deliveryStatus ?? ""));
  let match: { known: number; history: number; size: number } | undefined;
  outer: for (let size = Math.min(dialogues.length, messages.length); size > 0; size--) {
    for (let known = dialogues.length - size; known >= 0; known--) {
      for (let start = 0; start <= messages.length - size; start++) {
        if (dialogues.slice(known, known + size).every((item, index) =>
            (messages[start + index]?.sourceItemId && item.message.sourceItemId
              ? messages[start + index]?.sourceItemId === item.message.sourceItemId
              : messages[start + index]?.text === (item.userHistoryText ?? dialogueText(item.message))) &&
            messages[start + index]?.role === (item.message.kind === "user" ? "user" : "assistant"))) {
          match = { known, history: start, size }; break outer;
        }
      }
    }
  }
  const ids = new Set(items.map((item) => item.id));
  const restored: TimelineItem[] = messages.map((message, index) => {
    let id = `history-${index}`;
    while (ids.has(id)) id += "-new";
    ids.add(id);
    return { id, origin: "history", ...(message.role === "user" ? { userHistoryText: message.text } : {}), message: { kind: message.role === "user" ? "user" : "codex",
      title: message.role === "user" ? "You" : "Codex", body: historyBody(message), actions: [],
      ...(message.assistantDisplay ? { assistantDisplay: message.assistantDisplay } : {}),
      ...(message.questions ? { questions: message.questions } : {}),
      ...(message.delivery ? { assistantDelivery: message.delivery } : {}),
      ...(message.sourceItemId ? { sourceItemId: message.sourceItemId } : {}) }
    };
  });
  if (!match) return trimTimeline([...restored, ...items.filter((item) => item.origin !== "history" &&
    !(item.origin === "cache" && isDialogue(item.message)))]);
  const matched = new Set(dialogues.slice(match.known, match.known + match.size));
  const first = items.indexOf(dialogues[match.known]!);
  const nextDialogue = dialogues[match.known + match.size];
  const after = nextDialogue ? items.indexOf(nextDialogue) : items.length;
  const keep = (subset: TimelineItem[]) => subset.filter((item) => item.origin !== "history" || matched.has(item));
  return trimTimeline([...keep(items.slice(0, first)), ...restored.slice(0, match.history),
    ...keep(items.slice(first, after)), ...restored.slice(match.history + match.size), ...keep(items.slice(after))]);
}
export function applyMessage(items: TimelineItem[], event: MessageEvent): TimelineItem[] {
  const index = items.findIndex((item) => item.id === event.messageId ||
    (event.message?.sourceItemId && item.message.sourceItemId === event.message.sourceItemId) ||
    (event.message?.decision && item.message.decision?.id === event.message.decision.id));
  if (event.operation === "delete") return items.filter((_, position) => position !== index);
  if (event.operation === "clear-actions") return items.map((item, position) => position !== index ? item :
    { ...item, message: { ...item.message, actions: [], ...(item.message.decision ? { decision: {
      ...item.message.decision, availableActions: [], inputAllowed: false
    } } : {}) } });
  if (!event.message) return items;
  const message = protectMessage(event.message, index >= 0 ? items[index]?.message : undefined);
  // Visibility follows browser-supported content types, not message titles.
  if (!hasVisibleMessageContent(message))
    return index < 0 ? items : items.filter((_, position) => position !== index);
  const next: TimelineItem = { id: event.messageId, message, origin: "live" };
  // An edit may arrive after reload without its send; showing it is better than
  // silently discarding it. Existing cards retain their exact position.
  return trimTimeline(index < 0 ? [...items, next] : items.map((item, position) => position === index ? next : item));
}
export function mergeDecisions(items: TimelineItem[], decisions: MessageSpec[]): TimelineItem[] {
  const current = new Map(decisions.flatMap((message) => message.decision ? [[message.decision.id, message] as const] : []));
  const next = items.map((item) => {
    const id = item.message.decision?.id;
    if (!id) return item;
    const message = current.get(id);
    if (message) { current.delete(id); return { ...item, message, openDecision: true }; }
    // Open endpoint omits processed cards; do not guess approved/expired.
    return { ...item, openDecision: false, message: { ...item.message, decision: { ...item.message.decision!, availableActions: [], inputAllowed: false } } };
  });
  return trimTimeline([...next, ...[...current].map(([id, message]) => ({ id: `decision-${id}`, message, origin: "live" as const }))]);
}
