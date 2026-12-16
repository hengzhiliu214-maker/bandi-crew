import { quotaSources, type QuotaEntry, type QuotaSnapshot, type QuotaSource, type QuotaValue } from "../shared/quotas.ts";
import { collectQuota, QuotaFailure } from "./quota-sources.ts";

const ttl: Record<QuotaSource, number> = {
  codex: 180_000, antigravity: 300_000, tencent: 60_000, deepseekApi: 300_000, deepseekAccount: 300_000,
};

type Slot = { entry: QuotaEntry; failures: number; next: number };

/** Process-local, lazy, one request per ledger, shared across windows and workspaces. */
export class QuotaCache {
  private slots = new Map<QuotaSource, Slot>();
  private pending = new Map<QuotaSource, Promise<QuotaEntry>>();

  constructor(
    private readonly read: (source: QuotaSource) => Promise<QuotaValue> = collectQuota,
    private readonly now: () => number = Date.now,
  ) {}

  snapshot(refresh = false): Promise<QuotaSnapshot> {
    return Promise.all(quotaSources.map((source) => this.get(source, refresh)));
  }

  private get(source: QuotaSource, refresh: boolean): Promise<QuotaEntry> {
    const inflight = this.pending.get(source);
    if (inflight) return inflight;
    const old = this.slots.get(source);
    const now = this.now();
    if (old && now < old.next && (!refresh || now - old.entry.checkedAt < 30_000)) {
      return Promise.resolve(old.entry);
    }
    const request = this.load(source, old).finally(() => this.pending.delete(source));
    this.pending.set(source, request);
    return request;
  }

  private async load(source: QuotaSource, old?: Slot): Promise<QuotaEntry> {
    try {
      const value = await this.read(source);
      const checkedAt = this.now();
      const entry: QuotaEntry = { source, checkedAt, observedAt: checkedAt, value, status: "ok", stale: false };
      this.slots.set(source, { entry, next: checkedAt + ttl[source], failures: 0 });
      return entry;
    } catch (err) {
      const checkedAt = this.now();
      const status = err instanceof QuotaFailure ? err.status : "error";
      const failures = Math.min(5, (old?.failures ?? 0) + 1);
      const entry: QuotaEntry = {
        source, checkedAt, status, stale: !!old?.entry.value,
        ...(old?.entry.value ? { value: old.entry.value, observedAt: old.entry.observedAt } : {}),
      };
      const backoff = Math.min(900_000, ttl[source] * 2 ** (failures - 1));
      this.slots.set(source, { entry, next: checkedAt + backoff, failures });
      return entry;
    }
  }
}
