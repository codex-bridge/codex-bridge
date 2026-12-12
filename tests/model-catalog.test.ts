import assert from "node:assert/strict";
import test from "node:test";
import { CodexAppServerClient } from "../src/codex/client.js";

function catalogClient(pages: unknown[], config?: { model?: string | null }) {
  const requests: unknown[] = [];
  const client = Object.assign(Object.create(CodexAppServerClient.prototype) as CodexAppServerClient, {
    connect: async () => {},
    isSharedDaemon: () => true,
    requestKnownMethod: async (method: string, params: unknown) => {
      if (method === "config/read" && config) return { config };
      assert.equal(method, "model/list");
      requests.push(params);
      assert.ok(requests.length <= pages.length, "unexpected extra request");
      return pages[requests.length - 1];
    }
  });
  return { client, requests };
}

test("snapshots prefer configured models and re-read Codex defaults across pages on later turns", async () => {
  const config: { model: string | null } = { model: "explicit" };
  const { client, requests } = catalogClient([
    { data: [{ model: "first" }], nextCursor: "more" },
    { data: [{ model: "default", displayName: "Default label", isDefault: true }] },
    { data: [{ id: "changed", isDefault: true }] }
  ], config);
  const read = () => client.readCodexConfigSnapshot("/project");
  assert.equal((await read()).model, "explicit");
  assert.equal(requests.length, 0);
  config.model = null;
  assert.equal((await read()).model, "default");
  assert.equal((await read()).model, "changed");
  assert.equal(requests.length, 3);
});

test("snapshots never guess a model from incomplete, hidden or conflicting defaults", async () => {
  for (const pages of [
    [{ data: [{ model: "first" }] }],
    [{ data: [{ model: "hidden", hidden: true, isDefault: true }] }],
    [{ data: [{ displayName: "Label", isDefault: true }] }],
    [{ data: [{ model: "one", isDefault: true }, { model: "two", isDefault: true }] }],
    [{ data: [{ model: "one", isDefault: true }], nextCursor: "next" }, {}]
  ]) {
    const { client } = catalogClient(pages, {});
    await assert.rejects(client.readCodexConfigSnapshot("/project"), /unique visible default/);
  }
});

test("model catalog follows pages and preserves server capabilities and defaults", async () => {
  const { client, requests } = catalogClient([
    { data: [{ model: "first" }, { model: "hidden", hidden: true }], nextCursor: "page2" },
    { data: [{ model: "first" }, {
      model: "latest", isDefault: true, defaultReasoningEffort: "ultra",
      supportedReasoningEfforts: [{ reasoningEffort: "max" }, { reasoningEffort: "ultra" }],
      inputModalities: ["text", "image", "audio"],
      serviceTiers: [{ id: "priority", name: "Fast", description: "Faster responses" }],
      defaultServiceTier: "priority", modelSpecialty: "coding", multiAgentVersion: "v2",
      availabilityNux: { message: "Available now" },
      upgradeInfo: { model: "replacement", retirementAt: 1800000000 }
    }], nextCursor: null }
  ]);
  const catalog = await client.readModelCatalog();
  assert.deepEqual(requests, [{ includeHidden: false }, { includeHidden: false, cursor: "page2" }]);
  assert.equal(catalog?.defaultModel, "latest");
  assert.deepEqual(catalog?.visibleModels, ["first", "latest"]);
  assert.equal(catalog?.availableCount, 2);
  const model = catalog!.models[1]!;
  assert.equal(model.defaultReasoningEffort, "ultra");
  assert.deepEqual(model.supportedReasoningEfforts, ["max", "ultra"]);
  assert.deepEqual(model.inputModalities, ["text", "image", "audio"]);
  assert.deepEqual(model.serviceTiers, [{ id: "priority", name: "Fast", description: "Faster responses" }]);
  assert.equal(model.defaultServiceTier, "priority");
  assert.equal(model.modelSpecialty, "coding");
  assert.equal(model.multiAgentVersion, "v2");
  assert.equal(model.availabilityMessage, "Available now");
  assert.deepEqual(model.upgradeInfo, { model: "replacement", retirementAt: 1800000000 });
  assert.equal(catalog!.models[0]!.defaultServiceTier, null);
});

test("model catalog rejects repeated cursors instead of hanging or returning a partial catalog", async () => {
  const { client } = catalogClient([
    { data: [{ model: "first" }], nextCursor: "loop" },
    { data: [], nextCursor: "loop" }
  ]);
  assert.equal(await client.readModelCatalog(), null);
});

test("a repeated model marked default on a later page retains one consistent entry", async () => {
  const { client } = catalogClient([
    { data: [{ model: "one" }], nextCursor: "more" },
    { data: [{ model: "one", isDefault: true }] }
  ]);
  const catalog = await client.readModelCatalog();
  assert.equal(catalog?.defaultModel, "one");
  assert.deepEqual(catalog?.visibleModels, ["one"]);
  assert.equal(catalog?.models[0]?.isDefault, true);
});

test("model catalog rejects malformed later pages", async () => {
  const { client } = catalogClient([{ data: [], nextCursor: "next" }, {}]);
  assert.equal(await client.readModelCatalog(), null);
});
