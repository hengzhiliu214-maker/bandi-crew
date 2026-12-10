import assert from "node:assert/strict";
import test from "node:test";

import { EventBus } from "../src/core/event-bus.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { RunManager } from "../src/core/run-manager.ts";
import {
  classifyModelError,
  classifyRunFailure,
  classifyRunResolution,
  judgeRunOutcome,
  resolveRunOutcome,
} from "../src/core/run-outcome.ts";
import { buildConversationGraph } from "../src/core/conversation-graph.ts";
import type { ChatMessage, RunResult } from "../src/shared/types.ts";

/**
 * 地基一：运行结果与完成状态分开记。
 *
 * 两个历史实例（来自 ~/.orbit 真实落盘记录）：
 *  A. 155 条消息的会话里 51 条 supervisor 回复，正文是
 *     "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."
 *     但 status=done、runStatus=completed。
 *  B. 另有一次席位回复被 Orbit 输出守卫拦截（agent-session 的 final-answer
 *     safety guard 抛错）。修复后这类必须显示为失败/被拦截，不能显示完成。
 */

/** 历史实例 A 的原文（逐字取自落盘消息）。 */
const MODEL_NOT_SUPPORTED_TEXT = "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.";

/** 历史实例 B 的原文前缀（agent-session 守卫的抛错格式）。 */
const GUARD_REJECT_TEXT =
  "Agent response was rejected by the final-answer safety guard. First 200 chars: \"...\"";

function sourceMessage(): ChatMessage {
  return {
    id: "msg_source",
    kind: "user",
    content: "@review: work",
    createdAt: new Date().toISOString(),
    status: "sent",
  };
}

function createManager(send: () => Promise<RunResult>) {
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get() {
        return { send: () => send(), interrupt: () => true };
      },
    },
    buildPrompt: (_agentId, prompt) => prompt,
    onRunCompleted: () => {},
  });
  return { manager, messages, eventBus };
}

// --- 判定单元 ---------------------------------------------------------------

test("模型不支持的报错被识别为 model_error（历史实例 A 的原文）", () => {
  const detail = classifyModelError(MODEL_NOT_SUPPORTED_TEXT);
  assert.ok(detail, "must classify the historical model error");
  assert.equal(detail.outcome, "model_error");
  assert.equal(detail.reason, "model_not_supported");
  assert.ok(detail.message?.includes("not supported"));
});

test("输出守卫的拒绝被识别为 intercepted，而不是普通失败（历史实例 B）", () => {
  const detail = classifyRunFailure(GUARD_REJECT_TEXT);
  assert.ok(detail);
  assert.equal(detail.outcome, "intercepted");
  assert.equal(detail.reason, "output_guard");
});

test("空正文、私有路由上下文分别判为 empty_reply / intercepted", () => {
  assert.equal(classifyRunResolution("   ").outcome, "empty_reply");
  assert.equal(classifyRunResolution("正常回复").outcome, "ok");
  assert.equal(
    classifyRunResolution("残留 [OrbitPrivateRoutingContext] 的回复").outcome,
    "intercepted",
  );
});

// --- 结算路径 ---------------------------------------------------------------

test("运行正常落定、正文是模型报错原文但**没有结构化终态**：新运行不凭正文判失败", async () => {
  const { manager, messages } = createManager(async () => ({ content: MODEL_NOT_SUPPORTED_TEXT }));
  const run = manager.enqueue("supervisor", "check", sourceMessage());
  await new Promise((resolve) => setImmediate(resolve));

  const stored = messages.get(run.resultMessageId);
  assert.ok(stored);
  assert.equal(stored.runStatus, "completed");
  // 结构约定：新运行结算只看结构化终态事件与交付事实，正文扫描已从该路径移除。
  // 这里 runtime 没报告任何终态错误，因此不能凭正文内容改判失败。
  assert.equal(stored.runOutcome, "ok");
  // 但同一段正文在**历史重判**（没有 runOutcome 的旧记录）里仍判 model_error。
  assert.equal(
    resolveRunOutcome({ ...stored, runOutcome: undefined, runOutcomeDetail: undefined })?.outcome,
    "model_error",
  );
});

test("运行失败且原因是输出守卫时，落盘为 intercepted（历史实例 B）", async () => {
  const { manager, messages } = createManager(async () => {
    throw new Error(GUARD_REJECT_TEXT);
  });
  const run = manager.enqueue("verification", "check", sourceMessage());
  await new Promise((resolve) => setImmediate(resolve));

  const stored = messages.get(run.resultMessageId);
  assert.ok(stored);
  assert.equal(stored.runStatus, "failed");
  assert.equal(stored.runOutcome, "intercepted");
  assert.equal(stored.runOutcomeDetail?.reason, "output_guard");
  assert.equal(stored.status, "error");
});

test("取消的运行记为 aborted，不与失败/完成混淆", async () => {
  let rejectRuntime!: (error: Error) => void;
  const { manager, messages } = createManager(() => new Promise<RunResult>((_resolve, reject) => {
    rejectRuntime = reject;
  }));
  const run = manager.enqueue("verification", "check", sourceMessage());
  assert.equal(manager.cancel(run.id).ok, true);
  rejectRuntime(new Error("cancelled"));
  await new Promise((resolve) => setImmediate(resolve));

  const stored = messages.get(run.resultMessageId);
  assert.ok(stored);
  assert.equal(stored.runStatus, "cancelled");
  assert.equal(stored.runOutcome, "aborted");
});

// --- 历史重放（旧记录没有 runOutcome 字段） ----------------------------------

test("重放判定：历史那 51 条 completed/done 的模型报错现在判为失败", () => {
  const historical: ChatMessage = {
    id: "msg_000005",
    kind: "agent",
    agentId: "supervisor",
    content: MODEL_NOT_SUPPORTED_TEXT,
    createdAt: "2026-12-07T12:46:00.529Z",
    status: "done",
    runStatus: "completed",
    // 会话图只渲染带 runId 的员工消息（真实历史记录都带），这里补齐。
    runId: "run_000005",
    startedAt: "2026-12-07T12:45:58.000Z",
    // 真实记录有 completedAt；缺了它读侧会按「仍在运行」处理（既有语义）。
    completedAt: "2026-12-07T12:46:00.529Z",
  };
  const detail = resolveRunOutcome(historical);
  assert.ok(detail);
  assert.equal(detail.outcome, "model_error");
  // 会话图读侧同样不得再显示 completed。
  const graph = buildConversationGraph({
    workspaceId: "ws",
    conversationId: "conv",
    agentLabels: new Map([["supervisor", "监工"]]),
    messages: [
      { ...sourceMessage(), interactionMode: "supervised" },
      { ...historical, parentMessageId: "msg_source", interactionMode: "supervised" },
    ],
  });
  const node = graph.nodes.find((candidate) => candidate.id === historical.id);
  assert.ok(node);
  assert.equal(node.status, "failed");
});

test("重放判定：被拦截的历史记录判为 intercepted", () => {
  const historical: ChatMessage = {
    id: "msg_intercept",
    kind: "agent",
    agentId: "codex",
    content: GUARD_REJECT_TEXT,
    createdAt: new Date().toISOString(),
    status: "error",
    runStatus: "failed",
  };
  assert.equal(resolveRunOutcome(historical)?.outcome, "intercepted");
});

test("重放判定不会把在途运行误判为失败", () => {
  const running: ChatMessage = {
    id: "msg_running",
    kind: "agent",
    agentId: "codex",
    content: "codex is working...",
    createdAt: new Date().toISOString(),
    status: "running",
    runStatus: "running",
  };
  assert.equal(resolveRunOutcome(running), undefined);
  assert.equal(judgeRunOutcome(running), undefined);
  assert.equal(judgeRunOutcome({ ...running, status: "done", runStatus: "completed", content: "ok" })?.outcome, "ok");
});
