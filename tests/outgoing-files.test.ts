import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, writeFile, readFile, stat, unlink, rmdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { BridgeStore } from "../src/store/index.js";
import { FileDeliveryService, OUTGOING_FILE_MAX_BYTES } from "../src/bridge/files/service.js";
import { AgentFileServer } from "../src/bridge/files/server.js";
import { FileSendRejected, type FileDeliveryContext, type OutgoingFile } from "../src/bridge/files/types.js";
import { fileDeliveryCommand, quoteFileCommandArgument } from "../src/bridge/files/invocation.js";
import type { BridgeMessageTransport } from "../src/bridge/transport.js";
import { IncomingTurnService } from "../src/bridge/input/turn.js";
import { KeyedQueue } from "../src/shared/keyed-queue.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });
async function credential(context: FileDeliveryContext) {
  const path = /--context '([^']+)' --path/.exec(context.instruction)?.[1];
  assert.ok(path);
  return { path, ...JSON.parse(await readFile(path, "utf8")) as { url: string; token: string } };
}

async function fixture(t: TestContext, source = "telegram:-100001:42") {
  const store = new BridgeStore(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "bridge-outgoing-file-test-"));
  const path = join(directory, "report.txt");
  await writeFile(path, "file bytes");
  const sent: Array<{ source: string; file: OutgoingFile }> = [];
  const transport = { sendFile: async (source: string, file: OutgoingFile) => {
    sent.push({ source, file }); return { messageId: "42", fileId: "file" };
  } } as BridgeMessageTransport;
  const service = new FileDeliveryService(store, () => transport);
  service.configure("http://127.0.0.1:1/api/agent/files", fileDeliveryCommand(resolve("scripts/send-file.mjs")));
  const session = await store.upsertDiscoveredSession({ telegramChatId: source, codexThreadId: "thread-a", pathKey: directory });
  store.claimSession(session.id, source); await store.setActiveSession(source, session.id);
  const context = service.prepare(session, source)!;
  assert.ok(context);
  const { token } = await credential(context);
  const start = (turn = "turn-a") => {
    store.recordTurnRoute({ turnId: turn, sessionId: session.id, codexThreadId: session.codexThreadId,
      bindingId: store.getSessionBinding(session.id, source)!.id, sourceId: source });
    store.setSessionOwnerTurn(session.id, source, turn); context.bind(turn);
  };
  start();
  t.after(async () => { service.close(); store.close(); await unlink(path); await rmdir(directory); });
  return { store, directory, path, sent, transport, service, session, source, context, token, start };
}

test("route-bound file delivery sends exact bytes and deduplicates concurrent and repeated requests", async t => {
  const f = await fixture(t);
  const input = { path: f.path, requestId: "report-1", caption: "Requested report" };
  const results = await Promise.all([f.service.send(f.token, input), f.service.send(f.token, input)]);
  assert.deepEqual(results, [{ status: "sent", platform: "telegram", fileId: "file", messageId: "42" },
    { status: "sent", platform: "telegram", fileId: "file", messageId: "42" }]);
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0]!.source, f.source);
  assert.equal(f.sent[0]!.file.data.toString(), "file bytes"); assert.equal(f.sent[0]!.file.caption, "Requested report");
  assert.equal(f.sent[0]!.file.sessionId, f.session.id);
  await f.service.send(f.token, input); assert.equal(f.sent.length, 1);
  await assert.rejects(f.service.send(f.token, { ...input, caption: "different" }), { statusCode: 409 });
  await assert.rejects(f.service.send(f.token, { ...input, chatId: "somewhere-else" }), { statusCode: 400 });
  const auth = await credential(f.context);
  assert.equal(f.context.instruction.includes(auth.token), false);
  if (process.platform !== "win32") assert.equal((await stat(auth.path)).mode & 0o777, 0o600);
});

test("handoff requests preserve the original turn, but selection changes and terminal turns revoke delivery", async t => {
  const f = await fixture(t);
  const pending = f.store.requestSessionHandoff(f.session.id, "slack:T:C:2.000", false);
  assert.equal(pending.pending, true);
  assert.equal((await f.service.send(f.token, { path: f.path, requestId: "before-transfer" })).status, "sent");
  f.store.completeTurnRoute("turn-a", "completed");
  await assert.rejects(f.service.send(f.token, { path: f.path, requestId: "after-end" }), { statusCode: 409 });
  f.start("turn-b");
  const other = await f.store.upsertDiscoveredSession({ telegramChatId: f.source, codexThreadId: "thread-b", pathKey: f.directory });
  await f.store.setActiveSession(f.source, other.id);
  await assert.rejects(f.service.send(f.token, { path: f.path, requestId: "after-switch" }), { statusCode: 409 });
  assert.equal(f.sent.length, 1);
});

test("a previous turn cannot send into a later turn and terminal cleanup removes credentials", async t => {
  const f = await fixture(t);
  f.store.completeTurnRoute("turn-a", "completed");
  f.store.clearSessionOwnerTurn(f.session.id, "turn-a");
  f.store.recordTurnRoute({ turnId: "later-turn", codexThreadId: f.session.codexThreadId, sessionId: f.session.id,
    bindingId: f.store.getSessionBinding(f.session.id, f.source)!.id, sourceId: f.source });
  await assert.rejects(f.service.send(f.token, { path: f.path, requestId: "old-turn" }), { statusCode: 409 });
  const current = f.service.prepare(f.session, f.source, "later-turn")!;
  const { path, token } = await credential(current);
  assert.equal((await f.service.send(token, { path: f.path, requestId: "later" })).status, "sent");
  f.service.turnSettled(f.session.codexThreadId, "later-turn");
  await assert.rejects(f.service.send(token, { path: f.path, requestId: "ended" }), { statusCode: 401 });
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("unknown upload results and explicit rejections are cached without automatic resends", async t => {
  const f = await fixture(t, "slack:T:C:1.000");
  let attempts = 0;
  f.transport.sendFile = async () => { attempts++; throw new Error("socket closed"); };
  const input = { path: f.path, requestId: "unknown" };
  assert.equal((await f.service.send(f.token, input)).status, "unknown");
  assert.equal((await f.service.send(f.token, input)).status, "unknown");
  assert.equal(attempts, 1);
  f.transport.sendFile = async () => { throw new FileSendRejected("missing_scope"); };
  assert.deepEqual(await f.service.send(f.token, { ...input, requestId: "rejected" }),
    { status: "failed", platform: "slack", error: "missing_scope" });
});

test("a stale turn route cannot send after ownership moves to a different platform", async t => {
  const f = await fixture(t);
  f.store.completeTurnRoute("turn-a", "completed");
  f.store.clearSessionOwnerTurn(f.session.id, "turn-a");
  assert.equal(f.store.requestSessionHandoff(f.session.id, "slack:T:C:9.000", true).owned, true);
  // A stale producer must not authorize delivery using only its original route.
  f.store.recordTurnRoute({ turnId: "turn-a", sessionId: f.session.id, codexThreadId: f.session.codexThreadId,
    bindingId: f.store.getSessionBinding(f.session.id, f.source)!.id, sourceId: f.source });
  await assert.rejects(f.service.send(f.token, { path: f.path, requestId: "after-transfer" }), { statusCode: 409 });
  assert.equal(f.sent.length, 0);
});

test("only readable bounded regular files are uploaded", async t => {
  const f = await fixture(t);
  for (const [path, statusCode] of [[f.directory, 400], [join(f.directory, "missing"), 400]] as const) {
    await assert.rejects(f.service.send(f.token, { path, requestId: `bad-${statusCode}-${path.length}` }), { statusCode });
  }
  const handle = await open(f.path, "r+"); await handle.truncate(OUTGOING_FILE_MAX_BYTES + 1); await handle.close();
  await assert.rejects(f.service.send(f.token, { path: f.path, requestId: "oversize" }), { statusCode: 413 });
  assert.equal(f.sent.length, 0);
});

test("the local API and command client deliver files without a Web connection or a destination argument", async t => {
  const f = await fixture(t);
  const server = new AgentFileServer(f.service);
  const url = await server.start();
  f.service.close(); f.service.configure(url, fileDeliveryCommand(resolve("scripts/send-file.mjs")));
  const context = f.service.prepare(f.session, f.source, "turn-a")!;
  const auth = await credential(context);
  const post = (body: unknown, headers = {}) => fetch(url, { method: "POST", headers: {
    "content-type": "application/json", authorization: `Bearer ${auth.token}`, ...headers }, body: JSON.stringify(body) });
  t.after(() => server.stop());
  assert.equal((await post({ path: f.path, requestId: "cross-origin" }, { origin: "http://evil.invalid" })).status, 403);
  assert.equal((await post({ path: f.path, requestId: "wrong-auth" }, { authorization: "Bearer invalid" })).status, 401);
  assert.equal((await post({ path: f.path, requestId: "destination", channelId: "C-other" })).status, 400);
  assert.equal((await fetch(url)).status, 404);
  const result = await new Promise<{ code: number | null; text: string; error: string }>((done, reject) => {
    const child = spawn(process.execPath, [resolve("scripts/send-file.mjs"), "--context", auth.path,
      "--path", f.path, "--request-id", "cli-1", "--caption", "File from Codex"]);
    let text = "", error = "";
    child.stdout.on("data", chunk => { text += chunk; }); child.stderr.on("data", chunk => { error += chunk; });
    child.on("error", reject); child.on("close", code => done({ code, text, error }));
  });
  assert.equal(result.code, 0, result.error); assert.equal(JSON.parse(result.text).status, "sent");
  assert.equal(result.text.includes(auth.token), false); assert.equal(f.sent.length, 1);
  const repeat = await post({ path: f.path, requestId: "cli-1", caption: "File from Codex" });
  assert.equal(repeat.status, 200); assert.equal(f.sent.length, 1);
});

test("normal and steered existing-session inputs receive usable current file-delivery context", async t => {
  const f = await fixture(t);
  f.store.completeTurnRoute("turn-a", "completed"); f.store.clearSessionOwnerTurn(f.session.id, "turn-a");
  const active = new Map<string, string>();
  let instruction = "", steeredInstruction = "";
  const incoming = new IncomingTurnService({ store: f.store, fileDelivery: f.service, turnRouteQueue: new KeyedQueue(),
    inFlightTurnIdByThread: active, lastUserInputBySession: new Map(), rememberNotificationSession: () => {},
    getSessionDirectory: () => f.directory, beginPreparation: () => ({ finish: () => {} }),
    isStaleActiveTurnError: () => false, isMissingRuntimeThreadError: () => false, isActiveWriterConflictError: () => false,
    codexClient: { sendTurn: async (_thread: string, _text: string, _cwd: string, options: {
      additionalContext: Record<string, { value: string }> }) => {
      instruction = options.additionalContext["bridge.file-delivery"]!.value; return { turnId: "new-turn" };
    }, steerTurn: async (_thread: string, _turn: string, text: string, parts: unknown, _assert: unknown, _timeout: unknown,
      context: Record<string, { value: string }>) => {
      assert.equal(text, "Also send the file"); assert.equal(parts, undefined);
      steeredInstruction = context["bridge.file-delivery"]!.value; return { turnId: "new-turn" };
    } } as never
  } as ConstructorParameters<typeof IncomingTurnService>[0]);
  await incoming.route(f.session, { telegramChatId: f.source, telegramMessageId: "new-input", text: "Send the report" });
  const auth = await credential({ instruction } as FileDeliveryContext);
  assert.equal((await f.service.send(auth.token, { path: f.path, requestId: "from-new-turn" })).status, "sent");
  await incoming.route(f.session, { telegramChatId: f.source, telegramMessageId: "steer-input", text: "Also send the file" });
  assert.equal(steeredInstruction, instruction);
  assert.equal((await f.service.send(auth.token, { path: f.path, requestId: "from-steer" })).status, "sent");
});

test("command quoting keeps POSIX and PowerShell path arguments intact", () => {
  assert.equal(quoteFileCommandArgument("/tmp/a'b.txt", "darwin"), "'/tmp/a'\\''b.txt'");
  assert.equal(quoteFileCommandArgument("D:\\a'b.txt", "win32"), "'D:\\a''b.txt'");
});
