import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { AppServerTransport, TransportConfig, TransportListener } from "./types.js";
import { logger } from "../../logging/logger.js";

export class StdioTransport implements AppServerTransport {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private lines: readline.Interface | null = null;
  private closed = false;

  constructor(private readonly config: TransportConfig) {}

  async connect(listener: TransportListener): Promise<void> {
    const environment = await this.config.readEnvironment();
    if (this.closed) throw new Error("Codex stdio connection was closed during startup.");
    logger.info("codex.connect.spawn", { transport: "stdio", command: this.config.command, args: this.config.args });
    const proc = spawn(this.config.command, this.config.args, {
      env: { ...process.env, ...environment }, stdio: ["pipe", "pipe", "pipe"]
    });
    this.proc = proc;
    proc.stderr.pipe(process.stderr, { end: false });
    this.lines = readline.createInterface({ input: proc.stdout });
    this.lines.on("line", line => { if (this.proc === proc) listener.onMessage(line); });
    const lost = (error: Error) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.lines?.close();
      this.lines = null;
      listener.onDisconnected(error);
    };
    proc.on("error", lost);
    proc.on("exit", (code, signal) => lost(new Error(`Codex App Server exited (code=${code}, signal=${signal})`)));
    await new Promise<void>((resolve, reject) => {
      proc.once("spawn", resolve);
      proc.once("error", reject);
    });
  }

  async send(message: string): Promise<void> {
    const proc = this.proc;
    if (!proc?.stdin.writable) throw new Error("Codex App Server stdin is not writable.");
    await new Promise<void>((resolve, reject) => {
      proc.stdin.write(`${message}\n`, error => error ? reject(error) : resolve());
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    this.lines?.close();
    this.lines = null;
    proc?.kill("SIGTERM");
  }
}
