import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  canContinue, DEFAULT_ADJACENCY_PROBE_LIMIT, DEFAULT_ROUND_LIMIT,
  evaluateTriggers, GateCardStore, GateService, probeLimit, roundLimit, usedProbes,
} from "../src/core/gate-card.ts";

const STAGE = "stage-synthetic";

function newService(file?: string) {
  const store = new GateCardStore(file ?? null);
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const service = new GateService(store, () => new Date(clock));
  return { store, service, tick: (ms: number) => { clock += ms; } };
}

function baseCard(service: GateService, overrides: Partial<Parameters<GateService["create"]>[0]> = {}) {
  const result = service.create({
    stage: STAGE,
    baseline: "5ab46f7",
    items: [
      { id: "A1", statement: "必过项一通过", evidence: "tests/a.test.ts[A1]" },
      { id: "A2", statement: "必过项二通过", evidence: "tests/a.test.ts[A2]" },
    ],
    outOfScope: ["不扩题"],
    ...overrides,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("建卡失败");
  return result.card;
}

// ---------- 建卡 ----------

test("[G1] 正常建卡：五行齐备，默认 3 轮 / 6 探针", () => {
  const { service } = newService();
  const card = baseCard(service);
  assert.equal(card.status, "open");
  assert.equal(card.acceptance.stage, STAGE);
  assert.equal(card.acceptance.revision, 1);
  assert.equal(card.acceptance.baseline, "5ab46f7");
  assert.equal(card.acceptance.items.length, 2);
  assert.deepEqual(card.acceptance.outOfScope, ["不扩题"]);
  assert.equal(card.budget.roundLimit, DEFAULT_ROUND_LIMIT);
  assert.equal(card.budget.adjacencyLimit, DEFAULT_ADJACENCY_PROBE_LIMIT);
  assert.deepEqual(card.rounds, []);
  assert.deepEqual(card.findings, []);
  assert.deepEqual(card.decisions, []);
});

test("[G2] 建卡时可调额度，不写死默认值", () => {
  const { service } = newService();
  const card = baseCard(service, { roundLimit: 5, adjacencyProbeLimit: 2 });
  assert.equal(card.budget.roundLimit, 5);
  assert.equal(card.budget.adjacencyLimit, 2);
});

test("[G3] 同阶段重复建卡不重置额度与轮次", () => {
  const { service, store } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1", "A2"] });
  const again = service.create({ stage: STAGE, baseline: "other", items: [] });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.card.rounds.length, 1, "轮次不得被重置");
  assert.equal(store.get(STAGE)!.acceptance.baseline, "5ab46f7", "基线不得被覆盖");
});

test("[G4] 缺 stage 建卡被拒", () => {
  const { service } = newService();
  const result = service.create({ stage: "  ", baseline: "b", items: [] });
  assert.equal(result.ok, false);
});

// ---------- 到线 ----------

test("[G5] 必过项全部关闭 → 到线（all_required_passed）", () => {
  const { service, store } = newService();
  baseCard(service);
  const result = service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.card.status, "decision_required");
  assert.ok(result.triggered?.some((t) => t.code === "all_required_passed"));
  assert.equal(store.pending().length, 1);
});

test("[G6] 轮次到上限 → 到线", () => {
  const { service } = newService();
  baseCard(service, { roundLimit: 2 });
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1", "A2"] });
  const result = service.recordRound(STAGE, { candidate: "c2", closed: [], stillFailing: ["A1", "A2"] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.triggered?.some((t) => t.code === "round_limit_reached"));
});

test("[G7] 探针额度耗尽 → 到线", () => {
  const { service } = newService();
  baseCard(service, { adjacencyProbeLimit: 2 });
  service.recordProbe(STAGE, { id: "p1", purpose: "x" });
  const result = service.recordProbe(STAGE, { id: "p2", purpose: "y" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.triggered?.some((t) => t.code === "probe_budget_exhausted"));
});

test("[G8] 连续两轮没关闭原必过失败项 → 到线", () => {
  const { service } = newService();
  baseCard(service, { roundLimit: 5 });
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1", "A2"] });
  const result = service.recordRound(STAGE, { candidate: "c2", closed: [], stillFailing: ["A1", "A2"] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.triggered?.some((t) => t.code === "no_items_closed_two_rounds"));
});

// ---------- 三条重点 ----------

test("[G9] 重点一：第七个相邻探针不默认获批", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 6 });
  for (let index = 1; index <= 6; index += 1) {
    const ok = service.recordProbe(STAGE, { id: `p${index}`, purpose: "probe" });
    assert.equal(ok.ok, true, `第 ${index} 个探针应可登记`);
  }
  // 前六个登记完后，卡已到线（探针耗尽）
  assert.equal(store.get(STAGE)!.status, "decision_required");

  const seventh = service.recordProbe(STAGE, { id: "p7", purpose: "第七个" });
  assert.equal(seventh.ok, false, "第七个相邻探针必须被拒");
  if (seventh.ok) return;
  assert.equal(seventh.reasonCode, "PROBE_BUDGET_EXHAUSTED");
  assert.equal(usedProbes(store.get(STAGE)!), 6, "被拒的探针不得计入");
});

test("[G10] 重点一补充：复验原项（counted=false）不占相邻额度", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 1 });
  assert.equal(service.recordProbe(STAGE, { id: "adj-1", purpose: "相邻" }).ok, true);
  const recheck = service.recordProbe(STAGE, { id: "re-1", purpose: "复验原项", counted: false });
  assert.equal(recheck.ok, true, "复验原项不受相邻额度限制");
  assert.equal(usedProbes(store.get(STAGE)!), 1, "只计相邻探针");
});

test("[G11] 重点二：探针余额为零时可信 P0 仍能登记并触发叫醒", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 1 });
  service.recordProbe(STAGE, { id: "p1", purpose: "用尽额度" });
  assert.equal(usedProbes(store.get(STAGE)!), 1);
  assert.equal(probeLimit(store.get(STAGE)!), 1, "额度确已为零");

  // 额度为零，P0 仍必须能登记
  const finding = service.recordFinding(STAGE, {
    id: "P0-1",
    acceptanceItemId: "A1",
    suggestedLevel: "P0",
    impact: "正常入口可达，会重复执行",
    evidence: "tests/probe.test.ts[P0-1]",
  });
  assert.equal(finding.ok, true, "余额为零时 P0 仍能登记");
  if (!finding.ok) return;
  assert.ok(finding.triggered?.some((t) => t.code === "trusted_p0"), "必须产生 trusted_p0 叫醒");
  assert.equal(finding.card.status, "decision_required");
});

test("[G12] 重点三：未裁定时关联阶段不能续派下一轮", () => {
  const { service, store } = newService();
  baseCard(service, { roundLimit: 3 });
  for (let round = 1; round <= 3; round += 1) {
    service.recordRound(STAGE, { candidate: `c${round}`, closed: [], stillFailing: ["A1", "A2"] });
  }
  const card = store.get(STAGE)!;
  assert.equal(card.status, "decision_required");

  const gate = canContinue(card);
  assert.equal(gate.allowed, false, "未裁定不得续派");
  assert.equal(gate.reasonCode, "GATE_DECISION_REQUIRED");

  // 即便登记第四轮也不会被系统"写成完成"
  assert.notEqual(card.status, "closed");
  assert.equal(card.rounds.length, 3, "系统不得自行推进轮次");
});

test("[G13] 重点三补充：无关阶段/无关派活不受影响", () => {
  const { service, store } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });
  assert.equal(store.get(STAGE)!.status, "decision_required");

  // 另一个阶段完全独立
  const other = service.create({ stage: "stage-other", baseline: "x", items: [] });
  assert.equal(other.ok, true);
  if (!other.ok) return;
  assert.equal(other.card.status, "open");
  assert.equal(canContinue(other.card).allowed, true, "无关阶段不受影响");

  // 没有卡片的阶段（未加入复核循环）永远放行
  assert.equal(store.get("stage-untracked"), undefined);
});

// ---------- 裁定 ----------

test("[G14] 签收不等于放行", () => {
  const { service, store } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });

  const ack = service.acknowledge(STAGE, "muse");
  assert.equal(ack.ok, true);
  const card = store.get(STAGE)!;
  assert.equal(card.status, "decision_required", "签收不得改变状态");
  assert.equal(canContinue(card).allowed, false, "签收后仍不得续派");
  assert.ok(card.decisions.at(-1)!.acknowledgedAt);

  // 重复签收被拒
  assert.equal(service.acknowledge(STAGE, "muse").ok, false);
});

test("[G15] 裁定关闭阶段 → 永久拦", () => {
  const { service, store } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });
  const decided = service.decide(STAGE, { kind: "close-stage", note: "验收通过" });
  assert.equal(decided.ok, true);
  const card = store.get(STAGE)!;
  assert.equal(card.status, "closed");
  assert.equal(canContinue(card).allowed, false);
  assert.equal(canContinue(card).reasonCode, "STAGE_CLOSED");
});

test("[G16] 口头继续不自动加额度：approve-increment 必须给出增量", () => {
  const { service } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });
  const empty = service.decide(STAGE, { kind: "approve-increment" });
  assert.equal(empty.ok, false);
  if (empty.ok) return;
  assert.equal(empty.reasonCode, "INCREMENT_REQUIRED");
});

test("[G17] 裁定批准增量后按批准额度放行，用尽再拦", () => {
  const { service, store } = newService();
  baseCard(service, { roundLimit: 3, adjacencyProbeLimit: 6 });
  for (let round = 1; round <= 3; round += 1) {
    service.recordRound(STAGE, { candidate: `c${round}`, closed: [], stillFailing: ["A1", "A2"] });
  }
  assert.equal(canContinue(store.get(STAGE)!).allowed, false);

  const decided = service.decide(STAGE, { kind: "approve-increment", extraRounds: 1, recheckItems: ["A1"] });
  assert.equal(decided.ok, true);
  const card = store.get(STAGE)!;
  assert.equal(card.status, "decided");
  assert.equal(roundLimit(card), 4, "轮次上限按批准增量提高");
  assert.deepEqual(card.recheckScope, ["A1"], "限定复验项");
  assert.equal(canContinue(card).allowed, true, "批准 1 轮后应可续派");

  // 用掉这一轮后再次用尽
  service.recordRound(STAGE, { candidate: "c4", closed: [], stillFailing: ["A1", "A2"] });
  assert.equal(canContinue(store.get(STAGE)!).allowed, false, "批准额度用尽后必须再拦");
});

test("[G18] 重复裁定被拒", () => {
  const { service } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });
  assert.equal(service.decide(STAGE, { kind: "close-stage" }).ok, true);
  const again = service.decide(STAGE, { kind: "close-stage" });
  assert.equal(again.ok, false);
});

// ---------- 持久化与事件去重 ----------

test("[G19] 跨重启持久化：重建 store 后卡与额度仍在", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-persist-"));
  const file = join(dir, "gate-cards.json");
  const { service } = newService(file);
  baseCard(service, { roundLimit: 3, adjacencyProbeLimit: 2 });
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1", "A2"] });
  service.recordProbe(STAGE, { id: "p1", purpose: "x" });
  service.recordFinding(STAGE, { id: "F1", suggestedLevel: "P1", impact: "i", evidence: "e" });

  // "重启"：全新 store 从同一文件恢复
  const revivedStore = new GateCardStore(file);
  const revived = revivedStore.get(STAGE);
  assert.ok(revived, "重启后卡必须仍在");
  assert.equal(revived!.rounds.length, 1, "轮次不得清零");
  assert.equal(usedProbes(revived!), 1, "探针额度不得清零");
  assert.equal(revived!.findings.length, 1);
  assert.equal(revived!.budget.adjacencyLimit, 2);
});

test("[G20] 事件不重复：同阶段同次待决合并", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 1 });
  service.recordProbe(STAGE, { id: "p1", purpose: "用尽" });
  const before = store.get(STAGE)!.decisions.length;
  assert.equal(before, 1);

  // 再登记一次 P1 发现：触发集合不变 → 不新增待决记录
  service.recordFinding(STAGE, { id: "F1", suggestedLevel: "P1", impact: "i", evidence: "e" });
  assert.equal(store.get(STAGE)!.decisions.length, 1, "同次待决不得重复追加");

  // 触发集合变化（新增 P0）→ 追加一条
  service.recordFinding(STAGE, { id: "P0-1", suggestedLevel: "P0", impact: "i", evidence: "e" });
  assert.equal(store.get(STAGE)!.decisions.length, 2, "新增 P0 应单独提醒");
  assert.ok(store.get(STAGE)!.decisions.at(-1)!.reasons.some((r) => r.code === "trusted_p0"));
});

test("[G21] 已关闭阶段不再受触发判定影响", () => {
  const { service, store } = newService();
  baseCard(service);
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1", "A2"], stillFailing: [] });
  service.decide(STAGE, { kind: "close-stage" });
  assert.deepEqual(evaluateTriggers(store.get(STAGE)!), []);
});

test("[G22] P1-1 原路径：6/6 → 只批一轮 → 登记原项复验 → 仍可续派", () => {
  const { service, store } = newService();
  baseCard(service, { roundLimit: 3, adjacencyProbeLimit: 6 });
  for (let index = 1; index <= 6; index += 1) {
    assert.equal(service.recordProbe(STAGE, { id: `p${index}`, purpose: "probe" }).ok, true);
  }
  assert.equal(store.get(STAGE)!.status, "decision_required");

  // Muse 只批 1 轮、**不加探针**、限定复验 A1
  const decided = service.decide(STAGE, { kind: "approve-increment", extraRounds: 1, extraProbes: 0, recheckItems: ["A1"] });
  assert.equal(decided.ok, true);
  assert.equal(store.get(STAGE)!.status, "decided");
  assert.equal(canContinue(store.get(STAGE)!).allowed, true, "裁定后应可续派");

  // **按规定先登记原项复验**（不计费的 probe）
  const recheck = service.recordProbe(STAGE, { id: "re-A1", purpose: "复验原项 A1", counted: false });
  assert.equal(recheck.ok, true);

  const card = store.get(STAGE)!;
  assert.equal(card.status, "decided", "登记复验不得把卡打回待决");
  assert.equal(canContinue(card).allowed, true, "仍应允许该轮续派");
  assert.equal(usedProbes(card), 6, "复验不计入相邻额度");
  assert.equal(probeLimit(card), 6, "不得靠多给探针绕过");
});

test("[G23] P1-1 反向：裁定后交卷到新上限才重新触发", () => {
  const { service, store } = newService();
  baseCard(service, { roundLimit: 1, adjacencyProbeLimit: 6 });
  for (let index = 1; index <= 6; index += 1) {
    service.recordProbe(STAGE, { id: `p${index}`, purpose: "probe" });
  }
  service.decide(STAGE, { kind: "approve-increment", extraRounds: 1, extraProbes: 0, recheckItems: ["A1"] });
  assert.equal(canContinue(store.get(STAGE)!).allowed, true);
  assert.equal(roundLimit(store.get(STAGE)!), 2, "1 轮基础 + 1 轮增量");

  // 交第一轮：未到新上限（1/2），仍可续派——这是裁定批准的正常推进，
  // 不得被"裁定前就已耗尽探针"的旧事实重新引爆。
  service.recordRound(STAGE, { candidate: "c2", closed: [], stillFailing: ["A1", "A2"] });
  assert.equal(store.get(STAGE)!.status, "decided", "未到上限不得重新到线");
  assert.equal(canContinue(store.get(STAGE)!).allowed, true);

  // 交第二轮：到新上限（2/2）→ 重新触发
  service.recordRound(STAGE, { candidate: "c3", closed: [], stillFailing: ["A1", "A2"] });
  const card = store.get(STAGE)!;
  assert.equal(card.status, "decision_required", "到新上限必须重新到线");
  assert.equal(canContinue(card).allowed, false);
});

test("[G24] P1-1 反向：裁定后新增 P0 仍触发", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 6 });
  for (let index = 1; index <= 6; index += 1) {
    service.recordProbe(STAGE, { id: `p${index}`, purpose: "probe" });
  }
  service.decide(STAGE, { kind: "approve-increment", extraRounds: 1, extraProbes: 0 });
  assert.equal(store.get(STAGE)!.status, "decided");

  const finding = service.recordFinding(STAGE, { id: "P0-new", suggestedLevel: "P0", impact: "i", evidence: "e" });
  assert.equal(finding.ok, true);
  if (!finding.ok) return;
  assert.equal(finding.card.status, "decision_required", "新增 P0 必须重新到线");
  assert.ok(finding.triggered?.some((t) => t.code === "trusted_p0"));
});

test("[G25] P1-1 反向：裁定后第七个计费探针仍被拒", () => {
  const { service } = newService();
  baseCard(service, { adjacencyProbeLimit: 6 });
  for (let index = 1; index <= 6; index += 1) {
    service.recordProbe(STAGE, { id: `p${index}`, purpose: "probe" });
  }
  service.decide(STAGE, { kind: "approve-increment", extraRounds: 1, extraProbes: 0 });
  const seventh = service.recordProbe(STAGE, { id: "p7", purpose: "第七个计费探针" });
  assert.equal(seventh.ok, false);
  if (seventh.ok) return;
  assert.equal(seventh.reasonCode, "PROBE_BUDGET_EXHAUSTED", "不因裁定而默认获批");
});

test("[G26] P1-2 原路径：同次待决补录普通 P1 不新增通知", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 1 });
  service.recordProbe(STAGE, { id: "p1", purpose: "用尽" });
  const before = store.get(STAGE)!.decisions.length;
  assert.equal(before, 1, "首次到线发一次");

  const p1 = service.recordFinding(STAGE, { id: "F-plain", suggestedLevel: "P1", impact: "i", evidence: "e" });
  assert.equal(p1.ok, true);
  if (!p1.ok) return;
  assert.equal(p1.triggered, undefined, "补录普通 P1 不得触发新通知");
  assert.equal(store.get(STAGE)!.decisions.length, 1, "账本不得多一条");
});

test("[G27] P1-2 原路径：连续新增两个不同 P0 各自提醒，摘要列出全部", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 1 });
  service.recordProbe(STAGE, { id: "p1", purpose: "用尽" });
  assert.equal(store.get(STAGE)!.decisions.length, 1);

  const first = service.recordFinding(STAGE, { id: "P0-one", suggestedLevel: "P0", impact: "i1", evidence: "e1" });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.ok(first.triggered, "第一个 P0 要提醒");
  assert.equal(store.get(STAGE)!.decisions.length, 2);

  const second = service.recordFinding(STAGE, { id: "P0-two", suggestedLevel: "P0", impact: "i2", evidence: "e2" });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.ok(second.triggered, "第二个 P0 必须单独提醒");
  assert.equal(store.get(STAGE)!.decisions.length, 3, "两个 P0 各一条通知");

  // 摘要必须同时列出两个 P0，不能只显示第一个
  const reasons = store.get(STAGE)!.decisions.at(-1)!.reasons;
  const p0Reason = reasons.find((reason) => reason.code === "trusted_p0");
  assert.ok(p0Reason, "摘要必须含 trusted_p0");
  assert.match(p0Reason!.detail, /P0-one/);
  assert.match(p0Reason!.detail, /P0-two/, "摘要不能只显示第一个 P0");
});

test("[G28] P1-2 反向：同一 P0 不重复提醒", () => {
  const { service, store } = newService();
  baseCard(service, { adjacencyProbeLimit: 1 });
  service.recordProbe(STAGE, { id: "p1", purpose: "用尽" });
  service.recordFinding(STAGE, { id: "P0-one", suggestedLevel: "P0", impact: "i", evidence: "e" });
  const after = store.get(STAGE)!.decisions.length;

  // 再补一个普通 P1，不应重复提醒 P0-one
  const again = service.recordFinding(STAGE, { id: "F-plain", suggestedLevel: "P1", impact: "i", evidence: "e" });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.triggered, undefined);
  assert.equal(store.get(STAGE)!.decisions.length, after);
});
