import assert from "node:assert/strict";
import test from "node:test";
import { Bot, GrammyError, HttpError } from "grammy";
import { startTelegramPolling } from "../src/telegram/polling.js";
import { logger } from "../src/logging/logger.js";

logger.configureOutput({ console: "none", file: false });
const botInfo = { id: 123, is_bot: true as const, first_name: "Bridge", username: "bridge_test" };
const flush = () => new Promise(setImmediate);

function fixture(request: (method: string, attempt: number) => void) {
  const bot = new Bot("123:test"), calls: string[] = [];
  bot.api.config.use(async (_previous, method, _payload, signal) => {
    calls.push(method);
    request(method, calls.filter(value => value === method).length);
    if (method === "getUpdates") return new Promise((_resolve, reject) => {
      const abort = () => reject(new Error("Polling stopped"));
      if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    });
    return { ok: true, result: method === "getMe" ? botInfo : true } as never;
  });
  return { bot, calls };
}

for (const method of ["getMe", "deleteWebhook"]) {
  test(`${method} network failure stops after three attempts without starting polling`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const failure = new HttpError("private", Object.assign(new Error("private"), { code: "ETIMEDOUT" }));
    const f = fixture(value => { if (value === method) throw failure; });
    const rejected = assert.rejects(startTelegramPolling(f.bot), error => error === failure);
    await flush();
    assert.equal(f.calls.filter(value => value === method).length, 1);
    t.mock.timers.tick(1000); await flush();
    assert.equal(f.calls.filter(value => value === method).length, 2);
    t.mock.timers.tick(2000); await rejected;
    assert.equal(f.calls.filter(value => value === method).length, 3);
    assert.equal(f.calls.includes("getUpdates"), false);
  });
}

test("startup recovers getMe network and deleteWebhook server failures, then polls normally", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture((method, attempt) => {
    if (attempt !== 1) return;
    if (method === "getMe") throw new HttpError("private", new Error("private"));
    if (method === "deleteWebhook") throw new GrammyError("server", { ok: false, error_code: 503, description: "Unavailable" }, method, {});
  });
  const starting = startTelegramPolling(f.bot);
  await flush(); t.mock.timers.tick(1000); await flush(); t.mock.timers.tick(1000);
  const runtime = await starting;
  t.after(() => runtime.stop());
  await flush();
  assert.equal(f.bot.botInfo.username, "bridge_test");
  assert.equal(f.calls.filter(value => value === "getMe").length, 2);
  assert.equal(f.calls.filter(value => value === "deleteWebhook").length, 2);
  assert.equal(f.calls.includes("getUpdates"), true);
  await runtime.stop();
});

for (const failure of [
  new GrammyError("unauthorized", { ok: false, error_code: 401, description: "Unauthorized" }, "getMe", {}),
  new Error("Programming error"),
  new GrammyError("rate limited", { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 60 } }, "getMe", {})
]) {
  test(`startup immediately propagates nonretryable or long-backoff errors: ${failure.name}`, async () => {
    const f = fixture(() => { throw failure; });
    await assert.rejects(startTelegramPolling(f.bot), error => error === failure);
    assert.deepEqual(f.calls, ["getMe"]);
  });
}

test("startup honors short server-directed retry waits before a successful retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture((method, attempt) => {
    if (method === "deleteWebhook" && attempt === 1) throw new GrammyError("rate limited", {
      ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 } }, method, {});
  });
  const starting = startTelegramPolling(f.bot);
  await flush(); t.mock.timers.tick(2999); await flush();
  assert.equal(f.calls.filter(value => value === "deleteWebhook").length, 1);
  t.mock.timers.tick(1);
  const runtime = await starting; t.after(() => runtime.stop());
  assert.equal(f.calls.filter(value => value === "deleteWebhook").length, 2);
  await runtime.stop();
});
