import assert from "node:assert/strict";
import test from "node:test";

import { APP_SERVER_PROTOCOL_EVIDENCE } from "../src/codex/protocol-evidence.js";
import { getMessageCoverage } from "../src/codex/protocol-coverage.js";
import {
  APP_SERVER_METHODS,
  APP_SERVER_PROTOCOL_PROBE,
  getAppServerMethodCapability
} from "../src/codex/protocol-registry.js";

test("Codex 0.177.3 inventory covers the generated protocol and independent runtime discovery", () => {
  const evidence = APP_SERVER_PROTOCOL_EVIDENCE;
  assert.equal(APP_SERVER_PROTOCOL_PROBE.codexCliVersion, "0.177.3");
  assert.equal(evidence.version, "0.177.3");
  assert.equal(evidence.includesExperimental, true);
  assert.equal(evidence.schemaMethods.request.length, 197);
  assert.equal(evidence.schemaMethods.serverRequest.length, 10);
  assert.equal(evidence.schemaMethods.notification.length, 90);
  assert.equal(evidence.schemaItemTypes.length, 19);
  assert.deepEqual(evidence.runtimeRequests, evidence.schemaMethods.request);
  for (const [kind, methods] of Object.entries(evidence.schemaMethods)) {
    for (const method of methods) {
      assert.ok(APP_SERVER_METHODS.some((entry) => entry.method === method && entry.kind === kind), method);
    }
  }
  // Only these reads have response validation; enumeration is not functional certification.
  assert.deepEqual(Object.keys(evidence.liveVerification).sort(), [
    "configRequirements/read", "modelProvider/capabilities/read", "server/diagnostics"
  ]);
  for (const verification of Object.values(evidence.liveVerification)) {
    assert.equal(verification.version, "0.177.3");
    assert.equal(verification.scenario, "read-only capabilities");
  }
});

test("experimental sample deltas are excluded from conversation output", () => {
  const method = "thread/sample/textDelta";
  assert.equal(getAppServerMethodCapability(method)?.kind, "notification");
  assert.equal(getMessageCoverage("notification", method)?.disposition, "ignored");
});

test("provider reads are integrated while unrelated experimental operations remain catalogued", () => {
  for (const [method, group, status] of [
    ["modelProvider/list", "models", "used"],
    ["modelProvider/config/write", "config", "restricted"],
    ["account/securitySetup/read", "account", "available"],
    ["account/voiceSettings/read", "account", "available"],
    ["account/voiceSettings/write", "account", "restricted"],
    ["fs/createUniqueDirectory", "filesystem", "restricted"],
    ["thread/environment/attach", "thread", "restricted"],
    ["thread/metadata/list", "thread", "available"],
    ["thread/prepareApprovedPlan", "thread", "restricted"]
  ] as const) {
    const capability = getAppServerMethodCapability(method)!;
    assert.equal(capability.kind, "request");
    assert.equal(capability.group, group);
    assert.equal(capability.status, status);
    assert.equal(capability.evidence.generatedType, true);
    assert.equal(capability.evidence.runtime, "listed");
    assert.deepEqual(capability.evidence.productionReferences, method === "modelProvider/list" ? ["src/codex/provider-api.ts"] : []);
    assert.equal(capability.evidence.liveVerification, null);
  }
});

test("account, sampling, memory and guardian requests are classified without claiming integration", () => {
  for (const [method, group] of [
    ["account/gcp/setup", "account"],
    ["accountSession/list", "account"],
    ["accountSession/switch", "account"],
    ["thread/sample", "thread"],
    ["thread/sample/cancel", "thread"],
    ["thread/memory/read", "memory"],
    ["thread/guardianReview", "approval"],
    ["feedback/save", "feedback"]
  ] as const) {
    const capability = getAppServerMethodCapability(method)!;
    assert.ok(capability, method);
    assert.equal(capability.kind, "request");
    assert.equal(capability.group, group);
    assert.equal(capability.status, method === "feedback/save" ? "available" : "restricted");
    assert.equal(capability.evidence.generatedType, true);
    assert.equal(capability.evidence.runtime, "listed");
    assert.deepEqual(capability.evidence.productionReferences, []);
    assert.equal(capability.evidence.liveVerification, null);
  }
});

test("section membership is scheduling metadata without implementing sections or claiming runtime verification", () => {
  const capability = getAppServerMethodCapability("thread/section/changed")!;
  assert.equal(capability.kind, "notification");
  assert.equal(capability.group, "events");
  assert.equal(capability.evidence.generatedType, true);
  assert.equal(capability.evidence.runtime, "notChecked");
  assert.deepEqual(capability.evidence.productionReferences, ["src/bridge/notifications/delivery-effect.ts"]);
  assert.equal(capability.evidence.liveVerification, null);
});
