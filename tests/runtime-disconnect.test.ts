import assert from "node:assert/strict";
import test from "node:test";
import { BridgeService } from "../src/bridge/service.js";
import type { RuntimeState } from "../src/bridge/runtime/controller.js";
import type { AppServerNotification, CodexAppServerClient } from "../src/codex/client.js";
import { BridgeStore } from "../src/store/index.js";
import { logger } from "../src/logging/logger.js";
import { testConfig } from "./bridge-test-config.js";

logger.configureOutput({ console: "none", file: false });

function fixture(t: test.TestContext) {
  const store = new BridgeStore(":memory:");
  let receive!: (notification: AppServerNotification) => void;
  const client = {
    onNotification: (listener: typeof receive) => { receive = listener; return () => {}; },
    onApprovalRequest: () => () => {}, onUserInputRequest: () => () => {}
  } as unknown as CodexAppServerClient;
  const service = new BridgeService(testConfig(":memory:"), store, client);
  // The Bridge facade exposes these existing lifecycle injection seams to integration tests.
  const lifecycle = service as unknown as { runtimeState: RuntimeState; attachCodexListeners(): void };
  lifecycle.attachCodexListeners();
  t.after(async () => { await service.shutdown(); store.close(); });
  return { lifecycle, receive: (params: unknown) => receive({ method: "bridge/connection/lost", params }),
    reconnect: () => receive({ method: "bridge/runtime/reconnected" }) };
}

test("expected closure is disconnected, informational and idempotent across lifecycle states", async t => {
  const info: string[] = [], warnings: string[] = [];
  t.mock.method(logger, "info", (event: string) => { info.push(event); });
  t.mock.method(logger, "warn", (event: string) => { warnings.push(event); });
  const f = fixture(t);
  for (const state of ["connected", "connecting", "disconnecting", "failed", "disconnected"] as const) {
    f.lifecycle.runtimeState = state;
    f.receive({ expected: true });
    assert.equal(f.lifecycle.runtimeState, "disconnected");
    f.receive({ expected: true });
    assert.equal(f.lifecycle.runtimeState, "disconnected");
  }
  assert.equal(info.filter(event => event === "bridge.runtime.disconnected").length, 10);
  assert.equal(warnings.includes("bridge.runtime.connection_lost"), false);
  f.reconnect();
  assert.equal(f.lifecycle.runtimeState, "connected");
  await new Promise(setImmediate);
});

test("unexpected or legacy closure retains failed state and warning semantics", async t => {
  const warnings: string[] = [];
  t.mock.method(logger, "warn", (event: string) => { warnings.push(event); });
  const f = fixture(t);
  for (const params of [{ expected: false, taskMayContinue: true }, {}]) {
    f.lifecycle.runtimeState = "connected";
    f.receive(params);
    assert.equal(f.lifecycle.runtimeState, "failed");
    f.reconnect();
    assert.equal(f.lifecycle.runtimeState, "connected");
  }
  assert.equal(warnings.filter(event => event === "bridge.runtime.connection_lost").length, 2);
  await new Promise(setImmediate);
});
