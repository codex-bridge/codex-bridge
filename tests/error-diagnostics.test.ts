import assert from "node:assert/strict";
import test from "node:test";
import { GrammyError, HttpError } from "grammy";
import { errorDiagnostics } from "../src/logging/error-diagnostics.js";

test("network diagnostics retain SDK cause codes without messages, URLs, tokens or payloads", () => {
  const secret = "PRIVATE_TOKEN_AND_BODY";
  const socket = Object.assign(new Error(`https://api.example/${secret}`), { code: "ECONNRESET" });
  const fetch = new TypeError(secret, { cause: socket });
  const error = Object.assign(new HttpError(secret, fetch), { payload: { text: secret }, url: secret });
  const diagnostic = errorDiagnostics(error);
  assert.deepEqual(diagnostic, { type: "HttpError", causes: [{ type: "TypeError", causes: [{ type: "Error", code: "ECONNRESET" }] }] });
  assert.equal(JSON.stringify(diagnostic).includes(secret), false);
});

test("API rejection diagnostics retain status and retry hints without the SDK request body", () => {
  const error = new GrammyError("PRIVATE_MESSAGE", { ok: false, error_code: 429, description: "PRIVATE_DESCRIPTION",
    parameters: { retry_after: 3 } }, "sendMessage", { text: "PRIVATE_BODY", token: "PRIVATE_TOKEN" });
  assert.deepEqual(errorDiagnostics(error), { type: "GrammyError", statusCode: 429, retryAfterSeconds: 3 });
});

test("cause cycles, large aggregates and hostile error objects have bounded, nonthrowing diagnostics", () => {
  const loop = new Error("private"); loop.cause = loop;
  assert.deepEqual(errorDiagnostics(loop), { type: "Error" });
  const aggregate = new AggregateError(Array.from({ length: 100 }, () => new AggregateError(
    Array.from({ length: 100 }, () => new Error("private")), "private")), "private");
  const value = errorDiagnostics(aggregate);
  const count = (item: typeof value): number => 1 + (item.causes ?? []).reduce((sum, child) => sum + count(child), 0);
  assert.ok(count(value) <= 6);
  assert.ok(JSON.stringify(value).length < 1000);
  assert.deepEqual(errorDiagnostics({ get name() { throw new Error("private"); } }), { type: "Unknown" });
  assert.deepEqual(errorDiagnostics("private"), { type: "Unknown" });
  assert.deepEqual(errorDiagnostics({ name: "https://private", code: "token-secret" }), { type: "Unknown" });
});
