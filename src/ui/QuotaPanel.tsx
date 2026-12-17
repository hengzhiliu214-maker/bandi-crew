import { policy } from "../shared/model-registry.generated.ts";
import { useEffect, useState } from "react";
import { quotaSources, type QuotaEntry, type QuotaSnapshot, type QuotaWindow } from "../shared/quotas.ts";

const { quotaCopy: copy, quotaPools: pools } = policy;
const labels = copy.status;
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const resetFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function Freshness({ entry, offline }: { entry: QuotaEntry; offline: boolean }) {
  const stale = entry.stale || offline;
  const status = offline ? copy.offline : labels[entry.status];
  return (
    <span className={stale || status ? "quotaStamp warning" : "quotaStamp"}>
      {stale && entry.value ? copy.stalePrefix : ""}{status}
      {entry.observedAt != null && (status ? " · " : "")}
      {entry.observedAt != null && <time dateTime={new Date(entry.observedAt).toISOString()}
        title={new Date(entry.observedAt).toLocaleString("zh-CN")}>{timeFormat.format(entry.observedAt)}</time>}
    </span>
  );
}

const lowRemainingPercent = 20;

function WindowRow({ bucket, stale }: { bucket: QuotaWindow; stale: boolean }) {
  const low = !stale && bucket.remaining <= lowRemainingPercent;
  const amount = bucket.remaining > 0 && bucket.remaining < 0.01
    ? "<0.01%" : Number(bucket.remaining.toFixed(2)) + "%";
  const label = copy.windows[bucket.window];
  return (
    <div className={low ? "quotaWindow low" : "quotaWindow"}>
      <div className="quotaLine">
        <span>{label}</span>
        {bucket.resetsAt && <span className="quotaReset">{resetFormat.format(bucket.resetsAt)} 重置</span>}
        <strong>{low && <small>额度低 · </small>}余 {amount}</strong>
      </div>
      <progress value={bucket.remaining} max={100} aria-label={bucket.group + " " + label + "剩余"} />
    </div>
  );
}

function Wallet({ label, entry, offline }: { label: string; entry: QuotaEntry; offline: boolean }) {
  const value = entry.value;
  return (
    <div className="quotaWallet" data-stale={offline || entry.stale}>
      <div className="quotaLine"><span>{label}</span><Freshness entry={entry} offline={offline} /></div>
      {value && "balance" in value && <div className="quotaLine">
        <strong>¥{Number(value.balance).toFixed(2)}</strong>
        {value.bonus !== undefined && <span className="quotaReset">{pools.deepseekAccount.bonusLabel} ¥{Number(value.bonus).toFixed(2)}</span>}
      </div>}
    </div>
  );
}

export function QuotaCards({ entries, offline = false }: { entries: QuotaSnapshot; offline?: boolean }) {
  const [codex, agy, tencent, api, account] = quotaSources.map((key) => entries.find((item) => item.source === key)!);
  return (
    <div className="quotaCards">
      {[codex, agy].map((entry) => {
        const windows = entry.value && "windows" in entry.value ? entry.value.windows : [];
        return (
          <section key={entry.source} className="quotaCard" data-seat={entry.source} data-stale={offline || entry.stale}>
            <div className="quotaLine"><h3>{entry === codex ? pools.codex.title : pools.antigravity.title}</h3>
              <Freshness entry={entry} offline={offline} /></div>
            {Array.from(new Set(windows.map((item) => item.group))).map((group) => (
              <div key={group} className="quotaGroup">
                {group !== "Codex" && <h4>{group}</h4>}
                {windows.filter((w) => w.group === group).map((w) => <WindowRow key={w.window} bucket={w} stale={offline || entry.stale} />)}
              </div>
            ))}
          </section>
        );
      })}
      <section className="quotaCard" data-seat="workbuddy" data-stale={offline || tencent.stale}>
        <div className="quotaLine"><h3>{pools.tencent.title}</h3><Freshness entry={tencent} offline={offline} /></div>
        {tencent.value && "balance" in tencent.value && <strong className="quotaNumber">
          {Number(tencent.value.balance).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {pools.tencent.unit}
        </strong>}
        <div className="quotaReset">{pools.tencent.subtitle}</div>
      </section>
      <section className="quotaCard" data-seat="dsh">
        <div className="quotaLine"><h3>{copy.deepseek.title}</h3><span className="quotaReset">{copy.deepseek.subtitle}</span></div>
        <Wallet label={pools.deepseekApi.label} entry={api} offline={offline} />
        <Wallet label={pools.deepseekAccount.label} entry={account} offline={offline} />
      </section>
    </div>
  );
}

export function QuotaPanel() {
  const [entries, setEntries] = useState<QuotaSnapshot>();
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(manual: boolean) {
      setBusy(true);
      try {
        const response = await fetch("/api/quotas" + (manual ? "?refresh=1" : ""), {
          headers: { "X-Orbit-Panel": "quota" }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const rows: QuotaSnapshot = await response.json();
        if (!Array.isArray(rows) || !quotaSources.every((key) => rows.some((row) => row.source === key))) throw new Error();
        if (!controller.signal.aborted) { setEntries(rows); setOffline(false); }
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false);
          timer = setTimeout(() => void load(false), 60_000);
        }
      }
    }
    void load(refresh > 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refresh]);
  return (
    <section className="quotaPanel" aria-label="剩余额度" aria-busy={busy}>
      <div className="quotaLine quotaHeader">
        <span>剩余额度 · 时间为最近采集</span>
        <button type="button" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>{busy ? "获取中…" : "刷新"}</button>
      </div>
      {entries ? <QuotaCards entries={entries} offline={offline} /> :
        <p className="quotaEmpty">{offline ? "查询失败，请刷新" : "正在读取额度…"}</p>}
    </section>
  );
}
