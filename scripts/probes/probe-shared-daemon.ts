import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createProxy, createConnection } from 'node:net';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';

import { CodexAppServerClient, type AppServerNotification } from "../../src/codex/client.js";
import { AppServerConnection } from "../../src/codex/app-server-connection.js";
import { asRecord } from "../../src/codex/protocol-utils.js";
import type { AppConfig } from "../../src/config/index.js";

if (process.platform === "win32") throw new Error("This probe requires Unix sockets; Windows remains stdio-only.");
const dir = await mkdtemp(join(tmpdir(), 'cb-native-'));
const home = join(dir, 'home'); await mkdir(home, { mode: 0o700 });
const originalHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = home;
const socketPath = join(dir, 'native.sock'), proxyPath = join(dir, 'bridge.sock');
const started = performance.now();
let requests = 0;
let lastModel: unknown;
const gate: { release?: () => void } = {};
let hold = false;
const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.includes('responses')) { res.writeHead(404); res.end(); return; }
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  lastModel = JSON.parse(body).model;
  const n = ++requests, id = 'response-' + n, itemId = 'assistant-' + n;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  send({ type: 'response.created', response: { id } });
  send({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: itemId, role: 'assistant', content: [] } });
  if (hold) await new Promise<void>(resolve => { gate.release = resolve; });
  const item = { type: 'message', id: itemId, role: 'assistant', content: [{ type: 'output_text', text: 'Local fixture reply ' + n, annotations: [] }] };
  send({ type: 'response.output_item.done', output_index: 0, item });
  send({ type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
  res.end();
});
provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
const port = (provider.address() as { port: number }).port;
await writeFile(join(home, 'config.toml'), `model_provider = "local_fixture"\napproval_policy = "never"\nsandbox_mode = "read-only"\n[model_providers.local_fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`);
const native = spawn(process.env.CODEX_APP_SERVER_CMD || 'codex', ['app-server', '--listen', 'unix://' + socketPath], { cwd: dir, env: { ...process.env, CODEX_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = ''; native.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-1_048_576); });
const proxyPeers = new Set<ReturnType<typeof createConnection>>();
const proxy = createProxy(peer => {
  const upstream = createConnection(socketPath);
  proxyPeers.add(peer); proxyPeers.add(upstream);
  peer.pipe(upstream).pipe(peer);
  peer.on('error', () => upstream.destroy()); upstream.on('error', () => peer.destroy());
  peer.on('close', () => { proxyPeers.delete(peer); upstream.destroy(); });
  upstream.on('close', () => { proxyPeers.delete(upstream); peer.destroy(); });
});
let bridge: InstanceType<typeof CodexAppServerClient> | null = null;
let external: InstanceType<typeof AppServerConnection> | null = null;
const events: AppServerNotification[] = [];
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 600; i++) { if (check()) return; if (native.exitCode !== null) throw new Error('App Server exited'); await delay(20); }
  throw new Error('Timeout: ' + label);
}
try {
  await until(() => { try { return existsSync(socketPath); } catch { return false; } }, 'socket');
  proxy.listen(proxyPath); await once(proxy, 'listening');
  external = new AppServerConnection({ transport: 'shared-daemon', daemonSocket: socketPath, command: 'unused', args: [], readEnvironment: async () => ({}), onInitialized: () => {}, onDisconnected: () => {}, onNotification: () => {}, onServerRequest: () => {} });
  bridge = new CodexAppServerClient({ codexTransport: 'shared-daemon', codexDaemonSocket: proxyPath, codexAppServerCommand: 'codex', codexAppServerArgs: ['app-server'], codexServiceName: 'bridge-native-probe' } as AppConfig);
  bridge.onNotification(event => events.push(event));
  await external.connect(); await bridge.connect();
  const created = await external.request('thread/start', { cwd: dir, excludeTurns: true }) as { thread: { id: string } };
  const threadId = created.thread.id;
  await external.request('turn/start', { threadId, input: [{ type: 'text', text: 'Seed local fixture history' }] });
  await until(() => requests === 1, 'seed request');
  const nativeDefault = lastModel;
  assert.ok(nativeDefault, 'Codex chose a default model for the external client');
  await delay(150);
  await bridge.resumeThread(threadId);
  await external.request('turn/start', { threadId, input: [{ type: 'text', text: 'External local fixture input' }] });
  await until(() => events.some(e => e.method === 'turn/completed'), 'external turn');
  const userItems = () => events.filter(e => e.method === 'bridge/userMessage');
  assert.equal(userItems().length, 1, 'CLI user message is mirrored once');
  const before = events.filter(e => e.method === 'turn/completed').length;
  await bridge.sendTurn(threadId, 'Bridge local fixture input', dir);
  await until(() => events.filter(e => e.method === 'turn/completed').length > before, 'Bridge turn');
  assert.equal(userItems().length, 1, 'Bridge input echo is suppressed by native clientId');
  assert.equal(lastModel, nativeDefault, 'Bridge and native turns use the same default model');
  hold = true;
  const next = requests + 1;
  await external.request('turn/start', { threadId, input: [{ type: 'text', text: 'Reconnect fixture input' }] });
  await until(() => requests === next && gate.release !== undefined, 'held local response');
  const reconnected = events.filter(e => e.method === 'bridge/runtime/reconnected').length;
  for (const peer of proxyPeers) peer.destroy();
  await until(() => events.filter(e => e.method === 'bridge/runtime/reconnected').length > reconnected, 'subscription recovery');
  gate.release!();
  await until(() => events.filter(e => e.method === 'turn/completed').length > before + 1, 'recovered turn completes');
  hold = false;
  const fresh = await bridge.startThread(dir);
  const previousRequests = requests;
  await bridge.sendTurn(fresh.threadId, 'New thread with no configured model', dir);
  await until(() => requests > previousRequests && events.some(e =>
    e.method === 'turn/completed' && asRecord(e.params)?.threadId === fresh.threadId
  ), 'new thread turn');
  assert.equal(lastModel, nativeDefault, 'new Bridge thread uses the native default model');
  console.log(JSON.stringify({ ok: true, providerRequests: requests, mirroredExternalInputs: userItems().length, connectionsRecovered: true, elapsedSeconds: (performance.now() - started) / 1000, artifactDirectory: dir }));
} finally {
  gate.release?.();
  await bridge?.close(); await external?.close('done');
  for (const peer of proxyPeers) peer.destroy();
  proxy.close(); provider.close(); provider.closeAllConnections();
  native.kill('SIGTERM');
  if (originalHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalHome;
  await writeFile(join(dir, 'app-server.log'), stderr);
}
