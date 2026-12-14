import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DispatchRegistry, performDispatch } from "../src/core/brain-dispatch.ts";
import { GateCardStore, GateService } from "../src/core/gate-card.ts";
import { canContinue } from "../src/core/gate-card.ts";
import type { PreflightInput } from "../src/core/brain-preflight.ts";

const WS = "ws-gate";
const AGENT = "agent-gate";
const STAGE = "stage-door";

function preflight(): PreflightInput {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-"));
  return {
    seat: { agentId: AGENT, enabled: true },
    runtime: { kind: "codex", available: true },
    model: { preferredModelId: "gpt-6.3-astra", choices: ["gpt-6.3-astra"] },
    requiredFiles: [],
    workspacePath: dir,
    versions: { orbitBuildId: "b", adapterVersion: "2.14.1", cliVersion: "0.177.4" },
  };
}

/**
 * 模拟 brain-door 里 buildPreflight 的闸门分支：
 * 只有显式关联 stage 且该阶段不可续派时才拒。
 */
function buildPreflightWithGate(store: GateCardStore, request: { stage?: string }) {
  if (request.stage) {
    const card = store.get(request.stage);
    if (card) {
      const gate = canContinue(card);
      if (!gate.allowed) return { error: `[${gate.reasonCode}] ${gate.message}` };
    }
  }
  return preflight();
}

test("[GD1] 未裁定阶段：关联续派被拦，runCreated=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-d1-"));
  const store = new GateCardStore(join(dir, "cards.json"));
  const service = new GateService(store);
  service.create({
    stage: STAGE, baseline: "b",
    items: [{ id: "A1", statement: "s", evidence: "e" }],
    roundLimit: 1,
  });
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1"] });
  assert.equal(store.get(STAGE)!.status, "decision_required");

  let dispatchCalls = 0;
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "续派", idempotencyKey: "gd1", stage: STAGE },
    {
      registry: new DispatchRegistry(join(dir, "registry.json")),
      buildPreflight: async (request) => buildPreflightWithGate(store, request),
      dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
    },
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.runCreated, false, "未裁定不得创建 run");
  assert.equal(dispatchCalls, 0);
  assert.match(outcome.receipt.reason ?? "", /GATE_DECISION_REQUIRED/);
});

test("[GD2] 无关派活不受影响（不关联 stage）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-d2-"));
  const store = new GateCardStore(join(dir, "cards.json"));
  const service = new GateService(store);
  service.create({ stage: STAGE, baseline: "b", items: [{ id: "A1", statement: "s", evidence: "e" }], roundLimit: 1 });
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1"] });
  assert.equal(store.get(STAGE)!.status, "decision_required");

  let dispatchCalls = 0;
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "无关任务", idempotencyKey: "gd2" },
    {
      registry: new DispatchRegistry(join(dir, "registry.json")),
      buildPreflight: async (request) => buildPreflightWithGate(store, request),
      dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
    },
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "dispatched", "无关派活必须正常放行");
  assert.equal(dispatchCalls, 1);
});

test("[GD3] 裁定批准增量后，关联续派放行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-d3-"));
  const store = new GateCardStore(join(dir, "cards.json"));
  const service = new GateService(store);
  service.create({ stage: STAGE, baseline: "b", items: [{ id: "A1", statement: "s", evidence: "e" }], roundLimit: 1 });
  service.recordRound(STAGE, { candidate: "c1", closed: [], stillFailing: ["A1"] });
  service.decide(STAGE, { kind: "approve-increment", extraRounds: 1, recheckItems: ["A1"] });

  let dispatchCalls = 0;
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "按批准续派", idempotencyKey: "gd3", stage: STAGE },
    {
      registry: new DispatchRegistry(join(dir, "registry.json")),
      buildPreflight: async (request) => buildPreflightWithGate(store, request),
      dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
    },
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "dispatched");
  assert.equal(dispatchCalls, 1);
});

test("[GD4] 裁定关闭阶段后，关联续派永久被拦", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-d4-"));
  const store = new GateCardStore(join(dir, "cards.json"));
  const service = new GateService(store);
  service.create({ stage: STAGE, baseline: "b", items: [{ id: "A1", statement: "s", evidence: "e" }] });
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1"], stillFailing: [] });
  service.decide(STAGE, { kind: "close-stage" });

  let dispatchCalls = 0;
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "已关闭", idempotencyKey: "gd4", stage: STAGE },
    {
      registry: new DispatchRegistry(join(dir, "registry.json")),
      buildPreflight: async (request) => buildPreflightWithGate(store, request),
      dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
    },
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.runCreated, false);
  assert.match(outcome.receipt.reason ?? "", /STAGE_CLOSED/);
  assert.equal(dispatchCalls, 0);
});

test("[GD5] 未加入复核循环的 stage（无卡）不拦", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-d5-"));
  const store = new GateCardStore(join(dir, "cards.json"));
  let dispatchCalls = 0;
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "无卡", idempotencyKey: "gd5", stage: "stage-none" },
    {
      registry: new DispatchRegistry(join(dir, "registry.json")),
      buildPreflight: async (request) => buildPreflightWithGate(store, request),
      dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
    },
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "dispatched");
  assert.equal(dispatchCalls, 1);
});

test("[GD6] P1-3 已关闭阶段：HTTP 422、零新增运行、原因 STAGE_CLOSED", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-door-d6-"));
  const store = new GateCardStore(join(dir, "cards.json"));
  const service = new GateService(store);
  service.create({ stage: STAGE, baseline: "b", items: [{ id: "A1", statement: "s", evidence: "e" }] });
  service.recordRound(STAGE, { candidate: "c1", closed: ["A1"], stillFailing: [] });
  service.decide(STAGE, { kind: "close-stage" });
  assert.equal(canContinue(store.get(STAGE)!).reasonCode, "STAGE_CLOSED");

  let dispatchCalls = 0;
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "已关阶段", idempotencyKey: "gd6-new-key", stage: STAGE },
    {
      registry: new DispatchRegistry(join(dir, "registry.json")),
      buildPreflight: async (request) => buildPreflightWithGate(store, request),
      dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
    },
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  const receipt = outcome.receipt;
  assert.equal(receipt.runCreated, false, "不得创建运行");
  assert.equal(dispatchCalls, 0, "不得派活");
  assert.match(receipt.reason ?? "", /STAGE_CLOSED/);

  // 复刻 brain-door 的状态码映射：STAGE_CLOSED 必须是 422，不是 500。
  const reasonText = receipt.reason ?? "";
  const gateBlocked = receipt.status === "failed"
    && (reasonText.startsWith("[GATE_") || reasonText.startsWith("[STAGE_CLOSED]"));
  const status = receipt.status === "blocked" || gateBlocked
    ? 422
    : receipt.status === "failed" ? 500 : 200;
  assert.equal(status, 422, "已关闭阶段必须返回 422");
});
