import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GlobalConfigStore } from "../src/core/global-config-store.ts";
import { QuotaCache } from "../src/server/quota-cache.ts";
import { projectQuota, QuotaFailure } from "../src/server/quota-sources.ts";
import { modelRejection } from "../src/shared/model-policy.ts";
import { quotaSources, type QuotaSnapshot, type QuotaSource } from "../src/shared/quotas.ts";
import { resolveRightPanelTab } from "../src/ui/now-panel-model.ts";
import { QuotaCards } from "../src/ui/QuotaPanel.tsx";

const discarded = "NOT_FOR_THE_CLIENT";
const hour = { window: "5h", remaining_fraction: 1 };
const week = { window: "weekly", remaining_fraction: 0.375, reset_time: "2026-12-17T05:48:57Z" };
const agy = (...groups: unknown[]) => ({ command: { data: { groups } }, response: discarded });
const group = { name: "Gemini Models", buckets: [week, hour], description: discarded };
const codex = { windowDurationMins: 10080, usedPercent: 27, resetsAt: 1797911021 };
const api = { currency: "CNY", total_balance: "6.15" };
const wallet = { normal_wallets: [{ currency: "CNY", balance: "6.15267088" }],
  bonus_wallets: [{ currency: "CNY", balance: "0.00" }] };
const fixtures: Record<QuotaSource, unknown> = {
  codex: { rateLimits: { primary: codex, secondary: null }, accountId: discarded },
  antigravity: agy(group, { ...group, name: "Claude and GPT models" }, { name: discarded }),
  tencent: { code: 0, data: { TotalCredits: 3750.89, Uid: discarded } },
  deepseekApi: { balance_infos: [api] },
  deepseekAccount: { code: 0, data: { biz_code: 0, biz_data: { ...wallet, profile: discarded } } },
};
const read = async (s: QuotaSource) => projectQuota(s, fixtures[s]);
const render = (entries: QuotaSnapshot, offline = false) => renderToStaticMarkup(createElement(QuotaCards, { entries, offline }));

test("Codex selects the weekly window in either slot without synthesizing 5h", async () => {
  const expected = { windows: [{ group: "Codex", window: "weekly", remaining: 73, resetsAt: 1797911021000 }] };
  assert.deepEqual(await read("codex"), expected);
  const primary = { windowDurationMins: 300, usedPercent: 99 };
  assert.deepEqual(projectQuota("codex", { rateLimitsByLimitId: { codex: { primary, secondary: codex } } }), expected);
  assert.throws(() => projectQuota("codex", { rateLimits: { primary } }), QuotaFailure);
  assert.throws(() => projectQuota("codex", { rateLimits: { primary: { ...codex, usedPercent: null } } }), QuotaFailure);
});

test("Antigravity keeps actual groups, converts fractions, omits absent reset time", async () => {
  const result = await read("antigravity");
  assert.ok("windows" in result);
  assert.deepEqual(result.windows.map((w) => [w.group, w.window, w.remaining]), [
    ["Gemini", "5h", 100], ["Gemini", "weekly", 37.5], ["Claude / GPT", "5h", 100], ["Claude / GPT", "weekly", 37.5],
  ]);
  assert.equal(result.windows[0].resetsAt, undefined);
  assert.equal(result.windows[1].resetsAt, Date.parse(week.reset_time));
  for (const buckets of [[week], [week, week, hour], [hour, { ...week, remaining_fraction: 1.01 }]]) {
    assert.throws(() => projectQuota("antigravity", agy({ ...group, buckets })), QuotaFailure);
  }
});

test("billing drops metadata, rejects ambiguous currencies, authentication errors and non-decimals", async () => {
  assert.deepEqual(await read("deepseekAccount"), { unit: "CNY", balance: "6.15267088", bonus: "0.00" });
  assert.throws(() => projectQuota("deepseekApi", { balance_infos: [api, api] }), QuotaFailure);
  assert.throws(() => projectQuota("deepseekAccount", { code: 0, data: { biz_code: 40003 } }), { message: "unauthorized" });
  assert.throws(() => projectQuota("tencent", { code: 401 }), { message: "unauthorized" });
  for (const TotalCredits of [discarded, "0 or more", null, false, Infinity, -Infinity]) {
    assert.throws(() => projectQuota("tencent", { code: 0, data: { TotalCredits } }), QuotaFailure);
  }
  assert.deepEqual(projectQuota("tencent", { code: 0, data: { TotalCredits: 0 } }), { unit: "积分", balance: "0" });
});

test("quota view projects only public values and keeps wallets separate and shared credits single", async () => {
  const rows = await new QuotaCache(read).snapshot();
  assert.equal(resolveRightPanelTab("quota"), "quota");
  assert.equal(rows.length, 5);
  const html = render(rows);
  assert.ok(!JSON.stringify(rows).includes(discarded) && !html.includes(discarded));
  assert.equal(html.match(/3,750.89 积分/g)?.length, 1);
  assert.equal(html.match(/¥6\.15/g)?.length, 2);
  assert.match(html, /API Key.*登录账号/);
  assert.doesNotMatch(html, /¥12\.30/);
  assert.match(render(rows, true), /陈旧 · 刷新失败/);
});

test("single-flight per source, independent TTL and manual refresh cooldown", async () => {
  let now = 0;
  const calls: QuotaSource[] = [];
  const cache = new QuotaCache(async (s) => { calls.push(s); return read(s); }, () => now);
  const [a,b] = await Promise.all([cache.snapshot(), cache.snapshot(true)]);
  assert.deepEqual(a,b);
  assert.deepEqual(calls, [...quotaSources]);
  now = 29_999;
  await cache.snapshot(true);
  assert.equal(calls.length, 5);
  now = 60_000;
  await cache.snapshot();
  assert.deepEqual(calls.slice(5), ["tencent"]);
  now = 180_000;
  await cache.snapshot();
  assert.deepEqual(calls.slice(6), ["codex", "tencent"]);
  now += 30_000;
  await cache.snapshot(true);
  assert.deepEqual(calls.slice(8), [...quotaSources]);
});

test("failed reads preserve last good sample, back off and recover without changing other ledgers", async () => {
  let now = 0, fail = false, attempts = 0;
  const cache = new QuotaCache(async (s) => {
    if (s === "tencent") {
      attempts++;
      if (fail) throw Error(discarded);
    }
    return read(s);
  }, () => now);
  const first = await cache.snapshot();
  now = 60_000;
  fail = true;
  const rows = await cache.snapshot();
  assert.deepEqual(rows[2], { ...first[2], checkedAt: now, stale: true, status: "error" });
  assert.equal(rows[2].observedAt, 0);
  assert.equal(rows[3].stale, false);
  assert.match(render(rows), /陈旧 · 查询失败/);
  assert.ok(!JSON.stringify(rows).includes(discarded));
  now = 120_000;
  await cache.snapshot();
  now = 180_000;
  await cache.snapshot();
  assert.equal(attempts, 3);
  fail = false;
  now = 240_000;
  const fresh = (await cache.snapshot())[2];
  assert.equal(fresh.observedAt, now);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.status, "ok");
});

test("first unauthorized response does not fabricate an amount or a percentage", async () => {
  const cache = new QuotaCache(async () => { throw new QuotaFailure("unauthorized"); });
  const rows = await cache.snapshot();
  assert.ok(rows.every((row) => !row.value && !row.stale && row.observedAt == null));
  const html = render(rows);
  assert.match(html, /需登录/);
  assert.doesNotMatch(html, /¥|%|<progress|陈旧/);
});

test("agy 1.5.31 select IDs are distinct from legacy model-effort combinations", () => {
  for (const id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "claude-opus-5-5", "claude-sonnet-5-5"]) {
    assert.equal(modelRejection("antigravity", id), undefined);
  }
  for (const id of ["gemini-4-argon", "gemini-4-neon-high", "claude-opus-5-5-max", "gpt"]) {
    assert.ok(modelRejection("antigravity", id));
  }
});

test("GUI login home and Orbit storage are independent", () => {
  const old = process.env.ORBIT_DATA_ROOT;
  const root = mkdtempSync(join(tmpdir(), "orbit-data-"));
  try {
    process.env.ORBIT_DATA_ROOT = root;
    new GlobalConfigStore().save({ enableRunLogs: false });
    assert.deepEqual(JSON.parse(readFileSync(join(root, "global-config.json"), "utf8")), { enableRunLogs: false });
  } finally {
    if (old === undefined) delete process.env.ORBIT_DATA_ROOT;
    else process.env.ORBIT_DATA_ROOT = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test("quota meters show remaining percent only for measured windows; warn at 20% or below", async () => {
  const rows = await new QuotaCache(read).snapshot();
  const entry = rows.find((item) => item.source === "codex")!;
  for (const remaining of [0, 0.001, 20, 20.01, 100]) {
    entry.value = { windows: [{ group: "Codex", window: "weekly", remaining }] };
    const html = render(rows);
    assert.equal(html.match(/<progress /g)?.length, 5);
    assert.equal(html.includes("额度低"), remaining <= 20);
    assert.ok(html.includes(`<progress value="${remaining}" max="100"`));
    if (remaining === 0.001) assert.match(html, /&lt;0.01%/);
  }
});

test("cached low values retain their timestamp without presenting a current low alert", async () => {
  const rows = await new QuotaCache(read).snapshot();
  const entry = rows.find((item) => item.source === "codex")!;
  entry.value = { windows: [{ group: "Codex", window: "weekly", remaining: 9 }] };
  for (const offline of [true, false]) {
    entry.stale = !offline;
    entry.status = offline ? "ok" : "error";
    const html = render(rows, offline);
    assert.match(html, /陈旧 · (刷新失败|查询失败)/);
    assert.ok(html.includes(new Date(entry.observedAt!).toISOString()));
    assert.match(html, /余 9%/);
    assert.doesNotMatch(html, /额度低/);
  }
});
