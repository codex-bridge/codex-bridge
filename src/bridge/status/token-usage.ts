import type { AppServerTokenUsageEvent } from "../../codex/client.js";
export type TokenUsage = { usedTokens: number | null; maxTokens: number | null; leftPercent: number | null };
export class TokenUsageTracker {
  private readonly usage = new Map<string, TokenUsage>();
  remember(value: AppServerTokenUsageEvent): void { this.usage.set(value.threadId, { usedTokens: value.usedTokens, maxTokens: value.maxTokens, leftPercent: value.leftPercent }); }
  get(threadId: string): TokenUsage | null { return this.usage.get(threadId) ?? null; }
  clear(): void { this.usage.clear(); }
  formatContextUsage(threadId: string): string | null {
    const usage = this.get(threadId);
    if (!usage) return null;
    const { usedTokens: used, maxTokens: max } = usage;
    const valid = (value: number | null): value is number => value !== null && Number.isFinite(value) && value >= 0;
    const parts: string[] = [];
    if (valid(used) && valid(max) && max > 0) {
      parts.push(`${Math.round(Math.min(100, used / max * 100))}% used`);
      const format = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
      parts.push(`${format.format(used)} / ${format.format(max)}`);
    } else if (valid(usage.leftPercent) && usage.leftPercent <= 100) {
      parts.push(`${Math.round(100 - usage.leftPercent)}% used`);
    } else if (valid(used)) {
      parts.push(`${new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(used)} used`);
    }
    return parts.length ? `Context ${parts.join(" · ")}` : null;
  }
  formatCompactUsage(threadId: string): string {
    const used = this.get(threadId)?.usedTokens;
    return typeof used === "number" && Number.isFinite(used) ? ` (${new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(used)} used)` : "";
  }
}
