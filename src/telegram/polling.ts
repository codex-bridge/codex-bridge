import { run } from "@grammyjs/runner";
import { GrammyError, HttpError, type Bot, type BotError, type Context } from "grammy";
import type { Update } from "grammy/types";
import { logger } from "../logging/logger.js";
import { errorDiagnostics } from "../logging/error-diagnostics.js";
import { drainTelegramMediaGroups } from "./media-groups.js";

export type TelegramPolling = { task: Promise<void>; stop: () => Promise<void> };

/** Only idempotent startup operations may retry; ordinary sends keep unknown-outcome semantics. */
async function startupRequest<T>(method: "getMe" | "deleteWebhook", operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      const transient = error instanceof HttpError || error instanceof GrammyError &&
        (error.error_code === 429 || error.error_code >= 500 && error.error_code <= 599);
      const retryAfter = error instanceof GrammyError && error.error_code === 429 ? error.parameters.retry_after : undefined;
      const wait = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000 : attempt * 1000;
      const retry = transient && attempt < 3 && wait <= 5000;
      logger.warn("telegram.startup.request_failed", { method, attempt, maxAttempts: 3,
        retryInMs: retry ? wait : null, failure: errorDiagnostics(error) });
      if (!retry) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, wait));
    }
  }
}

export async function startTelegramPolling(bot: Bot): Promise<TelegramPolling> {
  // bot.init() retries internally. Fetch explicitly so this startup boundary stays bounded.
  if (!bot.isInited()) bot.botInfo = await startupRequest("getMe", () => bot.api.getMe());
  await startupRequest("deleteWebhook", () => bot.api.deleteWebhook({ drop_pending_updates: false }));
  const pending = new Set<Promise<void>>();
  const concurrency = 16;
  const runner = run<Update, BotError<Context>>({
    // The runner's initial fetch defaults to 100 even with a smaller sink limit.
    api: { getUpdates: async (args, signal) => {
      try { return await bot.api.getUpdates({ ...args, limit: Math.min(args.limit, concurrency) }, signal); }
      catch (error) {
        if (!signal.aborted) logger.warn("telegram.polling.fetch_failed", {
          errorType: error instanceof Error ? error.name : "Unknown",
          errorCode: (error as { error_code?: number } | null)?.error_code,
          failure: errorDiagnostics(error)
        });
        throw error;
      }
    } },
    errorHandler: error => bot.errorHandler(error),
    handleUpdate: update => {
      const task = bot.handleUpdate(update);
      pending.add(task);
      void task.then(() => pending.delete(task), () => pending.delete(task));
      return task;
    }
  }, { sink: { concurrency }, runner: { silent: true, fetch: { allowed_updates: [] } } });
  return {
    task: runner.task()!,
    stop: async () => {
      // Stop fetching first, then drain accepted updates before closing the store.
      await runner.stop();
      await Promise.allSettled(pending);
      await drainTelegramMediaGroups(bot);
    }
  };
}
