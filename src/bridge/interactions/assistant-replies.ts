import { randomBytes } from "node:crypto";
import type { SessionRecord, TranscriptMessage } from "../../shared/types.js";
import { assistantPresentation } from "../../shared/assistant-questions.js";
import { createAsyncQuestionReply } from "../../codex/user-message.js";
import { messageAction } from "../messages/actions.js";
import type { ActionSpec } from "../messages/types.js";

type Reply = { sessionId: string; threadId: string; sourceId: string; leaseVersion: number | undefined;
  group: Set<string> } & ({ kind: "answer" } & ReturnType<typeof createAsyncQuestionReply> |
    { kind: "dismiss"; text?: never; inputParts?: never });

export function parseAssistantReplyCallback(value: string): string | null {
  return /^reply:([A-Za-z0-9_-]{16})$/.exec(value)?.[1] ?? null;
}

export class AssistantReplyError extends Error {
  readonly reason = "stale_option";
  constructor() { super("This option is no longer available for the current session. Reply with text instead."); }
}

/** Short platform callbacks refer to one-use choices; no RPC or answer is persisted. */
export class AssistantReplyService {
  private readonly replies = new Map<string, Reply>();
  private readonly messages = new Map<string, Set<string>>();

  constructor(private readonly readLeaseVersion: (sessionId: string) => number | undefined) {}

  clear(): void { this.replies.clear(); this.messages.clear(); }

  createActions(session: SessionRecord, message: TranscriptMessage): ActionSpec[] {
    if (message.role !== "assistant" || !message.sourceItemId) return [];
    const key = JSON.stringify([session.id, message.sourceItemId]);
    this.removeMessage(key);
    const questions = assistantPresentation(message).questions;
    if (!questions) return [];
    const tokens = new Set<string>();
    const actions = questions.flatMap((question, questionIndex) => {
      const group = new Set<string>();
      const questionId = randomBytes(12).toString("base64url");
      const create = (label: string, text?: string, sameRowAsPrevious = false): ActionSpec => {
        const reply = text === undefined ? { kind: "dismiss" as const }
          : { kind: "answer" as const, ...createAsyncQuestionReply(message.sourceItemId!, questionIndex, question.title, text) };
        const token = randomBytes(12).toString("base64url");
        tokens.add(token); group.add(token);
        this.replies.set(token, { sessionId: session.id, threadId: session.codexThreadId,
          sourceId: session.telegramChatId, leaseVersion: this.readLeaseVersion(session.id), ...reply, group });
        const reference = { threadId: session.codexThreadId, token, questionId };
        return { ...messageAction(`reply-${token}`, label, `reply:${token}`, question.title),
          execution: reply.kind === "dismiss" ? { type: "dismiss-question", reply: reference }
            : { type: "send-text", text: reply.text, reply: reference },
          ...(sameRowAsPrevious ? { sameRowAsPrevious: true } : {}) };
      };
      return [
        ...(question.options ?? []).map((text, index) => create(text, text, index > 0)),
        create("Cancel this choice")
      ];
    });
    this.messages.set(key, tokens);
    while (this.messages.size > 256) this.removeMessage(this.messages.keys().next().value!);
    return actions;
  }

  resolve(token: string, sessionId: string, sourceId: string): Reply {
    const reply = this.replies.get(token);
    if (!reply || reply.sessionId !== sessionId || reply.sourceId !== sourceId ||
        reply.leaseVersion !== this.readLeaseVersion(sessionId)) {
      throw new AssistantReplyError();
    }
    return reply;
  }

  consume(token: string, sessionId: string, sourceId: string): void {
    const reply = this.resolve(token, sessionId, sourceId);
    for (const entry of reply.group) this.replies.delete(entry);
  }

  /** Preserve choices only across a synchronous owner-turn update, never a claim or handoff. */
  preserveForTurnTransition(sessionId: string, change: () => boolean): boolean {
    const before = this.readLeaseVersion(sessionId);
    if (!change()) return false;
    const after = this.readLeaseVersion(sessionId);
    for (const reply of this.replies.values()) {
      if (reply.sessionId === sessionId && reply.leaseVersion === before) reply.leaseVersion = after;
    }
    return true;
  }

  private removeMessage(key: string): void {
    for (const token of this.messages.get(key) ?? []) this.replies.delete(token);
    this.messages.delete(key);
  }
}
