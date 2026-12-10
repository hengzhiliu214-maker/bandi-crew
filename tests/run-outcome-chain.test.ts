import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { EventBus } from "../src/core/event-bus.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { RunManager } from "../src/core/run-manager.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { ChannelWatchService } from "../src/core/channel-watch.ts";
import { MessageRouter } from "../src/core/message-router.ts";
import { classifyRunResolution, resolveRunOutcome } from "../src/core/run-outcome.ts";
import type { AgentRuntime, AgentRuntimeRunOptions } from "../src/core/agent-runtime.ts";
import type {
  AgentId,
  AgentProfile,
  ChatMessage,
  InteractionMode,
  MessageRouteState,
  RunResult,
  SeatDeliveryReceipt,
} from "../src/shared/types.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

/**
 * 第二轮复核（Codex 对 b8059f7）的六条整改回归。
 *
 * 关键教训：上一轮「历史重放判对了」不等于「运行链修好了」。这里的第 1 条
 * 是**整条链**（AgentSession → RunManager）联调，不是重放。
 */

// ---------------------------------------------------------------------------
// 1. 安全拦截的终态错误必须被真实采集并按失败结算
// ---------------------------------------------------------------------------

const CYBER_POLICY_MESSAGE =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";

/** 一个按真实顺序产出过程文本、并以结构化错误结束的 runtime 桩。 */
function runtimeThatEndsWithCyberPolicy(): { runtime: AgentRuntime; enqueued: string[] } {
  const enqueued: string[] = [];
  const runtime: AgentRuntime = {
    kind: "codex",
    transport: "acp",
    protocolVersion: 1,
    run(options: AgentRuntimeRunOptions) {
      // 真实链路：策略拦截说明先作为过程输出到达，之后回合以 error 结束。
      options.onOutput?.(CYBER_POLICY_MESSAGE);
      options.onActivity?.({ type: "error", message: CYBER_POLICY_MESSAGE, timestamp: new Date().toISOString() });
      enqueued.push(options.prompt);
      return {
        process: { kill() {}, pid: 4242, interrupt() {} },
        result: Promise.resolve(
          "两条原 P0 探针已有改善，但暂不能把结论扩大为 P0 已关闭。",
        ),
        sessionId: Promise.resolve("sess-1"),
        terminalFailure: Promise.resolve({ reason: "cyber_policy", message: CYBER_POLICY_MESSAGE }),
      };
    },
  };
  return { runtime, enqueued };
}

test("运行链联调：ACP→AgentSession→RunManager 收到 cyber_policy 后判 intercepted（不是 done/ok）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-chain-"));
  const { runtime } = runtimeThatEndsWithCyberPolicy();
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const published: Array<{ type: string; runOutcome?: string }> = [];
  eventBus.subscribe((event) => {
    if (event.type === "run.completed" || event.type === "run.failed") {
      published.push({ type: event.type, runOutcome: "runOutcome" in event ? event.runOutcome : undefined });
    }
  });

  const session = new AgentSession({
    id: "writer",
    label: "Writer",
    cwd: dir,
    runtime,
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();

  let followups = 0;
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt,
    onRunCompleted: () => { followups += 1; },
  });

  const run = manager.enqueue("writer", "复核", {
    id: "src",
    kind: "user",
    content: "@Writer: 复核",
    createdAt: new Date().toISOString(),
    status: "sent",
  } satisfies ChatMessage);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const stored = messages.get(run.resultMessageId);
  assert.ok(stored, "run result message must exist");
  // 关键断言：运行链（不是重放）必须给出 failed / intercepted。
  assert.equal(stored.runOutcome, "intercepted");
  assert.equal(stored.runOutcomeDetail?.reason, "cyber_policy");
  assert.equal(stored.status, "error");
  assert.equal(published.filter((event) => event.type === "run.completed").length, 0);
  assert.equal(published.filter((event) => event.type === "run.failed").length, 1);
  assert.equal(followups, 0, "a non-ok run must not trigger follow-up routing");
  manager.dispose();
});

test("运行链联调：终态采集缓冲区确有写入（策略说明来自 onOutput）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-chain-"));
  const { runtime } = runtimeThatEndsWithCyberPolicy();
  const eventBus = new EventBus();
  const session = new AgentSession({
    id: "writer",
    label: "Writer",
    cwd: dir,
    runtime,
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();
  const result: RunResult = await session.send("run-1", "复核");
  // 终端终态是 AgentSession 上送的结构化失败——它有值，说明采集链是通的。
  assert.equal(result.failure?.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// 2. 聊天标签：历史消息必须走同一套重判
// ---------------------------------------------------------------------------

test("历史 51 条与拦截条：读侧重判给出非 ok 结果（聊天标签据此改名）", () => {
  const historical: ChatMessage = {
    id: "msg_000005",
    kind: "agent",
    agentId: "supervisor",
    runId: "run_x",
    content: "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
    createdAt: "2026-12-07T12:46:00.000Z",
    startedAt: "2026-12-07T12:45:58.000Z",
    completedAt: "2026-12-07T12:46:00.529Z",
    status: "done",
    runStatus: "completed",
  };
  assert.equal(resolveRunOutcome(historical)?.outcome, "model_error");

  const intercepted: ChatMessage = {
    id: "msg_000004",
    kind: "agent",
    agentId: "solution",
    runId: "run_y",
    content: "已核到收据账本、拒写分支和查询鉴权的实现变更。",
    createdAt: "2026-12-09T06:22:00.000Z",
    startedAt: "2026-12-09T06:15:00.000Z",
    completedAt: "2026-12-09T06:22:00.000Z",
    status: "done",
    runStatus: "completed",
    processTimeline: [
      { type: "text", text: "Codex 模型已切换为 6 Astra (max)。" },
      { type: "tools", count: 15, failedCount: 3 },
      { type: "text", text: `${CYBER_POLICY_MESSAGE}` },
    ],
  };
  assert.equal(resolveRunOutcome(intercepted)?.outcome, "intercepted");
});

// ---------------------------------------------------------------------------
// 3 / 4. 错误格式 vs 正常引用；JSON 格式模型错误
// ---------------------------------------------------------------------------

/** 真实 msg_000004 / msg_000006 的正文（逐字，来自 orbit-demo 会话）。 */
const REAL_JSON_MODEL_ERROR =
  "{\"detail\":\"The 'gpt-6.1-terra' model is not supported when using Codex with a ChatGPT account.\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"model_not_found\",\"message\":\"The 'gpt-6.1-terra' model is not supported when using Codex with a ChatGPT account.\"}}";

test("真实 JSON 格式模型错误（msg_000004/msg_000006，model_not_found）判 model_error", () => {
  const detail = classifyRunResolution(REAL_JSON_MODEL_ERROR);
  assert.equal(detail.outcome, "model_error");
  assert.equal(detail.reason, "model_not_found");
  // 读侧重放同样必须判失败（4c5a679 时是对的，收紧规则后被改判成功 → 回归）。
  assert.equal(
    resolveRunOutcome({
      kind: "agent",
      content: REAL_JSON_MODEL_ERROR,
      status: "done",
      runStatus: "completed",
    })?.outcome,
    "model_error",
  );
});

test("正文里引用同一段 JSON（带解释）仍判正常", () => {
  const quoting = [
    "复核结论：",
    "```json",
    REAL_JSON_MODEL_ERROR,
    "```",
    "上面的错误是 11 月那次的历史记录，本次运行已正常完成。",
  ].join("\n");
  assert.equal(classifyRunResolution(quoting).outcome, "ok");
});

test("错误原文放开头 + 后接解释：判正常（上一轮漏项）", () => {
  const text = [
    "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
    "",
    "- 这是历史报错，原文保留在此便于追溯；",
    "- 本次复核已通过，结论：可以进入 S3。",
  ].join("\n");
  assert.equal(classifyRunResolution(text).outcome, "ok");
});

test("只有错误原文、没有任何解释：仍判 model_error", () => {
  const text =
    "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.";
  assert.equal(classifyRunResolution(text).outcome, "model_error");
});

// ---------------------------------------------------------------------------
// 5. 监督可用性：启动失败不得留下 available=true
// ---------------------------------------------------------------------------

function createChannelWatch(enqueue: () => void) {
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const agentRegistry = {
    ids: () => ["supervisor"],
    has: (id: string) => id === "supervisor",
    get: () => ({ getStatus: () => "idle" as const }),
  };
  const runManager = {
    hasQueuedRuns: () => false,
    enqueue,
  };
  const profiles: AgentProfile[] = [{
    id: "supervisor",
    name: "Supervisor",
    runtime: "codex",
    cwd: "/tmp",
    systemPrompt: "supervise",
    triggers: { onUnassignedMessage: true, debounceMs: 0 },
  }];
  const service = new ChannelWatchService("conv", agentRegistry as any, runManager as any, messages, eventBus, profiles);
  return { service, eventBus };
}

function supervisedUserMessage(): ChatMessage {
  return {
    id: `msg_${Math.random()}`,
    kind: "user",
    content: "没人接活",
    createdAt: new Date().toISOString(),
    status: "sent",
    interactionMode: "supervised",
  };
}

test("监督启动失败：留下 start_failed，不留 ready / available=true", () => {
  const { service, eventBus } = createChannelWatch(() => {
    throw new Error("监督会话不可用");
  });
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUserMessage() });
  const state = service.supervisionAvailability();
  assert.ok(state);
  assert.equal(state.available, false);
  assert.equal(state.state, "start_failed");
  assert.ok(state.message.includes("监督启动失败"));
  service.dispose();
});

test("监督启动成功：状态为 ready", () => {
  const { service, eventBus } = createChannelWatch(() => undefined);
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUserMessage() });
  assert.equal(service.supervisionAvailability()?.available, true);
  service.dispose();
});

// ---------------------------------------------------------------------------
// 6. 提示必须按最终合并回执生成
// ---------------------------------------------------------------------------

function createRouter(options: { mode?: InteractionMode; lastDirectAgentId?: AgentId } = {}) {
  const agents: readonly AgentProfile[] = [
    { id: "solution", name: "Codex", runtime: "codex", cwd: "/tmp", systemPrompt: "design" },
    { id: "reviewer", name: "Muse", runtime: "claude-code", cwd: "/tmp", systemPrompt: "review" },
  ];
  const runs: Array<{ agentId: AgentId; runId: string }> = [];
  const systemMessages: string[] = [];
  const routeStates: MessageRouteState[] = [];
  const receipts: SeatDeliveryReceipt[][] = [];
  const state: { mode: InteractionMode; lastDirectAgentId?: AgentId } = {
    mode: options.mode ?? "collaborative",
    lastDirectAgentId: options.lastDirectAgentId,
  };
  const router = new MessageRouter({
    availableAgents: agents,
    maxRouteDepth: 10,
    getInteractionMode: () => state.mode,
    getLastDirectAgentId: () => state.lastDirectAgentId,
    setLastDirectAgentId: (agentId) => { state.lastDirectAgentId = agentId; },
    createSystemMessage(content) {
      systemMessages.push(content);
      return { id: `sys-${systemMessages.length}`, kind: "system", content, createdAt: new Date().toISOString() };
    },
    startAgentRun(agentId) {
      const runId = `run-${agentId}-${runs.length + 1}`;
      runs.push({ agentId, runId });
      return runId;
    },
    markMessageRouted(_id, routeState) { routeStates.push(routeState); },
    recordSeatReceipts(_id, seatReceipts) { receipts.push(seatReceipts); },
    canAcceptRun: () => true,
  });
  return { router, runs, systemMessages, routeStates, receipts, state };
}

test("延续上一位员工且正文提到该员工：回执与提示一致（都算已送达）", () => {
  const { router, runs, systemMessages, receipts } = createRouter({
    mode: "direct",
    lastDirectAgentId: "solution",
  });
  router.process({
    id: "m1",
    kind: "user",
    content: "继续做，另外 @Codex 之前那份结论保留。",
    createdAt: new Date().toISOString(),
    status: "sent",
  });
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  const merged = receipts.at(-1) ?? [];
  assert.deepEqual(merged.map((receipt) => [receipt.name, receipt.state]), [["Codex", "dispatched"]]);
  // 提示里不得再说「没有派给这些席位」。
  assert.ok(
    !systemMessages.some((text) => text.includes("没有跟冒号")),
    "prompt must not claim an undispatched seat that was actually dispatched",
  );
  assert.ok(!systemMessages.some((text) => text.includes("没有收到")), "no false not-delivered notice");
});

// ---------------------------------------------------------------------------
// 真实 ACP runtime：终态采集必须有写入入口（上一轮的空缓冲区回归）
// ---------------------------------------------------------------------------

test("真实 runAcp：stderr 策略拦截 + 正常动作流 → terminalFailure=cyber_policy", async () => {
  const { runAcp } = await import("../src/core/acp-runtime.ts");
  const capturedOutput: string[] = [];
  const definition = {
    kind: "codex" as const,
    displayName: "Codex",
    buildCommand: () => ({ file: "codex", args: [] as string[] }),
  } as any;
  let currentOptions: unknown;
  const connector = (runOptions: unknown, _onSessionUpdate: unknown) => {
    currentOptions = runOptions;
    return ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    newSession: async () => ({ sessionId: "s1" }),
    prompt: async () => {
      // 策略拦截在真实链路里出现在 stderr：connector 经 options.onOutput 转出，
      // runAcp 把它写进终态缓冲区。这里必须走连接上的回调，而不是测试自己 push。
      (currentOptions as { onOutput?: (text: string) => void }).onOutput?.(CYBER_POLICY_MESSAGE);
      return { stopReason: "end_turn" } as any;
    },
    cancel: async () => undefined,
    close: () => undefined,
    setConfigOption: async () => ({ configOptions: [] }) as any,
      hasSession: () => true,
      connectionGeneration: 1,
      // 桩只需要 runAcp 真正调用的方法；其余用拒绝兜底，避免掩盖意外调用。
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    });
  };

  const handle = runAcp(
    {
      agentId: "writer",
      prompt: "复核",
      cwd: "/tmp",
      onOutput: (text: string) => capturedOutput.push(text),
    } as any,
    definition,
    connector,
  );
  const failure = await handle.terminalFailure;
  assert.ok(failure, "terminalFailure must be collected by the runtime itself");
  assert.equal(failure.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// 第三轮复核：四条接线整改
// ---------------------------------------------------------------------------

/** 真实 runAcp 桩：可控 prompt 行为，其余最小实现。 */
function acpStub(promptImpl: (emit: (text: string) => void) => unknown) {
  let currentOptions: unknown;
  const connector = (runOptions: unknown, _onSessionUpdate: unknown) => {
    currentOptions = runOptions;
    const emit = (text: string) => (currentOptions as { onOutput?: (t: string) => void }).onOutput?.(text);
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => promptImpl(emit) as any,
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }) as any,
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    };
  };
  return connector as any;
}

const ACP_DEFINITION = {
  kind: "codex",
  displayName: "Codex",
  buildCommand: () => ({ file: "codex", args: [] as string[] }),
} as any;

function runAcpOptions(onOutput?: (text: string) => void) {
  return { agentId: "writer", prompt: "复核", cwd: "/tmp", ...(onOutput ? { onOutput } : {}) } as any;
}

test("1a 拦截原因在异常分支不丢失：prompt 直接抛 cyber_policy 错误 → intercepted", async () => {
  const { runAcp } = await import("../src/core/acp-runtime.ts");
  const handle = runAcp(
    runAcpOptions(),
    ACP_DEFINITION,
    acpStub(() => {
      throw Object.assign(new Error("turn aborted"), { code: "cyber_policy" });
    }),
  );
  const failure = await handle.terminalFailure;
  assert.ok(failure, "exception path must still report the terminal failure");
  assert.equal(failure.reason, "cyber_policy");
});

test("1b 没有最终正文时，错误信封仍能作为拦截原因上送", async () => {
  const { runAcp } = await import("../src/core/acp-runtime.ts");
  const handle = runAcp(
    runAcpOptions(),
    ACP_DEFINITION,
    acpStub(() => ({ stopReason: "end_turn" })),
  );
  // 桩没有产出任何答案 → 没有终态证据，不能凭空造一个失败。
  assert.equal(await handle.terminalFailure, null);
  // 但整链上，空答案仍被 RunManager 判为 empty_reply（见 hardening 测试）。
});

test("3 正常报告引用历史策略错误：正文中的拦截原文不参与本轮终态判定", async () => {
  const { runAcp } = await import("../src/core/acp-runtime.ts");
  const report = [
    "复核结论：**通过。**",
    "",
    "历史记录中曾出现以下拦截：",
    `> ${CYBER_POLICY_MESSAGE}`,
    "",
    "那是上一轮的旧记录；本轮运行正常完成，所有检查项均已通过。",
  ].join("\n");
  // 正文经 onOutput 流出（stub 没有答案分片通道，这是唯一途径），按真实
  // 链路这就是 `output` 事件；判定必须把它当「引用」而不是本轮拦截。
  const handle = runAcp(
    runAcpOptions(),
    ACP_DEFINITION,
    acpStub((emit) => {
      emit(report);
      return { stopReason: "end_turn" };
    }),
  );
  const failure = await handle.terminalFailure;
  assert.equal(failure, null, "quoting a historical policy notice must not become the turn's terminal failure");

  // 正文侧同样判正常（读侧/结算层同一套规则）。
  assert.equal(classifyRunResolution(report).outcome, "ok");
});

test("4 正常 JSON（只有 detail 说明字段）不判模型错误", () => {
  const normal = JSON.stringify({ ok: true, detail: "本月正常处理 529 条订单。" });
  assert.equal(classifyRunResolution(normal).outcome, "ok");
  assert.equal(classifyRunResolution(JSON.stringify({ data: [1, 2, 3], detail: "已完成" })).outcome, "ok");
});

test("4 明确错误结构/错误码的 JSON 仍判失败", () => {
  const withError = JSON.stringify({
    detail: "x",
    error: { type: "invalid_request_error", code: "model_not_found", message: "x" },
  });
  assert.equal(classifyRunResolution(withError).outcome, "model_error");
  assert.equal(classifyRunResolution(withError).reason, "model_not_found");
  assert.equal(classifyRunResolution(JSON.stringify({ code: "cyber_policy", message: "flagged" })).outcome, "intercepted");
});

test("2 监督自身运行失败：按 run.failed 事件更新为不可用并广播", async () => {
  const { ChannelWatchService } = await import("../src/core/channel-watch.ts");
  const { EventBus } = await import("../src/core/event-bus.ts");
  const { MessageStore } = await import("../src/core/message-store.ts");
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const notified: Array<{ available: boolean; state: string }> = [];
  const agentRegistry = {
    ids: () => ["supervisor"],
    has: (id: string) => id === "supervisor",
    get: () => ({ getStatus: () => "idle" as const }),
  };
  const runManager = { hasQueuedRuns: () => false, enqueue: () => undefined };
  const profiles: AgentProfile[] = [{
    id: "supervisor",
    name: "Supervisor",
    runtime: "codex",
    cwd: "/tmp",
    systemPrompt: "supervise",
    triggers: { onUnassignedMessage: true, onRunFailed: true, debounceMs: 0 },
  }];
  const service = new ChannelWatchService(
    "conv",
    agentRegistry as any,
    runManager as any,
    messages,
    eventBus,
    profiles,
    undefined,
    (availability) => notified.push({ available: availability.available, state: availability.state }),
  );

  // 先触发一次成功启动 → ready。
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUserMessage() });
  assert.equal(service.supervisionAvailability()?.available, true);

  // 监督自己异步失败 → 必须变成不可用（外层 enqueue 早已返回，catch 不到）。
  eventBus.publish({
    type: "run.failed",
    conversationId: "conv",
    agentId: "supervisor",
    runId: "run-supervisor",
    error: "监督模型不可用",
    runOutcome: "model_error",
  } as never);

  const state = service.supervisionAvailability();
  assert.equal(state?.available, false);
  assert.equal(state?.state, "start_failed");
  assert.ok(state?.message.includes("监督模型不可用"));
  assert.ok(notified.some((entry) => entry.available === false), "availability change must be broadcast");
  service.dispose();
});
