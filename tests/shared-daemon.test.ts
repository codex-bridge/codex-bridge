import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AppServerConnection } from "../src/codex/app-server-connection.js";
import { CodexAppServerClient } from "../src/codex/client.js";
import { SharedSessions } from "../src/codex/shared-sessions.js";
import { getCodexHomePath } from "../src/codex/auth-identity.js";
import { createTransport } from "../src/codex/transports/index.js";
import { NotificationApprovalService } from "../src/bridge/notifications/approval.js";
import { extractRuntimeInfo } from "../src/codex/catalog-extractors.js";
import type { AppConfig } from "../src/config/index.js";
import { daemonFixture, type Peer } from "./shared-daemon-fixture.js";

const unix = { skip: process.platform === "win32" };
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await delay(20); }
  assert.ok(predicate(), "condition was not reached");
}

test("shared daemon fixture isolates Codex home and restores the caller's environment", unix, async t => {
  const previous = process.env.CODEX_HOME;
  let home = "";
  await t.test("uses the temporary socket directory", async child => {
    const server = await daemonFixture(child, () => {});
    home = dirname(server.path);
    assert.equal(getCodexHomePath(), home);
    assert.ok(existsSync(home));
  });
  assert.equal(process.env.CODEX_HOME, previous);
  assert.equal(existsSync(home), false);
});

test("shared transport multiplexes RPC, initializes once, never reads child environment or stops daemon", unix, async t => {
  let initializes = 0, environmentReads = 0;
  const server = await daemonFixture(t, (peer, request) => {
    if (request.method === "initialize") initializes++;
    if (request.id !== undefined) peer.send({ id: request.id, result: request.method === "initialize" ? { userAgent: "codex_bridge/0.172.0", codexHome: getCodexHomePath() } : { method: request.method } });
  });
  const options = { transport: "shared-daemon" as const, command: "not-a-command", args: ["app-server"], daemonSocket: server.path,
    readEnvironment: async () => { environmentReads++; return {}; }, onInitialized: () => {}, onNotification: () => {}, onServerRequest: () => {}, onDisconnected: () => {} };
  const first = new AppServerConnection(options);
  t.after(() => first.close("done"));
  await Promise.all([first.connect(), first.connect()]);
  assert.equal(initializes, 1);
  assert.deepEqual(await Promise.all([first.request("one"), first.request("two")]), [{ method: "one" }, { method: "two" }]);
  await first.close("done");
  const second = new AppServerConnection(options);
  t.after(() => second.close("done"));
  await second.connect();
  assert.equal(initializes, 2);
  assert.equal(environmentReads, 0);
  assert.equal(server.connections(), 2);
});

test("shared mode fails explicitly without daemon; unsupported generic websocket never falls back", async () => {
  const deps = { transport: "shared-daemon" as const, command: "not-a-command", args: [], daemonSocket: "/nonexistent/bridge/control.sock",
    readEnvironment: async () => { throw new Error("must not spawn"); }, onInitialized: () => {}, onNotification: () => {}, onServerRequest: () => {}, onDisconnected: () => {} };
  await assert.rejects(new AppServerConnection(deps).connect());
  assert.throws(() => createTransport({ ...deps, transport: "websocket" }), /not implemented/);
});

test("shared client reconnects and restores only its subscriptions without retrying an unknown write", unix, async t => {
  let writes = 0, resumes = 0;
  const server = await daemonFixture(t, (peer, request) => {
    if (request.method === "initialize") peer.send({ id: request.id, result: { userAgent: "codex_bridge/0.172.0", codexHome: getCodexHomePath() } });
    else if (request.method === "thread/read") peer.send({ id: request.id, result: { thread: { id: "thread", status: { type: "active" } } } });
    else if (request.method === "thread/resume") {
      resumes++;
      peer.send({ id: request.id, result: { thread: { id: "thread", status: { type: "active" } }, initialTurnsPage: { data: [{ id: "turn", status: "inProgress", items: [] }] } } });
    } else if (request.method === "turn/start") { writes++; peer.disconnect(); }
  });
  const client = new CodexAppServerClient({ codexTransport: "shared-daemon", codexDaemonSocket: server.path, codexAppServerCommand: "not-a-command", codexAppServerArgs: ["app-server"] } as AppConfig);
  t.after(() => client.close());
  const lost: unknown[] = [], events: string[] = [];
  client.onNotification(n => { events.push(n.method); if (n.method === "bridge/connection/lost") lost.push(n.params); });
  await client.resumeThread("thread");
  await assert.rejects(client.requestKnownMethod("turn/start", { threadId: "thread", input: [] }));
  await until(() => resumes === 2 && events.includes("turn/started"));
  assert.equal(writes, 1);
  assert.deepEqual(lost[0], { expected: false, taskMayContinue: true });
  assert.equal(client.isSharedDaemon(), true);
});

test("another subscriber resolving approval invalidates Bridge's token", unix, async t => {
  let peer: Peer | undefined;
  const server = await daemonFixture(t, (p, request) => {
    peer = p;
    if (request.id !== undefined) p.send({ id: request.id, result: { userAgent: "codex_bridge/0.172.0", codexHome: getCodexHomePath() } });
  });
  const client = new CodexAppServerClient({ codexTransport: "shared-daemon", codexDaemonSocket: server.path, codexAppServerCommand: "unused", codexAppServerArgs: [] } as unknown as AppConfig);
  t.after(() => client.close());
  let token = "";
  client.onApprovalRequest(a => { token = a.requestId; });
  await client.connect();
  peer!.send({ id: "approval", method: "item/commandExecution/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "item", command: "pwd" } });
  await until(() => Boolean(token));
  peer!.send({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: "approval" } });
  await until(() => !client.isApprovalPending(token));
  await assert.rejects(client.resolveApproval(token, "accept", "item/commandExecution/requestApproval"), /original connection/);
});

test("ordinary reads and explicit target activation do not retry another session's failed recovery", unix, async t => {
  const calls: string[] = [];
  const server = await daemonFixture(t, (peer, request) => {
    if (request.id === undefined) return;
    if (request.method === "initialize") {
      peer.send({ id: request.id, result: { codexHome: getCodexHomePath() } }); return;
    }
    const id = String(request.params?.threadId);
    calls.push(`${request.method}:${id}`);
    if (id === "unavailable") {
      peer.send({ id: request.id, error: { code: -32000, message: "Temporary read failure" } }); return;
    }
    peer.send({ id: request.id, result: { thread: { id, status: { type: "idle" } } } });
  });
  const client = new CodexAppServerClient({ codexTransport: "shared-daemon", codexDaemonSocket: server.path,
    codexAppServerCommand: "unused", codexAppServerArgs: [] } as unknown as AppConfig);
  t.after(() => client.close());
  await client.restoreSharedThreads([{ threadId: "unavailable", turnId: "saved" }]);
  calls.length = 0;
  await client.readThreadStatus("target", undefined, { readOnly: true });
  await client.resumeThread("target");
  assert.deepEqual(calls, ["thread/read:target", "thread/resume:target"]);
});

test("release during the read-only recovery probe cannot reactivate that session", async () => {
  const calls: string[] = [];
  const sessions = new SharedSessions({ request: async method => {
    calls.push(method);
    sessions.trackResponse("thread/unsubscribe", { threadId: "released" }, { status: "notLoaded" });
    return { thread: { status: { type: "active" } } };
  }, notification: () => {}, serverRequest: () => {}, rememberSettings: () => {} });
  sessions.expect([{ threadId: "released", turnId: "old" }]);
  await sessions.restore();
  assert.deepEqual(calls, ["thread/read"]);
  assert.equal(sessions.hasMissingSubscriptions(), false);
});

test("unknown current runtime activity never authorizes loading a saved running turn", async () => {
  const calls: string[] = [];
  const sessions = new SharedSessions({ request: async method => { calls.push(method); return { thread: { status: { type: "futureStatus" } } }; },
    notification: () => {}, serverRequest: () => {}, rememberSettings: () => {} });
  sessions.expect([{ threadId: "unknown", turnId: "old" }]);
  assert.equal((await sessions.restore()).length, 1);
  assert.deepEqual(calls, ["thread/read"]);
});

test("recovery restores runtime state and delivers buffered live conversation only once", async () => {
  const events: string[] = [];
  const item = { id: "message", type: "agentMessage", text: "Done" };
  const sessions = new SharedSessions({ request: async () => ({ thread: { status: { type: "active" } }, initialTurnsPage: { data: [{ id: "turn", status: "inProgress", items: [item] }] } }),
    notification: n => events.push(n.method), serverRequest: () => {}, rememberSettings: () => {} });
  sessions.trackResponse("thread/resume", { threadId: "thread" }, {});
  sessions.expect([{ threadId: "thread", turnId: "turn" }]);
  sessions.disconnected();
  sessions.begin();
  sessions.notification({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item } });
  sessions.notification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
  await sessions.restore();
  sessions.finish();
  assert.deepEqual(events, ["bridge/shared/turnSnapshot", "turn/started", "item/completed", "turn/completed"]);
  sessions.trackResponse("thread/unsubscribe", { threadId: "thread" }, { status: "unsubscribed" });
  sessions.disconnected();
  sessions.begin();
  await sessions.restore(); sessions.finish();
  assert.equal(sessions.hasMissingSubscriptions(), false);
});

test("one unavailable subscription does not prevent restoration of another", async () => {
  const restored: string[] = [];
  const sessions = new SharedSessions({ request: async (_method, params) => {
    const id = (params as { threadId: string }).threadId;
    if (id === "unavailable") throw new Error("unavailable");
    if (_method === "thread/read") return { thread: { status: { type: "active" } } };
    restored.push(id); return {};
  }, notification: () => {}, serverRequest: () => {}, rememberSettings: () => {} });
  sessions.expect(["unavailable", "available"].map(threadId => ({ threadId, turnId: `turn-${threadId}` })));
  sessions.disconnected(); sessions.begin();
  assert.deepEqual(await sessions.restore(), [{ threadId: "unavailable", error: "unavailable" }]); sessions.finish();
  assert.deepEqual(restored, ["available"]);
  assert.equal(sessions.needsSubscription("available"), false);
  assert.equal(sessions.needsSubscription("unavailable"), true);
});

test("native clientId suppresses only Bridge's own input, not another client's identical text", () => {
  const delivered: string[] = [];
  const sessions = new SharedSessions({ request: async () => ({}), notification: n => delivered.push(n.method), serverRequest: () => {}, rememberSettings: () => {} });
  const own = sessions.prepareRequest("turn/start", { threadId: "thread", input: [] }) as { clientUserMessageId: string };
  const message = (id: string, clientId: string | null) => ({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { type: "userMessage", id, clientId, content: [{ type: "text", text: "same text" }] } } });
  sessions.notification(message("own", own.clientUserMessageId));
  sessions.notification(message("external", null));
  sessions.notification(message("external", null));
  assert.equal(delivered.filter(method => method === "bridge/userMessage").length, 1);
});

test("recovery reconciles the latest runtime without replaying conversation across missed turns", async () => {
  const delivered: string[] = [];
  const sessions = new SharedSessions({ request: async () => ({ thread: { status: { type: "active" } }, initialTurnsPage: { data: [3, 2, 1].map(n => ({ id: `turn-${n}`, status: "completed", items: [
    { id: `u${n}`, type: "userMessage", content: [{ type: "text", text: "question" }] },
    { id: `a${n}`, type: "agentMessage", text: "reply" }
  ] })) } }), notification: n => {
    delivered.push(n.method);
  }, serverRequest: () => {}, rememberSettings: () => {} });
  sessions.trackResponse("thread/resume", { threadId: "thread" }, {});
  sessions.expect([{ threadId: "thread", turnId: "turn-3" }]);
  sessions.disconnected(); sessions.begin(); await sessions.restore(); sessions.finish();
  assert.deepEqual(delivered, ["bridge/shared/turnSnapshot", "turn/started", "turn/completed"]);
});

for (const status of ["completed", "failed", "interrupted"]) {
  test(`recovery reconciles an accepted ${status} turn without replaying its conversation`, async () => {
    const events: Array<{ method: string; params?: unknown }> = [];
    const saved = { id: "accepted", status, error: status === "failed" ? { message: "fixture failure" } : null, items: [
      { type: "userMessage", id: "old-user", content: [{ type: "text", text: "old question" }] },
      { type: "agentMessage", id: "old-reply", text: "old reply" }
    ] };
    const sessions = new SharedSessions({ request: async () => ({ thread: { status: { type: "active" } }, initialTurnsPage: { data: [
      { id: "current", status: "inProgress", items: [] }, saved
    ] } }), notification: n => events.push(n), serverRequest: () => {}, rememberSettings: () => {} });
    sessions.expect([{ threadId: "thread", turnId: "accepted" }]);
    sessions.begin(); await sessions.restore(); sessions.finish();
    assert.deepEqual(events.map(event => event.method), ["bridge/shared/turnSnapshot", "turn/started", "turn/completed", "bridge/shared/turnSnapshot", "turn/started"]);
    assert.deepEqual(events[2]?.params, { threadId: "thread", turn: saved });
  });
}

test("unmapped shared approval is left for other subscribers instead of scheduled cancellation", async () => {
  let cancelled = 0;
  const earlyApprovals = new Map();
  const service = new NotificationApprovalService({
    codexClient: { isSharedDaemon: () => true, isApprovalPending: () => true, resolveApproval: async () => { cancelled++; } },
    subagents: { route: () => null }, resolveNotificationSession: async () => null, earlyApprovals
  } as unknown as ConstructorParameters<typeof NotificationApprovalService>[0]);
  await service.handleApprovalRequest({ requestId: "r", threadId: "unknown", method: "item/commandExecution/requestApproval" } as Parameters<typeof service.handleApprovalRequest>[0]);
  assert.equal(cancelled, 0);
  assert.equal(earlyApprovals.size, 0);
});

test("runtime version includes the official codex_bridge and codex-tui client identities", () => {
  assert.equal(extractRuntimeInfo({ userAgent: "codex_bridge/0.172.0 (Mac OS)" }).version, "0.172.0");
  assert.equal(extractRuntimeInfo({ userAgent: "codex-tui/0.172.0 (Linux)" }).version, "0.172.0");
});

test("closing during initialization settles connect and cannot announce a later reconnection", unix, async t => {
  let initialized = false;
  const server = await daemonFixture(t, (_peer, request) => { if (request.method === "initialize") initialized = true; });
  const client = new CodexAppServerClient({ codexTransport: "shared-daemon", codexDaemonSocket: server.path, codexAppServerCommand: "unused", codexAppServerArgs: [] } as unknown as AppConfig);
  t.after(() => client.close());
  const events: string[] = [];
  client.onNotification(n => events.push(n.method));
  const connecting = client.connect().then(() => null, error => error);
  await until(() => initialized);
  await client.close();
  assert.ok(await connecting instanceof Error);
  assert.equal(events.includes("bridge/runtime/reconnected"), false);
});


test("a second disconnect during restore cannot publish reconnected on a dead connection", unix, async t => {
  let resumes = 0;
  let firstPeer: Peer | undefined;
  const server = await daemonFixture(t, (peer, request) => {
    if (request.method === "initialize") peer.send({ id: request.id, result: { userAgent: "codex_bridge/0.173.0", codexHome: getCodexHomePath() } });
    if (request.method === "thread/read") peer.send({ id: request.id, result: { thread: { status: { type: "active" } } } });
    if (request.method === "thread/resume") {
      if (++resumes === 1) { firstPeer = peer; peer.send({ id: request.id, result: { thread: { id: "thread" }, initialTurnsPage: { data: [{ id: "turn", status: "inProgress", items: [] }] } } }); }
      else peer.disconnect();
    }
  });
  const client = new CodexAppServerClient({ codexTransport: "shared-daemon", codexDaemonSocket: server.path, codexAppServerCommand: "unused", codexAppServerArgs: [] } as unknown as AppConfig);
  t.after(() => client.close());
  const events: string[] = [];
  client.onNotification(n => events.push(n.method));
  await client.resumeThread("thread");
  firstPeer!.disconnect();
  await until(() => events.filter(n => n === "bridge/connection/lost").length === 2);
  await delay(30);
  assert.equal(events.slice(events.lastIndexOf("bridge/connection/lost") + 1).includes("bridge/runtime/reconnected"), false);
});

test("a stale running resume snapshot cannot reopen a turn whose completion already arrived", () => {
  const events: string[] = [];
  const sessions = new SharedSessions({ request: async () => ({}), notification: n => events.push(n.method), serverRequest: () => {}, rememberSettings: () => {} });
  sessions.notification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "finished", status: "completed" } } });
  sessions.observeRuntimeSnapshot("thread", { initialTurnsPage: { data: [{ id: "finished", status: "inProgress", items: [] }] } });
  assert.deepEqual(events, ["turn/completed"]);
});
