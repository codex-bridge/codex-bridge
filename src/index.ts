import { BridgeService } from "./bridge/service.js";
import { CodexAppServerClient } from "./codex/client.js";
import { loadConfig } from "./config/index.js";
import { logger } from "./logging/logger.js";
import { errorDiagnostics } from "./logging/error-diagnostics.js";
import { cleanupSlackAttachments } from "./slack/attachments.js";
import { buildSlackBot } from "./slack/bot.js";
import { BridgeStore } from "./store/index.js";
import { buildTelegramBot } from "./telegram/bot.js";
import { createTelegramMessageTransport } from "./telegram/transport.js";
import { startTelegramPolling, type TelegramPolling } from "./telegram/polling.js";
import { WebServer } from "./web/server.js";
import { cleanupWebAttachments } from "./web/attachments.js";
import { cleanupTelegramAttachments } from "./telegram/attachments.js";
import { telegramBudgetFor } from "./telegram/delivery-budget.js";
import { AgentFileServer } from "./bridge/files/server.js";
import { fileURLToPath } from "node:url";
import { fileDeliveryCommand } from "./bridge/files/invocation.js";

async function main(): Promise<void> {
  const config = loadConfig();
  logger.info("app.start", {
    transport: config.codexTransport,
    allowedChatCount: config.telegramAllowedChatIds?.size ?? 0,
    ...(config.slackEnabled && {
      slackEnabled: true,
      slackAllowedChannelCount: config.slackAllowedChannelIds?.size ?? 0
    }),
    webEnabled: Boolean(config.web),
    logFile: logger.getLogFile(),
    codexAppServerCommand: config.codexAppServerCommand,
    codexAppServerArgs: config.codexAppServerArgs
  });
  const store = new BridgeStore(config.bridgeDbFile);
  const codexClient = new CodexAppServerClient(config);
  const service = new BridgeService(config, store, codexClient);
  const bot = config.telegramBotToken ? buildTelegramBot(config, service) : null;
  if (bot) {
    service.registerMessageTransport(createTelegramMessageTransport(bot, (text) => service.formatTelegramHtml(text), service));
  }
  const slack = config.slackEnabled ? buildSlackBot(config, service, store.slackContinuations) : null;
  const web = config.web ? new WebServer({ ...config.web,
    telegramDeliveryHistory: bot ? chatId => telegramBudgetFor(bot).snapshot(chatId) : undefined
  }, service.createWebApi()) : null;
  const agentFiles = bot || slack ? new AgentFileServer(service.fileDelivery) : null;
  if (agentFiles) {
    const endpoint = await agentFiles.start();
    service.fileDelivery.configure(endpoint, fileDeliveryCommand(fileURLToPath(new URL("../scripts/send-file.mjs", import.meta.url))));
    logger.info("app.agent_files.ready");
  }
  let slackAttachmentCleanupTimer: NodeJS.Timeout | null = null;
  let webAttachmentCleanupTimer: NodeJS.Timeout | null = null;
  let telegramPolling: TelegramPolling | null = null;
  let telegramAttachmentCleanupTimer: NodeJS.Timeout | null = null;

  await service.bootstrap();

  if (web) {
    const cleanupResult = await cleanupWebAttachments();
    logger.info("web.attachments.cleanup.startup", cleanupResult);
    webAttachmentCleanupTimer = setInterval(() => {
      void cleanupWebAttachments()
        .then((result) => logger.info("web.attachments.cleanup.periodic", result))
        .catch((error) => logger.warn("web.attachments.cleanup.failed", {
          error: error instanceof Error ? error.message : String(error)
        }));
    }, 6 * 60 * 60 * 1000);
    webAttachmentCleanupTimer.unref();
    const address = await web.start();
    logger.info("app.web.ready", { host: address.address, port: address.port });
  }

  if (bot) {
    await cleanupTelegramAttachments();
    telegramAttachmentCleanupTimer = setInterval(() => {
      void cleanupTelegramAttachments().catch(() => logger.warn("telegram.attachments.cleanup.failed"));
    }, 6 * 60 * 60 * 1_000);
    telegramAttachmentCleanupTimer.unref();
    telegramPolling = await startTelegramPolling(bot);
    void telegramPolling.task.catch((error) => {
      logger.error("telegram.polling.failed", { error: error instanceof Error ? error.message : String(error), failure: errorDiagnostics(error) });
      process.exit(1);
    });
    logger.info("app.telegram.ready");
  }
  if (slack) {
    const cleanupResult = await cleanupSlackAttachments();
    logger.info("slack.attachments.cleanup.startup", cleanupResult);
    slackAttachmentCleanupTimer = setInterval(() => {
      void cleanupSlackAttachments()
        .then((result) => logger.info("slack.attachments.cleanup.periodic", result))
        .catch((error) => logger.warn("slack.attachments.cleanup.failed", {
          error: error instanceof Error ? error.message : String(error)
        }));
    }, 6 * 60 * 60 * 1000);
    slackAttachmentCleanupTimer.unref();
    await slack.start();
  }

  const shutdown = async (): Promise<void> => {
    logger.info("app.shutdown.start");
    if (telegramAttachmentCleanupTimer) clearInterval(telegramAttachmentCleanupTimer);
    if (slackAttachmentCleanupTimer) {
      clearInterval(slackAttachmentCleanupTimer);
    }
    if (webAttachmentCleanupTimer) {
      clearInterval(webAttachmentCleanupTimer);
    }
    await telegramPolling?.stop();
    await web?.stop();
    await agentFiles?.stop();
    await slack?.stop();
    await service.shutdown();
    await codexClient.close();
    store.close();
    logger.info("app.shutdown.complete");
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}

void main().catch((error) => {
  logger.error("app.fatal", {
    error: error instanceof Error ? error.message : String(error),
    failure: errorDiagnostics(error)
  });
  process.exit(1);
});
