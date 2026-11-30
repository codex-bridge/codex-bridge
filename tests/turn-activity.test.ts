import assert from "node:assert/strict";
import test from "node:test";
import { TurnActivityTracker } from "../src/codex/turn-activity.js";

const start = (id = "turn", threadId = "thread") => ({ method: "turn/started", params: { threadId, turn: { id } } });
const finish = (id = "turn", status = "completed", threadId = "thread") => ({ method: "turn/completed", params: { threadId, turn: { id, status } } });
const item = (type = "contextCompaction", turnId = "turn", threadId = "thread") => ({
  method: "item/completed", params: { threadId, turnId, item: { id: "item", type } }
});

test("standalone compaction is recognized only after successful turn completion, once", () => {
  const tracker = new TurnActivityTracker();
  assert.equal(tracker.observe(start()), false);
  assert.equal(tracker.observe(item()), false);
  assert.equal(tracker.observe(finish()), true);
  assert.equal(tracker.observe(finish()), false);
});

test("ordinary work before or after compaction prevents a compaction-only classification", () => {
  for (const sequence of [[item("commandExecution"), item()], [item(), item("reasoning")], [item(), item("futureItem")]]) {
    const tracker = new TurnActivityTracker(); tracker.observe(start());
    for (const event of sequence) tracker.observe(event);
    assert.equal(tracker.observe(finish()), false);
  }
});

test("failed, interrupted, unfinished and unobserved compactions are not reported as successful", () => {
  for (const status of ["failed", "interrupted"]) {
    const tracker = new TurnActivityTracker(); tracker.observe(start()); tracker.observe(item());
    assert.equal(tracker.observe(finish("turn", status)), false);
  }
  const tracker = new TurnActivityTracker(); tracker.observe(start());
  tracker.observe({ ...item(), method: "item/started" });
  assert.equal(tracker.observe(finish()), false);
  tracker.observe(item());
  assert.equal(tracker.observe(finish()), false, "missing lifecycle evidence does not invent a new compact turn");
});

test("replacement turns, parallel sessions and runtime resets isolate activity", () => {
  const tracker = new TurnActivityTracker(); tracker.observe(start()); tracker.observe(item());
  tracker.observe(start("next"));
  tracker.observe(item("contextCompaction", "turn"));
  assert.equal(tracker.observe(finish()), false, "late completion cannot consume the replacement turn");
  tracker.observe(start("parallel", "other")); tracker.observe(item("contextCompaction", "parallel", "other"));
  assert.equal(tracker.observe(finish("next")), false);
  assert.equal(tracker.observe(finish("parallel", "completed", "other")), true);
  tracker.observe(start()); tracker.observe(item()); tracker.clear();
  assert.equal(tracker.observe(finish()), false);
});
