import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { Socket } from "node:net";
import type { TestContext } from "node:test";

export type Rpc = Record<string, unknown> & { id?: string | number; method?: string; params?: Record<string, unknown> };
export type Peer = { send(message: unknown): void; disconnect(): void };

/** Minimal uncompressed server framing for deterministic local transport fixtures only. */
export async function daemonFixture(t: TestContext, handler: (peer: Peer, message: Rpc) => void) {
  const directory = await mkdtemp("/tmp/codex-bridge-daemon-test-");
  const path = join(directory, "control.sock");
  const peers = new Set<Socket>();
  const server = createServer();
  let connections = 0;
  server.on("upgrade", (request, socket) => {
    connections++;
    peers.add(socket as Socket);
    socket.on("close", () => peers.delete(socket as Socket));
    socket.on("error", () => {});
    const accept = createHash("sha1").update(String(request.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const peer: Peer = {
      send(value) {
        const body = Buffer.from(JSON.stringify(value));
        const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
        socket.write(Buffer.concat([header, body]));
      },
      disconnect() { socket.destroy(); }
    };
    let buffered = Buffer.alloc(0);
    socket.on("data", data => {
      buffered = Buffer.concat([buffered, data]);
      while (buffered.length >= 2) {
        let length = buffered[1]! & 127, offset = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2); offset = 4;
        }
        if (length === 127) { socket.destroy(); return; }
        const masked = Boolean(buffered[1]! & 128);
        const maskBytes = masked ? 4 : 0;
        if (buffered.length < offset + maskBytes + length) return;
        const opcode = buffered[0]! & 15;
        const mask = buffered.subarray(offset, offset + maskBytes);
        offset += maskBytes;
        const body = Buffer.from(buffered.subarray(offset, offset + length));
        if (masked) for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i % 4]!;
        buffered = buffered.subarray(offset + length);
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        if (opcode === 1) handler(peer, JSON.parse(body.toString()) as Rpc);
      }
    });
  });
  // The client resolves both home paths with realpathSync, even on runners without Codex.
  const previousHome = process.env.CODEX_HOME;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rmdir(directory);
  });
  process.env.CODEX_HOME = directory;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
  return { path, connections: () => connections };
}
