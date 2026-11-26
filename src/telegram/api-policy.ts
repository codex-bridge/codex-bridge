import type { Bot } from "grammy";
import { setTelegramBudget, telegramBudgetFor, type TelegramDeliveryBudget, type TelegramWriteRecord } from "./delivery-budget.js";
import { telegramDeliveryContext, TelegramDeliveryCancelled } from "./api-scheduler.js";

export type TelegramApiOptions = { budget?: TelegramDeliveryBudget };
const budgetedMethods = new Set(["sendRichMessage", "sendMessage", "sendDocument", "editMessageText", "editMessageReplyMarkup", "deleteMessage", "sendChatAction"]);

/** Long polling keeps its own timeout. Writes never retry an unknown outcome. */
export function configureTelegramApi(bot: Bot, timeoutMs = 10_000, options: TelegramApiOptions = {}): void {
  if (options.budget) setTelegramBudget(bot, options.budget);
  const budget = telegramBudgetFor(bot);
  bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "getUpdates") return previous(method, payload, signal);
    const controller = new AbortController();
    // The runner uses a legacy AbortSignal, so forward cancellation explicitly
    // rather than passing it to the native AbortSignal.any.
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const delivery = telegramDeliveryContext.getStore();
    if (delivery?.signal?.aborted) abort();
    else delivery?.signal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let record: TelegramWriteRecord | null = null;
    try {
      const chatId = "chat_id" in payload ? String(payload.chat_id) : null;
      if (controller.signal.aborted || await delivery?.canSend?.() === false) throw new TelegramDeliveryCancelled();
      if (chatId && budgetedMethods.has(method)) {
        const topicId = "message_thread_id" in payload && typeof payload.message_thread_id === "number" ? payload.message_thread_id : null;
        const metadata = { sourceId: topicId === null ? chatId : `telegram:${chatId}:${topicId}`, topicId,
          operation: method === "editMessageReplyMarkup" ? "clear_actions" : method === "deleteMessage" ? "delete"
            : method === "editMessageText" ? "edit" : method === "sendChatAction" ? "typing" : "send",
          ...delivery?.metadata, method,
          messageId: "message_id" in payload && typeof payload.message_id === "number" ? String(payload.message_id) : undefined };
        if (delivery?.onRateDeferred && !delivery.started) {
          record = budget.tryAdmit(chatId, metadata);
          if (!record) { delivery.onRateDeferred(); throw new TelegramDeliveryCancelled(); }
        } else record = await budget.acquire(chatId, controller.signal, metadata);
        // An admitted write finishes its known format fallback in place. Starting
        // over at the rejected format would otherwise prevent fallback forever.
        if (delivery) delivery.started = true;
      }
      if (controller.signal.aborted || await delivery?.canSend?.() === false) throw new TelegramDeliveryCancelled();
      // Waiting for quota is not a network timeout.
      timer = setTimeout(() => controller.abort(new Error("Telegram API request timed out; outcome may be unknown.")),
        method === "sendDocument" ? Math.max(timeoutMs, 120_000) : timeoutMs);
      timer.unref();
      if (record) budget.markStarted(record);
      const response = await previous(method, payload, controller.signal as unknown as typeof signal);
      if (record) budget.finish(record, response.ok ? "succeeded" : "rejected",
        response.ok ? null : response.error_code, response.ok ? null : response.parameters?.retry_after ?? null);
      if (record && response.ok && typeof response.result === "object" && response.result !== null && "message_id" in response.result) {
        record.messageId = String(response.result.message_id);
      }
      if (chatId && !response.ok && response.error_code === 429) budget.observeRateLimit(chatId, response.parameters?.retry_after ?? 0);
      return response;
    } catch (error) {
      if (record) {
        const code = (error as { error_code?: unknown } | null)?.error_code;
        budget.finish(record, record.startedAt === null ? "cancelled" : typeof code === "number" ? "rejected" : "unknown",
          typeof code === "number" ? code : null);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      delivery?.signal?.removeEventListener("abort", abort);
    }
  });
}
