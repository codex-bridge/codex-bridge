import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { Agent, WebSocket } from "undici";
import type { AppServerTransport, TransportConfig, TransportListener } from "./types.js";
import { logger } from "../../logging/logger.js";

const exec = promisify(execFile);
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export async function discoverDaemonSocket(config: Pick<TransportConfig, "daemonSocket" | "command">): Promise<string> {
  if (process.platform === "win32") throw new Error("shared-daemon transport is not yet supported on Windows. Use stdio.");
  let path = config.daemonSocket;
  if (!path) {
    const { stdout } = await exec(config.command, ["app-server", "daemon", "version"], { timeout: 5_000, maxBuffer: 65_536 });
    const info = JSON.parse(stdout) as { status?: string; socketPath?: string };
    if (info.status !== "running" || typeof info.socketPath !== "string") {
      throw new Error("The shared Codex daemon is not running. Start it with Codex before connecting Bridge.");
    }
    path = info.socketPath;
  }
  if (!isAbsolute(path)) throw new Error("CODEX_DAEMON_SOCKET must be an absolute local socket path.");
  // Follow the official rendezvous alias, then verify the actual socket and private directory.
  const resolved = await realpath(path);
  const [socket, directory] = await Promise.all([stat(resolved), stat(dirname(resolved))]);
  const uid = process.getuid?.();
  if (!socket.isSocket() || socket.uid !== uid || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error("The Codex daemon socket must belong to this user in a private directory.");
  }
  return resolved;
}

export class SharedDaemonTransport implements AppServerTransport {
  private socket: WebSocket | null = null;
  private closed = false;
  private agent: Agent | null = null;
  private rejectConnect: ((error: Error) => void) | null = null;

  constructor(private readonly config: TransportConfig) {}

  async connect(listener: TransportListener): Promise<void> {
    const path = await discoverDaemonSocket(this.config);
    if (this.closed) throw new Error("Shared Codex daemon connection was closed during discovery.");
    const agent = new Agent({ connect: { socketPath: path, timeout: 5_000 } });
    this.agent = agent;
    const socket = new WebSocket("ws://localhost/", { dispatcher: agent });
    this.socket = socket;
    let rejectOpen: (error: Error) => void = () => {};
    const disconnected = (error: Error) => {
      if (this.socket !== socket) return;
      this.socket = null;
      rejectOpen(error);
      void agent.destroy().catch(() => {});
      listener.onDisconnected(error);
    };
    socket.addEventListener("message", event => {
      if (this.socket !== socket) return;
      if (typeof event.data !== "string" || Buffer.byteLength(event.data) > MAX_MESSAGE_BYTES) {
        disconnected(new Error("Invalid or oversized shared Codex daemon message."));
        socket.close(1009);
        return;
      }
      listener.onMessage(event.data);
    });
    socket.addEventListener("close", () => disconnected(new Error("Shared Codex daemon connection closed; tasks may still be running.")));
    socket.addEventListener("error", () => disconnected(new Error("Shared Codex daemon connection failed.")));
    await new Promise<void>((resolve, reject) => {
      rejectOpen = reject;
      this.rejectConnect = reject;
      const timer = setTimeout(() => { disconnected(new Error("Shared Codex daemon handshake timed out.")); socket.close(); }, 10_000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("close", () => clearTimeout(timer), { once: true });
      socket.addEventListener("error", () => clearTimeout(timer), { once: true });
    });
    this.rejectConnect = null;
    logger.info("codex.connect.shared_daemon", { socketPath: path });
  }

  async send(message: string): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error("Shared Codex daemon connection is not writable.");
    if (Buffer.byteLength(message) + socket.bufferedAmount > MAX_MESSAGE_BYTES) throw new Error("Shared Codex daemon send buffer is full.");
    socket.send(message);
  }

  async close(): Promise<void> {
    this.closed = true;
    const socket = this.socket;
    this.rejectConnect?.(new Error("Shared Codex daemon connection was closed during startup."));
    this.rejectConnect = null;
    this.socket = null;
    socket?.close();
    await this.agent?.destroy();
    this.agent = null;
  }
}
