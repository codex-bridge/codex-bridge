import type { AppServerNotification } from "./client.js";
import { classifyItemKind } from "./item-kind.js";
import { asRecord, firstString } from "./protocol-utils.js";

type TurnActivity = { turnId: string; compacted: boolean; otherWork: boolean };

/** Classifies a turn from structured items, not status labels or silence. */
export class TurnActivityTracker {
  private readonly active = new Map<string, TurnActivity>();

  clear(): void { this.active.clear(); }

  /** Returns true only when a tracked, compaction-only turn finishes successfully. */
  observe(notification: AppServerNotification): boolean {
    const params = asRecord(notification.params);
    const threadId = firstString(params?.threadId);
    if (!threadId) return false;
    const turn = asRecord(params?.turn);
    if (notification.method === "turn/started") {
      const turnId = firstString(turn?.id);
      if (turnId && this.active.get(threadId)?.turnId !== turnId) {
        this.active.set(threadId, { turnId, compacted: false, otherWork: false });
        if (this.active.size > 2048) this.active.delete(this.active.keys().next().value!);
      }
      return false;
    }

    const current = this.active.get(threadId);
    if (!current) return false;
    if (notification.method === "turn/completed") {
      if (turn?.id !== current.turnId) return false;
      this.active.delete(threadId);
      return turn.status === "completed" && current.compacted && !current.otherWork;
    }
    if (notification.method !== "item/started" && notification.method !== "item/completed") return false;
    if (params?.turnId !== current.turnId) return false;
    const kind = classifyItemKind(asRecord(params.item)?.type);
    if (kind === "contextCompaction") {
      if (notification.method === "item/completed") current.compacted = true;
    } else if (kind !== "internal") {
      // Unknown item types count as other work; never infer a maintenance-only turn.
      current.otherWork = true;
    }
    return false;
  }
}
