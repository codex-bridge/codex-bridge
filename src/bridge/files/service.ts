import { createHash, randomBytes } from "node:crypto";
import { constants, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import type { BridgeStore } from "../../store/index.js";
import type { SessionRecord } from "../../shared/types.js";
import { messageTransportPlatform } from "../../shared/source-address.js";
import { KeyedQueue } from "../../shared/keyed-queue.js";
import type { BridgeMessageTransport } from "../transport.js";
import { FileDeliveryError, FileSendRejected, type FileDeliveryContext, type FileDeliveryInput,
  type FileDeliveryResult } from "./types.js";
import { quoteFileCommandArgument } from "./invocation.js";

// A shared first-release ceiling, below or equal to both platform upload limits.
export const OUTGOING_FILE_MAX_BYTES = 50_000_000;
const GRANT_LIFETIME_MS = 24 * 60 * 60 * 1_000;
type Grant = {
  token: string; contextPath: string; session: SessionRecord; sourceId: string; bindingId: string; turnId: string | null;
  createdAt: number; context?: FileDeliveryContext; requests: Map<string, { fingerprint: string; result: Promise<FileDeliveryResult> }>;
};

export function validFileDeliveryInput(value: unknown): value is FileDeliveryInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return Object.keys(input).every(key => ["path", "caption", "requestId"].includes(key)) &&
    typeof input.path === "string" && isAbsolute(input.path) && input.path.length <= 4096 && !input.path.includes("\0") &&
    typeof input.requestId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(input.requestId) &&
    (input.caption === undefined || typeof input.caption === "string" && input.caption.length <= 1000);
}

/** Owns route-bound capabilities and idempotency; never accepts caller-supplied destinations. */
export class FileDeliveryService {
  private readonly grants = new Map<string, Grant>();
  private readonly queue = new KeyedQueue();
  private directory: string | null = null;
  private endpoint: { url: string; command: string } | null = null;

  constructor(private readonly store: BridgeStore,
    private readonly requireTransport: (sourceId: string) => BridgeMessageTransport) {}

  configure(url: string, command: string): void {
    this.directory = mkdtempSync(join(tmpdir(), "codex-bridge-files-"));
    this.endpoint = { url, command };
  }
  private remove(grant: Grant): void {
    this.grants.delete(grant.token);
    try { unlinkSync(grant.contextPath); } catch { /* Already removed contexts are invalid. */ }
  }
  close(): void {
    this.endpoint = null;
    for (const grant of this.grants.values()) this.remove(grant);
    if (this.directory) { try { rmdirSync(this.directory); } catch { /* Own temporary context directory only. */ } }
    this.directory = null;
  }

  turnSettled(threadId: string, turnId: string): void {
    for (const grant of this.grants.values()) {
      if (grant.session.codexThreadId === threadId && grant.turnId === turnId) this.remove(grant);
    }
  }

  prepare(session: SessionRecord, sourceId: string, turnId: string | null = null): FileDeliveryContext | undefined {
    if (!this.endpoint || !this.directory || !["telegram", "slack"].includes(messageTransportPlatform(sourceId) ?? "")) return undefined;
    const lease = this.store.getSessionLease(session.id);
    const binding = this.store.getSessionBinding(session.id, sourceId);
    if (!lease || !binding || lease.ownerBindingId !== binding.id) return undefined;
    for (const grant of this.grants.values()) {
      if (Date.now() - grant.createdAt >= GRANT_LIFETIME_MS || grant.turnId &&
          this.store.getActiveTurnRoute(grant.session.codexThreadId)?.turnId !== grant.turnId) this.remove(grant);
    }
    let grant = turnId ? [...this.grants.values()].find(value => value.session.id === session.id &&
      value.sourceId === sourceId && value.turnId === turnId && value.bindingId === binding.id) : undefined;
    if (!grant) {
      if (this.grants.size >= 2048) throw new FileDeliveryError(429, "Too many active file delivery contexts.");
      const token = randomBytes(32).toString("base64url");
      const contextPath = join(this.directory, `${token.slice(0, 16)}.json`);
      writeFileSync(contextPath, JSON.stringify({ url: this.endpoint.url, token, threadId: session.codexThreadId }), { mode: 0o600, flag: "wx" });
      grant = { token, contextPath, session, sourceId, bindingId: binding.id,
        turnId, createdAt: Date.now(), requests: new Map() };
      this.grants.set(grant.token, grant);
    }
    const current = grant;
    if (current.context) return current.context;
    current.context = {
      instruction: ["To send a file here, first read instructions:",
        `${this.endpoint.command} --context ${quoteFileCommandArgument(current.contextPath)} --help`
      ].join("\n"),
      bind: id => { current.turnId = id; },
      revoke: () => { this.remove(current); }
    };
    return current.context;
  }

  private async isCurrent(grant: Grant): Promise<boolean> {
    const selected = await this.store.getActiveSession(grant.sourceId);
    if (!this.grants.has(grant.token) || Date.now() - grant.createdAt >= GRANT_LIFETIME_MS || !grant.turnId) return false;
    const route = this.store.getActiveTurnRoute(grant.session.codexThreadId);
    const lease = this.store.getSessionLease(grant.session.id);
    const binding = this.store.getSessionBinding(grant.session.id, grant.sourceId);
    return route?.turnId === grant.turnId && route.sourceId === grant.sourceId && route.sessionId === grant.session.id &&
      // Pending handoff and steering change lease versions without transferring
      // the current turn. Preserve delivery until the actual owner changes.
      !!binding && binding.id === grant.bindingId && lease?.ownerBindingId === binding.id &&
      ["active", "handoff_pending"].includes(lease.state) &&
      selected?.id === grant.session.id && selected.codexArchivedAt === null;
  }

  private grantForCaller(token: string, callerThreadId: string | undefined): Grant {
    const grant = this.grants.get(token);
    if (!grant) throw new FileDeliveryError(401, "File delivery context is unavailable.");
    if (!callerThreadId || callerThreadId !== grant.session.codexThreadId) {
      throw new FileDeliveryError(403, "Caller Codex session does not match this file delivery context.");
    }
    return grant;
  }

  async readInstructions(token: string, callerThreadId: string | undefined): Promise<{ instructions: string }> {
    const grant = this.grantForCaller(token, callerThreadId);
    if (!await this.isCurrent(grant)) throw new FileDeliveryError(409, "This turn or conversation is no longer available for file delivery.");
    const command = this.endpoint?.command;
    if (!command) throw new FileDeliveryError(503, "File delivery is unavailable.");
    return { instructions: [
      "Send a local regular file to this conversation only when the user requests it:",
      `${command} --context ${quoteFileCommandArgument(grant.contextPath)} --path <absolute-file-path> --request-id <unique-id> [--caption <text>]`,
      "Quote arguments for the current shell. Maximum file size: 50 MB (50,000,000 bytes); caption: 1000 UTF-16 code units.",
      "Use this turn's context. Keep credentials private and never override CODEX_THREAD_ID. Bridge fixes the destination; do not supply a recipient.",
      "Reuse the same request ID and arguments for the same send attempt. Do not bypass failed or unknown results with a new ID.",
      "The result is sent, failed, or unknown. If unknown, check the chat before another delivery; a timeout does not prove failure.",
      "The file must be readable on the Bridge host. This command calls local HTTP; follow current sandbox and approval rules."
    ].join("\n") };
  }

  async send(token: string, input: unknown, callerThreadId: string | undefined): Promise<FileDeliveryResult> {
    const grant = this.grantForCaller(token, callerThreadId);
    if (!validFileDeliveryInput(input)) throw new FileDeliveryError(400, "Expected an absolute file path, requestId, and optional caption.");
    if (!await this.isCurrent(grant)) throw new FileDeliveryError(409, "This turn or conversation is no longer available for file delivery.");
    const fingerprint = createHash("sha256").update(JSON.stringify([input.path, input.caption ?? ""])).digest("hex");
    const previous = grant.requests.get(input.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new FileDeliveryError(409, "This requestId was already used for a different file delivery.");
      return previous.result;
    }
    if (grant.requests.size >= 256) throw new FileDeliveryError(429, "Too many file delivery requests in this turn.");
    const result = this.queue.run(grant.sourceId, () => this.deliver(grant, input));
    grant.requests.set(input.requestId, { fingerprint, result });
    return result;
  }

  private async deliver(grant: Grant, input: FileDeliveryInput): Promise<FileDeliveryResult> {
    const platform = messageTransportPlatform(grant.sourceId) as "telegram" | "slack";
    const canSend = () => this.isCurrent(grant);
    if (!await canSend()) throw new FileDeliveryError(409, "File delivery context changed while waiting.");
    const transport = this.requireTransport(grant.sourceId);
    if (!transport.sendFile) throw new FileDeliveryError(503, "File delivery is unavailable on this platform.");
    let data: Buffer;
    try {
      const handle = await open(input.path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new FileDeliveryError(400, "Only regular files can be sent.");
        if (stat.size > OUTGOING_FILE_MAX_BYTES) throw new FileDeliveryError(413, "The file exceeds the 50 MB delivery limit.");
        const buffer = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) {
          throw new FileDeliveryError(409, "The file changed while being read. Finish writing it before sending.");
        }
        data = buffer.subarray(0, length);
      } finally { await handle.close(); }
    } catch (error) {
      if (error instanceof FileDeliveryError) throw error;
      throw new FileDeliveryError(400, "The file could not be read on the Bridge host.");
    }
    if (!await canSend()) throw new FileDeliveryError(409, "File delivery context changed before upload.");
    try {
      const sent = await transport.sendFile(grant.sourceId, { name: basename(input.path), data,
        caption: input.caption, sessionId: grant.session.id }, { canSend });
      return sent ? { status: "sent", platform, ...sent }
        : { status: "failed", platform, error: "File delivery was cancelled because the conversation changed." };
    } catch (error) {
      return { status: error instanceof FileSendRejected ? "failed" : "unknown", platform,
        error: error instanceof FileSendRejected ? error.message : "Upload outcome is unknown. Check the chat before attempting another delivery." };
    }
  }
}
