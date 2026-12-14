import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPreflight, MAX_REQUIRED_FILES } from "../src/core/brain-preflight.ts";
import { validateDispatchRequest, requestDigestOf, DispatchRegistry, performDispatch } from "../src/core/brain-dispatch.ts";
import { RunObserver, STUCK_AFTER_MS } from "../src/core/run-observer.ts";
import { BrainEventLog, StallReporter } from "../src/core/brain-event-log.ts";
import { collectEvidence, MAX_HASH_FILE_BYTES } from "../src/core/brain-evidence.ts";
import type { RuntimeEvent } from "../src/shared/types.ts";

const WS = "ws-synthetic";
const CONV = "conv-synthetic";
const AGENT = "agent-synthetic";

function preflightInput(overrides: Partial<Parameters<typeof runPreflight>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-"));
  return {
    seat: { agentId: AGENT, enabled: true },
    runtime: { kind: "codex", available: true },
    model: { preferredModelId: "gpt-6.3-astra", choices: ["gpt-6.3-astra", "gpt-6.2-astra"] },
    requiredFiles: [] as string[],
    workspacePath: dir,
    versions: { orbitBuildId: "build-1", adapterVersion: "2.14.1", cliVersion: "0.177.4" },
    ...overrides,
  };
}

// ---------- 预检 ----------

test("[P1] 预检正常路径：全部通过", () => {
  const result = runPreflight(preflightInput());
  assert.equal(result.ok, true);
  assert.deepEqual(result.failed, []);
  const byCheck = Object.fromEntries(result.checks.map((check) => [check.check, check.status]));
  assert.equal(byCheck.seat, "pass");
  assert.equal(byCheck.runtime, "pass");
  assert.equal(byCheck.model, "pass");
  assert.equal(byCheck.versions, "pass");
});

test("[P2] 席位不存在 → 拒绝", () => {
  const result = runPreflight(preflightInput({ seat: null }));
  assert.equal(result.ok, false);
  assert.ok(result.failed.includes("seat"));
  const seat = result.checks.find((check) => check.check === "seat");
  assert.equal(seat?.reasonCode, "SEAT_NOT_FOUND");
});

test("[P3] 席位未启用 → 拒绝", () => {
  const result = runPreflight(preflightInput({ seat: { agentId: AGENT, enabled: false } }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "seat")?.reasonCode, "SEAT_DISABLED");
});

test("[P4] runtime 不可用 → 拒绝", () => {
  const result = runPreflight(preflightInput({ runtime: { kind: "codex", available: false } }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "runtime")?.reasonCode, "RUNTIME_UNAVAILABLE");
});

test("[P5] 首选模型不在列表 → 拒绝", () => {
  const result = runPreflight(preflightInput({
    model: { preferredModelId: "gpt-9-ghost", choices: ["gpt-6.3-astra"] },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "model")?.reasonCode, "MODEL_MISMATCH");
});

test("[P6] 模型列表不可得 → unknown 也算阻断", () => {
  const result = runPreflight(preflightInput({ model: { preferredModelId: "gpt-6.3-astra", choices: [] } }));
  assert.equal(result.ok, false, "unknown 不得当作通过");
  assert.equal(result.checks.find((c) => c.check === "model")?.status, "unknown");
});

test("[P7] 未设首选模型 → 拒绝", () => {
  const result = runPreflight(preflightInput({ model: { preferredModelId: null, choices: ["gpt-6.3-astra"] } }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "model")?.reasonCode, "MODEL_NOT_SELECTED");
});

test("[P8] 必需文件缺失 → 拒绝，且不创建 run", () => {
  const input = preflightInput({ requiredFiles: ["missing.md"] });
  const result = runPreflight(input);
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "INPUT_MISSING");
});

test("[P9] 必需文件齐全 → 通过", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-ok-"));
  writeFileSync(join(dir, "README.md"), "# ok\n");
  const result = runPreflight(preflightInput({ workspacePath: dir, requiredFiles: ["README.md"] }));
  assert.equal(result.ok, true);
});

test("[P10] 必需路径是目录 → 目录存在不等于文件齐全", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-dir-"));
  mkdirSync(join(dir, "subdir"));
  const result = runPreflight(preflightInput({ workspacePath: dir, requiredFiles: ["subdir"] }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "INPUT_NOT_FILE");
});

test("[P11] 必需文件越界（../ 或绝对路径）→ 拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-escape-"));
  for (const escape of ["../outside.txt", "/etc/passwd"]) {
    const result = runPreflight(preflightInput({ workspacePath: dir, requiredFiles: [escape] }));
    assert.equal(result.ok, false, escape + " 必须被拒绝");
    assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "INPUT_OUT_OF_ROOT");
  }
});

test("[P12] 必需文件超过上限 → 拒绝", () => {
  const many = Array.from({ length: MAX_REQUIRED_FILES + 1 }, (_, index) => `f${index}.txt`);
  const result = runPreflight(preflightInput({ requiredFiles: many }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "TOO_MANY_FILES");
});

test("[P13] 版本拿不到 → 记 unknown，但**不阻断**执行", () => {
  const result = runPreflight(preflightInput({
    versions: { orbitBuildId: null, adapterVersion: null, cliVersion: null },
  }));
  // 策略：版本是审计信息，不是执行前提。拿不到如实标 unknown，但不拦任务。
  assert.equal(result.ok, true, "版本 unknown 不得阻断");
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.versions.unknown, ["orbitBuildId", "adapterVersion", "cliVersion"]);
  assert.equal(result.versions.orbitBuildId, null, "不许编造");
  const versions = result.checks.find((c) => c.check === "versions");
  assert.equal(versions?.status, "unknown", "如实记录为 unknown");
  assert.equal(versions?.reasonCode, "VERSION_UNKNOWN");
});

test("[P14] 版本齐备 → 记为 pass", () => {
  const result = runPreflight(preflightInput());
  const versions = result.checks.find((c) => c.check === "versions");
  assert.equal(versions?.status, "pass");
  assert.deepEqual(result.versions.unknown, []);
});

// ---------- 正门请求校验与幂等 ----------

test("[D1] 缺必填字段 → invalid", () => {
  for (const bad of [{}, { workspaceId: WS }, { workspaceId: WS, agentId: AGENT }]) {
    const result = validateDispatchRequest(bad);
    assert.equal(result.ok, false);
  }
});

test("[D2] 空白 content → invalid", () => {
  const result = validateDispatchRequest({
    workspaceId: WS, agentId: AGENT, content: "   ", idempotencyKey: "k1",
  });
  assert.equal(result.ok, false);
});

test("[D3] 非法 approvalMode → invalid", () => {
  const result = validateDispatchRequest({
    workspaceId: WS, agentId: AGENT, content: "x", idempotencyKey: "k1", approvalMode: "yolo",
  });
  assert.equal(result.ok, false);
});

test("[D4] 正常请求 → valid 且字段原样保留", () => {
  const result = validateDispatchRequest({
    workspaceId: WS, agentId: AGENT, content: "do it", idempotencyKey: "k1",
    requiredFiles: ["a.md"], approvalMode: "full-access",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.request.agentId, AGENT);
  assert.equal(result.request.approvalMode, "full-access");
  assert.deepEqual(result.request.requiredFiles, ["a.md"]);
});

test("[D5] 请求摘要与字段顺序无关，与内容相关", () => {
  const a = { workspaceId: WS, agentId: AGENT, content: "x", idempotencyKey: "k", requiredFiles: ["b", "a"] };
  const b = { ...a, requiredFiles: ["a", "b"] };
  const c = { ...a, content: "y" };
  assert.equal(requestDigestOf(a), requestDigestOf(b), "排序后摘要应相同");
  assert.notEqual(requestDigestOf(a), requestDigestOf(c), "内容不同摘要必须不同");
});

test("[D6] 同 idempotencyKey 重发 → 返回原回执，不重复派活", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  const deps = {
    registry,
    buildPreflight: async () => preflightInput(),
    dispatch: async () => { dispatchCalls += 1; return { runId: "run-1", conversationId: CONV }; },
  };
  const body = { workspaceId: WS, agentId: AGENT, content: "task", idempotencyKey: "same-key" };
  const first = await performDispatch(body, deps);
  const second = await performDispatch(body, deps);
  assert.equal(first.kind, "ok");
  assert.equal(second.kind, "ok");
  assert.equal(dispatchCalls, 1, "第二次不得再派活");
  if (first.kind === "ok" && second.kind === "ok") {
    assert.equal(first.receipt.operationId, second.receipt.operationId);
    assert.equal(second.receipt.runId, "run-1");
  }
});

test("[D7] 同键不同内容 → 409 冲突", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-c-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  const deps = {
    registry,
    buildPreflight: async () => preflightInput(),
    dispatch: async () => ({ runId: "run-1", conversationId: CONV }),
  };
  await performDispatch({ workspaceId: WS, agentId: AGENT, content: "a", idempotencyKey: "k" }, deps);
  const conflict = await performDispatch({ workspaceId: WS, agentId: AGENT, content: "b", idempotencyKey: "k" }, deps);
  assert.equal(conflict.kind, "conflict");
});

test("[D8] 预检不过 → blocked 且绝不创建 run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-b-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  const deps = {
    registry,
    buildPreflight: async () => preflightInput({ requiredFiles: ["must-exist.md"] }),
    dispatch: async () => { dispatchCalls += 1; return { runId: "should-not-exist", conversationId: CONV }; },
  };
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "t", idempotencyKey: "k-block" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "blocked");
  assert.equal(outcome.receipt.runCreated, false);
  assert.equal(dispatchCalls, 0, "预检不过时 dispatch 不得被调用");
  assert.ok(outcome.receipt.preflight?.failed.includes("requiredFiles"));
});

test("[D9] 派活抛错 → failed 且 runCreated=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-f-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  const deps = {
    registry,
    buildPreflight: async () => preflightInput(),
    dispatch: async () => { throw new Error("enqueue exploded"); },
  };
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "t", idempotencyKey: "k-fail" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "failed");
  assert.equal(outcome.receipt.runCreated, false);
});

test("[D10] 工作区不存在 → failed（不创建 run）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-w-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  const deps = {
    registry,
    buildPreflight: async () => ({ error: "工作区不存在" }),
    dispatch: async () => { throw new Error("must not run"); },
  };
  const outcome = await performDispatch(
    { workspaceId: "ws-missing", agentId: AGENT, content: "t", idempotencyKey: "k-ws" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "failed");
  assert.equal(outcome.receipt.runCreated, false);
});

// ---------- 运行观察 ----------

/** 构造一条 run.activity；时间戳由调用方显式给定，跟随测试时钟。 */
function obsEvent(at: string, overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    type: "run.activity",
    workspaceId: WS,
    conversationId: CONV,
    agentId: AGENT,
    runId: "run-1",
    activity: { type: "process.text", text: "chunk", timestamp: at },
    ...overrides,
  } as RuntimeEvent;
}

test("[O1] 模型输出推进 lastProgressAt，elapsed 可算", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  clock += 5_000;
  observer.observe(obsEvent(new Date(clock).toISOString()));
  clock += 5_000;
  const snapshot = observer.snapshot();
  assert.equal(snapshot.running.length, 1);
  assert.equal(snapshot.running[0]!.elapsedSeconds, 10);
  assert.equal(snapshot.running[0]!.idleSeconds, 5);
  assert.equal(snapshot.running[0]!.stuck, false);
});

test("[O2] 长工具进行中不误报卡住", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString(), {
    activity: { type: "tool.started", name: "Bash", toolCallId: "t1", timestamp: new Date(clock).toISOString() },
  } as RuntimeEvent));
  // 远超 stuck 阈值，但工具仍在跑。
  clock += STUCK_AFTER_MS + 120_000;
  const snapshot = observer.snapshot();
  assert.equal(snapshot.running[0]!.toolRunning, true);
  assert.equal(snapshot.running[0]!.stuck, false, "工具进行中不得判卡住");
});

test("[O3] 无工具、长时间无进展 → stuck", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString()));
  clock += STUCK_AFTER_MS + 1_000;
  assert.equal(observer.snapshot().running[0]!.stuck, true);
});

test("[O4] 并发工具完成一个不清空全部", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString(), { activity: { type: "tool.started", name: "A", toolCallId: "t1", timestamp: new Date(clock).toISOString() } } as RuntimeEvent));
  observer.observe(obsEvent(new Date(clock).toISOString(), { activity: { type: "tool.started", name: "B", toolCallId: "t2", timestamp: new Date(clock).toISOString() } } as RuntimeEvent));
  observer.observe(obsEvent(new Date(clock).toISOString(), { activity: { type: "tool.completed", name: "A", toolCallId: "t1", timestamp: new Date(clock).toISOString() } } as RuntimeEvent));
  clock += STUCK_AFTER_MS + 1_000;
  const row = observer.snapshot().running[0]!;
  assert.equal(row.toolRunning, true, "t2 仍在跑");
  assert.equal(row.stuck, false);
});

test("[O5] 等待审批期间不判卡住", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString()));
  observer.observe({ type: "permission.requested", conversationId: CONV, permission: { id: "p1", kind: "execute" } } as unknown as RuntimeEvent);
  clock += STUCK_AFTER_MS + 1_000;
  const row = observer.snapshot().running[0]!;
  assert.equal(row.phase, "waiting_approval");
  assert.equal(row.stuck, false, "等审批不是卡住");
});

test("[O6] 终态进入 recentAbnormal（失败）", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  clock += 3_000;
  observer.observe({ type: "run.failed", conversationId: CONV, agentId: AGENT, runId: "run-1", error: "boom" } as RuntimeEvent);
  const snapshot = observer.snapshot();
  assert.equal(snapshot.running.length, 0);
  assert.equal(snapshot.recentAbnormal.length, 1);
  assert.equal(snapshot.recentAbnormal[0]!.outcome, "failed");
});

test("[O7] 超过 1 小时的异常不再列出", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({ type: "run.failed", conversationId: CONV, agentId: AGENT, runId: "run-old", error: "x" } as RuntimeEvent);
  clock += 3_600_000 + 60_000;
  assert.equal(observer.snapshot().recentAbnormal.length, 0);
});

test("[O8] 快照落盘后可恢复，重启前在跑的标为 unknown 且不刷新 startedAt", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-obs-"));
  const file = join(dir, "obs.json");
  const started = "2026-12-14T00:00:00.000Z";
  const first = new RunObserver(file, () => Date.parse(started));
  first.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: started, startedAt: started },
  } as RuntimeEvent);
  first.persist();
  assert.ok(existsSync(file));

  const second = new RunObserver(file, () => Date.parse("2026-12-14T02:00:00.000Z"));
  const snapshot = second.snapshot();
  assert.equal(snapshot.running.length, 0, "重启前在跑的不再显示为运行中");
  assert.equal(snapshot.recentAbnormal.length, 0);
  assert.equal(second.size(), 1);
});

// ---------- 事件账本 ----------

test("[E1] 写入后可增量读，nextSince 递进", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  log.append({ kind: "run.started", occurredAt: "2026-12-14T00:00:00.000Z", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r1", source: "runtime" });
  log.append({ kind: "run.completed", occurredAt: "2026-12-14T00:01:00.000Z", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r1", source: "runtime" });
  const all = log.read();
  assert.equal(all.events.length, 2);
  assert.equal(all.nextSince, "2026-12-14T00:01:00.000Z");

  const incremental = log.read("2026-12-14T00:00:00.000Z");
  assert.equal(incremental.events.length, 1);
  assert.equal(incremental.events[0]!.kind, "run.completed");
});

test("[E2] 空文件 → empty=true，不抛错", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-e-"));
  const log = new BrainEventLog(join(dir, "none.ndjson"));
  const result = log.read();
  assert.equal(result.empty, true);
  assert.deepEqual(result.events, []);
});

test("[E3] 坏行容错：跳过并计数", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-b-"));
  const file = join(dir, "events.ndjson");
  writeFileSync(file, '{"schemaVersion":1,"sequence":1,"eventId":"be-1","kind":"run.completed","occurredAt":"2026-12-14T00:00:00.000Z","workspaceId":"w","conversationId":"c","agentId":"a","runId":"r","source":"runtime"}\nnot-json\n');
  const log = new BrainEventLog(file);
  const result = log.read();
  assert.equal(result.events.length, 1);
  assert.equal(result.badLines, 1);
});

test("[E4] 卡住首次检出只写一次，恢复写一次", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-stall-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  const reporter = new StallReporter(log, () => Date.parse("2026-12-14T00:00:00.000Z"));
  const row = { runId: "r1", workspaceId: WS, conversationId: CONV, agentId: AGENT, idleSeconds: 400 };
  assert.equal(reporter.noteStuck(row), true, "首次检出要写事件");
  assert.equal(reporter.noteStuck(row), false, "重复采样不得重复写");
  assert.equal(reporter.noteRecovered(row), true, "恢复写一次");
  assert.equal(reporter.noteRecovered(row), false, "重复恢复不再写");
  const kinds = log.read().events.map((event) => event.kind);
  assert.deepEqual(kinds, ["run.stalled", "run.recovered"]);
});

// ---------- 证据采集（合成 git 仓库） ----------

function makeSynthRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "brain-ev-"));
  const run = (args: string[], input?: string) => {
    execFileSync("git", args, { cwd: dir, input, stdio: ["pipe", "pipe", "pipe"] });
  };
  run(["init", "-q"]);
  run(["config", "user.email", "synthetic@example.invalid"]);
  run(["config", "user.name", "synthetic"]);
  writeFileSync(join(dir, "tracked.txt"), "line-1\n");
  run(["add", "."]);
  run(["commit", "-qm", "init"]);
  return dir;
}

test("[V1] 证据采集：干净仓库含 HEAD / 分支 / 空变更", async () => {
  const dir = makeSynthRepo();
  const bundle = await collectEvidence(dir);
  assert.equal(bundle.schemaVersion, 1);
  assert.match(bundle.git.head ?? "", /^[0-9a-f]{40}$/);
  assert.ok(typeof bundle.git.branch === "string" && bundle.git.branch.length > 0, "必须记录分支名");
  assert.deepEqual(bundle.git.statusPorcelain, []);
  assert.deepEqual(bundle.changedFiles, []);
  assert.deepEqual(bundle.gaps, []);
});

test("[V2] 证据采集：改动文件带 sha256 与字节数", async () => {
  const dir = makeSynthRepo();
  writeFileSync(join(dir, "tracked.txt"), "line-1 changed\n");
  writeFileSync(join(dir, "added.txt"), "new file\n");
  const bundle = await collectEvidence(dir);
  const byPath = Object.fromEntries(bundle.changedFiles.map((file) => [file.path, file]));
  assert.equal(byPath["tracked.txt"]?.change, "modified");
  assert.match(byPath["tracked.txt"]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(byPath["tracked.txt"]?.bytes, "line-1 changed\n".length);
  assert.equal(byPath["added.txt"]?.change, "added");
  assert.match(byPath["added.txt"]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.ok((bundle.git.diffStat ?? "").includes("tracked.txt"));
});

test("[V3] 证据采集：大文件跳过摘要并记 gap，不静默省略", async () => {
  const dir = makeSynthRepo();
  const big = "x".repeat(MAX_HASH_FILE_BYTES + 1024);
  writeFileSync(join(dir, "big.bin"), big);
  const bundle = await collectEvidence(dir);
  const bigFile = bundle.changedFiles.find((file) => file.path === "big.bin");
  assert.equal(bigFile?.sha256, null, "超上限不摘要");
  assert.equal(bigFile?.bytes, big.length);
  assert.ok(bundle.gaps.some((gap) => gap.code === "SKIP_TOO_LARGE"), "必须记 gap");
});

test("[V4] 证据采集：不存在的仓库 → gaps 说明，不抛错", async () => {
  const bundle = await collectEvidence(join(tmpdir(), "brain-ev-does-not-exist-" + Date.now()));
  assert.equal(bundle.git.head, null);
  assert.ok(bundle.gaps.some((gap) => gap.code === "REPO_NOT_FOUND"));
});

test("[V5] 证据采集：声明不跑测试、不判定通过", async () => {
  const dir = makeSynthRepo();
  const bundle = await collectEvidence(dir);
  assert.match(bundle.disclaimer, /不运行测试/);
  assert.match(bundle.disclaimer, /不判断通过/);
  assert.equal("tests" in bundle, false, "第一版不含测试结果字段");
});
