import { createTransport } from "./transports/index.js";
import type { AppServerTransport, CodexTransportMode } from "./transports/types.js";

import { logger } from "../logging/logger.js";

export type JsonRpcId = string | number;

export class AppServerRpcError extends Error {
  readonly method: string;
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(method: string, error: { code?: number; message: string; data?: unknown }) {
    super(error.message);
    this.name = "AppServerRpcError";
    this.method = method;
    this.code = error.code;
    this.data = error.data;
  }
}

export type AppServerServerRequest = {
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

type JsonRpcSuccess = {
  id: JsonRpcId;
  result: unknown;
};

type JsonRpcError = {
  id: JsonRpcId | null;
  error: {
    code?: number;
    message: string;
    data?: unknown;
  };
};

export type JsonRpcNotification = {
  method: string;
  params?: unknown;
};

export type AppServerConnectionDependencies = {
  args: string[];
  command: string;
  onDisconnected: (options: { expected: boolean }) => void;
  onInitialized: (result: unknown) => void;
  onNotification: (notification: JsonRpcNotification) => void;
  onServerRequest: (request: AppServerServerRequest) => void;
  readEnvironment: () => Promise<Record<string, string>>;
  transport: CodexTransportMode;
  daemonSocket?: string | null;
  supportsHumanApproval?: () => boolean;
};

type PendingRequest = {
  method: string;
  reject: (error: Error) => void;
  resolve: (value: unknown) => void;
};

export class AppServerConnection {
  private initialized = false;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly earlyMessages: Array<AppServerServerRequest | JsonRpcNotification> = [];
  private active: AppServerTransport | null = null;
  private connecting: Promise<void> | null = null;
  private generation = 0;
  private earlyMessageBytes = 0;

  constructor(private readonly deps: AppServerConnectionDependencies) {}

  isConnected(): boolean {
    return this.active !== null;
  }

  getGeneration(): number { return this.generation; }

  isInitialized(): boolean {
    return this.initialized;
  }

  async connect(): Promise<void> {
    if (this.initialized) return;
    if (this.connecting) return this.connecting;
    const transport = createTransport(this.deps);
    const generation = ++this.generation;
    this.active = transport;
    const connect = async () => {
      try {
        await transport.connect({
          onMessage: line => {
            if (this.active !== transport) return;
            try { this.handleLine(line); }
            catch {
              this.disconnected(transport, new Error("Invalid Codex App Server message."));
              void transport.close();
            }
          },
          onDisconnected: error => this.disconnected(transport, error)
        });
        if (this.active !== transport || generation !== this.generation) throw new Error("Codex connection was closed during startup.");
        await this.initialize();
      } catch (error) {
        this.disconnected(transport, error instanceof Error ? error : new Error(String(error)));
        await transport.close();
        throw error;
      }
    };
    const pending = connect();
    this.connecting = pending;
    try { await pending; }
    finally { if (this.connecting === pending) this.connecting = null; }
  }

  async close(reason: string): Promise<void> {
    ++this.generation;
    const transport = this.active;
    if (!transport) return;
    this.active = null;
    this.reset(new Error(reason));
    await transport.close();
    this.deps.onDisconnected({ expected: true });
  }

  private disconnected(transport: AppServerTransport, error: Error): void {
    if (this.active !== transport) return;
    this.active = null;
    this.reset(error);
    logger.warn("codex.connection.lost", { transport: this.deps.transport, error: error.message });
    this.deps.onDisconnected({ expected: false });
  }

  private reset(error: Error): void {
    this.initialized = false;
    this.earlyMessages.length = 0;
    this.earlyMessageBytes = 0;
    this.rejectPending(error);
  }

  async request(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; onRequestId?: (id: JsonRpcId) => void }
  ): Promise<unknown> {
    if (this.pending.size >= 1024) throw new Error("Too many pending Codex requests.");
    const id = this.nextId++;
    logger.info("codex.rpc.request", { id, method });
    const promise = new Promise<unknown>((resolve, reject) => {
      const timeoutMs = options?.timeoutMs ?? 0;
      const timeout = timeoutMs > 0
        ? setTimeout(() => {
            const pending = this.pending.get(id);
            if (!pending) {
              return;
            }
            this.pending.delete(id);
            logger.warn("codex.rpc.timeout", { id, method, timeoutMs });
            reject(new Error(`${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      this.pending.set(id, {
        method,
        resolve: (value) => {
          if (timeout) {
            clearTimeout(timeout);
          }
          logger.info("codex.rpc.result", { id, method, summary: summarizeResult(value) });
          resolve(value);
        },
        reject: (error) => {
          if (timeout) {
            clearTimeout(timeout);
          }
          reject(error);
        }
      });
    });
    try {
      options?.onRequestId?.(id);
      await this.send({ method, id, params });
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return promise;
  }

  async sendResponse(id: JsonRpcId, result: unknown): Promise<void> {
    await this.send({ id, result });
  }

  async sendErrorResponse(id: JsonRpcId, error: { code: number; message: string }): Promise<void> {
    await this.send({ id, error });
  }

  private async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    const result = await this.request("initialize", {
      clientInfo: {
        name: "codex_bridge",
        title: "Codex Bridge",
        version: "0.1.0"
      },
      capabilities: {
        experimentalApi: true,
        ...(this.deps.supportsHumanApproval?.() ? { requiredHumanApproval: true } : {}),
        requestAttestation: false,
        optOutNotificationMethods: ["item/agentMessage/delta"]
      }
    }, { timeoutMs: 10_000 });
    this.deps.onInitialized(result);
    await this.send({ method: "initialized", params: {} });
    this.initialized = true;
    this.earlyMessageBytes = 0;
    for (const message of this.earlyMessages.splice(0)) this.dispatchInbound(message);
    logger.info("codex.initialize.completed");
  }

  private async send(message: unknown): Promise<void> {
    if (!this.active) throw new Error("Codex App Server connection is not writable.");
    await this.active.send(JSON.stringify(message));
  }

  private handleLine(line: string): void {
    const message = JSON.parse(line) as JsonRpcSuccess | JsonRpcError | AppServerServerRequest | JsonRpcNotification;
    if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid JSON-RPC envelope.");
    if ("result" in message && "id" in message) {
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        pending.resolve(message.result);
      }
      return;
    }
    if ("error" in message && "id" in message) {
      logger.error("codex.rpc.error", {
        id: message.id,
        message: message.error.message,
        code: message.error.code
      });
      const pending = this.pending.get(message.id ?? -1);
      if (pending) {
        this.pending.delete(message.id ?? -1);
        pending.reject(new AppServerRpcError(pending.method, message.error));
      }
      return;
    }
    if (!this.initialized) {
      this.earlyMessageBytes += Buffer.byteLength(line);
      if (this.earlyMessages.length >= 1024 || this.earlyMessageBytes > 16 * 1024 * 1024) throw new Error("Codex initialization buffer is full.");
      this.earlyMessages.push(message);
      return;
    }
    this.dispatchInbound(message);
  }

  private dispatchInbound(message: AppServerServerRequest | JsonRpcNotification): void {
    if ("id" in message) {
      this.deps.onServerRequest(message);
      return;
    }
    this.deps.onNotification(message);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function summarizeResult(result: unknown): Record<string, unknown> {
  const record = asRecord(result);
  if (!record) {
    return Array.isArray(result) ? { type: "array", count: result.length } : { type: typeof result };
  }
  const data = Array.isArray(record.data) ? record.data : undefined;
  const conversations = Array.isArray(record.conversations) ? record.conversations : undefined;
  const items = Array.isArray(record.items) ? record.items : undefined;
  return {
    keys: Object.keys(record),
    dataCount: data?.length,
    conversationCount: conversations?.length,
    itemCount: items?.length,
    id: firstString(record.id, record.threadId, record.conversationId, record.messageId)
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return null;
}
