import { randomUUID } from "node:crypto";
import { KeyedQueue } from "../../shared/keyed-queue.js";
import { logger } from "../../logging/logger.js";
import { createActivityMessage } from "./factory.js";
import { TEMPORARY_MESSAGE_BODY_MAX_LENGTH, truncateTemporaryMessageSpec } from "./temporary.js";
import { messageBodyPartText } from "./content.js";
import type { MessageSpec } from "./types.js";
import type { ActivityDeliveryContext, BridgeMessageOptions, BridgeSentMessage } from "../transport.js";
import { classifyMessageEditError } from "./edit-result.js";

const PREFIX = "activity:";
const MAX_ENTRIES = 32;
const MAX_TRACKED = 2048;
type Entry = { id: string; spec: MessageSpec; canSend: () => Promise<boolean>; signal?: AbortSignal; batch: Batch };
type Batch = { source: string; context: string; physicalId: string; entries: Entry[]; dirty: boolean;
  group: "worklog" | "status"; rendered?: string; unavailable: boolean; timer?: ReturnType<typeof setTimeout> };
type Dependencies = {
  delay: (sourceId: string) => number;
  captureContext?: (source: string, sessionId: string) => Promise<ActivityDeliveryContext | null>;
  send: (source: string, spec: MessageSpec, options?: BridgeMessageOptions) => Promise<BridgeSentMessage | null>;
  edit: (source: string, id: string, spec: MessageSpec, options?: BridgeMessageOptions) => Promise<boolean>;
};

/** Keeps logical activity entries separate while sharing their physical chat card.
 * A first send is confirmed normally. Later merged entries are accepted into a
 * bounded volatile buffer; unknown first sends are never automatically replayed.
 */
export class ActivityCoalescer {
  private readonly queue = new KeyedQueue();
  private readonly current = new Map<string, Batch>();
  private readonly entries = new Map<string, Entry>();
  private readonly standalone = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly batches = new Set<Batch>();
  private readonly stopping = new AbortController();

  constructor(private readonly deps: Dependencies) {}

  private key(source: string, id: string): string { return `${source}:${id}`; }
  private delay(source: string): number { return this.deps.delay(source); }
  private group(spec: MessageSpec): Batch["group"] { return spec.activityGroup ?? "status"; }
  private fits(batch: Batch, spec: MessageSpec): boolean {
    return batch.group === "worklog" || [...batch.entries.map(entry => entry.spec), spec]
      .reduce((size, value) => size + Array.from(value.activityLabel ?? value.title).length + 2 +
        value.body.reduce((sum, part) => sum + Array.from(messageBodyPartText(part)).length + 1, 0), 0)
      <= TEMPORARY_MESSAGE_BODY_MAX_LENGTH;
  }
  private options(options?: BridgeMessageOptions): BridgeMessageOptions {
    return { ...options, deliverySignal: options?.deliverySignal
      ? AbortSignal.any([this.stopping.signal, options.deliverySignal]) : this.stopping.signal };
  }

  private async context(source: string, spec: MessageSpec): Promise<ActivityDeliveryContext | null> {
    if (!spec.session?.id) return null;
    return this.deps.captureContext ? this.deps.captureContext(source, spec.session.id)
      : { key: spec.session.id, canSend: async () => true };
  }

  async send(source: string, spec: MessageSpec, options?: BridgeMessageOptions): Promise<BridgeSentMessage | null> {
    return this.queue.run(source, async () => {
      if (this.stopping.signal.aborted || options?.deliverySignal?.aborted || await options?.canSend?.() === false) {
        return this.deps.send(source, spec, { ...this.options(options), canSend: async () => false });
      }
      const context = spec.presentation === "activity" && !spec.actions.length ? await this.context(source, spec) : null;
      if (spec.presentation === "activity" && !spec.actions.length && spec.session?.id && this.deps.captureContext && !context) {
        return this.deps.send(source, spec, { ...this.options(options), canSend: async () => false });
      }
      const previous = this.current.get(source);
      if (previous && (!context || previous.context !== context.key || previous.group !== this.group(spec) ||
          previous.entries.length >= MAX_ENTRIES || !this.fits(previous, spec))) {
        await this.flush(previous);
        this.current.delete(source);
      }
      const batch = this.current.get(source);
      if (context && batch && !batch.unavailable) {
        const id = `${PREFIX}${randomUUID()}`;
        this.remember({ id, spec, canSend: context.canSend, signal: options?.deliverySignal, batch });
        batch.dirty = true;
        this.schedule(batch);
        return { message_id: id, deferred: true };
      }
      const sent = await this.deps.send(source, spec, this.options({ ...options,
        canSend: async () => await context?.canSend() !== false && await options?.canSend?.() !== false }));
      if (sent && context) {
        const created: Batch = { source, context: context.key, physicalId: sent.message_id, entries: [], dirty: false,
          group: this.group(spec), rendered: JSON.stringify(spec), unavailable: false };
        this.batches.add(created);
        this.current.set(source, created);
        this.remember({ id: sent.message_id, spec, canSend: context.canSend, signal: options?.deliverySignal, batch: created });
      } else if (sent) {
        this.standalone.add(this.key(source, sent.message_id));
        if (this.standalone.size > MAX_TRACKED) this.standalone.delete(this.standalone.values().next().value!);
      }
      return sent;
    });
  }

  async edit(source: string, id: string, spec: MessageSpec, options?: BridgeMessageOptions): Promise<boolean> {
    return this.queue.run(source, async () => {
      if (this.stopping.signal.aborted || options?.deliverySignal?.aborted || await options?.canSend?.() === false) return false;
      if (this.removed.has(this.key(source, id))) return false;
      const entry = this.entries.get(this.key(source, id));
      if (entry && (spec.presentation !== "activity" || spec.actions.length || this.group(spec) !== entry.batch.group)) {
        if (entry.signal?.aborted || !await entry.canSend()) return false;
        const batch = entry.batch;
        await this.flush(batch);
        if (this.current.get(source) === batch) this.current.delete(source);
        const guardedOptions = this.options({ ...options,
          canSend: async () => await entry.canSend() && await options?.canSend?.() !== false });
        if (batch.entries.length === 1) {
          const result = await this.deps.edit(source, batch.physicalId, spec, guardedOptions);
          if (result) { entry.spec = spec; batch.group = this.group(spec); batch.rendered = JSON.stringify(spec); batch.dirty = false; }
          return result;
        }
        // A critical replacement cannot turn an entire shared card into one entry.
        const sent = await this.deps.send(source, spec, guardedOptions);
        if (!sent) return false;
        const separate: Batch = { source, context: batch.context, physicalId: sent.message_id, entries: [], dirty: false,
          group: this.group(spec), rendered: JSON.stringify(spec), unavailable: false };
        this.batches.add(separate);
        batch.entries.splice(batch.entries.indexOf(entry), 1);
        this.remember({ ...entry, spec, batch: separate });
        batch.dirty = true;
        this.schedule(batch);
        return true;
      }
      if (!entry) {
        // Restart/eviction loses all entry snapshots. Even a real ID may anchor
        // several entries: replacing it would erase the rest of the old card.
        if (id.startsWith(PREFIX) || (spec.presentation === "activity" && !spec.actions.length &&
          !this.standalone.has(this.key(source, id)))) return false;
        return this.deps.edit(source, id, spec, this.options(options));
      }
      if (entry.batch.unavailable) return false;
      const context = await this.context(source, spec);
      if (!context || context.key !== entry.batch.context) return false;
      entry.spec = spec; entry.canSend = context.canSend; entry.signal = options?.deliverySignal;
      entry.batch.dirty = true;
      if (this.delay(source)) { this.schedule(entry.batch); return true; }
      return this.flush(entry.batch);
    });
  }

  /** A normal new message closes this source's activity sequence before sending. */
  async boundary(source: string): Promise<void> {
    await this.queue.run(source, async () => {
      const batch = this.current.get(source);
      if (batch) { await this.flush(batch); this.current.delete(source); }
    });
  }

  has(source: string, id: string): boolean { return this.entries.has(this.key(source, id)); }
  isPlainActivity(source: string, id: string): boolean {
    const spec = this.entries.get(this.key(source, id))?.spec;
    return spec?.presentation === "activity" && spec.actions.length === 0;
  }
  physicalId(source: string, id: string): string | undefined { return this.entries.get(this.key(source, id))?.batch.physicalId; }
  isLogical(id: string): boolean { return id.startsWith(PREFIX); }

  async remove(source: string, id: string, remove: (physicalId: string) => Promise<boolean>): Promise<boolean> {
    return this.queue.run(source, async () => {
      if (this.stopping.signal.aborted) return false;
      if (this.removed.has(this.key(source, id))) return true;
      const entry = this.entries.get(this.key(source, id));
      if (!entry) return id.startsWith(PREFIX) ? false : remove(id);
      const batch = entry.batch;
      if (batch.entries.length === 1) {
        const result = await remove(batch.physicalId);
        if (result) this.forget(batch);
        return result;
      }
      batch.entries.splice(batch.entries.indexOf(entry), 1);
      this.entries.delete(this.key(source, id)); batch.dirty = true;
      this.removed.add(this.key(source, id));
      if (this.removed.size > MAX_TRACKED) this.removed.delete(this.removed.values().next().value!);
      if (this.delay(source)) { this.schedule(batch); return true; }
      return this.flush(batch);
    });
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    for (const batch of this.batches) clearTimeout(batch.timer);
    await this.queue.drain();
    this.current.clear(); this.entries.clear(); this.standalone.clear(); this.batches.clear(); this.removed.clear();
  }

  private remember(entry: Entry): void {
    entry.batch.entries.push(entry);
    this.entries.set(this.key(entry.batch.source, entry.id), entry);
    while (this.entries.size > MAX_TRACKED) this.forget(this.entries.values().next().value!.batch);
  }

  private forget(batch: Batch): void {
    clearTimeout(batch.timer);
    for (const entry of batch.entries) {
      const key = this.key(batch.source, entry.id);
      if (this.entries.get(key) === entry) this.entries.delete(key);
    }
    if (this.current.get(batch.source) === batch) this.current.delete(batch.source);
    this.batches.delete(batch);
  }

  private schedule(batch: Batch, retry = false): void {
    clearTimeout(batch.timer);
    if (this.stopping.signal.aborted || batch.unavailable) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      void this.queue.run(batch.source, async () => {
        if (this.delay(batch.source)) this.schedule(batch);
        else await this.flush(batch);
      }).catch(error => logger.warn("bridge.activity.flush_failed", { error: String(error) }));
    }, Math.max(retry ? 20_000 : 1, this.delay(batch.source)));
    batch.timer.unref();
  }

  private async flush(batch: Batch): Promise<boolean> {
    clearTimeout(batch.timer); batch.timer = undefined;
    if (!batch.dirty) return !batch.unavailable;
    if (batch.unavailable || this.stopping.signal.aborted) return false;
    const eligible = async (entry: Entry) => !this.stopping.signal.aborted && !entry.signal?.aborted && await entry.canSend() &&
      !this.stopping.signal.aborted && !entry.signal?.aborted;
    const entries: Entry[] = [];
    for (const entry of batch.entries) if (await eligible(entry)) entries.push(entry);
    if (!entries.length) { batch.dirty = false; return true; }
    const first = entries[0]!.spec;
    let spec = first;
    if (entries.length > 1) {
      const latest = entries.at(-1)!.spec;
      const counts = new Map<string, number>();
      if (batch.group === "worklog") for (const entry of entries.slice(0, -1)) {
        const label = entry.spec.activityLabel ?? entry.spec.title;
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      spec = createActivityMessage({
        kind: "progress", titleLabel: batch.group === "worklog" ? "Worklog" : "Status", session: first.session!,
        activityGroup: batch.group,
        body: batch.group === "worklog" ? [
          { type: "text", text: `Earlier · ${[...counts].map(([label, count]) => `${label} ×${count}`).join(" · ")}` },
          { type: "heading", text: `Latest · ${latest.activityLabel ?? latest.title}` }, ...latest.body
        ] : entries.flatMap(entry => [{ type: "heading" as const, text: `${entry.spec.activityLabel ?? entry.spec.title}:` }, ...entry.spec.body])
      });
      if (batch.group === "worklog") spec = truncateTemporaryMessageSpec(spec);
    }
    const rendered = JSON.stringify(spec);
    if (rendered === batch.rendered) { batch.dirty = false; return true; }
    const canSend = async () => (await Promise.all(entries.map(eligible))).every(Boolean);
    try {
      const result = await this.deps.edit(batch.source, batch.physicalId, spec, {
        disable_notification: true, deliverySignal: this.stopping.signal, canSend
      });
      if (result) { batch.rendered = rendered; batch.dirty = false; return true; }
      if (await canSend()) batch.unavailable = true;
      else batch.dirty = false;
      return false;
    } catch (error) {
      const result = classifyMessageEditError(error);
      if (result === "synced") { batch.rendered = rendered; batch.dirty = false; return true; }
      if (result === "retryable") this.schedule(batch, true);
      else batch.unavailable = true;
      logger.warn("bridge.activity.edit_failed", { sourceId: batch.source, result });
      return false;
    }
  }
}
