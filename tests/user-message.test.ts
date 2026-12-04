import assert from "node:assert/strict";
import test from "node:test";
import { extractUserMessageText } from "../src/codex/user-message.js";
import { normalizeFullThreadTurnsPage } from "../src/codex/thread-history.js";
import { CodexThreadApi } from "../src/codex/thread-api.js";

const reply = { questionItemId: '["request_user_input_async","call_fixture",0]', question: "Reconnect the service?", answer: "Open authorization" };
const wrap = (values: unknown) => `<send_user_message_question_reply>\n${JSON.stringify(values)}\n</send_user_message_question_reply>`;
const text = "Question: Reconnect the service?\nAnswer: Open authorization";
const user = (value: string) => ({ id: "user", type: "userMessage", content: [{ type: "text", text: value }] });

test("native user question replies show question and answer without internal routing IDs", () => {
  assert.equal(extractUserMessageText(user(wrap([reply]))), text);
  const second = { questionItemId: "next", question: "Continue?", answer: "Yes\nWith details" };
  assert.equal(extractUserMessageText(user(wrap([reply, second]))), `${text}\n\nQuestion: Continue?\nAnswer: Yes\nWith details`);
  assert.equal(extractUserMessageText(wrap([{ ...reply, answer: "" }])), "Question: Reconnect the service?\nAnswer: ");
});

test("ordinary prose, quoted envelopes and invalid or unknown replies remain intact", () => {
  for (const raw of ["ordinary <text>", `Example:\n${wrap([reply])}`, `\`\`\`xml\n${wrap([reply])}\n\`\`\``,
    wrap([]), wrap({ replies: [reply] }), wrap([{ ...reply, answer: ["Yes"] }]), wrap([{ question: "Q", answer: "A" }]),
    wrap([reply, { unknown: true }]), "<send_user_message_question_reply>{invalid}</send_user_message_question_reply>",
    wrap([reply]).replace("</send_user_message_question_reply>", "")]) {
    assert.equal(extractUserMessageText(user(raw), true), raw);
  }
});

test("mixed content decodes reply parts and preserves the existing attachment policy", () => {
  const item = { content: [{ type: "text", text: wrap([reply]) }, { type: "image", url: "fixture" }, { type: "text", text: "extra text" }] };
  assert.equal(extractUserMessageText(item), `${text}\nextra text`);
  assert.equal(extractUserMessageText(item, true), `${text}\n[Attachment]\nextra text`);
  assert.equal(extractUserMessageText({ content: [{ type: "image" }] }), null);
  assert.equal(extractUserMessageText({ content: [{ type: "image" }] }, true), "[Attachment]");
});

test("full history, recent dialogue and legacy resume share user reply presentation", async () => {
  const wrapped = wrap([reply]);
  const page = { data: [{ id: "turn", status: "completed", items: [user(wrapped), { id: "assistant", type: "agentMessage", text: wrapped }] }], nextCursor: null };
  const full = normalizeFullThreadTurnsPage(page, "thread");
  assert.equal(full.turns[0]!.entries[0]!.kind, "message");
  assert.equal((full.turns[0]!.entries[0] as { text: string }).text, text);
  assert.equal((full.turns[0]!.entries[1] as { text: string }).text, wrapped, "assistant examples are not decoded");
  const api = new CodexThreadApi({ connect: async () => {}, getObservedThreadSettings: () => undefined,
    isUnknownMethodError: () => false, rememberThreadSettings: () => {},
    request: async () => ({ thread: { id: "thread", cwd: "/work" }, initialMessages: [{ role: "user", content: [{ type: "text", text: wrapped }] }] }),
    requestKnownMethod: async () => page });
  assert.equal((await api.listRecentThreadMessages("thread", 5))[0]!.text, text);
  assert.equal((await api.resumeThread("thread")).messages[0]!.text, text);
});
