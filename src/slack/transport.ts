import type { KnownBlock } from "@slack/types";
import { WebClient } from "@slack/web-api";

import type {
  BridgeMessageOptions,
  BridgeMessageTransport,
  BridgeSentMessage,
  ActivityDeliveryContext
} from "../bridge/transport.js";
import { renderLegacyMessage } from "../bridge/messages/legacy-adapter.js";
import type { MessageSpec } from "../bridge/messages/types.js";
import { logger } from "../logging/logger.js";
import { buildSlackButton } from "./buttons.js";
import { renderSlackMessageSpec } from "./message-renderer.js";
import { messageTransportPlatform } from "../shared/source-address.js";
import { SlackThreadDelivery } from "./thread-delivery.js";
import { withCurrentSlackThread, type SlackContinuations } from "./continuations.js";
import { KeyedQueue } from "../shared/keyed-queue.js";
import type { InteractionContext } from "../bridge/interactions/types.js";
import { performance } from "node:perf_hooks";
import { timeSlackApi, timeSlackDelivery, type SlackDeliveryOperation } from "./delivery-timing.js";
import { sendSlackFile } from "./file-delivery.js";
import type { OutgoingFile, SentFile } from "../bridge/files/types.js";
import { ActivityCoalescer } from "../bridge/messages/activity-coalescer.js";

type SlackChatRef = {
  channelId: string;
  teamId: string;
  threadTs: string | null;
};

type SlackActionButton = {
  callback_data?: string;
  text?: string;
  url?: string;
};

export function buildSlackChatId(input: {
  channelId: string;
  teamId: string;
  threadTs?: string | null;
}): string {
  const threadSuffix = input.threadTs ? `:${encodeURIComponent(input.threadTs)}` : "";
  return `slack:${input.teamId}:${input.channelId}${threadSuffix}`;
}

export function parseSlackChatId(chatId: string): SlackChatRef | null {
  const match = /^slack:([^:]+):([^:]+)(?::(.+))?$/.exec(chatId);
  if (!match) {
    return null;
  }
  return {
    teamId: match[1] ?? "",
    channelId: match[2] ?? "",
    threadTs: match[3] ? decodeURIComponent(match[3]) : null
  };
}

export class SlackMessageTransport implements BridgeMessageTransport {
  readonly name = "slack";
  readonly refreshPolicy = { typingEnabled: false, progressMode: "summary", workingIntervalMs: 30_000 } as const;
  private readonly delivery: SlackThreadDelivery;
  private readonly activity: ActivityCoalescer;
  private readonly endpointQueue = new KeyedQueue();

  constructor(
    private readonly client: WebClient,
    private readonly callbackSecret: string | null = null,
    private readonly continuations?: SlackContinuations,
    captureContext?: (source: string, sessionId: string) => Promise<ActivityDeliveryContext | null>
  ) { this.delivery = new SlackThreadDelivery(client, continuations ? {
    recover: (chatId, target, sessionId) => continuations.recover(chatId, target, sessionId),
    sent: (chatId, target, messageId) => continuations.remember(chatId, target, messageId),
    replaced: (chatId, oldId, newId) => continuations.replaced(chatId, oldId, newId),
    reserveReplacement: (chatId, messageId) => continuations.reserveReplacement(chatId, messageId),
    rejectReplacement: (chatId, messageId) => continuations.rejectReplacement(chatId, messageId)
  } : undefined);
    this.activity = new ActivityCoalescer({ delay: () => 0, captureContext,
      send: (source, spec, options) => this.sendRawText(source, renderLegacyMessage(spec), { ...options, messageSpec: spec }),
      edit: (source, id, spec, options) => this.editRawText(source, id, renderLegacyMessage(spec), { ...options, messageSpec: spec }) });
  }

  async stop(): Promise<void> { await this.activity.stop(); await this.endpointQueue.drain(); }

  resolveConversationId(chatId: string): string {
    return this.continuations?.resolveSource(chatId) ?? chatId;
  }

  normalizeInteraction(context: InteractionContext): InteractionContext | null {
    if (this.continuations && !this.continuations.isCurrentSurface(context.surfaceId)) {
      logger.info("slack.callback.retired_surface", { surfaceId: context.surfaceId });
      return null;
    }
    return { ...context, conversationId: this.resolveConversationId(context.conversationId),
      surfaceId: this.resolveConversationId(context.surfaceId) };
  }

  private inConversation<T>(chatId: string, name: SlackDeliveryOperation,
    operation: (sourceId: string) => Promise<T>, spec?: MessageSpec, queuedAt = performance.now()): Promise<T> {
    const sourceId = this.resolveConversationId(chatId);
    const run = () => timeSlackDelivery({ chatId: sourceId, operation: name, queuedAt, queued: Boolean(this.continuations),
      messageKind: spec?.kind, messageLabel: spec?.title.split(" · ", 1)[0] }, () => operation(sourceId));
    return this.continuations ? this.endpointQueue.run(sourceId, run) : run();
  }

  private target(chatId: string): SlackChatRef {
    const ref = this.requireSlackChatRef(chatId);
    return { ...ref, ...this.continuations?.target(chatId) };
  }

  canHandle(chatId: string): boolean {
    return messageTransportPlatform(chatId) === "slack";
  }

  async sendFile(chatId: string, file: OutgoingFile, options?: BridgeMessageOptions): Promise<SentFile | null> {
    await this.activity.boundary(this.resolveConversationId(chatId));
    return this.inConversation(chatId, "send_file", sourceId => sendSlackFile(this.client, sourceId, file, {
      target: () => this.target(sourceId), canSend: options?.canSend,
      recover: target => this.continuations?.recover(sourceId, target, file.sessionId) ?? Promise.resolve(null)
    }));
  }

  async sendMessageSpec(
    chatId: string,
    messageSpec: MessageSpec,
    options?: BridgeMessageOptions
  ): Promise<BridgeSentMessage | null> {
    return this.activity.send(this.resolveConversationId(chatId), messageSpec, { ...options, queuedAt: performance.now() });
  }

  async sendMessage(
    chatId: string,
    text: string,
    options?: BridgeMessageOptions
  ): Promise<BridgeSentMessage | null> {
    if (options?.messageSpec) return this.sendMessageSpec(chatId, options.messageSpec, options);
    options = { ...options, queuedAt: performance.now() };
    await this.activity.boundary(this.resolveConversationId(chatId));
    return this.sendRawText(chatId, text, options);
  }

  private async sendRawText(chatId: string, text: string, options?: BridgeMessageOptions): Promise<BridgeSentMessage | null> {
    return this.inConversation(chatId, "send", async (sourceId) => {
      const ref = this.target(sourceId);
      return this.delivery.send(sourceId, ref, { text, blocks: this.buildBlocks(sourceId, text, options) }, options);
    }, options?.messageSpec, options?.queuedAt);
  }

  async editMessageText(
    chatId: string,
    messageId: string,
    text: string,
    options?: BridgeMessageOptions
  ): Promise<boolean> {
    if (options?.messageSpec) return this.editMessageSpec(chatId, messageId, options.messageSpec, options);
    const source = this.resolveConversationId(chatId);
    if (this.activity.has(source, messageId) || this.activity.isLogical(messageId)) return false;
    return this.editRawText(source, messageId, text, options);
  }

  private async editRawText(chatId: string, messageId: string, text: string, options?: BridgeMessageOptions): Promise<boolean> {
    return this.inConversation(chatId, "edit", async (sourceId) => {
      const ref = this.target(sourceId);
      const mapped = this.continuations?.message(sourceId, messageId);
      const updatedOptions = options?.messageSpec ? { ...options,
        messageSpec: withCurrentSlackThread(options.messageSpec, ref.threadTs) } : options;
      const content = { text: updatedOptions?.messageSpec ? renderLegacyMessage(updatedOptions.messageSpec) : text,
        blocks: this.buildBlocks(sourceId, text, updatedOptions) };
      const edit = (blocks: KnownBlock[] | undefined) => this.delivery.edit(sourceId, ref, mapped?.messageId ?? messageId,
        { ...content, blocks }, updatedOptions, mapped?.replace);
      try {
        return await edit(content.blocks);
      } catch (error) {
        // Slack rejects converting old native Markdown/rich-text cards to context.
        // Keep the original message and synchronize its content in its existing format.
        const code = (error as { data?: { error?: string } } | null)?.data?.error;
        if (code !== "block_mismatch" || updatedOptions?.messageSpec?.presentation !== "activity") throw error;
        const legacySpec = { ...updatedOptions.messageSpec, presentation: undefined };
        return edit(renderSlackMessageSpec(sourceId, legacySpec, this.callbackSecret));
      }
    }, options?.messageSpec, options?.queuedAt);
  }

  async editMessageSpec(
    chatId: string,
    messageId: string,
    messageSpec: MessageSpec,
    options?: BridgeMessageOptions
  ): Promise<boolean> {
    return this.activity.edit(this.resolveConversationId(chatId), messageId, messageSpec, { ...options, queuedAt: performance.now() });
  }

  async deleteMessage(chatId: string, messageId: string): Promise<boolean> {
    return this.activity.remove(this.resolveConversationId(chatId), messageId, id => this.deleteRawMessage(chatId, id));
  }

  private async deleteRawMessage(chatId: string, messageId: string): Promise<boolean> {
    return this.inConversation(chatId, "delete", async (sourceId) => {
      const ref = this.target(sourceId);
      const mapped = this.continuations?.message(sourceId, messageId);
      if (mapped?.replace) return false;
      await timeSlackApi("chat.delete", () => this.client.chat.delete({ channel: ref.channelId, ts: mapped?.messageId ?? messageId }));
      return true;
    });
  }

  async clearMessageActions(
    chatId: string,
    messageId: string,
    text?: string,
    contentBlocks?: unknown[]
  ): Promise<boolean> {
    const source = this.resolveConversationId(chatId);
    if (this.activity.isPlainActivity(source, messageId)) return true;
    const physicalId = this.activity.physicalId(source, messageId);
    if (this.activity.isLogical(messageId) && !physicalId) return false;
    messageId = physicalId ?? messageId;
    return this.inConversation(chatId, "clear_actions", async (sourceId) => {
      const ref = this.target(sourceId);
      const mapped = this.continuations?.message(sourceId, messageId);
      if (mapped?.replace) return false;
      messageId = mapped?.messageId ?? messageId;
      const startedAt = Date.now();
      const preservedBlocks = contentBlocks?.filter((block): block is KnownBlock =>
        typeof block === "object" && block !== null && "type" in block && block.type !== "actions"
      );
      const hasCallbackBlocks = contentBlocks !== undefined;
      const blocks: KnownBlock[] = hasCallbackBlocks
        ? preservedBlocks ?? []
        : text !== undefined
          ? this.buildContentBlocks(text)
          : [];
      await timeSlackApi("chat.update", () => this.client.chat.update(text !== undefined
        ? {
            channel: ref.channelId,
            ts: messageId,
            text,
            blocks
          }
        : {
            channel: ref.channelId,
            ts: messageId,
            blocks
          }));
      logger.info("slack.message.actions_clear", {
        channelId: ref.channelId,
        chatId,
        messageId,
        preservedText: text !== undefined,
        contentBlocksRestored: blocks.length,
        contentBlocksSource: hasCallbackBlocks
          ? "callback"
          : text !== undefined
            ? "rebuild"
            : "empty",
        threadTs: ref.threadTs,
        elapsedMs: Date.now() - startedAt
      });
      return true;
    });
  }

  async sendTyping(): Promise<void> {
    // Slack has no chat typing API equivalent for bots.
  }

  async updateConversationSession(chatId: string, messageSpec: MessageSpec): Promise<void> {
    chatId = this.resolveConversationId(chatId);
    const ref = this.requireSlackChatRef(chatId);
    if (!ref.threadTs) return;
    try {
      await this.editMessageSpec(chatId, ref.threadTs, { ...messageSpec, surface: "session-status", actions: [] });
    } catch (error) {
      // State-only refreshes never create a continuation; actual content triggers it.
      logger.info("slack.session.parent_update_skipped", { chatId,
        error: error instanceof Error ? error.message : String(error) });
    }
  }

  private requireSlackChatRef(chatId: string): SlackChatRef {
    const ref = parseSlackChatId(chatId);
    if (!ref) {
      throw new Error(`Invalid Slack chat id: ${chatId}`);
    }
    return ref;
  }

  private buildBlocks(chatId: string, text: string, options?: BridgeMessageOptions): KnownBlock[] | undefined {
    if (options?.messageSpec) {
      return this.truncateBlocks(renderSlackMessageSpec(chatId, options.messageSpec, this.callbackSecret));
    }
    // COMPATIBILITY(MESSAGE_FACTORY): legacy text-only callers still require inferred common actions.
    const quickActionBlock = this.shouldRenderQuickActions(text)
      ? this.buildActionBlock(chatId, [
        { text: "Go", callback_data: "quick:go" },
        { text: "Next", callback_data: "quick:next" },
        { text: "Help", callback_data: "quick:help" }
      ], 99)
      : null;
    const workingInterruptBlock = this.shouldRenderWorkingInterruptAction(text)
      ? this.buildActionBlock(chatId, [
        { text: "Interrupt", callback_data: "quick:interrupt" }
      ], 97)
      : null;

    const contentBlocks = this.buildContentBlocks(text);
    return this.truncateBlocks([
      ...contentBlocks,
      ...(quickActionBlock ? [quickActionBlock] : []),
      ...(workingInterruptBlock ? [workingInterruptBlock] : [])
    ]);
  }

  private buildContentBlocks(text: string): KnownBlock[] {
    const lines = text.trim()
      .split(/\n/)
      .map((line) => line.trimEnd())
      .filter((line) => !this.isSessionMenuHeading(line));
    if (lines.length === 0 || !lines.some((line) => line.trim())) {
      return [];
    }
    const firstLine = lines[0]?.trim() ?? "";

    if (
      firstLine === "Codex" ||
      firstLine.startsWith("Codex · ") ||
      firstLine === "Codex account" ||
      firstLine.startsWith("Codex account · ") ||
      firstLine.startsWith("Actions · ")
    ) {
      const headerBlocks = this.buildPlainTextBlocks(`**${firstLine}**`);
      const bodyLines = lines.slice(1).filter((line) => !this.isQuickActionsLine(line));
      const secondLine = bodyLines[0]?.trim() ?? "";
      if (secondLine === "Sessions" || secondLine.startsWith("Sections · ")) {
        return [
          ...headerBlocks,
          ...this.buildContentBlocks(bodyLines.join("\n"))
        ];
      }
      return this.buildPlainTextBlocks([
        `**${firstLine}**`,
        ...bodyLines
      ].join("\n"));
    }
    if (firstLine === "Sessions") {
      if (lines[1]?.trim() === "Choose a directory.") {
        return this.buildTitledBlocks("Choose a directory", lines.slice(2));
      }
      return this.buildTitledBlocks("Sessions", lines.slice(1));
    }
    if (firstLine.startsWith("Sections · ")) {
      return this.buildTitledBlocks("Sections", [
        `Directory: ${firstLine.slice("Sections · ".length)}`,
        ...lines.slice(1)
      ]);
    }
    if (firstLine.startsWith("Working · ")) {
      return this.buildPlainTextBlocks([
        `**Working**${firstLine.slice("Working".length)}`,
        ...lines.slice(1)
      ].join("\n"));
    }
    if (this.isTranscriptHeaderLine(firstLine)) {
      return this.buildPlainTextBlocks([
        `**${firstLine}**`,
        ...lines.slice(1)
      ].join("\n"));
    }
    if (this.isBoldOnlyLine(firstLine)) {
      return this.buildKeyValueBlocks(this.stripBold(firstLine), lines.slice(1));
    }
    if (firstLine.startsWith("Switched to ") || firstLine.startsWith("Created and switched to ")) {
      return this.buildTitledBlocks(firstLine, lines.slice(1));
    }

    return this.buildPlainTextBlocks(text);
  }

  private buildTitledBlocks(title: string, lines: string[]): KnownBlock[] {
    return this.buildPlainTextBlocks([
      `**${title}**`,
      ...lines.map((line) => line.trim()).filter(Boolean)
    ].join("\n"));
  }

  private buildKeyValueBlocks(title: string, lines: string[]): KnownBlock[] {
    const bodySections: string[] = [`*${this.escapeSlackText(title)}*`];
    const spacedSections = title === "Codex status";
    let bodyLines: string[] = [];
    const flushBodyLines = () => {
      if (bodyLines.length === 0) {
        return;
      }
      bodySections.push(bodyLines.join("\n"));
      bodyLines = [];
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      if (this.isBoldOnlyLine(line)) {
        flushBodyLines();
        const currentSection = this.stripBold(line);
        bodySections.push(`*${this.escapeSlackText(currentSection)}*`);
        continue;
      }
      const keyValueLine = this.toSlackKeyValueLine(line);
      if (keyValueLine) {
        bodyLines.push(keyValueLine);
        if (bodyLines.length === 12) {
          flushBodyLines();
        }
        continue;
      }
      flushBodyLines();
      bodySections.push(this.toSlackMrkdwn(line));
    }
    flushBodyLines();
    return [{
      type: "section",
      text: {
        type: "mrkdwn",
        text: this.truncateBlockText(this.joinKeyValueSections(bodySections, spacedSections))
      }
    }];
  }

  private joinKeyValueSections(sections: string[], spacedSections: boolean): string {
    if (!spacedSections) {
      return sections.join("\n");
    }
    return sections.reduce((text, section, index) => {
      if (index === 0) {
        return section;
      }
      const previous = sections[index - 1] ?? "";
      const separator = index === 1 || previous.includes("\n") ? "\n\n" : "\n";
      return `${text}${separator}${section}`;
    }, "");
  }

  private buildPlainTextBlocks(text: string): KnownBlock[] {
    return [this.buildPlainTextSectionBlock(text)];
  }

  private buildPlainTextSectionBlock(text: string): KnownBlock {
    return {
      type: "section",
      text: {
        type: "mrkdwn",
        text: this.truncateBlockText(this.toSlackMrkdwn(text))
      }
    };
  }


  private truncateBlocks(blocks: KnownBlock[]): KnownBlock[] {
    if (blocks.length <= 50) {
      return blocks;
    }
    return [
      ...blocks.slice(0, 49),
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "*More actions hidden*\nUse the text command for items not shown."
        }
      }
    ];
  }


  private isSessionMenuHeading(line: string): boolean {
    if (!this.isBoldOnlyLine(line)) {
      return false;
    }
    const title = this.stripBold(line);
    return title === "Sessions" ||
      title === "Directories" ||
      title === "Sections" ||
      title.startsWith("Sections · ");
  }

  private toSlackKeyValueLine(line: string): string | null {
    const boldField = /^\*\*([^*]+)\*\*\s*(.*)$/.exec(line);
    if (boldField) {
      return `*${this.escapeSlackText(boldField[1] ?? "")}*  ${this.toSlackMrkdwn(boldField[2] ?? "")}`;
    }
    const colonField = /^([^:]{1,32}):\s*(.+)$/.exec(line);
    if (colonField) {
      return `*${this.escapeSlackText(colonField[1] ?? "")}*  ${this.toSlackMrkdwn(colonField[2] ?? "")}`;
    }
    return null;
  }

  private shouldRenderQuickActions(text: string): boolean {
    return text.trim().split(/\n/).some((line) => this.isQuickActionsLine(line));
  }

  private shouldRenderWorkingInterruptAction(text: string): boolean {
    return text.trim().split(/\n/).some((line) => {
      const trimmed = line.trim();
      return trimmed.startsWith("Working · ") && !trimmed.startsWith("Working · Done");
    });
  }

  private isQuickActionsLine(line: string): boolean {
    return /^\/go\s+·\s+\/next\s+·\s+\/help$/.test(line.trim());
  }

  private isTranscriptHeaderLine(line: string): boolean {
    return /^(User|Assistant|Called|Edited|System|Compact started|Compact completed|Codex error|Codex stream error|MCP result) · \S/.test(line.trim());
  }

  private toSlackMrkdwn(text: string): string {
    const slackLinks: string[] = [];
    const codeSpans: string[] = [];
    const stashSlackLink = (link: string): string => {
      const token = `\uE000SLACK_LINK_${slackLinks.length}\uE000`;
      slackLinks.push(link);
      return token;
    };
    const stashCodeSpan = (code: string): string => {
      const token = `\uE000CODE_SPAN_${codeSpans.length}\uE000`;
      codeSpans.push(code);
      return token;
    };
    const protectedText = text
      .replace(/`\s*(<https?:\/\/[^<>\s|]+(?:\|[^<>]+)?>)\s*`/g, (_match, link: string) => stashSlackLink(link))
      .replace(/<https?:\/\/[^<>\s|]+(?:\|[^<>]+)?>/g, (link) => stashSlackLink(link))
      .replace(/`([^`\n]+)`/g, (_match, code: string) => stashCodeSpan(code.trim()));
    return this.escapeSlackText(protectedText)
      .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
      .replace(/\[([^\]]+)\]/g, "`$1`")
      .replace(/\uE000CODE_SPAN_(\d+)\uE000/g, (_match, index: string) => ` \`${codeSpans[Number(index)] ?? ""}\` `)
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\uE000SLACK_LINK_(\d+)\uE000/g, (_match, index: string) => slackLinks[Number(index)] ?? "");
  }

  private escapeSlackText(text: string): string {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  private isBoldOnlyLine(line: string): boolean {
    return /^\*\*[^*]+\*\*$/.test(line.trim());
  }

  private stripBold(text: string): string {
    return text.trim().replace(/^\*\*/, "").replace(/\*\*$/, "");
  }

  private buildActionBlock(
    chatId: string,
    row: SlackActionButton[],
    rowIndex: number
  ): KnownBlock | null {
    const elements = row
      .filter((button) => button.text?.trim() && button.text.trim() !== " ")
      .slice(0, 5)
      .map((button, index) => buildSlackButton({
        chatId,
        label: button.text ?? "Action",
        callbackSecret: this.callbackSecret,
        destination: button.url
          ? { url: button.url }
          : { callback: button.callback_data ?? button.text ?? "" },
        actionId: `bridge_${button.url ? "url" : "callback"}_${rowIndex}_${index}`
      }));
    if (elements.length === 0) {
      return null;
    }
    return {
      type: "actions",
      elements
    };
  }

  private truncateBlockText(text: string): string {
    const normalized = text.trim() || " ";
    if (normalized.length <= 3000) {
      return normalized;
    }
    return `${normalized.slice(0, 2999).trimEnd()}…`;
  }

}
