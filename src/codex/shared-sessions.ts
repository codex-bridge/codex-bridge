import { createHash, randomUUID } from "node:crypto";
import { asRecord, firstString } from "./protocol-utils.js";
import { extractThreadStatus } from "./thread-api.js";
import type { AppServerServerRequest, JsonRpcNotification } from "./app-server-connection.js";

type Inbound = { notification: JsonRpcNotification } | { request: AppServerServerRequest };
type Dependencies = {
  request: (method: string, params: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  notification: (event: JsonRpcNotification) => void;
  serverRequest: (request: AppServerServerRequest) => void;
  rememberSettings: (threadId: string, result: unknown) => void;
  canRestoreIdle?: (threadId: string) => boolean | Promise<boolean>;
};

/** Connection-local subscriptions and snapshot/event merging, independent of chat platforms. */
export class SharedSessions {
  private readonly desired = new Set<string>();
  private readonly expectedTurns = new Map<string, string>();
  private readonly subscribed = new Set<string>();
  private readonly seen = new Map<string, string>();
  private readonly terminalTurns = new Set<string>();
  private readonly ownInputs = new Set<string>();
  private readonly restoreErrors = new Map<string, string>();
  private buffered: Inbound[] | null = null;
  private bufferBytes = 0;
  private generation = 0;

  constructor(private readonly deps: Dependencies) {}

  expect(threads: Array<{ threadId: string; turnId?: string }>, replace = false): void {
    if (replace) {
      const current = new Set(threads.map(thread => thread.threadId));
      for (const id of this.desired) {
        if (current.has(id) || this.subscribed.has(id)) continue;
        this.desired.delete(id);
        this.expectedTurns.delete(id);
        this.restoreErrors.delete(id);
      }
    }
    for (const thread of threads) {
      this.desired.add(thread.threadId);
      if (thread.turnId) this.expectedTurns.set(thread.threadId, thread.turnId);
    }
  }

  observeRuntimeSnapshot(threadId: string, value: unknown): void {
    const turns = asRecord(asRecord(value)?.initialTurnsPage)?.data;
    const turn = Array.isArray(turns) ? asRecord(turns[0]) : null;
    if (turn?.status === "inProgress" && typeof turn.id === "string" && !this.terminalTurns.has(`${threadId}\0${turn.id}`)) {
      this.expectedTurns.set(threadId, turn.id);
      this.deps.notification({ method: "bridge/shared/turnSnapshot", params: { threadId, turn, runtimeOnly: true } });
    }
  }

  needsSubscription(threadId: string): boolean { return !this.subscribed.has(threadId); }
  hasMissingSubscriptions(): boolean { return [...this.desired].some(id => !this.subscribed.has(id)); }

  begin(): void { this.buffered = []; this.bufferBytes = 0; }
  disconnected(): void {
    this.generation++;
    this.subscribed.clear(); this.buffered = null; this.bufferBytes = 0;
    // Eligibility is rechecked against Bridge state during recovery, not cached here.
  }
  stop(): void { this.disconnected(); this.desired.clear(); this.expectedTurns.clear(); }

  notification(event: JsonRpcNotification): void {
    if (this.buffered) { this.buffer({ notification: event }); return; }
    this.deliver(event);
  }

  serverRequest(request: AppServerServerRequest): void {
    if (this.buffered) { this.buffer({ request }); return; }
    this.deps.serverRequest(request);
  }

  prepareRequest(method: string, params: unknown): unknown {
    if (method !== "turn/start" && method !== "turn/steer" && method !== "thread/queue/add") return params;
    const p = asRecord(params);
    if (!p) return params;
    const clientUserMessageId = firstString(p.clientUserMessageId) ?? `codex-bridge-${randomUUID()}`;
    this.ownInputs.add(clientUserMessageId);
    if (this.ownInputs.size > 4096) this.ownInputs.delete(this.ownInputs.values().next().value!);
    return { ...p, clientUserMessageId };
  }

  trackResponse(method: string, params: unknown, value: unknown): void {
    const p = asRecord(params), result = asRecord(value);
    const id = firstString(asRecord(result?.thread)?.id, p?.threadId);
    if (!id) return;
    if (method === "thread/start" || method === "thread/resume") {
      this.desired.add(id);
      this.subscribed.add(id);
    } else if (method === "thread/unsubscribe" && ["notLoaded", "notSubscribed", "unsubscribed"].includes(String(result?.status))) {
      this.restoreErrors.delete(id);
      this.expectedTurns.delete(id);
      this.desired.delete(id);
      this.subscribed.delete(id);
    }
  }

  async restore(): Promise<Array<{ threadId: string; error: string }>> {
    const failures: Array<{ threadId: string; error: string }> = [];
    const generation = this.generation;
    for (const id of [...this.desired]) {
      if (this.subscribed.has(id)) continue;
      try {
        // Reading status/history must never load a thread or acquire its writer.
        const status = extractThreadStatus(await this.deps.request("thread/read", { threadId: id, excludeTurns: true }, { timeoutMs: 5_000 }), id);
        if (generation !== this.generation) break;
        if (!this.desired.has(id) || this.subscribed.has(id)) continue;
        if (status.activity !== "running") {
          if (status.activity === "unknown") throw new Error("Cannot verify current Codex thread activity.");
          const expected = this.expectedTurns.get(id);
          if (expected) {
            const page = asRecord(await this.deps.request("thread/turns/list", {
              threadId: id, limit: 3, sortDirection: "desc", itemsView: "summary"
            }, { timeoutMs: 5_000 }));
            if (generation !== this.generation) break;
            if (!this.desired.has(id) || this.subscribed.has(id)) continue;
            const turns = Array.isArray(page?.data) ? page.data : [];
            const terminal = turns.map(asRecord).find(turn => turn?.id === expected &&
              ["completed", "failed", "interrupted"].includes(String(turn.status)));
            if (terminal) this.restoreRuntimeSnapshot(id, { initialTurnsPage: { data: [terminal] } });
            else this.deps.notification({ method: "bridge/shared/observationEnded", params: { threadId: id, turnId: expected } });
          }
          this.expectedTurns.delete(id);
          const restoreIdle = await this.deps.canRestoreIdle?.(id) ?? false;
          if (generation !== this.generation) break;
          if (!this.desired.has(id) || this.subscribed.has(id)) continue;
          if (!restoreIdle) {
            this.desired.delete(id);
            this.restoreErrors.delete(id);
            continue;
          }
        }
        const value = await this.deps.request("thread/resume", {
          threadId: id, excludeTurns: true,
          initialTurnsPage: { limit: 3, sortDirection: "desc", itemsView: "full" }
        }, { timeoutMs: 5_000 });
        if (generation !== this.generation) break;
        // A release while the request was pending must not restore an unwanted subscription.
        if (!this.desired.has(id)) {
          await this.deps.request("thread/unsubscribe", { threadId: id });
          continue;
        }
        this.subscribed.add(id);
        this.restoreErrors.delete(id);
        this.deps.rememberSettings(id, value);
        this.restoreRuntimeSnapshot(id, value, extractThreadStatus(value, id).activity === "running");
      } catch (error) {
        if (generation !== this.generation) break;
        if (!this.desired.has(id)) continue;
        const message = error instanceof Error ? error.message : String(error);
        failures.push({ threadId: id, error: message });
        if (this.restoreErrors.get(id) !== message) {
          this.restoreErrors.set(id, message);
          this.deps.notification({ method: "bridge/shared/recoveryFailed", params: { threadId: id, message } });
        }
      }
    }
    return failures;
  }

  finish(): void {
    const events = this.buffered ?? [];
    this.buffered = null;
    this.bufferBytes = 0;
    for (const event of events) {
      if ("notification" in event) this.deliver(event.notification);
      else this.deps.serverRequest(event.request);
    }
  }

  private buffer(event: Inbound): void {
    this.bufferBytes += Buffer.byteLength(JSON.stringify(event));
    if (!this.buffered || this.buffered.length >= 1024 || this.bufferBytes > 16 * 1024 * 1024) {
      throw new Error("Shared Codex recovery buffer is full.");
    }
    this.buffered.push(event);
  }

  private restoreRuntimeSnapshot(threadId: string, value: unknown, includeLatestRunning = true): void {
    const turns = asRecord(asRecord(value)?.initialTurnsPage)?.data;
    if (!Array.isArray(turns)) return;
    // Read recent turns only to reconcile accepted work and the current runtime.
    // Conversation bodies from before this connection are never replayed.
    const expectedTurnId = this.expectedTurns.get(threadId);
    for (const [index, raw] of Array.from(turns.slice(0, 3).entries()).reverse()) {
      const turn = asRecord(raw), id = firstString(turn?.id);
      if (!turn || !id || this.terminalTurns.has(`${threadId}\0${id}`)) continue;
      if (id !== expectedTurnId && (index !== 0 || !includeLatestRunning || turn.status !== "inProgress")) continue;
      this.deps.notification({ method: "bridge/shared/turnSnapshot", params: { threadId, turn } });
      this.deliver({ method: "turn/started", params: { threadId, turn: { id, status: "inProgress" } } });
      if (["completed", "failed", "interrupted"].includes(String(turn.status))) {
        this.deliver({ method: "turn/completed", params: { threadId, turn } });
      }
    }
  }

  private deliver(event: JsonRpcNotification): void {
    const p = asRecord(event.params), turn = asRecord(p?.turn), item = asRecord(p?.item);
    const threadId = firstString(p?.threadId), turnId = firstString(p?.turnId, turn?.id);
    const turnKey = threadId && turnId ? `${threadId}\0${turnId}` : null;
    if (turnKey && event.method === "turn/started" && this.terminalTurns.has(turnKey)) return;
    const itemId = firstString(item?.id);
    const key = turnKey && (event.method === "turn/started" || event.method === "turn/completed")
      ? `${turnKey}\0${event.method}`
      : turnKey && itemId && event.method === "item/completed" && (item?.type === "agentMessage" || item?.type === "userMessage")
        ? `${turnKey}\0${itemId}` : null;
    if (key) {
      const hash = createHash("sha256").update(JSON.stringify(item ?? turn)).digest("hex");
      if (this.seen.get(key) === hash || (event.method === "turn/started" && this.seen.has(key))) return;
      this.seen.set(key, hash);
      if (this.seen.size > 4096) this.seen.delete(this.seen.keys().next().value!);
    }
    if (turnKey && event.method === "turn/completed") {
      this.terminalTurns.add(turnKey);
      if (this.terminalTurns.size > 1024) this.terminalTurns.delete(this.terminalTurns.values().next().value!);
    }
    if (threadId && turnId && event.method === "turn/started") this.expectedTurns.set(threadId, turnId);
    if (threadId && turnId && event.method === "turn/completed" && this.expectedTurns.get(threadId) === turnId) this.expectedTurns.delete(threadId);
    this.deps.notification(event);
    if (event.method === "item/completed" && item?.type === "userMessage" &&
      !this.ownInputs.has(firstString(item.clientId) ?? "")) {
      this.deps.notification({ method: "bridge/userMessage", params: event.params });
    }
  }
}
