import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FileDeliveryService } from "./service.js";
import { FileDeliveryError } from "./types.js";

/** Loopback-only agent API, independent of Web window leases and Web enablement. */
export class AgentFileServer {
  private readonly server = createServer((request, response) => { void this.handle(request, response); });
  constructor(private readonly delivery: FileDeliveryService) { this.server.requestTimeout = 30_000; }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => { this.server.off("error", reject); resolve(); });
    });
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/agent/files`;
  }

  async stop(): Promise<void> {
    this.delivery.close();
    this.server.closeIdleConnections();
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const json = (code: number, body: unknown) => {
      response.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(JSON.stringify(body));
    };
    try {
      const instructions = request.method === "GET" && request.url === "/api/agent/files/instructions";
      if (!instructions && (request.method !== "POST" || request.url !== "/api/agent/files")) throw new FileDeliveryError(404, "Not found.");
      const address = this.server.address() as AddressInfo;
      if (request.headers.host !== `127.0.0.1:${address.port}` || request.headers.origin || request.headers["sec-fetch-site"] === "cross-site") {
        throw new FileDeliveryError(403, "Agent file delivery requires a local command client.");
      }
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
      if (!token) throw new FileDeliveryError(401, "A file delivery context is required.");
      const rawCaller = request.headers["x-bridge-codex-thread-id"];
      const caller = typeof rawCaller === "string" ? rawCaller : undefined;
      if (instructions) {
        json(200, await this.delivery.readInstructions(token, caller));
        return;
      }
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") throw new FileDeliveryError(415, "Expected application/json.");
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 16_384) throw new FileDeliveryError(413, "Request body is too large.");
        chunks.push(chunk);
      }
      let input: unknown;
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw new FileDeliveryError(400, "Invalid JSON request."); }
      const result = await this.delivery.send(token, input, caller);
      json(result.status === "sent" ? 200 : 502, result);
    } catch (error) {
      json(error instanceof FileDeliveryError ? error.statusCode : 500,
        { error: error instanceof FileDeliveryError ? error.message : "File delivery failed before the outcome could be confirmed." });
    }
  }
}
