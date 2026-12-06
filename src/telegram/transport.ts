import { GrammyError, InputFile, type Bot, type InlineKeyboard } from "grammy";
import { FileSendRejected, type OutgoingFile, type SentFile } from "../bridge/files/types.js";
import type { ActivityDeliveryContext, BridgeMessageOptions, BridgeMessageTransport, BridgeSentMessage } from "../bridge/transport.js";
import { renderLegacyMessage } from "../bridge/messages/legacy-adapter.js";
import type { MessageSpec } from "../bridge/messages/types.js";
import { logger } from "../logging/logger.js";
import { parseTelegramAddress, type TelegramAddress } from "../shared/telegram-address.js";
import { isTelegramRichMessageRejection } from "./errors.js";
import { renderTelegramMessageSpec } from "./message-renderer.js";
import { timeTelegramApi } from "./delivery-timing.js";
import { TelegramApiScheduler, telegramSchedulerFor, telegramDeliveryContext, TelegramDeliveryCancelled } from "./api-scheduler.js";
import { classifyMessageEditError } from "../bridge/messages/edit-result.js";
import { telegramBudgetFor, telegramRefreshPolicy } from "./delivery-budget.js";
import { ActivityCoalescer } from "../bridge/messages/activity-coalescer.js";
import type { BridgeChatPort } from "../bridge/contracts.js";

type TelegramSendOptions = { disable_notification?: boolean; message_thread_id?: number };

/** Production transports must resolve native and Bridge IDs through the same lease. */
export function createTelegramMessageTransport(bot: Bot, formatHtml: (text: string) => string,
  service: Pick<BridgeChatPort, "captureActivityDeliveryContext">): TelegramMessageTransport {
  return new TelegramMessageTransport(bot, formatHtml, undefined, service.captureActivityDeliveryContext?.bind(service));
}

export class TelegramMessageTransport implements BridgeMessageTransport {
  readonly name = "telegram";
  readonly refreshPolicy = telegramRefreshPolicy;
  private readonly activity: ActivityCoalescer;

  waitForBackgroundRefresh(sourceId: string, sessionId: string, signal: AbortSignal): Promise<boolean> {
    return telegramBudgetFor(this.bot).waitForRefresh(sourceId, sessionId, signal);
  }

  constructor(private readonly bot: Bot, private readonly formatHtml: (text: string) => string,
    private readonly scheduler: TelegramApiScheduler = telegramSchedulerFor(bot),
    captureContext?: (source: string, sessionId: string) => Promise<ActivityDeliveryContext | null>) {
    this.activity = new ActivityCoalescer({
      delay: chat => telegramBudgetFor(bot).activityDelay(parseTelegramAddress(chat)!.chatId), captureContext,
      send: (source, spec, options) => this.sendRawSpec(source, spec, options),
      edit: (source, id, spec, options) => this.editRawSpec(source, id, spec, options)
    });
  }

  stop(): Promise<void> { return this.activity.stop(); }

  canHandle(sourceId: string): boolean { return parseTelegramAddress(sourceId) !== null; }

  async sendFile(sourceId: string, file: OutgoingFile, options?: BridgeMessageOptions): Promise<SentFile | null> {
    await this.activity.boundary(sourceId);
    try {
      return await this.write(sourceId, options, async target => {
        const sent = await timeTelegramApi("sendDocument", () => this.bot.api.sendDocument(target.chatId,
          new InputFile(file.data, file.name), { ...this.sendOptions(target, options), caption: file.caption }));
        return { messageId: String(sent.message_id), fileId: sent.document.file_id };
      }, { operation: "send_file", messageKind: "file", sessionId: file.sessionId });
    } catch (error) {
      if (error instanceof GrammyError && error.error_code < 500) {
        throw new FileSendRejected(`Telegram rejected the file (error ${error.error_code}): ${error.description}`);
      }
      throw error;
    }
  }

  async sendMessageSpec(sourceId: string, spec: MessageSpec, options?: BridgeMessageOptions): Promise<BridgeSentMessage | null> {
    return this.activity.send(sourceId, spec, options);
  }

  private async sendRawSpec(sourceId: string, spec: MessageSpec, options?: BridgeMessageOptions): Promise<BridgeSentMessage | null> {
    const rendered = renderTelegramMessageSpec(spec);
    return this.write(sourceId, options, async target => {
      const sendOptions = this.sendOptions(target, options);
      try {
        const sent = await timeTelegramApi("sendRichMessage", () => this.bot.api.sendRichMessage(target.chatId, { markdown: rendered.markdown }, {
          ...sendOptions, reply_markup: rendered.keyboard
        }));
        return { message_id: String(sent.message_id) };
      } catch (error) {
        if (!isTelegramRichMessageRejection(error)) throw error;
        logger.warn("telegram.rich_message_rejected", { operation: "send", chatId: sourceId, description: error.description });
        return this.sendHtmlFallback(target.chatId, spec, rendered.html, rendered.keyboard, sendOptions, options?.canSend);
      }
    }, { operation: "send", messageKind: spec.kind, sessionId: spec.session?.id ?? undefined });
  }

  async sendMessage(sourceId: string, text: string, options?: BridgeMessageOptions): Promise<BridgeSentMessage | null> {
    if (options?.messageSpec) return this.sendMessageSpec(sourceId, options.messageSpec, options);
    await this.activity.boundary(sourceId);
    const html = options?.textFormat === "html";
    return this.write(sourceId, options, async target => {
      const sent = await timeTelegramApi("sendMessage", () => this.bot.api.sendMessage(target.chatId, html ? options.formattedText ?? this.formatHtml(text) : text, {
        ...this.sendOptions(target, options), parse_mode: html ? "HTML" : undefined
      }));
      return { message_id: String(sent.message_id) };
    }, { operation: "send" });
  }

  async editMessageText(sourceId: string, messageId: string, text: string, options?: BridgeMessageOptions): Promise<boolean> {
    if (options?.messageSpec) return this.editMessageSpec(sourceId, messageId, options.messageSpec, options);
    if (this.activity.has(sourceId, messageId) || this.activity.isLogical(messageId)) return false;
    const html = options?.textFormat === "html";
    return this.edit(sourceId, options, async target => {
      await timeTelegramApi("editMessageText", () => this.bot.api.editMessageText(target.chatId, Number(messageId), html ? options.formattedText ?? this.formatHtml(text) : text, {
        parse_mode: html ? "HTML" : undefined
      }));
      return true;
    }, { operation: "edit" });
  }

  async editMessageSpec(sourceId: string, messageId: string, spec: MessageSpec, options?: BridgeMessageOptions): Promise<boolean> {
    return this.activity.edit(sourceId, messageId, spec, options);
  }

  private async editRawSpec(sourceId: string, messageId: string, spec: MessageSpec, options?: BridgeMessageOptions): Promise<boolean> {
    const rendered = renderTelegramMessageSpec(spec);
    return this.edit(sourceId, options, async target => {
      // Edits identify an existing message in the physical chat; no topic field is accepted.
      const editOptions = { disable_notification: options?.disable_notification, reply_markup: rendered.keyboard };
      try {
        await timeTelegramApi("editMessageText", () => this.bot.api.editMessageText(target.chatId, Number(messageId), { markdown: rendered.markdown }, editOptions));
        return true;
      } catch (error) {
        if (!isTelegramRichMessageRejection(error)) throw error;
        logger.warn("telegram.rich_message_rejected", { operation: "edit", chatId: sourceId, messageId, description: error.description });
        if (await options?.canSend?.() === false) return false;
        try {
          await timeTelegramApi("editMessageText", () => this.bot.api.editMessageText(target.chatId, Number(messageId), rendered.html, { ...editOptions, parse_mode: "HTML" }));
        } catch (fallbackError) {
          if (!isTelegramRichMessageRejection(fallbackError)) throw fallbackError;
          if (await options?.canSend?.() === false) return false;
          await timeTelegramApi("editMessageText", () => this.bot.api.editMessageText(target.chatId, Number(messageId), renderLegacyMessage(spec), editOptions));
        }
        return true;
      }
    }, { operation: "edit", messageKind: spec.kind, sessionId: spec.session?.id ?? undefined });
  }

  async deleteMessage(sourceId: string, messageId: string): Promise<boolean> {
    return this.activity.remove(sourceId, messageId, async physicalId => await this.write(sourceId, undefined, async target => {
      await timeTelegramApi("deleteMessage", () => this.bot.api.deleteMessage(target.chatId, Number(physicalId))); return true;
    }, { operation: "delete" }) ?? false);
  }

  async clearMessageActions(sourceId: string, messageId: string, _text?: string, _contentBlocks?: unknown[]): Promise<boolean> {
    void _text; void _contentBlocks;
    if (this.activity.isPlainActivity(sourceId, messageId)) return true;
    const physicalId = this.activity.physicalId(sourceId, messageId);
    if (this.activity.isLogical(messageId) && !physicalId) return false;
    return this.edit(sourceId, undefined, async target => {
      await timeTelegramApi("editMessageReplyMarkup", () => this.bot.api.editMessageReplyMarkup(target.chatId, Number(physicalId ?? messageId), { reply_markup: undefined })); return true;
    }, { operation: "clear_actions" });
  }

  async sendTyping(sourceId: string, options?: Pick<BridgeMessageOptions, "canSend">): Promise<void> {
    if (!this.refreshPolicy.typingEnabled) return;
    await this.write(sourceId, options, target => timeTelegramApi("sendChatAction", () => this.bot.api.sendChatAction(target.chatId, "typing", {
      ...(target.topicId === null ? {} : { message_thread_id: target.topicId })
    })), { operation: "typing" });
  }

  private sendOptions(target: TelegramAddress, options?: BridgeMessageOptions): TelegramSendOptions {
    return {
      ...(options?.disable_notification === undefined ? {} : { disable_notification: options.disable_notification }),
      ...(target.topicId === null ? {} : { message_thread_id: target.topicId })
    };
  }

  private async edit(sourceId: string, options: BridgeMessageOptions | undefined,
    operation: (target: TelegramAddress) => Promise<boolean>, context: { operation: string; messageKind?: string; sessionId?: string }): Promise<boolean> {
    return await this.write(sourceId, options, async target => {
      try { return await operation(target); }
      catch (error) {
        if (classifyMessageEditError(error) === "synced") return true;
        throw error;
      }
    }, context) ?? false;
  }

  private write<T>(sourceId: string, options: BridgeMessageOptions | undefined,
    operation: (target: TelegramAddress) => Promise<T>,
    context: { operation: string; messageKind?: string; sessionId?: string } = { operation: "write" }): Promise<T | null> {
    const target = parseTelegramAddress(sourceId);
    if (!target) throw new Error("Invalid Telegram source address.");
    return this.scheduler.run(target.chatId, async () => {
      // Queuing and server-directed backoff may outlive a revocable delivery lease.
      if (options?.deliverySignal?.aborted || await options?.canSend?.() === false) return null;
      try {
        return await telegramDeliveryContext.run({ canSend: options?.canSend, signal: options?.deliverySignal, onRateDeferred: options?.onRateDeferred,
          metadata: { sourceId, topicId: target.topicId, sessionId: context.sessionId, messageKind: context.messageKind, operation: context.operation }
        }, () => operation(target));
      } catch (error) {
        if (error instanceof TelegramDeliveryCancelled || options?.deliverySignal?.aborted) return null;
        if (options?.onRateDeferred && error instanceof GrammyError && error.error_code === 429 &&
          error.parameters.retry_after && error.parameters.retry_after > 0) {
          telegramBudgetFor(this.bot).observeRateLimit(target.chatId, error.parameters.retry_after);
          options.onRateDeferred();
          return null;
        }
        throw error;
      }
    }, { ...context, chatId: sourceId, topicId: target.topicId });
  }

  private async sendHtmlFallback(chatId: string, spec: MessageSpec, html: string, keyboard: InlineKeyboard | undefined,
    options: TelegramSendOptions, canSend?: () => Promise<boolean>): Promise<BridgeSentMessage | null> {
    if (await canSend?.() === false) return null;
    try {
      const sent = await timeTelegramApi("sendMessage", () => this.bot.api.sendMessage(chatId, html, { ...options, parse_mode: "HTML", reply_markup: keyboard }));
      return { message_id: String(sent.message_id) };
    } catch (error) {
      if (!isTelegramRichMessageRejection(error)) throw error;
      if (await canSend?.() === false) return null;
      const sent = await timeTelegramApi("sendMessage", () => this.bot.api.sendMessage(chatId, renderLegacyMessage(spec), { ...options, reply_markup: keyboard }));
      return { message_id: String(sent.message_id) };
    }
  }
}
