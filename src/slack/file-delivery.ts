import type { WebClient } from "@slack/web-api";
import { FileSendRejected, type OutgoingFile, type SentFile } from "../bridge/files/types.js";
import type { SlackDeliveryTarget, SlackThreadRecoveryResult } from "./thread-delivery.js";
import { slackApiCall } from "./api-call.js";
import { timeSlackApi } from "./delivery-timing.js";

function rejectedCode(error: unknown): string | null {
  const data = (error as { data?: { ok?: boolean; error?: unknown } } | null)?.data;
  return data?.ok === false && typeof data.error === "string" && /^[a-z_]{1,80}$/.test(data.error) ? data.error : null;
}

/** Upload bytes privately, then recheck route and publish to the current thread. */
export async function sendSlackFile(client: WebClient, sourceId: string, file: OutgoingFile, context: {
  target: () => SlackDeliveryTarget;
  canSend?: () => Promise<boolean>;
  recover: (target: SlackDeliveryTarget) => Promise<SlackThreadRecoveryResult>;
}): Promise<SentFile | null> {
  let published = false;
  try {
    if (await context.canSend?.() === false) return null;
    const upload = await slackApiCall(() => timeSlackApi("files.getUploadURLExternal", () =>
      client.files.getUploadURLExternal({ filename: file.name, length: file.data.length })));
    if (!upload.ok || !upload.upload_url || !upload.file_id) throw new Error("Slack did not confirm the upload reservation.");
    if (await context.canSend?.() === false) return null;
    const response = await timeSlackApi("files.uploadBytes", () => fetch(upload.upload_url!, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(file.data)
    }));
    await response.body?.cancel();
    if (!response.ok) throw new FileSendRejected(`Slack file transfer failed (HTTP ${response.status}). No file was shared.`);
    const publish = async (target: SlackDeliveryTarget) => {
      if (await context.canSend?.() === false) return false;
      const result = await slackApiCall(() => timeSlackApi("files.completeUploadExternal", () =>
        client.files.completeUploadExternal({ files: [{ id: upload.file_id!, title: file.name }],
          channel_id: target.channelId, ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
          initial_comment: file.caption })));
      if (!result.ok || !result.files?.some(item => item.id === upload.file_id)) throw new Error("Slack did not confirm the shared file.");
      published = true;
      return true;
    };
    let target = context.target();
    try {
      if (!await publish(target)) return null;
    } catch (error) {
      if (rejectedCode(error) !== "thread_not_found" || !target.threadTs) throw error;
      const replacement = await context.recover(target);
      if (!replacement || replacement === "pending") throw new FileSendRejected("The Slack thread is unavailable. File delivery was not completed.");
      target = replacement;
      if (!await publish(target)) return null;
    }
    // Upload completion may precede share metadata. An unconfirmed destination
    // remains unknown rather than triggering a second, potentially duplicate upload.
    const info = await timeSlackApi("files.info", () => client.files.info({ file: upload.file_id! }));
    const shares = info.file?.shares;
    const entries = [...(shares?.private?.[target.channelId] ?? []), ...(shares?.public?.[target.channelId] ?? [])];
    const shared = entries.find(entry => target.threadTs ? entry.thread_ts === target.threadTs : !entry.thread_ts);
    if (!shared) throw new Error(`Slack has not confirmed the file destination for ${sourceId}.`);
    return { fileId: upload.file_id, ...(shared.ts ? { messageId: shared.ts } : {}) };
  } catch (error) {
    const code = rejectedCode(error);
    if (!published && code && !["internal_error", "fatal_error", "request_timeout", "service_unavailable"].includes(code)) {
      throw new FileSendRejected(code === "missing_scope" ? "Slack file delivery requires files:write. Add the scope and reinstall the app."
        : `Slack rejected file delivery (${code}).`);
    }
    throw error;
  }
}
