import { asRecord, extractMessageText, firstString } from "./protocol-utils.js";
import { parseAppFileNotice } from "../shared/user-file-notice.js";

/** Match the App's async-question identity and reply envelope; keep wire IDs out of display text. */
export function createAsyncQuestionReply(messageId: string, questionIndex: number, question: string, answer: string): {
  text: string; inputParts: Array<{ type: "text"; text: string }>;
} {
  const reply = { questionItemId: JSON.stringify(["request_user_input_async", messageId, questionIndex]), question, answer };
  const inputText = `<send_user_message_question_reply>\n${JSON.stringify([reply])}\n</send_user_message_question_reply>`;
  return { text: presentUserText(inputText), inputParts: [{ type: "text", text: inputText }] };
}

/** Decode only the complete, known native question-reply envelope for display.
 * Ordinary prose, quoted examples and unknown payloads keep their original text.
 */
function presentUserText(text: string): string {
  const envelope = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(text);
  if (!envelope) return text;
  try {
    const values: unknown = JSON.parse(envelope[1]!);
    if (!Array.isArray(values) || !values.length) return text;
    const replies: string[] = [];
    for (const value of values) {
      const reply = asRecord(value);
      if (!firstString(reply?.questionItemId) || !firstString(reply?.question) || typeof reply?.answer !== "string") return text;
      replies.push(`Question: ${reply.question}\nAnswer: ${reply.answer}`);
    }
    return replies.join("\n\n");
  } catch {
    return text;
  }
}

/** Shared by live user notifications and both history readers. The live adapter
 * keeps its existing attachment placeholders; history's text-only policy stays.
 */
export function extractUserMessageText(value: unknown, includeAttachments = false): string | null {
  const item = asRecord(value);
  if (Array.isArray(item?.content) && !firstString(item.text, item.content, item.message)) {
    const described = item.content.flatMap(value => {
      const part = asRecord(value);
      return part?.type === "text" && typeof part.text === "string" ? parseAppFileNotice(part.text)?.files ?? [] : [];
    });
    const parts = item.content.map(value => {
      const part = asRecord(value);
      if (includeAttachments && part?.type !== "text") {
        const index = described.findIndex(file =>
          (part?.type === "image" && file.image) ||
          (part?.type === "localImage" && file.image && part.path === file.path) ||
          (part?.type === "mention" && part.path === file.path));
        if (index < 0) return "[Attachment]";
        described.splice(index, 1); // This typed attachment is already represented by the envelope.
        return "";
      }
      const text = includeAttachments ? firstString(part?.text) : extractMessageText({ content: [value] });
      return text ? presentUserText(text) : "";
    }).filter(Boolean);
    return parts.length ? parts.join("\n") : null;
  }
  const text = extractMessageText(value);
  return text ? presentUserText(text) : null;
}
