import assert from "node:assert/strict";
import test from "node:test";
import type { KnownBlock } from "@slack/types";
import type { WebClient } from "@slack/web-api";

import { emptyPhaseAggregate } from "../src/bridge/progress/lifecycle.js";
import { createProgressPhaseSummarySpec } from "../src/bridge/renderers/progress.js";
import { renderLegacyMessage } from "../src/bridge/messages/legacy-adapter.js";
import type { MessageSpec } from "../src/bridge/messages/types.js";
import type { ProgressPhaseMessageRecord } from "../src/shared/types.js";
import { renderSlackMessageSpec, renderSlackMessageSpecChunks } from "../src/slack/message-renderer.js";
import { SlackMessageTransport } from "../src/slack/transport.js";

function summary(overrides: Partial<ProgressPhaseMessageRecord> = {}): MessageSpec {
  const record: ProgressPhaseMessageRecord = {
    id: "phase-1", sessionId: "session-1", codexThreadId: "thread-1", turnId: "turn-1",
    phaseSeq: 1, phaseKind: "run", sourceId: "slack:T:C", platformMessageId: "1.0001",
    directory: "/workspace/project", text: "", updateCount: 0, aggregate: emptyPhaseAggregate(),
    state: "phase_complete", failureReason: null, deliveryState: "pending", correctionMessageId: null,
    startedAt: 1, finishedAt: 2, updatedAt: 2,
    ...overrides
  };
  return createProgressPhaseSummarySpec({ directory: record.directory, record });
}

function contextText(blocks: KnownBlock[]): string {
  return blocks.map((block) => {
    assert.equal(block.type, "context");
    if (block.type !== "context") throw new Error("Expected context block");
    return block.elements.map((element) => {
      assert.equal(element.type, "plain_text");
      if (element.type !== "plain_text") throw new Error("Expected literal text");
      assert.equal(element.emoji, false);
      assert.ok(Array.from(element.text).length <= 3_000);
      return element.text;
    }).join("");
  }).join("");
}

test("Slack activity uses one context with a separator only when it has a body", () => {
  const title = "Run · .../_inbox/story-agent-lab";
  for (const body of [[], [{ type: "text" as const, text: "Run ×10 · Succeeded ×10" }]]) {
    const spec: MessageSpec = { ...summary(), title, body };
    const before = structuredClone(spec);
    assert.deepEqual(renderSlackMessageSpec("slack:T:C", spec, null), [{
      type: "context", elements: [{ type: "plain_text", emoji: false,
        text: body.length ? "Run · .../_inbox/story-agent-lab ·\nRun ×10 · Succeeded ×10" : title }]
    }]);
    assert.deepEqual(spec, before);
  }
});

test("Slack activity chunk limits include the added title separator", () => {
  const spec = { ...summary(), title: "Run", body: [{ type: "text" as const, text: "x".repeat(46) }] };
  const chunks = renderSlackMessageSpecChunks(spec, 50);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.map((chunk) => chunk.body.map((part) => "text" in part ? part.text : "").join("")).join(""), "x".repeat(46));
  for (const chunk of chunks) {
    const text = contextText(renderSlackMessageSpec("slack:T:C", chunk, null));
    assert.ok(text.startsWith("Run ·\n"));
    assert.ok(text.length <= 50);
  }
});

test("Slack phase summaries keep titles, ordered details and failures in subdued context", () => {
  const aggregate = emptyPhaseAggregate();
  aggregate.run = { updates: 2, succeeded: 1, failed: 1 };
  aggregate.operations = [
    { name: "basic-memory.bm_read", count: 1 },
    { name: "basic-memory.bm_edit", count: 1, failed: true }
  ];
  aggregate.fileEdits = [{
    itemId: "edit-1", status: "completed", files: [
      { path: "/workspace/project/README.md", added: 8, removed: 1, lineStatsAvailable: true },
      { path: "/workspace/project/docs/next-actions.md", added: 4, removed: 0, lineStatsAvailable: true }
    ]
  }];
  const cases = [
    { phaseKind: "run" as const, expected: ["Run · /workspace/project",
      "Run ×3 · Succeeded ×2 · Failed ×1",
      "Reason: timeout", "Task continued"] },
    { phaseKind: "called" as const, expected: ["Called · /workspace/project",
      "basic-memory.bm_read ×1 → basic-memory.bm_edit ×1 (failed)", "Error: timeout"] },
    { phaseKind: "edited" as const, expected: ["Edited · /workspace/project",
      "README.md (+8 -1)", "docs/next-actions.md (+4 -0)"] }
  ];
  for (const { phaseKind, expected } of cases) {
    const spec = summary({ aggregate, phaseKind,
      state: phaseKind === "edited" ? "phase_complete" : "step_failed", failureReason: "timeout" });
    const blocks = renderSlackMessageSpec("slack:T:C", spec, null);
    assert.equal(blocks.length, 1);
    assert.equal(contextText(blocks), `${expected[0]} ·\n${expected.slice(1).join("\n")}`);
    assert.equal(renderLegacyMessage(spec), expected.join("\n"));
  }
});

test("normalized phase semantics distinguish compressible work from preserved notices", () => {
  for (const phaseKind of ["run", "called", "edited", "explored", "viewed", "thinking"] as const) {
    assert.equal(summary({ phaseKind }).activityGroup, "worklog", phaseKind);
  }
  for (const phaseKind of ["hook", "waiting", "review", "plan", "system", "other"] as const) {
    assert.equal(summary({ phaseKind }).activityGroup, "status", phaseKind);
  }
});

test("Slack context preserves literal punctuation, newlines and Unicode within text limits", () => {
  const spec = { ...summary(), title: "Edited · /workspace/<project>&_*",
    body: [{ type: "text" as const, text: "file_*<&>.md (+8 -1)\n" + "🧪".repeat(6_500) }] };
  const blocks = renderSlackMessageSpec("slack:T:C", spec, null);
  assert.equal(blocks.length, 3);
  assert.equal(contextText(blocks), `${spec.title} ·\n${spec.body[0]!.text}`);

  const chunks = renderSlackMessageSpecChunks({ ...spec,
    body: [{ type: "text", text: "line_*<&>\n".repeat(2_000) }] });
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const rendered = contextText(renderSlackMessageSpec("slack:T:C", chunk, null));
    assert.equal(rendered, renderLegacyMessage({ ...chunk, title: `${chunk.title} ·` }));
    assert.ok(rendered.length <= 12_000);
  }
});

test("Slack send and changed edit keep the full summary in Activity fallback text", async t => {
  const requests: Array<Record<string, unknown>> = [];
  const request = async (payload: Record<string, unknown>) => {
    requests.push(payload);
    return { channel: "C", ts: "1.0001" };
  };
  const client = { chat: { postMessage: request, update: request } } as unknown as WebClient;
  const transport = new SlackMessageTransport(client);
  t.after(() => transport.stop());
  const spec = summary();
  const updated = { ...spec, body: [{ type: "text" as const, text: "Run ×2 · Succeeded ×2" }] };
  await transport.sendMessageSpec("slack:T:C", spec);
  await transport.editMessageSpec("slack:T:C", "1.0001", updated);
  assert.equal(requests.length, 2);
  for (const [index, payload] of requests.entries()) {
    const count = index + 1;
    assert.equal(payload.text, `Run · /workspace/project\nRun ×${count} · Succeeded ×${count}`);
    assert.equal((payload.blocks as KnownBlock[]).length, 1);
    assert.equal(contextText(payload.blocks as KnownBlock[]), `Run · /workspace/project ·\nRun ×${count} · Succeeded ×${count}`);
  }
});

test("Slack updates this process's standalone rich-text cards after a definite block mismatch", async t => {
  const requests: Array<Record<string, unknown>> = [];
  const client = { chat: {
    update: async (payload: Record<string, unknown>) => {
      requests.push(payload);
      if ((payload.blocks as KnownBlock[])[0]?.type === "context") {
        throw Object.assign(new Error("block_mismatch"), { data: { error: "block_mismatch" } });
      }
      return { ok: true };
    },
    postMessage: async () => ({ channel: "C", ts: "old-card" }),
    delete: async () => assert.fail("must not delete the old card")
  } } as unknown as WebClient;
  const spec = summary();
  const transport = new SlackMessageTransport(client); t.after(() => transport.stop());
  await transport.sendMessageSpec("slack:T:C", { ...spec, presentation: undefined });
  assert.equal(await transport.editMessageSpec("slack:T:C", "old-card", spec), true);
  assert.equal(requests.length, 2);
  for (const payload of requests) {
    assert.equal(payload.ts, "old-card");
    assert.equal(payload.text, renderLegacyMessage(spec));
  }
  assert.equal((requests[1]!.blocks as KnownBlock[])[0]?.type, "markdown");
});

test("Slack does not apply the standalone fallback to unknown failures or normal replies", async t => {
  for (const code of ["request_timeout", "block_mismatch"]) {
    let attempts = 0;
    const error = Object.assign(new Error(code), { data: { error: code } });
    const client = { chat: { postMessage: async () => ({ channel: "C", ts: "old-card" }),
      update: async () => { attempts++; throw error; } } } as unknown as WebClient;
    const spec = code === "block_mismatch" ? { ...summary(), presentation: undefined } : summary();
    const transport = new SlackMessageTransport(client); t.after(() => transport.stop());
    await transport.sendMessageSpec("slack:T:C", { ...spec, presentation: undefined });
    await assert.rejects(transport.editMessageSpec("slack:T:C", "old-card", spec), error);
    assert.equal(attempts, 1);
  }
});

test("Slack activity retains code formatting without creating native Markdown blocks", () => {
  const spec = { ...summary(), body: [
    { type: "text" as const, text: "src/a.ts (+1 -1)" },
    { type: "code" as const, text: "@@\n-old\n+<new>&" },
    { type: "text" as const, text: "src/b.ts (+1 -0)" },
    { type: "code" as const, text: "&".repeat(800) }
  ] };
  const blocks = renderSlackMessageSpec("slack:T:C", spec, null);
  assert.ok(blocks.every((block) => block.type === "context" || block.type === "section"));
  assert.equal(contextText([blocks[0]!]), "Run · /workspace/project ·\nsrc/a.ts (+1 -1)");
  assert.deepEqual(blocks[1], {
    type: "section", text: { type: "mrkdwn", text: "```\n@@\n-old\n+&lt;new&gt;&amp;\n```", verbatim: true }
  });
  assert.equal(contextText([blocks[2]!]), "src/b.ts (+1 -0)");
  for (const block of blocks) {
    if (block.type === "section") assert.ok(block.text.text.length <= 3_000);
  }
  const fenced = { ...spec, body: [{ type: "code" as const, text: "literal ``` source" }] };
  assert.equal(contextText(renderSlackMessageSpec("slack:T:C", fenced, null)),
    "Run · /workspace/project ·literal ``` source");
});
