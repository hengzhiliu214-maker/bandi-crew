import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { EventBus } from "../src/core/event-bus.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { ChannelWatchService } from "../src/core/channel-watch.ts";
import { RunManager } from "../src/core/run-manager.ts";
import { MessageRouter } from "../src/core/message-router.ts";
import {
  classifyRunResolution,
  classifyTerminalFailure,
  judgeRunOutcome,
  matchInterceptionNotice,
  matchModelErrorEnvelope,
  matchRawTerminalError,
} from "../src/core/run-outcome.ts";
import { buildWorkAnalysis } from "../src/core/work-analysis.ts";
import { buildConversationGraph } from "../src/core/conversation-graph.ts";
import type {
  AgentId,
  AgentProfile,
  AgentStatus,
  ChatMessage,
  Conversation,
  InteractionMode,
  MessageRouteState,
  RunResult,
  SeatDeliveryReceipt,
} from "../src/shared/types.ts";

/**
 * Codex 复核（提交 4c5a679）提出的六条问题回归。
 *
 * 1. 真实安全拦截（Codex cyber_policy、last_agent_message=null）被判成功。
 * 2. 历史 51 条只修了会话图：工作分析、聊天标签、run.completed 消费者仍按完成。
 * 3. 新规则误判正常回答（引用模型错误原文的清单、"529 条订单"）。
 * 4. 未知名字改 blocked 破坏 @user: 收尾标记的监督语义。
 * 5. 监督不可用没有会话级状态。
 * 6. 回执遗漏与矛盾（连续标记空任务、沿用上一位员工、显式未知名）。
 */

// ---------------------------------------------------------------------------
// 1. 真实安全拦截
// ---------------------------------------------------------------------------

/** 已拦截历史消息（msg_000004）的拦截告知原文。 */
const CYBER_POLICY_NOTICE =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";

/** 底层结束事件（rollout jsonl 第 376 行）的结构化形态。 */
const CYBER_POLICY_TERMINAL = {
  reason: "cyber_policy",
  message: CYBER_POLICY_NOTICE,
};

test("真实拦截形态：正文是普通说明、终态是 cyber_policy 时判为 intercepted", () => {
  const detail = classifyRunResolution("我会沿用上一轮验收标准，先核验两条 P0 反例。", {
    failure: CYBER_POLICY_TERMINAL,
  });
  assert.equal(detail.outcome, "intercepted");
  assert.equal(detail.reason, "cyber_policy");
  assert.equal(detail.source, "runtime");
});

test("真实拦截形态：正文为空 + 终态错误，不再判成 empty_reply 之外的成功", () => {
  const detail = classifyRunResolution("", { failure: CYBER_POLICY_TERMINAL });
  assert.equal(detail.outcome, "intercepted");
});

test("底层结束事件的原始 JSON 也能识别出 cyber_policy", () => {
  const raw = JSON.stringify({
    type: "event_msg",
    payload: {
      type: "task_complete",
      last_agent_message: null,
      error: { message: CYBER_POLICY_NOTICE, codex_error_info: "cyber_policy" },
    },
  });
  const detail = matchRawTerminalError(raw);
  assert.ok(detail);
  assert.equal(detail.outcome, "intercepted");
  assert.equal(detail.reason, "cyber_policy");
});

test("历史重放：落盘正文是普通说明、过程区最后一段是策略拦截说明 → intercepted", () => {
  const historical: ChatMessage = {
    id: "msg_000004",
    kind: "agent",
    agentId: "solution",
    runId: "run_solution_x",
    content: "两条原 P0 探针的指定场景已有改善……因此暂不能把修复结论扩大为 P0 已关闭。",
    createdAt: "2026-12-09T06:22:00.000Z",
    startedAt: "2026-12-09T06:15:00.000Z",
    completedAt: "2026-12-09T06:22:00.000Z",
    status: "done",
    runStatus: "completed",
    processTimeline: [
      { type: "text", text: "Codex 模型已切换为 6 Astra (max)。" },
      { type: "tools", count: 15, failedCount: 3 },
      { type: "text", text: `${CYBER_POLICY_NOTICE}\n\n` },
    ],
  };
  const detail = judgeRunOutcome(historical);
  assert.ok(detail);
  assert.equal(detail.outcome, "intercepted");
  assert.equal(detail.reason, "cyber_policy");
  assert.equal(detail.source, "replay");
});

test("RunManager 结算：运行时终态错误优先于正文判定", async () => {
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const published: string[] = [];
  eventBus.subscribe((event) => published.push(event.type));
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get() {
        return {
          send: () => Promise.resolve<RunResult>({
            content: "这一轮看起来正常的一段说明。",
            failure: CYBER_POLICY_TERMINAL,
          }),
          interrupt: () => true,
        };
      },
    },
    buildPrompt: (_agentId, prompt) => prompt,
    onRunCompleted: () => { published.push("onRunCompleted"); },
  });

  const run = manager.enqueue("solution", "check", {
    id: "src",
    kind: "user",
    content: "@Codex: check",
    createdAt: new Date().toISOString(),
    status: "sent",
  } satisfies ChatMessage);
  await new Promise((resolve) => setImmediate(resolve));

  const stored = messages.get(run.resultMessageId);
  assert.ok(stored);
  assert.equal(stored.runOutcome, "intercepted");
  assert.equal(stored.status, "error");
  // 2 的消费者语义：非成功结果不发 run.completed、不走 onRunCompleted。
  assert.ok(!published.includes("run.completed"), "non-ok run must not publish run.completed");
  assert.ok(published.includes("run.failed"), "non-ok run must publish run.failed");
  assert.ok(!published.includes("onRunCompleted"), "non-ok run must not trigger follow-up routing");
});

// ---------------------------------------------------------------------------
// 2. 所有读侧 / 消费者使用同一套判定
// ---------------------------------------------------------------------------

function historyMessage(id: string): ChatMessage {
  return {
    id,
    kind: "agent",
    agentId: "supervisor",
    runId: `run_${id}`,
    content: "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
    createdAt: "2026-12-07T12:46:00.000Z",
    startedAt: "2026-12-07T12:45:58.000Z",
    completedAt: "2026-12-07T12:46:00.529Z",
    status: "done",
    runStatus: "completed",
  };
}

test("工作分析：历史 51 条模型报错按失败统计，不再计入完成", () => {
  const conversation: Conversation = {
    id: "conv",
    workspaceId: "ws",
    name: "历史会话",
    createdAt: "2026-12-07T00:00:00.000Z",
    lastOpenedAt: "2026-12-07T00:00:00.000Z",
  };
  const root: ChatMessage = {
    id: "root",
    kind: "user",
    content: "@Codex: 验收",
    createdAt: "2026-12-07T12:00:00.000Z",
    status: "sent",
  };
  const failedRuns = [
    { ...historyMessage("msg_000005"), parentMessageId: "root" },
    { ...historyMessage("msg_000008"), parentMessageId: "root" },
  ];
  // 正常回复必须挂在同一个任务根下（parentMessageId 指向根），否则按
  // 「上游根不在窗口内」的既有规则会自成任务。
  const okRun: ChatMessage = {
    ...historyMessage("msg_000006"),
    content: "验收结论：两项已修。",
    agentId: "solution",
    parentMessageId: "root",
  };
  const analysis = buildWorkAnalysis({
    workspaceId: "ws",
    conversations: [{ conversation, messages: [root, ...failedRuns, okRun] }],
    agentLabels: new Map(),
    days: 30,
    now: new Date("2026-12-08T00:00:00.000Z"),
  });

  // 三次运行挂在同一个根下，构成同一个任务：
  //  - 两条模型报错：修复前都是 completed，现在必须是 failed；
  //  - 一条正常回复：仍是 completed。
  // 任务结论看最新一次运行 → failed（修复前这里报 completed / 0 失败）。
  assert.equal(analysis.tasks.length, 1);
  assert.equal(analysis.tasks[0]?.status, "failed");
  assert.deepEqual(analysis.tasks[0]?.runs.map((run) => run.status), ["failed", "failed", "completed"]);
  assert.equal(analysis.summary.failedTasks, 1);
  assert.equal(analysis.summary.completedTasks, 0);
});

test("会话图：历史模型报错节点判失败（读侧同一套判定）", () => {
  const graph = buildConversationGraph({
    workspaceId: "ws",
    conversationId: "conv",
    agentLabels: new Map(),
    messages: [
      {
        id: "root",
        kind: "user",
        content: "@Codex: 验收",
        createdAt: "2026-12-07T12:00:00.000Z",
        status: "sent",
      },
      { ...historyMessage("msg_000005"), parentMessageId: "root" },
    ],
  });
  assert.equal(graph.nodes.find((node) => node.id === "msg_000005")?.status, "failed");
});

// ---------------------------------------------------------------------------
// 3. 正常回答不得误判
// ---------------------------------------------------------------------------

test("引用模型错误原文的清单不判失败", () => {
  const quoting = [
    "复核结论如下：",
    "- 报错原文：The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
    "- 处置：把监工模型换成 gpt-6-astra 后复测通过。",
  ].join("\n");
  assert.equal(matchModelErrorEnvelope(quoting), null);
  assert.equal(classifyRunResolution(quoting).outcome, "ok");
});

test("「本月正常处理 529 条订单」这类正常正文不判失败", () => {
  const normal = "本月正常处理 529 条订单，全部正常，没有 529 overloaded 报错。";
  assert.equal(classifyRunResolution(normal).outcome, "ok");
  assert.equal(
    judgeRunOutcome({
      kind: "agent",
      content: normal,
      status: "done",
      runStatus: "completed",
    })?.outcome,
    "ok",
  );
});

test("整段就是错误信封时仍判 model_error（历史实例 A）", () => {
  const envelope =
    "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.";
  assert.equal(classifyRunResolution(envelope).outcome, "model_error");
});

test("策略措辞以外的普通句子不算拦截", () => {
  assert.equal(matchInterceptionNotice("安全策略复查通过，policy 文档已更新。"), null);
  assert.ok(matchInterceptionNotice(CYBER_POLICY_NOTICE));
});

test("结构化错误码映射：未知错误码也按失败处理，不默认成功", () => {
  const detail = classifyTerminalFailure({ reason: "some_new_failure" });
  assert.notEqual(detail.outcome, "ok");
});

// ---------------------------------------------------------------------------
// 4. @user: 是收尾标记，不是「无此席位」
// ---------------------------------------------------------------------------

const agents: readonly AgentProfile[] = [
  { id: "solution", name: "Codex", runtime: "codex", cwd: "/tmp", systemPrompt: "design" },
  { id: "reviewer", name: "Muse", runtime: "claude-code", cwd: "/tmp", systemPrompt: "review" },
];

function createRouter(options: { mode?: InteractionMode; lastDirectAgentId?: AgentId } = {}) {
  const runs: Array<{ agentId: AgentId; runId: string }> = [];
  const systemMessages: string[] = [];
  const routeStates: MessageRouteState[] = [];
  const receipts: SeatDeliveryReceipt[][] = [];
  const state: { mode: InteractionMode; lastDirectAgentId?: AgentId } = {
    mode: options.mode ?? "supervised",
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

function message(content: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    kind: "user",
    content,
    createdAt: new Date().toISOString(),
    status: "sent",
    ...overrides,
  };
}

test("@user: 收尾标记不产生回执、不判 blocked（否则监督被再次触发）", () => {
  const { router, routeStates, receipts, systemMessages } = createRouter();
  router.process(message("@user: 本轮收尾，结论如下。", { kind: "agent", agentId: "supervisor" }));

  assert.deepEqual(routeStates, ["ignored"]);
  const merged = receipts.at(-1) ?? [];
  assert.ok(!merged.some((receipt) => receipt.name.toLowerCase() === "user"), "@user must not become a seat receipt");
  assert.ok(!systemMessages.some((text) => text.includes("user")), "no hint about a missing @user employee");
});

test("@user: 与真实指派混写时只派发真实席位", () => {
  const { router, runs, receipts } = createRouter();
  router.process(message("@Codex: 复核\n\n@user: 收尾"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  const merged = receipts.at(-1) ?? [];
  assert.deepEqual(merged.map((receipt) => [receipt.name, receipt.state]), [["Codex", "dispatched"]]);
});

// ---------------------------------------------------------------------------
// 5. 监督不可用必须是会话级可见状态
// ---------------------------------------------------------------------------

function createChannelWatch(opts: { statuses: Record<AgentId, AgentStatus> }) {
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const enqueueCalls: Array<{ agentId: AgentId }> = [];
  const agentRegistry = {
    ids: () => Object.keys(opts.statuses),
    has: (id: string) => id in opts.statuses,
    get: (id: string) => {
      const status = opts.statuses[id];
      if (status === undefined) throw new Error(`Unknown agent: ${id}`);
      return { getStatus: () => status };
    },
  };
  const runManager = {
    hasQueuedRuns: () => false,
    enqueue: (agentId: AgentId) => {
      enqueueCalls.push({ agentId });
      return { id: `run_${agentId}`, agentId, prompt: "", sourceMessage: {} as ChatMessage, status: "queued" as const, createdAt: "", resultMessageId: "m", activity: [] };
    },
  };
  const profiles: AgentProfile[] = [{
    id: "supervisor",
    name: "Supervisor",
    runtime: "claude-code",
    cwd: "/tmp",
    systemPrompt: "supervise",
    triggers: { onUnassignedMessage: true, onAgentBlocked: true, debounceMs: 0 },
  }];
  const service = new ChannelWatchService("conv", agentRegistry as any, runManager as any, messages, eventBus, profiles);
  return { service, eventBus, enqueueCalls };
}

test("监督未注册：留下 not_registered 的会话级不可用状态", () => {
  const { service, eventBus } = createChannelWatch({ statuses: { dev: "idle" } });
  eventBus.publish({
    type: "message.created",
    conversationId: "conv",
    message: message("没人接活", { interactionMode: "supervised" }),
  });
  const state = service.supervisionAvailability();
  assert.ok(state, "supervision availability must be recorded");
  assert.equal(state.available, false);
  assert.equal(state.state, "not_registered");
  assert.ok(state.message.length > 0);
  service.dispose();
});

test("监督已停止：留下 stopped 状态而不是静默返回", () => {
  const { service, eventBus, enqueueCalls } = createChannelWatch({ statuses: { supervisor: "stopped" } });
  eventBus.publish({
    type: "message.created",
    conversationId: "conv",
    message: message("没人接活", { interactionMode: "supervised" }),
  });
  assert.equal(enqueueCalls.length, 0);
  assert.equal(service.supervisionAvailability()?.state, "stopped");
  assert.equal(service.supervisionAvailability()?.available, false);
  service.dispose();
});

test("监督可用时状态为 ready，触发计数正常", () => {
  const { service, eventBus, enqueueCalls } = createChannelWatch({ statuses: { supervisor: "idle" } });
  eventBus.publish({
    type: "message.created",
    conversationId: "conv",
    message: message("没人接活", { interactionMode: "supervised" }),
  });
  assert.deepEqual(enqueueCalls.map((call) => call.agentId), ["supervisor"]);
  assert.equal(service.supervisionAvailability()?.available, true);
  service.dispose();
});

// ---------------------------------------------------------------------------
// 6. 回执遗漏与矛盾
// ---------------------------------------------------------------------------

test("连续标记导致空任务：两个已知席位都留下回执", () => {
  const { router, runs, receipts, routeStates } = createRouter();
  router.process(message("@Codex:@Muse:"));
  assert.equal(runs.length, 0);
  const merged = receipts.at(-1) ?? [];
  assert.deepEqual(merged.map((receipt) => receipt.name).sort(), ["Codex", "Muse"]);
  assert.ok(merged.every((receipt) => receipt.state === "blocked"));
  assert.deepEqual(routeStates, ["blocked"]);
});

test("沿用上一位员工：同一席位不得同时「未送达」和「已送达」", () => {
  const { router, runs, receipts, routeStates } = createRouter({
    mode: "direct",
    lastDirectAgentId: "solution",
  });
  router.process(message("继续做"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  const merged = receipts.at(-1) ?? [];
  assert.equal(merged.length, 1);
  assert.deepEqual(merged.map((receipt) => [receipt.name, receipt.state]), [["Codex", "dispatched"]]);
  assert.deepEqual(routeStates, ["routed"]);
});

test("普通对话显式写不存在的名字：不再回退派给上一位", () => {
  const { router, runs, receipts, routeStates } = createRouter({
    mode: "direct",
    lastDirectAgentId: "solution",
  });
  router.process(message("@Ghost: 复核"));
  assert.equal(runs.length, 0, "an explicitly unknown name must not fall back to the previous employee");
  assert.deepEqual(routeStates, ["blocked"]);
  assert.deepEqual(receipts.at(-1)?.map((receipt) => [receipt.name, receipt.state]), [["Ghost", "unresolved"]]);
});

test("按席位合并：同名席位只保留最终状态", () => {
  const merged = (() => {
    // 直接经由路由跑一遍「先记未派发、后真正派发」的场景。
    const { router, receipts } = createRouter({ mode: "collaborative" });
    router.process(message("@Codex: a；@Muse: b"));
    return receipts.at(-1) ?? [];
  })();
  const names = merged.map((receipt) => receipt.name);
  assert.equal(new Set(names).size, names.length, "each seat appears once");
});

// ---------------------------------------------------------------------------
// 历史会话回归（读取已脱敏夹具 tests/fixtures/history-model-errors.json）
// ---------------------------------------------------------------------------

test("真实历史：51 条 cyber/模型报错在会话图与工作分析里都不再是完成", () => {
  const fixturePath = join(import.meta.dirname, "fixtures", "history-model-errors.json");
  const { messages } = JSON.parse(readFileSync(fixturePath, "utf8")) as { messages: ChatMessage[] };
  const graph = buildConversationGraph({
    workspaceId: "ws",
    conversationId: "conv",
    agentLabels: new Map(),
    messages,
  });
  const failedNodes = graph.nodes.filter((node) => node.status === "failed");
  assert.equal(failedNodes.length, 51, "all 51 stored model errors must show as failed");

  const conversation: Conversation = {
    id: "conv",
    workspaceId: "ws",
    name: "历史",
    createdAt: "2026-12-07T00:00:00.000Z",
    lastOpenedAt: "2026-12-07T00:00:00.000Z",
  };
  const analysis = buildWorkAnalysis({
    workspaceId: "ws",
    conversations: [{ conversation, messages }],
    agentLabels: new Map(),
    days: 365,
    now: new Date("2026-12-10T00:00:00.000Z"),
  });
  // 修复前这里是 52 完成 / 0 失败。
  assert.ok(analysis.summary.failedTasks >= 1, "work analysis must count the failing task as failed");
  assert.ok(
    analysis.summary.completedTasks < 52,
    "work analysis must not count the model-error tasks as completed",
  );
});
