import assert from "node:assert/strict";
import test from "node:test";
import { CodexAppServerClient } from "../src/codex/client.js";
import type { AppConfig } from "../src/config/index.js";
import { logger } from "../src/logging/logger.js";

test("inbound retry diagnostics retain identity before dispatch without logging the error payload", { timeout: 10_000 }, async t => {
  const params = { threadId: "thread", turnId: "turn", willRetry: true,
    error: { message: "Reconnecting... 1/5", codexErrorInfo: "serverOverloaded",
      additionalDetails: "Public capacity reason", internal: "private instruction" } };
  const diagnostics: Record<string, unknown>[] = [];
  t.mock.method(logger, "info", (event: string, details?: Record<string, unknown>) => {
    if (event === "codex.notification" && details?.method === "error") diagnostics.push(details);
  });
  const script = `
    const readline = require('node:readline');
    const send = value => console.log(JSON.stringify(value));
    readline.createInterface({input: process.stdin}).on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'initialize') send({id:request.id,result:{userAgent:'fixture/0.172.0'}});
      else if (request.method === 'initialized') send({method:'error',params:${JSON.stringify(params)}});
      else if (request.id !== undefined) send({id:request.id,result:{}});
    });
  `;
  const client = new CodexAppServerClient({ codexTransport: "stdio", codexAppServerCommand: process.execPath,
    codexAppServerArgs: ["-e", script], codexSkillExtraRoots: [] } as unknown as AppConfig);
  t.after(() => client.close());
  const received = new Promise<void>(resolve => client.onNotification(notification => {
    if (notification.method !== "error") return;
    assert.equal(diagnostics.length, 1, "receipt is logged before listeners process the error");
    assert.deepEqual(notification.params, params);
    resolve();
  }));
  await client.connect();
  await received;
  assert.deepEqual(diagnostics[0], { method: "error", threadId: "thread", turnId: "turn", retrying: true,
    stage: "error", messageChars: 19, detailCount: 2, detailChars: 39 });
  assert.doesNotMatch(JSON.stringify(diagnostics), /Public capacity reason|private instruction|Reconnecting|additionalDetails/);
});
