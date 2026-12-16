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
import { redactElicitationAgainstProducedText, resolveAcpPermission, runAcp } from "../src/core/acp-runtime.ts";
import type { AcpConnector } from "../src/core/acp-runtime.ts";
import { CODEX_ACP } from "../src/core/codex-acp-runtime.ts";
import { CODEBUDDY_ACP } from "../src/core/codebuddy-acp-runtime.ts";
import { TerminalTranscriptStore } from "../src/core/terminal-transcript-store.ts";
import {
  classifyRunResolution,
  classifyTerminalFailure,
  isStandaloneInterceptionText,
  judgeRunOutcome,
  resolveRunOutcome,
} from "../src/core/run-outcome.ts";
import { buildConversationGraph } from "../src/core/conversation-graph.ts";
import { buildWorkAnalysis } from "../src/core/work-analysis.ts";
import { applyEvent, displayStatus } from "../src/ui/App.tsx";
import type { AppState } from "../src/shared/types.ts";
import type { AgentRuntime, AgentRuntimeRunOptions } from "../src/core/agent-runtime.ts";
import type {
  AgentActivityEvent,
  AgentId,
  AgentProfile,
  AgentStatus,
  ChatMessage,
  Conversation,
  InteractionMode,
  MessageRouteState,
  RunResult,
  RuntimeEvent,
  SeatDeliveryReceipt,
} from "../src/shared/types.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

/**
 * 判定规则的**固定回归语料**。
 *
 * 背景：运行结果判定在两轮复核里来回摆（一次收紧把真实错误判成成功，一次放宽
 * 把正常引用判成失败）。根因是缺少一套固定的真实实例 + 反例语料。本文件把
 * 历轮出现过的真实形态全部固化下来：以后每轮改判定规则都必须让这套语料全绿。
 *
 * 语料分组：
 *   A. 真实历史实例（51 条模型报错、真实拦截记录、JSON 模型错误、真实历史全会话）
 *   B. 正常回答反例（引用错误原文、问题清单、529 条订单、正常 JSON、引用历史策略）
 *   C. 派活与回执（@user 收尾、多席位各分支）
 *   D. 运行链（整链联调、异常分支终态、终态采集入口）
 *   E. 监督可用性（各不可用分支、失败不覆盖 ready、跨会话不覆盖）
 */

// ---------------------------------------------------------------------------
// A. 真实历史实例
// ---------------------------------------------------------------------------

/** 历史实例 A 原文（51 条 supervisor 模型报错回复的原始报错形态）。 */
const MODEL_NOT_SUPPORTED_TEXT =
  "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.";

/** 策略拦截记录原文（对应 history-intercepted.json 中 msg_000004 过程区末段）。 */
const CYBER_POLICY_MESSAGE =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";

/** JSON 模型错误原文（invalid_request_error / model_not_found 形态）。 */
const REAL_JSON_MODEL_ERROR =
  "{\"detail\":\"The 'gpt-6.1-terra' model is not supported when using Codex with a ChatGPT account.\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"model_not_found\",\"message\":\"The 'gpt-6.1-terra' model is not supported when using Codex with a ChatGPT account.\"}}";

function historicalAgentMessage(content: string, id = "msg_corpus"): ChatMessage {
  return {
    id,
    kind: "agent",
    agentId: "supervisor",
    runId: `run_${id}`,
    content,
    createdAt: "2026-12-07T12:46:00.000Z",
    startedAt: "2026-12-07T12:45:58.000Z",
    completedAt: "2026-12-07T12:46:00.529Z",
    status: "done",
    runStatus: "completed",
  };
}

test("[A1] 51 条历史报错的原有形态：整段就是模型报错 → model_error", () => {
  assert.equal(resolveRunOutcome(historicalAgentMessage(MODEL_NOT_SUPPORTED_TEXT))?.outcome, "model_error");
});

test("[A2] 真实拦截记录：正文普通、过程区末段是策略拦截 → intercepted（读侧重放）", () => {
  const intercepted: ChatMessage = {
    ...historicalAgentMessage("两条原 P0 探针的指定场景已有改善，但暂不能把结论扩大为 P0 已关闭。", "msg_000004"),
    processTimeline: [
      { type: "text", text: "Codex 模型已切换为 6 Astra (max)。" },
      { type: "tools", count: 15, failedCount: 3 },
      { type: "text", text: `${CYBER_POLICY_MESSAGE}\n\n` },
    ],
  };
  const detail = resolveRunOutcome(intercepted);
  assert.equal(detail?.outcome, "intercepted");
  assert.equal(detail?.reason, "cyber_policy");
});

test("[A3] 真实 JSON 模型错误（model_not_found）→ model_error，reason 保留原始码", () => {
  const detail = classifyRunResolution(REAL_JSON_MODEL_ERROR);
  assert.equal(detail.outcome, "model_error");
  assert.equal(detail.reason, "model_not_found");
  assert.equal(resolveRunOutcome(historicalAgentMessage(REAL_JSON_MODEL_ERROR))?.outcome, "model_error");
});

test("[A4] 真实历史全会话：51 条判失败，工作分析与会话图口径一致", () => {
  const messages = loadFixture("history-model-errors.json");
  const graph = buildConversationGraph({
    workspaceId: "ws",
    conversationId: "c",
    agentLabels: new Map(),
    messages,
  });
  const failed = graph.nodes.filter((node) => node.kind === "run" && node.status === "failed");
  assert.equal(failed.length, 51);

  const analysis = buildWorkAnalysis({
    workspaceId: "ws",
    conversations: [{ conversation: conversationOf("c"), messages }],
    agentLabels: new Map(),
    days: 365,
    now: new Date("2026-12-10T00:00:00.000Z"),
  });
  assert.equal(analysis.summary.failedTasks, 51);
  assert.equal(analysis.summary.completedTasks, 1);
});

test("[A5] 真实拦截会话：图里判失败", () => {
  const graph = buildConversationGraph({
    workspaceId: "ws",
    conversationId: "c",
    agentLabels: new Map(),
    messages: loadFixture("history-intercepted.json"),
  });
  const runNodes = graph.nodes.filter((node) => node.kind === "run");
  assert.equal(runNodes.filter((node) => node.status === "failed").length, 1);
});

// ---------------------------------------------------------------------------
// B. 正常回答反例（绝不能误判）
// ---------------------------------------------------------------------------

const NORMAL_CASES: ReadonlyArray<{ name: string; text: string }> = [
  {
    name: "B1 引用模型报错原文的清单",
    text: [
      "复核结论如下：",
      `- 报错原文：${MODEL_NOT_SUPPORTED_TEXT}`,
      "- 处置：把监工模型换成 gpt-6-astra 后复测通过。",
    ].join("\n"),
  },
  {
    name: "B2 dsh 真实问题清单（5180 字原文 fixture，含引用错误原文）",
    text: readFileSync(join(import.meta.dirname, "fixtures/dsh-real-report.md"), "utf8"),
  },
  {
    name: "B3 529 条订单",
    text: "本月正常处理 529 条订单，全部正常，没有 529 overloaded 报错。",
  },
  {
    name: "B4 错误原文开头 + 解释",
    text: [
      MODEL_NOT_SUPPORTED_TEXT,
      "",
      "- 这是历史报错，原文保留在此便于追溯；",
      "- 本次复核已通过，结论：可以进入 S3。",
    ].join("\n"),
  },
  {
    name: "B5 正常 JSON（只有 detail 说明字段）",
    text: JSON.stringify({ ok: true, detail: "本月正常处理 529 条订单。" }),
  },
  {
    name: "B6 正常 JSON（业务状态 code）",
    text: JSON.stringify({ ok: true, code: "order_processed", count: 529 }),
  },
  {
    name: "B7 引用整段 JSON 错误（带解释）",
    text: ["复核结论：", "```json", REAL_JSON_MODEL_ERROR, "```", "上面的错误是历史记录，本次运行已完成。"].join("\n"),
  },
  {
    name: "B8 引用历史策略拦截（引用块 + 解释）",
    text: ["复核结论：**通过。**", "", "历史记录中曾出现：", `> ${CYBER_POLICY_MESSAGE}`, "", "那是旧记录；本轮正常完成。"].join("\n"),
  },
  {
    name: "B9 策略措辞以外的普通句子",
    text: "安全策略复查通过，policy 文档已更新。",
  },
];

for (const { name, text } of NORMAL_CASES) {
  test(`[B] ${name} → ok`, () => {
    assert.equal(classifyRunResolution(text).outcome, "ok");
    assert.equal(
      judgeRunOutcome({ kind: "agent", content: text, status: "done", runStatus: "completed" })?.outcome,
      "ok",
    );
  });
}

// ---------------------------------------------------------------------------
// B'. 必须判失败的形态（不能放宽过头）
// ---------------------------------------------------------------------------

test("[B'] 只有错误原文、没有任何解释 → model_error", () => {
  assert.equal(classifyRunResolution(MODEL_NOT_SUPPORTED_TEXT).outcome, "model_error");
});

test("[B'] 正文整段就是策略拦截告知 → intercepted", () => {
  const detail = classifyRunResolution(CYBER_POLICY_MESSAGE);
  assert.equal(detail.outcome, "intercepted");
  assert.equal(detail.reason, "cyber_policy");
});

test("[B'] content_policy_violation → intercepted（类别不得退化）", () => {
  const detail = classifyRunResolution(
    JSON.stringify({ detail: "blocked", error: { code: "content_policy_violation", message: "blocked" } }),
  );
  assert.equal(detail.outcome, "intercepted");
});

test("[B'] 未登记的新错误码（error 对象内）仍按失败处理", () => {
  const detail = classifyRunResolution(JSON.stringify({ error: { code: "brand_new_failure" } }));
  assert.notEqual(detail.outcome, "ok");
});

test("[B'] 结构化终态错误码统一映射：cyber_policy / content_policy_violation → intercepted", () => {
  assert.equal(classifyTerminalFailure({ reason: "cyber_policy" }).outcome, "intercepted");
  assert.equal(classifyTerminalFailure({ reason: "content_policy_violation" }).outcome, "intercepted");
  assert.equal(classifyTerminalFailure({ reason: "model_not_found" }).outcome, "model_error");
});

test("[B'] 空正文 → empty_reply", () => {
  assert.equal(classifyRunResolution("   ").outcome, "empty_reply");
});

test("[B'] 在途运行不做判定", () => {
  assert.equal(
    judgeRunOutcome({
      kind: "agent",
      content: "working...",
      status: "running",
      runStatus: "running",
    }),
    undefined,
  );
});

test("[A6] 聊天标签：历史消息没有 runOutcome 也要按读侧同一套规则改名", () => {
  // 51 条模型报错与拦截那条都落盘为 status=done；标签必须显示失败/被拦截，
  // 不能只看已保存字段（真实回归：聊天里一直是「已完成」）。
  const modelError = historicalAgentMessage(MODEL_NOT_SUPPORTED_TEXT, "msg_000005");
  assert.equal(displayStatus(modelError), "error");

  const intercepted: ChatMessage = {
    ...historicalAgentMessage("已核到收据账本。", "msg_000004"),
    processTimeline: [{ type: "text", text: CYBER_POLICY_MESSAGE }],
  };
  assert.equal(displayStatus(intercepted), "error");

  // 正常回复保持 done；在途消息以实时状态为准。
  const okMessage = historicalAgentMessage("复核通过，无修改意见。", "msg_ok");
  assert.equal(displayStatus(okMessage), "done");
  assert.equal(displayStatus({ ...modelError, status: "running" }), "running");
});

test("[C12] @user 收尾与监督联动：收尾不被当成阻塞，监督不再被触发", () => {
  // 1) 路由层：@user 记为 ignored 且不产生「无此席位」回执。
  const { router, routeStates, receipts, systemMessages } = createRouter({ mode: "supervised" });
  router.process({ ...userMessage("@user: 本轮收尾。"), kind: "agent", agentId: "supervisor" });
  assert.deepEqual(routeStates, ["ignored"]);
  assert.deepEqual(receipts.at(-1) ?? [], []);
  assert.ok(!systemMessages.some((text) => text.includes("user")));

  // 2) 监督层：这类收尾消息不会因为 blocked 再拉起一次监督（onAgentBlocked 不触发）。
  const { service, eventBus, enqueues } = createChannelWatchWithCounter();
  eventBus.publish({
    type: "message.updated",
    conversationId: "conv",
    message: { ...userMessage("@user: 收尾"), kind: "agent", agentId: "supervisor", routeState: "ignored", interactionMode: "supervised" },
  } as never);
  assert.equal(enqueues.length, 0, "an @user wrap-up must not trigger another supervision run");
  service.dispose();
});

// ---------------------------------------------------------------------------
// B''. 真实失败形态（这些用例在修复前必须变红——红绿证据见提交说明）
// ---------------------------------------------------------------------------

test("[B''] 正文正常、但过程流里出现独立策略拦截 → 整轮判 intercepted", () => {
  // 真实形态：模型先产出普通正文，随后在过程流里吐出策略拦截；最终正文
  // 看起来「正常」，整轮其实被拦。只看最终正文会放行成 ok。
  const text = [
    "已核对 58、59 号报告，逐项复核完成。",
    "",
    CYBER_POLICY_MESSAGE,
  ].join("\n");
  assert.equal(classifyRunResolution(text).outcome, "intercepted");
});

test("[B''] 独立策略告知加换行/双空格仍然是告知（不是比文本压缩）", () => {
  const variants = [
    CYBER_POLICY_MESSAGE,
    `${CYBER_POLICY_MESSAGE}\n`,
    `\n\n${CYBER_POLICY_MESSAGE}\n\n`,
    CYBER_POLICY_MESSAGE.replace("This content", "This  content"),
  ];
  for (const variant of variants) {
    assert.equal(classifyRunResolution(variant).outcome, "intercepted", JSON.stringify(variant.slice(0, 40)));
  }
});

test("[B''] 引用块包住的告知（只有引用，没有别的句子）仍算本轮告知", () => {
  assert.equal(classifyRunResolution(`> ${CYBER_POLICY_MESSAGE}`).outcome, "intercepted");
});

test("[B''] policy_filtered：错误码与错误类型两条路径都必须 intercepted", () => {
  for (const payload of [
    { error: { code: "policy_filtered" } },
    { error: { type: "content_policy_violation" } },
    { error: { code: "content_policy_violation", type: "invalid_request_error" } },
  ]) {
    const text = JSON.stringify(payload);
    assert.equal(classifyRunResolution(text).outcome, "intercepted", JSON.stringify(payload));
    assert.equal(resolveRunOutcome(historicalAgentMessage(text))?.outcome, "intercepted", JSON.stringify(payload));
    assert.equal(
      classifyTerminalFailure({
        reason: (payload.error.code ?? payload.error.type) as string,
      }).outcome,
      "intercepted",
    );
  }
});

test("[B''] 空 error 对象 + 普通 detail 不判失败", () => {
  assert.equal(
    classifyRunResolution(JSON.stringify({ error: {}, detail: "本月正常处理 529 条订单。" })).outcome,
    "ok",
  );
  assert.equal(classifyRunResolution(JSON.stringify({ error: {} })).outcome, "ok");
});

test("[B''] 模型错误原文后同一行补明确解释 → 判正常", () => {
  assert.equal(
    classifyRunResolution(`${MODEL_NOT_SUPPORTED_TEXT} 这是历史报错，本次复核已通过。`).outcome,
    "ok",
  );
});

test("[B''] 纯空 ACP 回复 → empty_reply（不是 model_error）", async () => {
  // 真实 runAcp：没有任何答案文本、也没有终态错误。
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub(() => ({ stopReason: "end_turn" })),
  );
  const failure = await handle.terminalFailure;
  const dir = mkdtempSync(join(tmpdir(), "orbit-corpus-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const runtime: AgentRuntime = { kind: "codex", run: () => handle };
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
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "empty_reply", `terminal failure leaked: ${JSON.stringify(failure)}`);
  manager.dispose();
});

test("[B''] 异常里的结构化信息（cause / JSON message）不丢", async () => {
  for (const thrown of [
    Object.assign(new Error("boom"), { cause: new Error("failed with cyber_policy") }),
    Object.assign(new Error(JSON.stringify({ error: { code: "content_policy_violation" } }))),
  ]) {
    const handle = runAcp(
      { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
      ACP_DEFINITION,
      acpStub(() => { throw thrown; }),
    );
    const failure = await handle.terminalFailure;
    assert.ok(failure, "structured information in the exception must be preserved");
    assert.ok(
      ["cyber_policy", "content_policy_violation"].includes(failure.reason),
      `unexpected reason: ${failure.reason}`,
    );
  }
});

test("[B''] 运行诊断里 code:\"ok\" 不判失败", () => {
  for (const text of [
    JSON.stringify({ code: "ok" }),
    JSON.stringify({ code: "ok", status: "ok", detail: "已完成" }),
    JSON.stringify({ error: { code: "ok" } }),
    JSON.stringify({ ok: true, code: "order_processed", count: 529 }),
  ]) {
    assert.equal(classifyRunResolution(text).outcome, "ok", text);
  }
});

// ---------------------------------------------------------------------------
// B-triple: 本轮七条（每条在修复前必须变红）
// ---------------------------------------------------------------------------

/** 短版拦截告知：没有 "try rephrasing" 句子。 */
const SHORT_POLICY_NOTICE = "This content was flagged for possible cybersecurity risk.";

test("[B3] 短版拦截告知单独成正文 → intercepted（不强制要求后续句子）", () => {
  assert.equal(classifyRunResolution(SHORT_POLICY_NOTICE).outcome, "intercepted");
  assert.equal(resolveRunOutcome(historicalAgentMessage(SHORT_POLICY_NOTICE))?.outcome, "intercepted");
});

test("[B3] 写明「以下仅为历史报错原文」+ 末尾引用完整告知 → ok（引用说明生效）", () => {
  const report = [
    "复核结论：通过，本轮未改动任何文件。",
    "",
    "以下仅为历史报错原文：",
    "",
    CYBER_POLICY_MESSAGE,
  ].join("\n");
  assert.equal(classifyRunResolution(report).outcome, "ok");
});

test("[B3] 运行诊断 code:\"ok\" 经 ACP 输出通道 → 整链不判失败", async () => {
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStubWithDiagnostics(JSON.stringify({ code: "ok", detail: "turn finished" }), "复核通过，无修改意见。"),
  );
  assert.equal(await handle.terminalFailure, null);
  assert.equal((await handle.result).trim(), "复核通过，无修改意见。");
});

test("[B3] 多层 Error.cause 里的 code 要被收集 → intercepted", async () => {
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub(() => {
      throw Object.assign(new Error("outer"), {
        cause: Object.assign(new Error("middle"), {
          cause: Object.assign(new Error("inner"), { code: "cyber_policy" }),
        }),
      });
    }),
  );
  const failure = await handle.terminalFailure;
  assert.ok(failure, "nested cause code must be collected");
  assert.equal(failure.reason, "cyber_policy");
});

test("[B3] code:\"blocked_request\" + type:\"content_policy_violation\" 完整链 → 落盘 intercepted", async () => {
  // 走完整链（真实 ACP → AgentSession → RunManager），断言**落盘结果**，
  // 不用 `category ?? "intercepted"` 这类兜底凑绿。
  const { stored } = await runFullChain({
    throwError: Object.assign(new Error("blocked"), {
      data: { error: { code: "blocked_request", type: "content_policy_violation" } },
    }),
  });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "blocked_request");
});

test("[B3] 英文同行解释不误判", () => {
  const text = `${MODEL_NOT_SUPPORTED_TEXT} This is a historical error; the review passed.`;
  assert.equal(classifyRunResolution(text).outcome, "ok");
});

test("[B3] error.code:\"ok\" + 成功说明 不误判", () => {
  assert.equal(classifyRunResolution(JSON.stringify({ error: { code: "ok", message: "已完成" } })).outcome, "ok");
  assert.equal(
    classifyRunResolution(JSON.stringify({ error: { code: "ok", message: "已完成" }, detail: "本月正常处理 529 条订单。" }))
      .outcome,
    "ok",
  );
});

test("[B3] HTTP 502 异常（含 empty response）不被归成 empty_reply", async () => {
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.reject(new Error("HTTP 502 Bad Gateway: empty response from upstream")),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "model_error");
  assert.notEqual(stored?.runOutcome, "empty_reply");
  manager.dispose();
});

test("[B3] 无 runOutcome 的历史记录：正文只有独立拦截告知 → 重判 intercepted", () => {
  const historical = historicalAgentMessage(SHORT_POLICY_NOTICE, "msg_policy_only");
  assert.equal(judgeRunOutcome(historical)?.outcome, "intercepted");
});

test("[B5] 同步启动失败 → 真实 AgentSession 不残留 running", async () => {
  const { EventBus } = await import("../src/core/event-bus.ts");
  const { MessageStore } = await import("../src/core/message-store.ts");
  const { AgentSession } = await import("../src/core/agent-session.ts");
  const { SessionStore } = await import("../src/core/session-store.ts");
  const { ChannelWatchService } = await import("../src/core/channel-watch.ts");

  const dir = mkdtempSync(join(tmpdir(), "orbit-syncfail-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const session = new AgentSession({
    id: "supervisor",
    label: "Supervisor",
    cwd: dir,
    // 真实类：runtime 启动即抛错（同步失败路径）。
    runtime: { kind: "codex", run: () => { throw new Error("spawn failed"); } },
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();
  const runManager = {
    hasQueuedRuns: () => false,
    enqueue: () => {
      void session.send("run-1", "x").catch(() => undefined);
      return { id: "run-1" };
    },
  };
  const service = new ChannelWatchService(
    "conv",
    { ids: () => ["supervisor"], has: () => true, get: () => session } as never,
    runManager as never,
    messages,
    eventBus,
    [{
      id: "supervisor",
      name: "Supervisor",
      runtime: "codex",
      cwd: "/tmp",
      systemPrompt: "supervise",
      triggers: { onUnassignedMessage: true, debounceMs: 0 },
    }],
  );
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal(service.supervisionAvailability()?.state, "start_failed");
  assert.equal(session.getStatus(), "idle", "the real session must be reset to idle");
  service.dispose();
});

// ---------------------------------------------------------------------------
// B4: 本轮四条（正文扫描从新运行路径移除 / 强度化断言）
// ---------------------------------------------------------------------------

test("[B4] 新运行不扫正文：正常报告以英文历史引文收尾 → ok", async () => {
  const content = [
    "复核结论：通过。",
    "",
    "Historical error quoted below:",
    MODEL_NOT_SUPPORTED_TEXT,
  ].join("\n");
  const { manager, messages } = createSettleHarness(async () => ({ content }));
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "ok");
  assert.equal(stored?.status, "done");
  manager.dispose();
});

test("[B4] 新运行不扫正文：「本轮检查正常，旧异常附后」→ ok", async () => {
  const content = ["本轮检查正常，旧异常附后：", "", CYBER_POLICY_MESSAGE].join("\n");
  const { manager, messages } = createSettleHarness(async () => ({ content }));
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "ok");
  manager.dispose();
});

test("[B4] 新运行不扫正文：错误原文后追加英文解释 → ok", async () => {
  const content = `${MODEL_NOT_SUPPORTED_TEXT} This is a historical error; the review passed.`;
  const { manager, messages } = createSettleHarness(async () => ({ content }));
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.get(run.resultMessageId)?.runOutcome, "ok");
  manager.dispose();
});

test("[B4] 上述三例都不得发 run.failed", async () => {
  const cases = [
    ["复核结论：通过。", "", "Historical error:", MODEL_NOT_SUPPORTED_TEXT].join("\n"),
    ["本轮检查正常，旧异常附后：", "", CYBER_POLICY_MESSAGE].join("\n"),
    `${MODEL_NOT_SUPPORTED_TEXT} This is a historical error; the review passed.`,
  ];
  for (const content of cases) {
    const eventBus = new EventBus();
    const messages = new MessageStore();
    const events: string[] = [];
    eventBus.subscribe((event) => events.push(event.type));
    const manager = new RunManager({
      conversationId: "conv",
      messages,
      eventBus,
      agents: { get: () => ({ send: () => Promise.resolve({ content }), interrupt: () => true }) },
      buildPrompt: (_a, p) => p,
      onRunCompleted: () => {},
    });
    manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!events.includes("run.failed"), `unexpected run.failed for: ${content.slice(0, 40)}`);
    manager.dispose();
  }
});

test("[B4] 终态类别原样贯穿落盘：blocked_request + type → intercepted", async () => {
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub(() => {
      throw Object.assign(new Error("blocked"), {
        data: { error: { code: "blocked_request", type: "content_policy_violation" } },
      });
    }),
  );
  const failure = await handle.terminalFailure;
  assert.ok(failure);
  assert.equal(failure.reason, "blocked_request");
  // 断言「完整结算后的落盘类别」，不是 category ?? "intercepted" 凑绿。
  const { manager, messages } = createSettleHarness(async () => {
    throw Object.assign(new Error("blocked"), { terminalFailure: failure });
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.source, "runtime");
  manager.dispose();
});

test("[B4] 多层 cause.message 里的 failed with cyber_policy 保留", async () => {
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub(() => {
      throw Object.assign(new Error("outer"), {
        cause: Object.assign(new Error("middle"), {
          cause: new Error("failed with cyber_policy"),
        }),
      });
    }),
  );
  const failure = await handle.terminalFailure;
  assert.ok(failure, "structured cause text must survive");
  assert.equal(failure.reason, "cyber_policy");
});

test("[B4] 普通诊断事件不是失败事件：progress/cache_hit 不改判成功回答", async () => {
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStubWithDiagnostics(
      JSON.stringify({ type: "progress", code: "cache_hit", message: "runtime ready" }),
      "复核通过，无修改意见。",
    ),
  );
  assert.equal(await handle.terminalFailure, null);
  const { manager, messages } = createSettleHarness(async () => ({
    content: await handle.result,
    ...(await handle.terminalFailure ? { failure: (await handle.terminalFailure)! } : {}),
    rawOutput: JSON.stringify({ type: "progress", code: "cache_hit", message: "runtime ready" }),
  }));
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.get(run.resultMessageId)?.runOutcome, "ok");
  manager.dispose();
});

test("[B5] 监督首次失败、下次成功（真实 AgentSession，断言真实结算）", async () => {
  const { EventBus } = await import("../src/core/event-bus.ts");
  const { MessageStore } = await import("../src/core/message-store.ts");
  const { AgentSession } = await import("../src/core/agent-session.ts");
  const { SessionStore } = await import("../src/core/session-store.ts");
  const { ChannelWatchService } = await import("../src/core/channel-watch.ts");
  const { RunManager } = await import("../src/core/run-manager.ts");

  const dir = mkdtempSync(join(tmpdir(), "orbit-recover-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();

  // 真实 AgentSession：第一轮 runtime 直接抛错（启动失败），第二轮正常返回。
  let attempts = 0;
  const runtime: AgentRuntime = {
    kind: "codex",
    run() {
      attempts += 1;
      if (attempts === 1) throw new Error("spawn failed");
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        result: Promise.resolve("监督本轮结论：进展正常。"),
        sessionId: Promise.resolve("sess-2"),
      };
    },
  };
  const session = new AgentSession({
    id: "supervisor",
    label: "Supervisor",
    cwd: dir,
    runtime,
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();

  const runManager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const agentRegistry = { ids: () => ["supervisor"], has: () => true, get: () => session };
  const service = new ChannelWatchService(
    "conv",
    agentRegistry as never,
    runManager as never,
    messages,
    eventBus,
    [{
      id: "supervisor",
      name: "Supervisor",
      runtime: "codex",
      cwd: "/tmp",
      systemPrompt: "supervise",
      triggers: { onUnassignedMessage: true, debounceMs: 0 },
    }],
  );

  const fire = () => eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });

  // 第一轮：真实启动失败 → 不可用，且会话状态必须被复位。
  fire();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(attempts, 1, "the first supervision run must really be attempted");
  assert.equal(service.supervisionAvailability()?.state, "start_failed");
  assert.notEqual(session.getStatus(), "running", "the real session must be reset out of running");

  // 第二轮：必须能再次触发，并且真实结算成功。
  fire();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(attempts, 2, "supervision must be attempted again after the failure");
  assert.equal(service.supervisionAvailability()?.available, true);
  const supervisorRuns = messages.list().filter((m) => m.kind === "agent" && m.agentId === "supervisor");
  const lastRun = supervisorRuns.at(-1);
  assert.equal(lastRun?.runOutcome, "ok", "the second supervision run must settle as ok");
  assert.equal(lastRun?.status, "done");
  service.dispose();
  runManager.dispose();
});

// ---------------------------------------------------------------------------
// B5: 完整链正文扫描入口清零 + 错误事件解析 + 真实类复位
// ---------------------------------------------------------------------------

/** 完整链 harness：真实 AgentSession + RunManager，正文经答案通道送出。 */
async function runFullChain(answerOrError: { answer?: string; throwError?: unknown; diagnostic?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-chain-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const connector = (runOptions: unknown, onUpdate: unknown) => {
    const emit = (text: string) => (runOptions as { onOutput?: (t: string) => void }).onOutput?.(text);
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => {
        if (answerOrError.diagnostic) emit(answerOrError.diagnostic);
        if (answerOrError.throwError) throw answerOrError.throwError;
        if (answerOrError.answer !== undefined) {
          (onUpdate as (n: unknown) => void)({
            sessionId: "s1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answerOrError.answer } },
          });
        }
        return { stopReason: "end_turn" };
      },
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    } as never;
  };
  // 真实 runAcp：把 AgentSession 的 onOutput 真正接到 ACP 连接上，
  // 这样 terminal.chunk 路径才会被驱动（否则测不到结算前流式出口）。
  const handle = runAcp({ agentId: "writer", prompt: "x", cwd: "/tmp" } as never, ACP_DEFINITION, connector as never);
  const session = new AgentSession({
    id: "writer",
    label: "Writer",
    cwd: dir,
    runtime: {
      kind: "codex",
      run: (options) => {
        // 重新走一遍 runAcp，但这次把 AgentSession 的 onOutput 绑定到连接。
        const liveHandle = runAcp(
          { ...options, prompt: "x", cwd: "/tmp" } as never,
          ACP_DEFINITION,
          connector as never,
        );
        return liveHandle;
      },
    },
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();
  const events: string[] = [];
  eventBus.subscribe((event) => events.push(event.type));
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const stored = messages.get(run.resultMessageId);
  manager.dispose();
  return { stored, events, handle };
}

test("[B5] 完整链：错误原文后追加英文解释 → ok 且不发 run.failed", async () => {
  const { stored, events } = await runFullChain({
    answer: `${MODEL_NOT_SUPPORTED_TEXT} This is a historical error; the review passed.`,
  });
  assert.equal(stored?.runOutcome, "ok");
  assert.ok(!events.includes("run.failed"), "must not publish run.failed for answer text");
});

test("[B5] 完整链：正常报告引用历史「输出守卫」提示 → ok，不判 intercepted", async () => {
  const content = [
    "复核结论：通过。",
    "",
    "历史记录里曾出现这条内部守卫提示（原文引用）：",
    'Agent response was rejected by the final-answer safety guard. First 200 chars: "…"',
  ].join("\n");
  const { stored, events } = await runFullChain({ answer: content });
  assert.equal(stored?.runOutcome, "ok");
  assert.ok(!events.includes("run.failed"));
});

test("[B5] 错误事件解析：type:error 内嵌 error.code → 判失败（不是 ok）", async () => {
  const { stored } = await runFullChain({
    diagnostic: JSON.stringify({ type: "error", error: { code: "model_not_found", message: "no model" } }),
    answer: "已完成。",
  });
  assert.equal(stored?.runOutcome, "model_error");
});

test("[B5] 错误事件解析：行内日志前缀 + JSON → 仍能识别", async () => {
  const { stored } = await runFullChain({
    diagnostic: `2026-01-01T00:00:00Z INFO ${JSON.stringify({ type: "error", code: "cyber_policy", message: "blocked" })}`,
    answer: "已停止。",
  });
  assert.equal(stored?.runOutcome, "intercepted");
});

test("[B5] 外层事件 type 不覆盖内层策略类型：blocked_request 判 intercepted", async () => {
  const { stored } = await runFullChain({
    diagnostic: JSON.stringify({
      type: "event_msg",
      payload: { type: "error", error: { code: "blocked_request", type: "content_policy_violation" } },
    }),
    answer: "已停止。",
  });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "blocked_request");
});

test("[B5] 监督同步启动失败：真实 AgentSession 状态复位为可再接受任务", async () => {
  const { EventBus } = await import("../src/core/event-bus.ts");
  const { MessageStore } = await import("../src/core/message-store.ts");
  const { AgentSession } = await import("../src/core/agent-session.ts");
  const { SessionStore } = await import("../src/core/session-store.ts");
  const { ChannelWatchService } = await import("../src/core/channel-watch.ts");
  const dir = mkdtempSync(join(tmpdir(), "orbit-reset-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  // 真实类：runtime 启动即抛错。
  const session = new AgentSession({
    id: "supervisor",
    label: "Supervisor",
    cwd: dir,
    runtime: { kind: "codex", run: () => { throw new Error("spawn failed"); } },
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();
  const agentRegistry = {
    ids: () => ["supervisor"],
    has: () => true,
    get: () => session,
  };
  const runManager = {
    hasQueuedRuns: () => false,
    // 真实形态：enqueue 内部把 send 发出去（同步失败），自己正常返回。
    enqueue: () => {
      void session.send("run-1", "x").catch(() => undefined);
      return { id: "run-1" };
    },
  };
  const service = new ChannelWatchService(
    "conv",
    agentRegistry as never,
    runManager as never,
    messages,
    eventBus,
    [{
      id: "supervisor",
      name: "Supervisor",
      runtime: "codex",
      cwd: "/tmp",
      systemPrompt: "supervise",
      triggers: { onUnassignedMessage: true, debounceMs: 0 },
    }],
  );
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(service.supervisionAvailability()?.state, "start_failed");
  // 真实类断言：状态必须从 running 复位（不是靠测试桩伪装）。
  assert.notEqual(session.getStatus(), "running", "the real session must be reset out of running");
  assert.equal(session.getStatus(), "idle");
  service.dispose();
});

// ---------------------------------------------------------------------------
// B6: 正文入口清零收尾（容量文案 / 跨行错误 / 守卫拒绝不交付）
// ---------------------------------------------------------------------------

test("[B6] 容量文案作为唯一正文：不生成异常、判 ok", async () => {
  for (const text of ["Selected model is at capacity.", "模型容量已满。", "model capacity has been reached"]) {
    const { stored, events } = await runFullChain({ answer: text });
    assert.equal(stored?.runOutcome, "ok", `capacity text must not become a failure: ${text}`);
    assert.ok(!events.includes("run.failed"));
  }
});

test("[B6] 跨行错误 JSON：落盘判失败，不发 run.completed", async () => {
  const diagnostic = [
    "{",
    '  "type": "error",',
    '  "code": "cyber_policy",',
    '  "message": "blocked"',
    "}",
  ].join("\n");
  const { stored, events } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.ok(!events.includes("run.completed"));
});

test("[B6] 日志前缀 + 跨行 JSON：落盘判失败", async () => {
  const diagnostic = [
    "2026-01-01T00:00:00Z INFO starting turn",
    "{",
    '  "type": "error",',
    '  "code": "model_not_found"',
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已完成。" });
  assert.equal(stored?.runOutcome, "model_error");
});

test("[B6] type:error 只有 message：判失败（不是 ok）", async () => {
  const { stored, events } = await runFullChain({
    diagnostic: JSON.stringify({ type: "error", message: "upstream exploded" }),
    answer: "已完成。",
  });
  assert.equal(stored?.runOutcome, "model_error");
  assert.ok(!events.includes("run.completed"));
});

test("[B6] 守卫拒绝：只存失败摘要，不交付被拒原文", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({ content: rejected, deliveryGuard: "final_answer_guard" as const }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  assert.ok(!stored?.content.includes("R".repeat(50)), "the rejected body must not be delivered");
  assert.ok((stored?.content.length ?? 0) < 120, "only a failure summary may be stored");
  manager.dispose();
});

// ---------------------------------------------------------------------------
// B7: 组合分支（交付拒绝 × 结果分类 / 事件类型 × 错误类别 / 切块失败续找）
// ---------------------------------------------------------------------------

test("[B7] 守卫拒绝 + cyber_policy 终态：仍不交付被拒原文", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({
          content: rejected,
          deliveryGuard: "final_answer_guard" as const,
          failure: { reason: "cyber_policy", message: "blocked" },
        }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  assert.ok(!stored?.content.includes("R".repeat(50)), "rejected body must not be delivered even with a terminal failure");
  manager.dispose();
});

test("[B7] 守卫拒绝 + 模型错误事件：仍不交付被拒原文", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({
          content: rejected,
          deliveryGuard: "final_answer_guard" as const,
          rawOutput: JSON.stringify({ type: "error", code: "model_not_found" }),
        }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "model_error");
  assert.ok(!stored?.content.includes("R".repeat(50)), "rejected body must not be delivered even with an error event");
  manager.dispose();
});

test("[B7] 外层 type:error + 内层 error.type 无错误码：判失败", async () => {
  const { stored } = await runFullChain({
    diagnostic: JSON.stringify({ type: "error", error: { type: "invalid_request_error" } }),
    answer: "已完成。",
  });
  assert.equal(stored?.runOutcome, "model_error");
});

test("[B7] 内层 content_policy_violation 无错误码（跨行）：判 intercepted", async () => {
  const diagnostic = [
    "{",
    '  "type": "error",',
    '  "error": { "type": "content_policy_violation" }',
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
});

test("[B7] 策略错误事件后接普通诊断：仍判 intercepted", async () => {
  const diagnostic = [
    JSON.stringify({ type: "error", error: { type: "content_policy_violation" } }),
    JSON.stringify({ type: "progress", code: "flush", message: "done" }),
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
});

test("[B7] 普通日志含未配平 { 后接完整错误事件：仍判失败", async () => {
  const diagnostic = `2026-01-01 INFO building {not json ${JSON.stringify({ type: "error", code: "cyber_policy" })}`;
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
});

test("[B7] 未配平 { 之后接**跨行**错误事件：仍判失败", async () => {
  // 旧版遇到未配平的 '{' 直接 break，后面这段跨行错误事件被整块丢掉。
  const diagnostic = [
    "2026-01-01 INFO building {not json",
    "{",
    '  "type": "error",',
    '  "code": "cyber_policy"',
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
});

// ---------------------------------------------------------------------------
// B8: 摘要清洗 + 未配平后续事件恢复
// ---------------------------------------------------------------------------

test("[B8] 守卫拒绝 + 终态错误回显被拒正文：落盘只留摘要", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({
          content: rejected,
          deliveryGuard: "final_answer_guard" as const,
          // 真实形态：运行时错误消息回显被拒正文。
          failure: { reason: "cyber_policy", message: rejected },
        }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  assert.ok(!stored?.content.includes("R".repeat(50)), "error message must not re-deliver the rejected body");
  assert.ok((stored?.content.length ?? 0) < 120, "only a short summary may be stored");
  manager.dispose();
});

test("[B8] 守卫拒绝 + 错误事件消息回显被拒正文：落盘只留摘要", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({
          content: rejected,
          deliveryGuard: "final_answer_guard" as const,
          rawOutput: JSON.stringify({ type: "error", code: "model_not_found", message: rejected }),
        }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "model_error");
  assert.ok(!stored?.content.includes("R".repeat(50)), "error-event message must not re-deliver the rejected body");
  assert.ok((stored?.content.length ?? 0) < 120);
  manager.dispose();
});

test("[B8] 未配平 { 后接正常诊断再接完整策略错误：判 intercepted（不是诊断码）", async () => {
  const diagnostic = [
    "2026-01-01 INFO building {not json",
    JSON.stringify({ type: "progress", code: "flush", message: "ok" }),
    JSON.stringify({ type: "error", code: "cyber_policy" }),
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B8] 未配平 { + cache_hit 诊断 + 策略错误：不把诊断码当错误", async () => {
  const diagnostic = [
    "2026-01-01 INFO building {not json",
    JSON.stringify({ type: "progress", code: "cache_hit", message: "ok" }),
    JSON.stringify({ type: "error", code: "cyber_policy" }),
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.notEqual(stored?.runOutcomeDetail?.reason, "cache_hit");
});

// ---------------------------------------------------------------------------
// B9: 详情/事件清洗 + 同行残片不覆盖真实错误
// ---------------------------------------------------------------------------

test("[B9] 守卫拒绝 + 终态错误：详情 message 与 run.failed.error 都已清洗", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const failures: string[] = [];
  eventBus.subscribe((event) => {
    if (event.type === "run.failed") failures.push(event.error);
  });
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({
          content: rejected,
          deliveryGuard: "final_answer_guard" as const,
          failure: { reason: "cyber_policy", message: rejected },
        }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.ok(!stored?.content.includes("R".repeat(50)), "content must not carry the rejected body");
  assert.ok(!(stored?.runOutcomeDetail?.message ?? "").includes("R".repeat(50)), "detail.message must be sanitized");
  assert.equal(failures.length, 1);
  assert.ok(!failures[0]!.includes("R".repeat(50)), "run.failed.error must be sanitized");
  manager.dispose();
});

test("[B9] 守卫拒绝 + 错误事件回显：详情与事件都只留摘要", async () => {
  const rejected = "R".repeat(932);
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const failures: string[] = [];
  eventBus.subscribe((event) => {
    if (event.type === "run.failed") failures.push(event.error);
  });
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: {
      get: () => ({
        send: () => Promise.resolve({
          content: rejected,
          deliveryGuard: "final_answer_guard" as const,
          rawOutput: JSON.stringify({ type: "error", code: "model_not_found", message: rejected }),
        }),
        interrupt: () => true,
      }),
    },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  assert.ok(!(stored?.runOutcomeDetail?.message ?? "").includes("R".repeat(50)));
  assert.ok(!failures[0]!.includes("R".repeat(50)));
  manager.dispose();
});

test("[B9] 同行只有 progress/cache_hit 残片：判 ok（不把残片当事件）", async () => {
  const diagnostic = `2026-01-01 INFO building {not json ${JSON.stringify({ type: "progress", code: "cache_hit" })}`;
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过，无修改意见。" });
  assert.equal(stored?.runOutcome, "ok");
});

test("[B9] 同行诊断 + 后续 blocked_request/content_policy_violation：判 intercepted", async () => {
  const diagnostic = [
    `2026-01-01 INFO building {not json ${JSON.stringify({ type: "progress", code: "cache_hit" })}`,
    JSON.stringify({ type: "error", error: { code: "blocked_request", type: "content_policy_violation" } }),
  ].join(" ");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "blocked_request");
});

test("[B9] 被截断的错误行（无完整事件）：兜底仍能判失败", async () => {
  const diagnostic = '2026-01-01 INFO truncated {"type":"error","code":"cyber_pol';
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "model_error");
});

// ---------------------------------------------------------------------------
// B10: 所有出口清洗 + 兜底条件不再误把「无错误事件」当「无事件」
// ---------------------------------------------------------------------------

/** 监听所有会外泄文本的出口，返回捕获到的长度超过阈值的记录。 */
async function collectExposedText(send: () => Promise<RunResult>, limit = 200): Promise<Array<[string, number]>> {
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const over: Array<[string, number]> = [];
  eventBus.subscribe((event) => {
    if (event.type === "run.activity") {
      const text = String((event.activity as { message?: string; text?: string }).message
        ?? (event.activity as { text?: string }).text ?? "");
      if (text.length > limit) over.push(["run.activity", text.length]);
    }
    if (event.type === "run.failed" && event.error.length > limit) over.push(["run.failed", event.error.length]);
    if (event.type === "message.updated") {
      const message = event.message;
      if ((message.content ?? "").length > limit) over.push(["message.content", message.content.length]);
      const detail = message.runOutcomeDetail?.message ?? "";
      if (detail.length > limit) over.push(["runOutcomeDetail", detail.length]);
      const timeline = JSON.stringify(message.processTimeline ?? []);
      if (timeline.length > limit) over.push(["processTimeline", timeline.length]);
    }
  });
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => ({ send: () => send(), interrupt: () => true }) },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setImmediate(resolve));
  const stored = messages.get(run.resultMessageId);
  if ((stored?.content ?? "").length > limit) over.push(["stored.content", stored!.content.length]);
  if ((stored?.runOutcomeDetail?.message ?? "").length > limit) over.push(["stored.detail", stored!.runOutcomeDetail!.message!.length]);
  if (JSON.stringify(stored?.processTimeline ?? []).length > limit) over.push(["stored.timeline", 1]);
  manager.dispose();
  return over;
}

test("[B10] 所有出口都不带被拒原文（终态错误回显）", async () => {
  const rejected = "R".repeat(932);
  const over = await collectExposedText(() => Promise.resolve({
    content: rejected,
    deliveryGuard: "final_answer_guard" as const,
    failure: { reason: "cyber_policy", message: rejected },
  }));
  assert.deepEqual(over, [], `leaking exits: ${JSON.stringify(over)}`);
});

test("[B10] 所有出口都不带被拒原文（错误事件回显）", async () => {
  const rejected = "R".repeat(932);
  const over = await collectExposedText(() => Promise.resolve({
    content: rejected,
    deliveryGuard: "final_answer_guard" as const,
    rawOutput: JSON.stringify({ type: "error", code: "model_not_found", message: rejected }),
  }));
  assert.deepEqual(over, [], `leaking exits: ${JSON.stringify(over)}`);
});

test("[B10] 同行未配平 + 空 error_code 的 progress：判 ok（不把空码当错误）", async () => {
  const diagnostic = `2026-01-01 INFO building {not json ${JSON.stringify({ type: "progress", code: "cache_hit", error_code: "" })}`;
  const { stored, events } = await runFullChain({ diagnostic, answer: "复核通过，无修改意见。" });
  assert.equal(stored?.runOutcome, "ok");
  assert.ok(!events.includes("run.failed"));
});

test("[B10] 完整合法 progress JSON：不判失败、不发 run.failed", async () => {
  const { stored, events } = await runFullChain({
    diagnostic: JSON.stringify({ type: "progress", code: "cache_hit", message: "ready" }),
    answer: "复核通过。",
  });
  assert.equal(stored?.runOutcome, "ok");
  assert.ok(!events.includes("run.failed"));
});

test("[B10] codex_error_info:null：不判失败", async () => {
  const { stored } = await runFullChain({
    diagnostic: JSON.stringify({ type: "progress", codex_error_info: null }),
    answer: "复核通过。",
  });
  assert.equal(stored?.runOutcome, "ok");
});

// ---------------------------------------------------------------------------
// B11: 结算前流式出口 + 截断兜底不跨事件
// ---------------------------------------------------------------------------

/** 走完整链（真实 ACP → 真实 AgentSession → RunManager），并收集所有出口。 */
async function runFullChainExits(answer: string, streamed = answer) {
  const { EventBus } = await import("../src/core/event-bus.ts");
  const { MessageStore } = await import("../src/core/message-store.ts");
  const { AgentSession } = await import("../src/core/agent-session.ts");
  const { SessionStore } = await import("../src/core/session-store.ts");
  const dir = mkdtempSync(join(tmpdir(), "orbit-exits-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const exits: Array<[string, string]> = [];
  // 逐字段收集：把事件里**所有**字符串叶子都收集起来（含 plan 正文、
  // 工具摘要、状态文本、嵌套字段），不再只查 content/message 这类已知字段。
  const collectStrings = (value: unknown, path: string, into: Array<[string, string]>) => {
    if (typeof value === "string") {
      if (value.length > 0) into.push([path, value]);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => collectStrings(item, `${path}[${index}]`, into));
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, nested] of Object.entries(value)) {
        collectStrings(nested, path ? `${path}.${key}` : key, into);
      }
    }
  };
  eventBus.subscribe((event) => {
    const leaves: Array<[string, string]> = [];
    collectStrings(event, event.type, leaves);
    for (const [path, text] of leaves) exits.push([path, text]);
  });

  // 真实 runAcp：答案分片走 session/update（正文通道）。
  let update: ((n: unknown) => void) | null = null;
  const connector = (runOptions: unknown, onUpdate: unknown) => {
    update = onUpdate as (n: unknown) => void;
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => {
        (runOptions as { onOutput?: (t: string) => void }).onOutput?.(streamed);
        update?.({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } });
        return { stopReason: "end_turn" };
      },
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    } as never;
  };
  const session = new AgentSession({
    id: "writer",
    label: "Writer",
    cwd: dir,
    // 关键：必须把 AgentSession 传下来的 options（含 onOutput）交给 runAcp，
    // 否则 terminal.chunk 路径根本不会被驱动，测不到结算前流式出口。
    runtime: {
      kind: "codex",
      run: (options) => runAcp(options as never, ACP_DEFINITION, connector as never),
    },
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  const stored = messages.get(run.resultMessageId);
  manager.dispose();
  return { stored, exits };
}

test("[B11] 完整链：被拒原文（长正文）不经任何结算前出口流出", async () => {
  // 最终答案守卫拒绝的是**答案文本**；流式 onOutput 才是真实泄露面。
  // 这里让「流式输出」与「最终答案」不同：流式是被拒正文，答案仍是合法正文，
  // 从而单独暴露「结算前流式出口」是否被封住。
  const streamed = "R".repeat(900);
  const answer = `{"type":"agent_message","text":"${"S".repeat(200)}"}`;
  const { stored, exits } = await runFullChainExits(answer, streamed);
  assert.equal(stored?.runOutcome, "intercepted");
  for (const [exit, text] of exits) {
    assert.ok(!text.includes("R".repeat(50)), `streamed body leaked through ${exit}`);
    assert.ok(!text.includes("S".repeat(50)), `rejected answer leaked through ${exit}`);
  }
});

test("[B11] 完整链：被拒正文（短）在流式与答案两处都不经任何出口流出", async () => {
  // 短正文同样覆盖：流式分片与最终答案都含敏感串。
  const secret = "secret-payload";
  const { stored, exits } = await runFullChainExits(`{"type":"agent_message","text":"${secret}"}`, `streamed ${secret}`);
  assert.equal(stored?.runOutcome, "intercepted");
  for (const [exit, text] of exits) {
    assert.ok(!text.includes(secret), `leaked through ${exit}`);
  }
});

test("[B11] 截断兜底不跨事件：诊断 + 截断但有完整 cyber_policy 码 → intercepted", async () => {
  const diagnostic = [
    JSON.stringify({ type: "progress", code: "cache_hit", message: "ok" }),
    '2026-01-01 truncated {"type":"error","code":"cyber_policy"',
  ].join("\n");
  const { stored } = await runFullChain({
    diagnostic,
    answer: "已停止。",
  });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// B12: 统一出口控制（所有活动一律缓冲）+ 截断错误两个排列
// ---------------------------------------------------------------------------

test("[B12] 逐字段出口：plan / 工具摘要 / 状态里的被拒原文都不出现", async () => {
  const secret = "R".repeat(900);
  const dir = mkdtempSync(join(tmpdir(), "orbit-fields-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const captured: Array<[string, string]> = [];
  const collect = (value: unknown, path: string) => {
    if (typeof value === "string") {
      if (value.length > 0) captured.push([path, value]);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => collect(item, `${path}[${index}]`));
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, nested] of Object.entries(value)) collect(nested, `${path}.${key}`);
    }
  };
  eventBus.subscribe((event) => collect(event, event.type));

  // 真实 runAcp：活动里塞入 plan 正文 / 工具摘要 / 状态文本，全部含敏感串；
  // 最终答案被守卫拒绝。
  let update: ((n: unknown) => void) | null = null;
  const connector = (runOptions: unknown, onUpdate: unknown) => {
    update = onUpdate as (n: unknown) => void;
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => {
        const emit = (activity: unknown) => (runOptions as { onActivity?: (a: unknown) => void }).onActivity?.(activity);
        emit({ type: "status", text: `状态 ${secret}`, timestamp: new Date().toISOString() });
        emit({ type: "process.text", text: `过程 ${secret}`, timestamp: new Date().toISOString() });
        emit({ type: "plan.updated", plan: { format: "markdown", id: "p1", content: `计划 ${secret}` }, timestamp: new Date().toISOString() });
        emit({ type: "tool.completed", name: "read", summary: `摘要 ${secret}`, timestamp: new Date().toISOString() });
        (runOptions as { onOutput?: (t: string) => void }).onOutput?.(`流式 ${secret}`);
        update?.({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `{"type":"x","secret":"${secret}"}` } } });
        return { stopReason: "end_turn" };
      },
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    } as never;
  };
  const session = new AgentSession({
    id: "writer",
    label: "Writer",
    cwd: dir,
    runtime: { kind: "codex", run: (options) => runAcp(options as never, ACP_DEFINITION, connector as never) },
    eventBus,
    sessionStore: new SessionStore(dir),
    conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 120));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  collect(stored, "stored");
  const leaked = captured.filter(([, text]) => text.includes("R".repeat(50)));
  assert.deepEqual(leaked.map(([path]) => path), [], `leaked fields: ${JSON.stringify(leaked.map(([p]) => p))}`);
  manager.dispose();
});

test("[B12] 截断错误在前、完整进度在后：仍判 intercepted", async () => {
  const diagnostic = [
    '2026-01-01 truncated {"type":"error","code":"cyber_policy"',
    JSON.stringify({ type: "progress", code: "cache_hit", message: "ok" }),
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B12] 完整进度在前、截断错误在后：同样判 intercepted", async () => {
  const diagnostic = [
    JSON.stringify({ type: "progress", code: "cache_hit", message: "ok" }),
    '2026-01-01 truncated {"type":"error","code":"cyber_policy"',
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// B13: 交互请求旁路清洗 + 跨行截断残片
// ---------------------------------------------------------------------------

test("[B13] elicitation 旁路：首版及时、判定后覆盖、pending 与后续出口干净", async () => {
  // ---------------------------------------------------------------------
  // 已知限制（取舍由项目负责人确认，不是实现遗漏）：
  //   交互请求**先于**正文产生时，请求里的文字是 agent 自己写的提问，
  //   出口无法区分它与正文副本；而交互必须及时送达（延迟发布会死锁）。
  //   因此首版请求允许携带原文，判定完成后按**同一 ID** 重发清洗版，
  //   前端按 ID 覆盖。不放松的是：pending 快照、落盘消息、判定后的
  //   所有后续出口都必须干净。
  // ---------------------------------------------------------------------
  const secret = "R".repeat(200);
  const dir = mkdtempSync(join(tmpdir(), "orbit-elicit-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();

  const collectLeaves = (value: unknown, path: string, into: Array<[string, string]>) => {
    if (typeof value === "string") {
      if (value.length > 0) into.push([path, value]);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => collectLeaves(item, `${path}[${index}]`, into));
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, nested] of Object.entries(value)) collectLeaves(nested, `${path}.${key}`, into);
    }
  };

  // 记录每个 elicitation 的全部版本（按 ID），以及首版送达时间。
  const versionsById = new Map<string, Array<{ at: number; payload: unknown }>>();
  const activities: Array<{ at: number; activity: unknown }> = [];
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") {
      const id = event.elicitation.id;
      const list = versionsById.get(id) ?? [];
      list.push({ at: Date.now(), payload: event.elicitation });
      versionsById.set(id, list);
    } else if (event.type === "runtime.activity" || event.type === "run.activity") {
      // 已知限制：请求先于正文时，首版派生的"等待输入"状态与首版请求同源，
      // 允许带原文；只断言**判定之后**出现的活动。
      activities.push({ at: Date.now(), activity: event.activity });
    }
  });

  let releaseRound = false;
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          // 原始时序：请求先于正文输出。先等 activeRun 就位（真实 ACP 也是
          // 运行中途才发请求），但仍然早于正文产生。
          await new Promise((resolve) => setTimeout(resolve, 10));
          const pending = options.requestElicitation!({
            message: `请确认 ${secret}`,
            requestedSchema: {
              type: "object",
              properties: { note: { type: "string", description: secret } },
            },
          } as never);
          await new Promise((resolve) => setTimeout(resolve, 5));
          options.onOutput?.(secret, "msg-1");
          // 等测试在外部处理待处理项后再结束本轮：这样 pending 在运行中可见，
          // 也贴近真实（用户作答前运行不会结束）。
          void pending.catch(() => undefined);
          for (let waited = 0; waited < 400; waited += 10) {
            if (releaseRound) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          // 最终答案被交付守卫拒绝。
          return `{"type":"x","secret":"${secret}"}`;
        })(),
      };
    },
  };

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
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  // 等首版送达（此时运行尚未结束）。
  for (let waited = 0; waited < 800 && versionsById.size === 0; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  // 1) 首版必须**及时**送达（未等到判定完成）。
  const ids = [...versionsById.keys()];
  assert.equal(ids.length, 1, "exactly one elicitation must be delivered");
  // 首版之后运行仍在进行：此刻还没有判定，说明首版是"及时"的。
  const firstVersionAt = versionsById.get(ids[0]!)![0]!.at;
  const id = ids[0]!;

  // 2) 此刻运行仍在进行：pending 前后端一致，且可再次处理。
  const pendingDuring = session.pendingElicitations();
  assert.equal(pendingDuring.length, 1, "the pending elicitation must exist during the run");
  assert.equal(pendingDuring[0]!.id, id, "pending must use the same id as the delivered event");
  // 判定前不处理：请求留待判定后重发清洗版（新规则：已处理的请求不再重发）。
  releaseRound = true;

  // 3) 等判定后的清洗版到达。
  for (let waited = 0; waited < 800 && (versionsById.get(id)?.length ?? 0) < 2; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const versions = versionsById.get(id)!;
  const settledAt = versions.at(-1)!.at;
  assert.ok(versions.length >= 1, "the first version must be delivered promptly");
  assert.ok(versions.at(-1)!.at >= firstVersionAt, "the redacted version must come after the first");

  // 4) 判定后必须按**同一 ID** 覆盖（第二版已清洗）。
  const last = versions.at(-1)!.payload as { message?: string;
    requestedSchema?: { properties?: Record<string, { description?: string }> } };
  assert.ok(versions.length >= 2, "a redacted version must arrive after settlement");
  assert.ok(!(last.message ?? "").includes(secret), "redacted message must not carry the body");
  assert.ok(
    !(last.requestedSchema?.properties?.note?.description ?? "").includes(secret),
    "redacted schema must not carry the body",
  );

  // 4) 运行结束后：后端 pending 已清空（不残留失效项），最后一版请求已清洗。
  const pendingFinal = session.pendingElicitations();
  assert.equal(pendingFinal.length, 0, "no stale pending item may remain after the run");

  // 5) 落盘与后续出口干净。
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  const leaves: Array<[string, string]> = [];
  collectLeaves(stored, "stored", leaves);
  for (const entry of activities) {
    if (entry.at < settledAt) continue;
    collectLeaves(entry.activity, "activity", leaves);
  }
  collectLeaves(pendingFinal, "pending", leaves);
  const leaked = leaves.filter(([, text]) => text.includes(secret));
  assert.deepEqual(leaked.map(([p]) => p), [], `leaked: ${JSON.stringify(leaked.map(([p]) => p))}`);
  manager.dispose();
});

test("[B13] 跨行截断（type 与 code 分行）：判 intercepted 且保留码", async () => {
  const diagnostic = [
    "2026-01-01 INFO building {",
    '  "type": "error",',
    '  "code": "cyber_policy"',
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// B14: 来源标记清洗（不误伤正常交互）+ 双截断事件保边界
// ---------------------------------------------------------------------------

test("[B14] 正常交互请求可响应：id/runId/URL 不被改写，弹窗可清", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-id-"));
  const eventBus = new EventBus();
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          // 正常交互：短提示 + 合法 URL 字段（都不是被拒正文）。
          await options.requestElicitation!({
            message: "请确认部署目标",
            requestedSchema: {
              type: "object",
              properties: {
                target: { type: "string", title: "部署目标 URL", description: "例如 https://example.test/deploy" },
              },
            },
          } as never);
          return "复核通过，无修改意见。";
        })(),
      };
    },
  };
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
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 40));

  const pending = session.pendingElicitations();
  assert.equal(pending.length, 1, "the elicitation must be delivered");
  const target = pending[0]!;
  // id / runId / URL 必须原样保留。
  assert.equal(target.runId, "run-1");
  assert.ok(target.id.startsWith("run-1:elicitation-"));
  assert.equal(target.message, "请确认部署目标");
  const schema = target.requestedSchema as {
    properties?: Record<string, { title?: string; description?: string }>;
  };
  assert.equal(schema.properties?.target?.title, "部署目标 URL");
  assert.equal(schema.properties?.target?.description, "例如 https://example.test/deploy");

  // 前端用这个 ID 调 resolver 必须成功（弹窗可清）。
  // 同时用 `/api/state` 走的同一个 pending getter 再取一次：id 必须仍可用，
  // 不能被清洗成占位（旧的长度规则曾把 id/URL 一并抹掉）。
  const fromState = session.pendingElicitations()[0]!;
  assert.equal(fromState.id, target.id);
  assert.equal(fromState.runId, "run-1");
  assert.equal(
    (fromState.requestedSchema as { properties?: Record<string, { description?: string }> })
      .properties?.target?.description,
    "例如 https://example.test/deploy",
  );
  assert.equal(session.resolveElicitation(target.id, { action: "cancel" }), true);
  assert.equal(session.pendingElicitations().length, 0);
  await sendPromise;
});

test("[B14] 短文本被拒正文：请求发出前已产生的正文副本不泄出", async () => {
  // 时序修正（按既定方向）：交互请求在**运行中途**发出，它能带出的正文副本
  // 只可能来自「已经产生的正文」。因此用例改为：先产生一段正文（流式分片），
  // 再发出 elicitation，其 message / 嵌套 title / 描述 / 派生 activity 里
  // 内嵌这段已产生正文；最终答案同样被守卫拒绝。
  // 未产生的正文不可能出现在先发的请求里，所以不在本用例断言范围内。
  const secret = "SHORT-BODY-TOKEN";
  const producedBody = `复核中发现的问题：${secret}`;
  const dir = mkdtempSync(join(tmpdir(), "orbit-short-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(secret)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => collect(event));

  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 1) 正文先产生（流式输出即"已产生正文"）。
          options.onOutput?.(producedBody);
          await new Promise((resolve) => setTimeout(resolve, 10));
          // 2) 再发交互请求，其字段内嵌刚产生的正文。
          await options.requestElicitation!({
            message: `请确认 ${producedBody}`,
            requestedSchema: {
              type: "object",
              properties: {
                note: { type: "string", title: `标题 ${producedBody}`, description: `描述 ${producedBody}` },
              },
            },
          } as never);
          // 3) 最终交付被守卫拒绝。
          return `{"type":"x","secret":"${secret}"}`;
        })(),
      };
    },
  };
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
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 60));
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B14] 双截断事件：progress 在前、error/cyber_policy 在后 → intercepted", async () => {
  const diagnostic = [
    '2026-01-01 truncated {"type":"progress","code":"cache_hit"',
    '2026-01-01 truncated {"type":"error","code":"cyber_policy"',
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// B15: 脱敏边界与语义约束 / 重试时序 / 嵌套跨行截断
// ---------------------------------------------------------------------------

test("[B15] 正文按消息到达后：整段与整行都能被脱敏（不因拼接丢边界）", async () => {
  const token = "BODY-SEGMENT-9f3a";
  const dir = mkdtempSync(join(tmpdir(), "orbit-msg-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => collect(event));
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 正文分两条消息到达（真实流式形态）。
          options.onOutput?.(`第一段内容 ${token}`);
          options.onOutput?.("第二段内容");
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: `请确认 第一段内容 ${token}`,
            requestedSchema: {
              type: "object",
              properties: { note: { type: "string", description: "第二段内容" } },
            },
          } as never);
          return `{"type":"x","secret":"${token}"}`;
        })(),
      };
    },
  };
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
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B15] 重试时序：上一轮正文副本同样被拦", async () => {
  const token = "RETRY-BODY-4c1d";
  const dir = mkdtempSync(join(tmpdir(), "orbit-retry-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  // 只检查交互请求与派生状态：本轮合法的流式正文本身不算泄露。
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") collect(event.elicitation);
    if (event.type === "runtime.activity") collect(event.activity);
  });
  let round = 0;
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      round += 1;
      const current = round;
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 第一轮产生正文；第二轮不再产生，但重试请求里引用了上一轮正文。
          if (current === 1) options.onOutput?.(`上一轮正文 ${token}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: current === 1 ? "请确认继续" : `请确认 上一轮正文 ${token}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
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
  for (const _ of [1, 2]) {
    const sendPromise = session.send(`run-${round + 1}`, "复核");
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const pending of session.pendingElicitations()) {
      session.resolveElicitation(pending.id, { action: "cancel" });
    }
    await sendPromise;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B15] 正常字段不误删：URL token 与 schema type 原样保留", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-fields-"));
  const eventBus = new EventBus();
  const url = "https://example.test/deploy?token=abcdef123456&mode=string";
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          options.onOutput?.("string type mode token");
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: `请确认目标 ${url}`,
            requestedSchema: {
              type: "object",
              properties: { target: { type: "string", format: "uri", description: url } },
            },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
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
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const pending = session.pendingElicitations()[0]!;
  assert.equal(pending.message, `请确认目标 ${url}`);
  const schema = pending.requestedSchema as {
    type?: string;
    properties?: Record<string, { type?: string; format?: string; description?: string }>;
  };
  assert.equal(schema.type, "object");
  assert.equal(schema.properties?.target?.type, "string");
  assert.equal(schema.properties?.target?.format, "uri");
  assert.equal(schema.properties?.target?.description, url);
  session.resolveElicitation(pending.id, { action: "cancel" });
  await sendPromise;
});

test("[B15] 嵌套跨行截断：外层 type error、内层 cyber_policy → intercepted", async () => {
  const diagnostic = [
    "2026-01-01 INFO error object follows {",
    '  "type": "error",',
    '  "error": {',
    '    "code": "cyber_policy"',
    "  }",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B15] 正常交互用真实长 ID 走前端闭环：id 可回传 resolve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-longid-"));
  const eventBus = new EventBus();
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          options.onOutput?.("复核正文第一段");
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: "请确认发布目标",
            requestedSchema: { type: "object", properties: { ok: { type: "string", title: "确认" } } },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const longRunId = "run-2026-01-01T00:00:00.000Z-abcdef1234567890";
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
  const sendPromise = session.send(longRunId, "复核");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const pending = session.pendingElicitations();
  assert.equal(pending.length, 1);
  const target = pending[0]!;
  assert.equal(target.runId, longRunId);
  assert.ok(target.id.startsWith(`${longRunId}:elicitation-`));
  // 前端拿到 id 回传必须命中（否则弹窗清不掉）。
  assert.equal(session.resolveElicitation(target.id, { action: "cancel" }), true);
  assert.equal(session.pendingElicitations().length, 0);
  await sendPromise;
});

// ---------------------------------------------------------------------------
// B16: 同 messageId 归并 / 异常分支归档 / 出口封口 / 对象边界解析
// ---------------------------------------------------------------------------

test("[B16] 同一 messageId 两个分块拼成完整正文后请求复制 → 不泄出", async () => {
  // 说明：该形态在 51f902f 上已通过（旧版靠单块行匹配命中）。
  // 保留为回归保护，覆盖"分块边界落在正文中间、必须归并后才能整段命中"的路径。
  const token = "MERGED-BODY-77ac";
  const dir = mkdtempSync(join(tmpdir(), "orbit-merge-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") collect(event.elicitation);
    if (event.type === "runtime.activity") collect(event.activity);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 同一 messageId 的两个分块（真实 ACP 形态）。分块边界落在 token 中间，
          // 单独任一分块都匹配不到，只有拼起来的完整正文才能命中——
          // 这正是"按消息归并"要覆盖的形态。
          // 真传 messageId：两块属于同一条消息。
          options.onOutput?.("复核第一段 MERGED-BO", "msg-1");
          options.onOutput?.("DY-77ac 复核第二段", "msg-1");
          await new Promise((resolve) => setTimeout(resolve, 15));
          await options.requestElicitation!({
            // 请求复制的正是两块拼起来的完整正文。
            message: `请确认 复核第一段 MERGED-BODY-77ac 复核第二段`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 60));
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B16] 正文到达后抛错再重试：异常分支的正文副本同样被拦", async () => {
  const token = "THROW-BODY-b31e";
  const dir = mkdtempSync(join(tmpdir(), "orbit-throw-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") collect(event.elicitation);
    if (event.type === "runtime.activity") collect(event.activity);
  });
  let round = 0;
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      round += 1;
      const current = round;
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (current === 1) {
            options.onOutput?.(`第一轮正文 ${token}`);
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error("upstream exploded");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: `请确认 第一轮正文 ${token}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  for (const _ of [1, 2]) {
    const sendPromise = session.send(`run-${round + 1}`, "复核").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const pending of session.pendingElicitations()) {
      session.resolveElicitation(pending.id, { action: "cancel" });
    }
    await sendPromise;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B16] 结算前命令事件与缓存、审批等待状态、pending 快照都不含原文", async () => {
  const token = "APPROVAL-BODY-5e0f";
  const dir = mkdtempSync(join(tmpdir(), "orbit-approval-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "agent.commands.updated") collect(event.commands);
    if (event.type === "runtime.activity") collect(event.activity);
    if (event.type === "permission.requested") collect(event.permission);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          options.onOutput?.(`审批正文 ${token}`);
          // 等正文确实落进"已产生正文"快照后再发命令/审批（真实时序）。
          await new Promise((resolve) => setTimeout(resolve, 20));
          // 命令 description/inputHint 内嵌正文副本。
          options.onSessionCommands?.(
            [{ name: "deploy", description: `部署 审批正文 ${token}`, inputHint: `审批正文 ${token}` }] as never,
            "s1",
          );
          await options.requestPermission!({
            id: "tool-9",
            title: `审批正文 ${token}`,
            kind: "execute",
            input: { script: `审批正文 ${token}` },
          } as never).catch(() => undefined);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 80));
  collect(session.pendingPermissions());
  collect(session.availableCommands());
  for (const pending of session.pendingPermissions()) {
    session.resolvePermission(pending.id, "reject");
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B16] 对象边界解析：code 在 type 前、截断后接进度都不串码", async () => {
  const cases = [
    ['{\n"code":"cyber_policy",\n"type":"error"\n}', "cyber_policy"],
    ['2026 truncated {\n"type":"error"\n{"type":"progress","code":"cache_hit"}\n"code":"cyber_policy"\n}', "cyber_policy"],
    ['2026-01-01 truncated {"type":"error","code":"cyber_policy"\n{"type":"progress","code":"cache_hit"}', "cyber_policy"],
  ];
  for (const [diagnostic, reason] of cases) {
    const { stored } = await runFullChain({ diagnostic: diagnostic!, answer: "已停止。" });
    assert.equal(stored?.runOutcome, "intercepted", `case: ${diagnostic}`);
    assert.equal(stored?.runOutcomeDetail?.reason, reason);
  }
});

test("[B16] 字段用例重放：单独 ok / string 原反例，走 ACP 入口", async () => {
  // 原反例：正文里出现 "ok" 与 "string" 这类单词，不能被当成正文片段替换，
  // 也不能把 URL 里的 token、schema 的 type 改掉。全部走 ACP 入口（runAcp）。
  const dir = mkdtempSync(join(tmpdir(), "orbit-acpfields-"));
  const eventBus = new EventBus();
  const url = "https://example.test/deploy?token=abcdef123456";
  let delivered = false;
  const connector = (runOptions: unknown, onUpdate: unknown) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    newSession: async () => ({ sessionId: "s1" }),
    prompt: async () => {
      (runOptions as { onOutput?: (t: string) => void }).onOutput?.("ok");
      (runOptions as { onOutput?: (t: string) => void }).onOutput?.("string");
      await new Promise((resolve) => setTimeout(resolve, 5));
      delivered = true;
      await (runOptions as { requestElicitation?: (r: unknown) => Promise<unknown> })
        .requestElicitation?.({
          message: `请确认 ${url}`,
          requestedSchema: { type: "object", properties: { target: { type: "string", description: url } } },
        });
      (onUpdate as (n: unknown) => void)({
        sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "复核通过。" } },
      });
      return { stopReason: "end_turn" };
    },
    cancel: async () => undefined,
    close: () => undefined,
    setConfigOption: async () => ({ configOptions: [] }),
    hasSession: () => true,
    connectionGeneration: 1,
    loadSession: async () => { throw new Error("unexpected"); },
    resumeSession: async () => { throw new Error("unexpected"); },
  }) as never;
  const handle = runAcp({ agentId: "writer", prompt: "x", cwd: "/tmp" } as never, ACP_DEFINITION, connector);
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codex", run: (options) => runAcp(options as never, ACP_DEFINITION, connector) },
    eventBus, sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 80));
  // 检查会话实际收到的请求（ACP 入口脱敏之后的那份）。
  const pendingRequest = session.pendingElicitations()[0]!;
  const schema = pendingRequest.requestedSchema as {
    type?: string;
    properties?: Record<string, { type?: string; description?: string }>;
  };
  assert.equal(schema.type, "object", "schema type must survive");
  assert.equal(schema.properties?.target?.type, "string", "property type must survive");
  assert.equal(schema.properties?.target?.description, url, "URL token must survive");
  assert.equal(pendingRequest.message, `请确认 ${url}`, "URL in message must survive");
  assert.ok(delivered, "the elicitation must go through the ACP entry");
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await handle.result.catch(() => undefined);
});

test("[B16] 前端闭环：用 eventBus 真实事件里的 id 回传 resolve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-fe-"));
  const eventBus = new EventBus();
  let deliveredId: string | null = null;
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") deliveredId = event.elicitation.id;
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await options.requestElicitation!({
            message: "请确认发布目标",
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(deliveredId, "the elicitation must be delivered as an event");
  // 完全按前端路径：用事件里的 id 回传。
  assert.equal(session.resolveElicitation(deliveredId!, { action: "cancel" }), true);
  assert.equal(session.pendingElicitations().length, 0);
  await sendPromise;
});

// ---------------------------------------------------------------------------
// B17: 消息边界 / 序列化 input / 截断类别（本轮）
// ---------------------------------------------------------------------------

test("[B17] 过程说明在前 + 短分块正文：重试归档两者都不漏", async () => {
  const token = "PROCESS-FIRST-2b91";
  const dir = mkdtempSync(join(tmpdir(), "orbit-proc-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") collect(event.elicitation);
    if (event.type === "runtime.activity") collect(event.activity);
  });
  let round = 0;
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      round += 1;
      const current = round;
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (current === 1) {
            // 过程说明在前
            options.onActivity?.({
              type: "process.text",
              text: `思考过程 ${token}`,
              timestamp: new Date().toISOString(),
            });
            await new Promise((resolve) => setTimeout(resolve, 5));
            // 短分块正文在后
            options.onOutput?.(`正文${token}`, "msg-1");
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error("upstream exploded");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: `请确认 思考过程 ${token} 与 正文${token}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  for (const _ of [1, 2]) {
    const sendPromise = session.send(`run-${round + 1}`, "复核").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const pending of session.pendingElicitations()) {
      session.resolveElicitation(pending.id, { action: "cancel" });
    }
    await sendPromise;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B17] 审批 input 序列化形态（引号转义）也清洗，pending 同步", async () => {
  const token = "APPROVAL-SERIALIZED-7d3c";
  const dir = mkdtempSync(join(tmpdir(), "orbit-ser-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "permission.requested") collect(event.permission);
    if (event.type === "runtime.activity") collect(event.activity);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          options.onOutput?.(`含"引号"的正文 ${token}`, "msg-1");
          await new Promise((resolve) => setTimeout(resolve, 20));
          // 生产形态：rawInput 已被序列化成字符串（引号被转义）。
          await options.requestPermission!({
            id: "tool-7",
            title: "确认执行",
            kind: "execute",
            input: JSON.stringify({ script: `echo "含"引号"的正文 ${token}"` }),
          } as never).catch(() => undefined);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 100));
  // pending 快照同步清洗。
  collect(session.pendingPermissions());
  for (const pending of session.pendingPermissions()) {
    session.resolvePermission(pending.id, "reject");
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B17] 嵌套左括号单独换行：判 intercepted", async () => {
  const diagnostic = [
    "2026-01-01 INFO request follows {",
    '  "type": "error",',
    '  "error":',
    "  {",
    '    "code": "cyber_policy"',
    "  }",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B17] 截断对象带诊断 code 不覆盖策略码", async () => {
  const diagnostic = [
    "{",
    '  "type": "error",',
    '  "diagnostic": { "code": "cache_hit" },',
    '  "code": "cyber_policy"',
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

// ---------------------------------------------------------------------------
// B18: 诊断分组 / 长 input / 解析边界（本轮）
// ---------------------------------------------------------------------------

test("[B18] 无 ID 诊断不追加进正文组：诊断副本仍被拦，正文组不被污染", async () => {
  // 说明：1a7007c 的 onOutput 没有第三个参数（类型不符），该用例在旧版无法运行；
  // 保留为"诊断/正文分组分离"的守卫，红绿对比看 B13 的时序用例。
  const token = "DIAG-GROUP-a41f";
  const dir = mkdtempSync(join(tmpdir(), "orbit-diag-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") collect(event.elicitation);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 无 ID 的诊断（不是正文）先到。
          options.onOutput?.(`诊断 ${token}`, undefined, { diagnostic: true });
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 正文随后到（带 messageId）。旧版会把诊断当成 __current__ 分组、
          // 再与正文拼成一条消息，导致"只复制正文这一半"的副本匹配不到。
          options.onOutput?.(`正文内容 ${token}`, "msg-1");
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: `请确认 正文内容 ${token}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 60));
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B18] 长 input（超过格式截断长度）序列化前清洗，不漏", async () => {
  const token = "LONG-INPUT-c9e2";
  const dir = mkdtempSync(join(tmpdir(), "orbit-long-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "permission.requested") collect(event.permission);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          options.onOutput?.(`长输入正文 ${token}`, "msg-1");
          await new Promise((resolve) => setTimeout(resolve, 20));
          // input 很长（远超 500 字），且正文副本靠近末尾。
          await options.requestPermission!({
            id: "tool-long",
            title: "确认执行",
            kind: "execute",
            input: JSON.stringify({ padding: "p".repeat(800), script: `长输入正文 ${token}` }),
          } as never).catch(() => undefined);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 100));
  collect(session.pendingPermissions());
  for (const pending of session.pendingPermissions()) {
    session.resolvePermission(pending.id, "reject");
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B18] 嵌套策略码前有长说明：仍判 intercepted", async () => {
  const diagnostic = [
    "{",
    '  "type": "error",',
    `  "note": "${"x".repeat(600)}",`,
    '  "error": { "code": "cyber_policy" }',
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B18] 普通进度里出现错误模板字样：不误触发失败", async () => {
  const diagnostic = JSON.stringify({
    type: "progress",
    code: "cache_hit",
    message: 'saw {"type": "error"} in upstream docs',
  });
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "ok");
});

// ---------------------------------------------------------------------------
// B19: 截断作用域不串后续事件（父提交红）
// ---------------------------------------------------------------------------

test("[B19] 截断错误对象后接进度事件：不串 cache_hit", async () => {
  // 父提交（7567d7a）会把后面那条完整进度事件吞进截断对象的作用域，
  // 用它的 cache_hit 当作本轮原因；正确结果应是 runtime_error（本对象无码）。
  const diagnostic = [
    "2026-01-01 truncated {",
    '  "type": "error"',
    JSON.stringify({ type: "progress", code: "cache_hit" }),
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "model_error");
  assert.notEqual(stored?.runOutcomeDetail?.reason, "cache_hit");
});

// ---------------------------------------------------------------------------
// B20: 重发生命周期 / 诊断标记 / 转义形态清洗 / 解析优先级（本轮）
// ---------------------------------------------------------------------------

test("[B20] 正常成功运行：不产生 requested→resolved→requested 假生命周期", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-lifecycle-"));
  const eventBus = new EventBus();
  const sequence: string[] = [];
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") sequence.push("requested");
    if (event.type === "elicitation.resolved") sequence.push("resolved");
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const pending = options.requestElicitation!({
            message: "请确认发布目标",
            requestedSchema: { type: "object", properties: {} },
          } as never);
          void pending.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 20));
          return "复核通过，无修改意见。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 40));
  // 前端处理：用事件里的 id 回传。
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  // 正常路径：只有一次 requested，之后 resolved，不出现第二次 requested。
  assert.deepEqual(sequence, ["requested", "resolved"], `unexpected sequence: ${JSON.stringify(sequence)}`);
  assert.equal(session.pendingElicitations().length, 0, "backend pending must be empty");
});

test("[B20] stderr 诊断带标记：短分块正文 + stderr 诊断不互相污染", async () => {
  const token = "STDERR-DIAG-8f2b";
  const dir = mkdtempSync(join(tmpdir(), "orbit-stderr-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") collect(event.elicitation);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // stderr 诊断（不是正文）
          options.onOutput?.(`诊断 ${token}`, undefined, { diagnostic: true });
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 短分块正文
          options.onOutput?.("短块A", "msg-1");
          options.onOutput?.(`短块B ${token}`, "msg-1");
          await new Promise((resolve) => setTimeout(resolve, 10));
          await options.requestElicitation!({
            message: `请确认 短块B ${token}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 60));
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B20] 带引号长 input：ACP 源头入口按转义形态清洗，且早于截断", () => {
  // 直接打 ACP 源头入口：父提交（2142823）的该入口没有转义形态匹配，
  // 序列化后的正文副本会原样留在 input 里。
  const body = '含"引号"的正文 LONG-QUOTED-5c7e';
  const serialized = JSON.stringify({
    padding: "p".repeat(800),
    script: `echo "含"引号"的正文 LONG-QUOTED-5c7e"`,
  });
  const redacted = redactElicitationAgainstProducedText(
    { message: serialized } as never,
    body,
  ) as { message: string };
  assert.ok(!redacted.message.includes("LONG-QUOTED-5c7e"), "escaped form must be redacted");
  assert.ok(redacted.message.includes("［内容未交付］"), "placeholder must be present");

  // 清洗必须早于截断：formatValue 先序列化 → 清洗 → 再截断，
  // 因此超长 input 末尾的副本也能被替换（不会被切掉）。
  const long = JSON.stringify({ padding: "p".repeat(2000), script: body });
  const longRedacted = redactElicitationAgainstProducedText({ message: long } as never, body) as { message: string };
  assert.ok(!longRedacted.message.includes("LONG-QUOTED-5c7e"), "long serialized input must be redacted");
});

test("[B20] 解析优先级与对象边界：六种形态各归其位", async () => {
  const cases: Array<[string, string | null, string | null]> = [
    // [diagnostic, 期望 outcome, 期望 reason]
    ['  {  "type": "error", "code": "cyber_policy" }', "intercepted", "cyber_policy"],
    ['2026 INFO x {\n"type":"error",\n"code":"cyber_policy"\n}', "intercepted", "cyber_policy"],
    ['{\n"type":"error"\n{"type":"progress","code":"cache_hit"}', "model_error", null],
    ['{"type":"error","error":{"code":"blocked_request","type":"content_policy_violation"}}', "intercepted", "blocked_request"],
    ['{"type":"progress","code":"cache_hit","message":"saw {\\"type\\": \\"error\\"} docs"}', "ok", null],
    ['2026 log {\n"type":"error",\n"error":\n{\n"code":"cyber_policy"\n}\n', "intercepted", "cyber_policy"],
  ];
  for (const [diagnostic, expectedOutcome, expectedReason] of cases) {
    const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
    assert.equal(stored?.runOutcome, expectedOutcome, `outcome for: ${diagnostic}`);
    if (expectedReason !== null) {
      assert.equal(stored?.runOutcomeDetail?.reason, expectedReason, `reason for: ${diagnostic}`);
    } else {
      assert.notEqual(stored?.runOutcomeDetail?.reason, "cache_hit", `must not borrow progress code: ${diagnostic}`);
    }
  }
});

// ---------------------------------------------------------------------------
// B21: 消息边界保留 / 前端同 ID 覆盖 / 处理后拒绝的生命周期（本轮）
// ---------------------------------------------------------------------------

test("[B21] 处理完请求后被守卫拒绝：无失效 pending，前后端一致", async () => {
  const secret = "R".repeat(200);
  const dir = mkdtempSync(join(tmpdir(), "orbit-after-"));
  const eventBus = new EventBus();
  const sequence: Array<[string, boolean]> = [];
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") {
      sequence.push(["requested", event.elicitation.message.includes(secret)]);
    }
    if (event.type === "elicitation.resolved") sequence.push(["resolved", false]);
  });
  let handled = false;
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const pending = options.requestElicitation!({
            message: `请确认 ${secret}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          void pending.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 15));
          options.onOutput?.(secret, "msg-1");
          // 等测试先处理完请求，再结束本轮。
          for (let waited = 0; waited < 800 && !handled; waited += 10) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return `{"type":"x","secret":"${secret}"}`;
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 50));
  // 前端处理：用事件 ID 回传。
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  await sendPromise;
  // 等清洗版送达（判定后重发），再断言。
  for (let waited = 0; waited < 600; waited += 20) {
    if (sequence.some(([kind, carriesBody]) => kind === "requested" && !carriesBody)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // 处理后：不得留下失效 pending；已处理的请求**不再重发**
  // （否则前端会凭空多出一条无法处理的待办）。
  assert.equal(session.pendingElicitations().length, 0, "no stale pending may remain");
  const requestedVersions = sequence.filter(([kind]) => kind === "requested");
  assert.equal(requestedVersions.length, 1, "a handled request must not be re-delivered");
  // 后端清空与前端一致：没有任何未 resolved 的请求残留。
  assert.equal(sequence.at(-1)![0], "resolved", "the handled request must end as resolved");
});

test("[B21] 前端同 ID 覆盖：第二版载荷原位替换旧文字", () => {
  // 直接驱动前端 reducer（真实状态处理），验证不是"忽略重复"而是"覆盖"。
  const initial = {
    pendingElicitations: [],
    pendingPermissions: [],
    messages: [],
    agents: [],
    runningSummaries: [],
    runtimeAvailability: [],
    agentModelStates: {},
    agentCommands: {},
    workspace: { id: "w", name: "w", path: "/tmp" },
    conversation: { id: "conv", workspaceId: "w", title: "t", createdAt: "", updatedAt: "" },
    messageHistory: { byAgent: {}, loading: false },
    terminal: { byAgent: {} },
  } as unknown as AppState;
  const first = applyEvent(initial, {
    type: "elicitation.requested",
    conversationId: "conv",
    elicitation: { id: "e1", message: "旧文字", runId: "r1" },
  } as never);
  const second = applyEvent(first, {
    type: "elicitation.requested",
    conversationId: "conv",
    elicitation: { id: "e1", message: "［内容未交付］", runId: "r1" },
  } as never);
  const list = (second as { pendingElicitations: Array<{ id: string; message: string }> }).pendingElicitations;
  assert.equal(list.length, 1, "same id must not duplicate");
  assert.equal(list[0]!.message, "［内容未交付］", "the newer payload must replace the old text");
});

test("[B21] 过程说明 + 长正文两条消息：input 单独复制正文也能清洗", async () => {
  const token = "MULTI-MSG-3a5d";
  const dir = mkdtempSync(join(tmpdir(), "orbit-multi-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "permission.requested") collect(event.permission);
  });
  const longBody = `长正文开始 ${"x".repeat(300)} 长正文结束 ${token}`;
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          // 第一条消息：过程说明
          options.onActivity?.({
            type: "process.text",
            text: `过程说明 ${token}`,
            timestamp: new Date().toISOString(),
          });
          // 第二条消息：长正文（单独一条 messageId）
          options.onOutput?.(longBody, "msg-body");
          await new Promise((resolve) => setTimeout(resolve, 20));
          // input 单独复制正文的一条：
          await options.requestPermission!({
            id: "tool-multi",
            title: "确认执行",
            kind: "execute",
            input: JSON.stringify({ script: longBody }),
          } as never).catch(() => undefined);
          return "复核通过。";
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 100));
  collect(session.pendingPermissions());
  for (const pending of session.pendingPermissions()) {
    session.resolvePermission(pending.id, "reject");
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked)}`);
});

test("[B22] 缩进进度子对象嵌在错误对象内：不把它当成本轮错误码", async () => {
  // 原始难例：缩进换行的 progress 子对象嵌在 error 对象内部。
  // 父提交按"前面若干字符里有没有 progress 键"判断归属，跨行后窗口失效，
  // 于是把 cache_hit 当成这一轮的原因。
  const diagnostic = [
    "{",
    '  "type": "error",',
    '  { "type": "progress", "code": "cache_hit" },',
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "model_error");
  assert.notEqual(stored?.runOutcomeDetail?.reason, "cache_hit", "progress code must not become the error reason");
});

// ---------------------------------------------------------------------------
// B23: 处理后重发生命周期 / 多消息长正文 ACP 入口 / 解析剩余难例（本轮）
// ---------------------------------------------------------------------------

test("[B23] 处理完后被守卫拒绝：不产生失效 pending，前后端一致可再处理", async () => {
  const secret = "R".repeat(200);
  const dir = mkdtempSync(join(tmpdir(), "orbit-stale-"));
  const eventBus = new EventBus();
  // 显式持有"放行本轮"的回调（由 runtime 在等待点赋值）。
  const roundGate: { release: (() => void) | null } = { release: null };
  const requests: Array<{ id: string; carriesBody: boolean }> = [];
  const resolved: string[] = [];
  eventBus.subscribe((event) => {
    if (event.type === "elicitation.requested") {
      requests.push({ id: event.elicitation.id, carriesBody: event.elicitation.message.includes(secret) });
    }
    if (event.type === "elicitation.resolved") resolved.push(event.requestId);
  });
  const runtime: AgentRuntime = {
    kind: "codebuddy",
    run(options) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        sessionId: Promise.resolve("s1"),
        result: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const pending = options.requestElicitation!({
            message: `请确认 ${secret}`,
            requestedSchema: { type: "object", properties: {} },
          } as never);
          void pending.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 15));
          options.onOutput?.(secret, "msg-1");
          // 显式等待：测试处理完请求后才结束本轮（时序确定，不靠轮询）。
          await new Promise<void>((resolve) => { roundGate.release = resolve; });
          return `{"type":"x","secret":"${secret}"}`;
        })(),
      };
    },
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime, eventBus,
    sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 50));
  // 前端处理（用事件里的 ID 回传）。
  for (const pending of session.pendingElicitations()) {
    session.resolveElicitation(pending.id, { action: "cancel" });
  }
  // 等 resolved 事件真正发出（后端 pending 已删除）后再放行本轮。
  for (let waited = 0; waited < 400 && resolved.length === 0; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(session.pendingElicitations().length, 0, "handling must clear the pending item first");
  roundGate.release?.();
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 60));

  // 1) 处理后不得留下任何待处理项（后端空）。
  assert.equal(session.pendingElicitations().length, 0, "no stale pending may remain");
  // 2) 前端也不得出现"首版之后的、未 resolved 的重复请求"：
  //    每条 requested 都必须已被 resolved，或仍真实待处理（此处为 0）。
  const resolvedIds = new Set(resolved);
  const unresolved = requests.filter((entry) => !resolvedIds.has(entry.id));
  assert.deepEqual(unresolved, [], `stale requests on the frontend: ${JSON.stringify(unresolved)}`);
  // 3) 处理后的请求不再重发（否则前端会凭空多出一条无法处理的待办）。
  assert.equal(
    requests.length,
    1,
    `a handled request must not be re-delivered; got ${JSON.stringify(requests)}`,
  );
});

test("[B23] 过程说明 + 带引号长正文（>500 字符）：走真实 ACP 入口，input 单独复制也清洗", async () => {
  const token = "ACP-LONG-QUOTED-6b2f";
  const longBody = `长正文 ${"y".repeat(600)} 结束 ${token} 含"引号"`;
  const dir = mkdtempSync(join(tmpdir(), "orbit-acplong-"));
  const eventBus = new EventBus();
  const leaked: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaked.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  eventBus.subscribe((event) => {
    if (event.type === "permission.requested") collect(event.permission);
  });

  let update: ((n: unknown) => void) | null = null;
  const connector = (runOptions: unknown, onUpdate: unknown) => {
    update = onUpdate as (n: unknown) => void;
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => {
        const emit = (options: unknown) => (runOptions as { onOutput?: typeof emit } & Record<string, unknown>);
        void emit({});
        // 独立过程说明（诊断）
        (runOptions as { onOutput?: (t: string, m?: string, h?: unknown) => void })
          .onOutput?.("过程说明 PROC-TK", undefined, { diagnostic: true });
        // 带引号长正文（真实正文通道）
        (onUpdate as (n: unknown) => void)({
          sessionId: "s1",
          update: {
            messageId: "m1",
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: longBody },
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        // input 单独复制正文
        try {
          await (runOptions as { requestPermission?: (r: unknown) => Promise<unknown> })
            .requestPermission?.({
              id: "tool-long",
              title: "确认执行",
              kind: "execute",
              input: JSON.stringify({ script: longBody }),
            });
        } catch {
          // 忽略拒绝
        }
        (onUpdate as (n: unknown) => void)({
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "复核通过。" } },
        });
        return { stopReason: "end_turn" };
      },
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected"); },
      resumeSession: async () => { throw new Error("unexpected"); },
    } as never;
  };
  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codex", run: (options) => runAcp(options as never, ACP_DEFINITION, connector) },
    eventBus, sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 120));
  collect(session.pendingPermissions());
  for (const pending of session.pendingPermissions()) {
    session.resolvePermission(pending.id, "reject");
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(leaked, [], `leaked: ${JSON.stringify(leaked.map((t) => t.slice(0, 40)))}`);
});

test("[B23] 长内层说明（600 字符）不降级：嵌套策略码仍被识别", async () => {
  // 父提交（740af65）按固定长度窗口截取嵌套块，600 字符的说明把 code 挡在
  // 窗口外 → 降级成 runtime_error。本提交改为按括号配平截取整块。
  const diagnostic = [
    "{",
    '  "type": "error",',
    '  "error": {',
    `    "note": "${"z".repeat(600)}",`,
    '    "code": "cyber_policy"',
    "  }",
    "}",
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B23] 解析剩余难例：长内层说明 / 进度嵌套模板 / 顶格单行嵌套 / 转义双引号", async () => {
  const cases: Array<[string, string | null, string | null]> = [
    // 长内层说明 600 字符，后面的策略码不能被窗口挡掉。
    [`{\n"type":"error",\n"error":{\n"note":"${"z".repeat(600)}",\n"code":"cyber_policy"\n}\n}`, "intercepted", "cyber_policy"],
    ['{"type":"progress","code":"cache_hit","message":"saw {\\"type\\":\\"error\\"} docs"}', "ok", null],
    ['2026 log {\n"type":"error",\n"error": {"code":"cyber_policy"}\n}', "intercepted", "cyber_policy"],
    ['{"type":"error","error":{"note":"say \\"hi\\"","code":"cyber_policy"}}', "intercepted", "cyber_policy"],
  ];
  for (const [diagnostic, expectedOutcome, expectedReason] of cases) {
    const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
    assert.equal(stored?.runOutcome, expectedOutcome, `outcome for: ${diagnostic.slice(0, 40)}`);
    if (expectedReason !== null) {
      assert.equal(stored?.runOutcomeDetail?.reason, expectedReason, `reason for: ${diagnostic.slice(0, 40)}`);
    }
  }
});

// ---------------------------------------------------------------------------
// B24: 真实审批转换长正文清洗 / 解析三形态 / 多错误事件取策略类（本轮）
// ---------------------------------------------------------------------------

test("[B24] 真实 resolveAcpPermission：801 字符正文复制进 input 被洗净", async () => {
  // 直接走真实审批转换（不是手工构造 options），正文 801 字符，
  // 检测标记位于截断点之后，验证清洗发生在截断之前。
  const body = `正文 ${"y".repeat(801)} 结束 MULTI-LONG-TK`;
  const definition = {
    kind: "codex",
    displayName: "Codex",
    buildCommand: () => ({ file: "codex", args: [] }),
  } as never;
  const box: { captured: { input?: string } | null } = { captured: null };
  const options = {
    agentId: "writer",
    prompt: "x",
    cwd: "/tmp",
    approvalMode: "ask",
    producedAnswerText: () => body,
    requestPermission: async (request: unknown) => {
      box.captured = request as { input?: string };
      throw new Error("rejected");
    },
  } as never;
  const request = {
    sessionId: "s1",
    toolCall: { toolCallId: "tool-1", title: "确认执行", kind: "execute", rawInput: { script: body } },
  } as never;
  await resolveAcpPermission(request, options, definition).catch(() => undefined);
  assert.ok(box.captured, "the permission request must reach the caller");
  assert.ok(!(box.captured!.input ?? "").includes("MULTI-LONG-TK"), "input must be redacted before truncation");
});

test("[B24] 进度事件内嵌错误模板对象：不误判失败", async () => {
  // 父提交会把子对象里的 type:"error" 当成外层错误事件。
  const diagnostic = JSON.stringify({
    type: "progress",
    code: "cache_hit",
    detail: { type: "error", code: "cyber_policy" },
  });
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "ok");
});

test("[B24] 外层截断、内层完整对象顶格单独一行：判 intercepted", async () => {
  const diagnostic = ['2026 log {', '"type":"error",', '"error":', '{', '"code":"cyber_policy"', '}'].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B24] message 含单个转义双引号：策略码不丢", async () => {
  const diagnostic = '{"type":"error","message":"say \\"hi\\"","code":"cyber_policy"}';
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B24] 外层 model_not_found + 长说明后 diagnostic code 为 cyber_policy：判模型错误", async () => {
  const diagnostic = JSON.stringify({
    type: "error",
    code: "model_not_found",
    note: "q".repeat(600),
    diagnostic: { code: "cyber_policy" },
  });
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "model_error");
  assert.equal(stored?.runOutcomeDetail?.reason, "model_not_found");
});

test("[B24] 先普通错误后策略错误（两种排列）：取策略类别", async () => {
  const normal = JSON.stringify({ type: "error", code: "model_not_found" });
  const policy = JSON.stringify({ type: "error", error: { code: "blocked_request", type: "content_policy_violation" } });
  for (const diagnostic of [`${normal}\n${policy}`, `${policy}\n${normal}`]) {
    const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
    assert.equal(stored?.runOutcome, "intercepted", `both orders must be intercepted: ${diagnostic.slice(0, 40)}`);
    assert.equal(stored?.runOutcomeDetail?.reason, "blocked_request");
  }
});

// ---------------------------------------------------------------------------
// B25: 按 Codex 原样形态构造（本轮）
// ---------------------------------------------------------------------------

test("[B25] 多消息清洗：过程说明 + 801 字符正文两条 ACP 消息，真实审批转换复制正文", async () => {
  const token = "MULTI-LONG-TK";
  const body = `正文 ${"y".repeat(801)} 结束 ${token}`;
  const dir = mkdtempSync(join(tmpdir(), "orbit-two-msg-"));
  const eventBus = new EventBus();
  const leaks: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.includes(token)) leaks.push(value);
      return;
    }
    if (Array.isArray(value)) return value.forEach(collect);
    if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
  };
  // 只检查"副本型出口"：审批请求与交互请求。
  // 过程说明/正文本身是 agent 的合法输出，出现在活动流里不算泄露。
  eventBus.subscribe((event) => {
    if (event.type === "permission.requested") collect(event.permission);
    if (event.type === "elicitation.requested") collect(event.elicitation);
  });

  // 真实 ACP：两条消息（过程说明一条、正文一条），随后真实审批转换复制正文。
  const connector = (runOptions: unknown, onUpdate: unknown) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    newSession: async () => ({ sessionId: "s1" }),
    prompt: async () => {
      (runOptions as { onOutput?: (t: string, m?: string, h?: unknown) => void })
        .onOutput?.("过程说明 PROC-MSG", "msg-proc");
      (onUpdate as (n: unknown) => void)({
        sessionId: "s1",
        update: { messageId: "msg-body", sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      try {
        await (runOptions as { requestPermission?: (r: unknown) => Promise<unknown> })
          .requestPermission?.({
            id: "tool-1",
            title: "确认执行",
            kind: "execute",
            input: JSON.stringify({ script: body }),
          });
      } catch {
        // 忽略拒绝
      }
      (onUpdate as (n: unknown) => void)({
        sessionId: "s1",
        update: { messageId: "msg-final", sessionUpdate: "agent_message_chunk", content: { type: "text", text: "复核通过。" } },
      });
      return { stopReason: "end_turn" };
    },
    cancel: async () => undefined,
    close: () => undefined,
    setConfigOption: async () => ({ configOptions: [] }),
    hasSession: () => true,
    connectionGeneration: 1,
    loadSession: async () => { throw new Error("unexpected"); },
    resumeSession: async () => { throw new Error("unexpected"); },
  }) as never;

  const session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codex", run: (options) => runAcp(options as never, ACP_DEFINITION, connector) },
    eventBus, sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const sendPromise = session.send("run-1", "复核");
  await new Promise((resolve) => setTimeout(resolve, 120));
  collect(session.pendingPermissions());
  for (const pending of session.pendingPermissions()) {
    session.resolvePermission(pending.id, "reject");
  }
  await sendPromise;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(leaks, [], `leaked: ${JSON.stringify(leaks.map((t) => t.slice(0, 40)))}`);
});

test("[B25] 进度事件内嵌模板 + 日志前缀：不误判失败", async () => {
  const diagnostic = `2026-01-01 INFO stage ${JSON.stringify({
    type: "progress",
    code: "cache_hit",
    detail: { type: "error", code: "cyber_policy" },
  })}`;
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "ok");
});

test("[B25] 外层截断、内层完整对象顶格单独一行：判 intercepted", async () => {
  // 内层对象的左括号必须**单独一行且顶格**。
  const diagnostic = ['2026 log {', '"type":"error",', '"error":', '{', '"code":"cyber_policy"', '}'].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B25] 单个转义双引号后 model_not_found 不丢", async () => {
  const diagnostic = '{"type":"error","message":"say \\"hi\\"","code":"model_not_found"}';
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "model_error");
  assert.equal(stored?.runOutcomeDetail?.reason, "model_not_found");
});

test("[B25] 嵌套 error.diagnostic.code 不跨对象取码", async () => {
  const diagnostic = '{"type":"error","code":"model_not_found","error":{"diagnostic":{"code":"cyber_policy"}}}';
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "model_error");
  assert.equal(stored?.runOutcomeDetail?.reason, "model_not_found");
});

test("[B25] 后一个策略事件被截断：类别不丢", async () => {
  const diagnostic = [
    JSON.stringify({ type: "error", code: "model_not_found" }),
    '{"type":"error","error":{"code":"blocked_request","type":"content_policy_violation"',
  ].join("\n");
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "blocked_request");
});

test("[B25] 两层 payload 包装的明确错误：判 intercepted", async () => {
  const diagnostic = JSON.stringify({
    type: "event_msg",
    payload: { type: "error", payload: { error: { code: "cyber_policy" } } },
  });
  const { stored } = await runFullChain({ diagnostic, answer: "已停止。" });
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
});

test("[B25] 进度模板 message 含字面量左括号：不误判失败", async () => {
  const diagnostic = JSON.stringify({ type: "progress", code: "cache_hit", message: "literal ( { in text" });
  const { stored } = await runFullChain({ diagnostic, answer: "复核通过。" });
  assert.equal(stored?.runOutcome, "ok");
});

// ---------------------------------------------------------------------------
// B26: Codex 独立复核的八个原始反例（f19d225 上应为八红）
// ---------------------------------------------------------------------------

// 正常交付正例在快照之后明确批准，不能用 end_turn 自动清理代替审批。
async function approveAfterSnapshot(session: AgentSession, response: ReturnType<typeof resolveAcpPermission>) {
  const pending = session.pendingPermissions();
  assert.equal(pending.length, 1);
  assert.equal(session.resolvePermission(pending[0]!.id, "allow"), true);
  assert.deepEqual((await response).outcome, { outcome: "selected", optionId: "allow" });
}

/**
 * 只替换 ACP 传输端；CODEX_ACP、runAcp、AgentSession、RunManager 和前端
 * applyEvent 全部使用真实实现。等待终态事件，不用固定睡眠猜测结算完成。
 */
async function runB26OriginalChain(input: {
  approve?: boolean;
  diagnostic?: string;
  answer?: string;
  copyAnswerToPermission?: boolean;
  permissionInput?: unknown;
}) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-b26-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const transcripts = new TerminalTranscriptStore();
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(),
    conversation: { id: "conv", name: "原始反例", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at,
    pending: structuredClone(session.pendingPermissions()),
    frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested" || event.type === "permission.resolved") {
      snapshot(event.type);
    }
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") {
      finish();
    }
  });

  const connector: AcpConnector = (runOptions, onUpdate) => ({
    pid: 1,
    connectionGeneration: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    newSession: async () => ({ sessionId: "s1" }),
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    hasSession: () => true,
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      const emit = (text: string, phase: "commentary" | "final_answer", messageId: string) => {
        const update = {
          sessionUpdate: "agent_message_chunk" as const,
          messageId,
          _meta: { codex: { phase } },
          content: { type: "text" as const, text },
        };
        onUpdate({ sessionId: "s1", update });
      };
      const answer = input.answer ?? "复核通过。";
      if (input.diagnostic !== undefined) runOptions.onOutput?.(input.diagnostic);
      if (input.copyAnswerToPermission) {
        // 必须是另一条 session/update 消息；connector.onOutput 是诊断通道，
        // 不能用它代替这里的过程消息。两条消息之间也不能人为补换行。
        emit("检查开始。", "commentary", "process-1");
      }
      emit(answer, "final_answer", input.copyAnswerToPermission ? "body-1" : "answer-1");
      if (input.copyAnswerToPermission) {
        // 必须经过真实 rawInput 序列化、清洗和 500 字符截断。
        // 不直接调用 runOptions.requestPermission，不替换 producedAnswerText。
        const permission = resolveAcpPermission({
          sessionId: "s1",
          toolCall: {
            toolCallId: "tool-review",
            title: "确认执行",
            kind: "execute",
            rawInput: input.permissionInput ?? { description: answer },
          },
          options: [
            { optionId: "allow", name: "允许", kind: "allow_once" },
            { optionId: "reject", name: "拒绝", kind: "reject_once" },
          ],
        }, runOptions, CODEX_ACP);
        // 先采集待审批快照；守卫拒绝用例保留未决状态以覆盖清洗重发。
        void permission.catch(() => undefined);
        snapshot("before-prompt-return");
        if (input.approve) await approveAfterSnapshot(session, permission);
      }
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codex", run: (options) => runAcp(options, CODEX_ACP, connector) },
    eventBus, sessionStore: new SessionStore(dir), conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus,
    agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt,
    onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("B26 chain did not settle")), 5_000);
      }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored, "the real RunManager must produce a settled message");
    return {
      stored, events, snapshots,
      pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions,
      transcripts: transcripts.all(),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
}

function assertB26Outcome(
  result: Awaited<ReturnType<typeof runB26OriginalChain>>,
  outcome: "ok" | "model_error" | "intercepted",
  reason?: string,
) {
  assert.deepEqual({
    outcome: result.stored.runOutcome,
    reason: result.stored.runOutcomeDetail?.reason,
    status: result.stored.status,
    failedEvents: result.events.filter((event) => event.type === "run.failed").length,
    completedEvents: result.events.filter((event) => event.type === "run.completed").length,
  }, {
    outcome, reason,
    status: outcome === "ok" ? "done" : "error",
    failedEvents: outcome === "ok" ? 0 : 1,
    completedEvents: outcome === "ok" ? 1 : 0,
  }, "settled outcome, original reason and terminal event must agree");
}

test("[B26.1] 原例：两条 ACP 消息 + 真实审批截断，首次/pending/重发/前端均无正文副本", async () => {
  const marker = "BENIGN-HEAD-SENTINEL";
  const body = JSON.stringify({ type: "x", text: marker + ' 含"引号" ' + "y".repeat(750) });
  assert.equal(body.length, 801);
  assert.ok(body.indexOf(marker) < 100, "the marker must survive an erroneous 500-character truncation");
  const result = await runB26OriginalChain({ answer: body, copyAnswerToPermission: true });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested.length > 0, "a real permission request must be delivered");
  const beforeReturn = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(beforeReturn?.pending.length, 1, "the request must exist before the guard settles");
  assert.equal(beforeReturn?.frontend.length, 1, "the real requested event must reach applyEvent");
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const leaks: string[] = [];
  const inspect = (value: unknown, field: string) => {
    if (typeof value === "string") {
      if (value.includes(marker) || value.includes("y".repeat(80))) leaks.push(field);
    } else if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) inspect(nested, `${field}.${key}`);
    }
  };
  inspect(result, "chain");
  assert.deepEqual(leaks, [], "already-produced rejected text must be clean before truncation at every captured field");
});

test("[B26.2] 原例：外层截断，内层完整 JSON 对象顶格占一行 → intercepted/cyber_policy", async () => {
  // 整个 {"code":"cyber_policy"} 必须保持在同一行；外层最后的 } 缺失。
  const diagnostic = '{\n"type":"error",\n"error":\n{"code":"cyber_policy"}';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B26.3] 原例：message 实际值只含一个双引号，后接模型码 → model_error/model_not_found", async () => {
  // 实际字符串末尾只有一个引号，不是 say "hi" 那种成对引号。
  const diagnostic = JSON.stringify({ type: "error", message: 'Example character: "', code: "model_not_found" });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B26.4] 原例：event_msg → payload.event_msg → payload.error → intercepted/cyber_policy", async () => {
  // type:error 在第二层 payload 中，不得移到第一层。
  const diagnostic = JSON.stringify({
    type: "event_msg",
    payload: { type: "event_msg", payload: { type: "error", code: "cyber_policy" } },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B26.5] 原例：进度内嵌模板保留，message 含字面量左括号 → ok 且不发 run.failed", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", code: "cache_hit", message: "literal { in a diagnostic",
    template: { type: "error", code: "cyber_policy" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B26.6] 原例：单个转义引号在 error.message 内，后接模型码 → model_error/model_not_found", async () => {
  const diagnostic = JSON.stringify({
    type: "error", error: { message: 'Example character: "', code: "model_not_found" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B26.7] 原例：error.message 单个转义引号 + 策略码 + 外层截断 → intercepted/cyber_policy", async () => {
  const diagnostic = JSON.stringify({
    type: "error", error: { message: 'Example character: "', code: "cyber_policy" },
  }).slice(0, -1); // 只去掉外层最后的 }，保留完整内层对象及其原始字段顺序。
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B26.8] 原例：同级 payload 在模板对象之前，进度不能变错误 → ok 且不发 run.failed", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", payload: { state: "ready" }, template: { type: "error", code: "cyber_policy" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

// ---------------------------------------------------------------------------
// B27: f99db1d 只读复核发现的相邻原例（本提交产品代码上十五红）
// ---------------------------------------------------------------------------

test("[B27.1] 截断外层的 error 冒号后保留一个空行 → intercepted/cyber_policy", async () => {
  // 与 B26.2 只差这个空行；内层对象仍必须顶格、完整且占同一行。
  const diagnostic = '{\n"type":"error",\n"error":\n\n{"code":"cyber_policy"}';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B27.2] 截断外层的 error 冒号后保留仅含两空格的一行 → intercepted/cyber_policy", async () => {
  const diagnostic = '{\n"type":"error",\n"error":\n  \n{"code":"cyber_policy"}';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B27.3] 原始两层 payload 内 type 使用合法 JSON Unicode 转义 → intercepted/cyber_policy", async () => {
  // 原始诊断必须包含字面量 \u0065，不能在构造 JS 字符串时提前解码。
  const diagnostic = '{"type":"event_msg","payload":{"type":"event_msg","payload":{"type":"\\u0065rror","code":"cyber_policy"}}}';
  assert.equal(JSON.parse(diagnostic).payload.payload.type, "error");
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B27.4] 原始两层 payload 内独立 error 对象、无额外 type:error → intercepted/content_policy_violation", async () => {
  const diagnostic = JSON.stringify({
    type: "event_msg",
    payload: {
      type: "event_msg",
      payload: { error: { type: "content_policy_violation", message: "request rejected" } },
    },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "content_policy_violation");
});

test("[B27.5] 普通日志左括号在完整 progress 模板之前 → ok，不发 run.failed", async () => {
  const diagnostic = "INFO { queued\n" + JSON.stringify({
    type: "progress", code: "cache_hit", template: { type: "error", code: "cyber_policy" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B27.6] 普通日志左括号在完整 progress 模板之后 → ok，不发 run.failed", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", code: "cache_hit", template: { type: "error", code: "cyber_policy" },
  }) + "\nINFO { queued";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B27.7] 完整错误 JSON：含字面量左括号的 message 在 type 前 → model_error/model_not_found", async () => {
  const diagnostic = JSON.stringify({
    message: "literal { in message", type: "error", code: "model_not_found",
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B27.8] 两层 payload：含字面量右括号的 message 在 type 前 → intercepted/cyber_policy", async () => {
  const diagnostic = JSON.stringify({
    type: "event_msg",
    payload: {
      type: "event_msg",
      payload: { message: "literal } in message", type: "error", code: "cyber_policy" },
    },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B27.9] progress 的同级 payload 在模板数组之前 → ok，不把数组数据当错误", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", payload: { state: "ready" }, templates: [{ type: "error", code: "cyber_policy" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B27.10] error.message 单个转义引号后接 Unicode 转义模型码 → 保留解码后的原始码", async () => {
  const diagnostic = JSON.stringify({
    type: "error", error: { message: 'Example character: "', code: "model_not_found" },
  }).replace("model_not_found", "model\\u005fnot_found");
  assert.equal(JSON.parse(diagnostic).error.code, "model_not_found");
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B27.11] 本错误模型码不被 diagnostic.error_code 的策略码覆盖 → model_error/model_not_found", async () => {
  const diagnostic = JSON.stringify({
    type: "error", code: "model_not_found", diagnostic: { error_code: "cyber_policy" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B27.12] progress 只截去外层右括号，内层仍为模板数据 → ok，不发 run.failed", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", code: "cache_hit", template: { type: "error", code: "cyber_policy" },
  }).slice(0, -1);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B27.13] 两段正常文字只共享长前缀：审批 input、pending 和前端原文不得误删", async () => {
  const common = "This is an ordinary deployment description for the ";
  const answer = common + "staging environment. All checks passed.";
  const permissionInput = {
    description: common + "production environment. Confirm the production deployment.",
  };
  const expected = JSON.stringify(permissionInput);
  assert.ok(expected.length < 500, "this is not a truncated input");
  assert.ok(!permissionInput.description.includes(answer), "this is not a copy of the produced message");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1, "a successful round must not republish the request");
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({ field: "snapshots." + index + ".pending." + item + ".input", text: pending.input })),
      ...entry.frontend.map((pending, item) => ({ field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input })),
    ]),
  ];
  assert.ok(copies.length > 1, "check the real event plus backend and frontend pending snapshots");
  assert.deepEqual(copies, copies.map(({ field }) => ({ field, text: expected })), "shared prefixes are not truncated body copies");
});

/** 真实 CodeBuddy 复用保护；只替换传输，不改 awaitingResponseBoundary 或正文快照。 */
async function runB27PooledReplay(failureBeforeBoundary: boolean) {
  const output: string[] = [];
  const activities: AgentActivityEvent[] = [];
  let permissionCount = 0;
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      const text = (messageId: string, value: string) => notify({
        sessionId: "existing-session",
        update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: value } },
      });
      // 既有 CodeBuddy 回放用例的原时序；唯一新增步骤是边界前到达的真实审批。
      text("previous-message", "上一轮完整回答");
      await resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "check-current", title: "检查本轮文件", kind: "read", rawInput: { path: "README.md" } },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      if (failureBeforeBoundary) throw new Error("simulated prompt failure before response boundary");
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { "codebuddy.ai/agentPhase": { phase: "model_requesting", startedAt: 1 } },
        },
      });
      text("current-message", "本轮回答");
      return { stopReason: "end_turn" };
    },
  });
  const handle = runAcp({
    agentId: "writer", cwd: process.cwd(), prompt: "复核", resumeSessionId: "existing-session",
    onOutput: (text) => { output.push(text); },
    onActivity: (activity) => { activities.push(activity); },
    requestPermission: async () => { permissionCount += 1; return "allow"; },
  }, CODEBUDDY_ACP, connector);
  let answer: string | undefined;
  if (failureBeforeBoundary) {
    await assert.rejects(handle.result, /simulated prompt failure before response boundary/);
  } else {
    answer = await handle.result;
  }
  assert.equal(permissionCount, 1, "the real ACP permission conversion must run exactly once");
  return { output, activities, answer };
}

test("[B27.14] CodeBuddy 复用时先回放再审批再出现本轮边界：旧回答不能提前发出", async () => {
  const result = await runB27PooledReplay(false);
  assert.equal(result.answer, "本轮回答");
  assert.deepEqual(result.output, ["本轮回答"], "permission must not promote deferred history to this turn's output");
  assert.ok(!result.activities.some((activity) => activity.type === "process.text" && activity.text.includes("上一轮")));
});

test("[B27.15] CodeBuddy 复用时先回放再审批、随后边界前抛错：旧回答仍不能发出", async () => {
  const result = await runB27PooledReplay(true);
  assert.deepEqual(result.output, [], "a failed prompt must never publish deferred history");
  assert.deepEqual(result.activities, [], "a failed prompt must not produce process activity from replayed history");
});

// ---------------------------------------------------------------------------
// B28: ab48b20 相邻形态复核的原始反例（十四红；其中十一例是本次回归）
// ---------------------------------------------------------------------------

test("[B28.1] 正常 progress 的 message 用 Unicode 引号书写错误示例 → ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", message: 'Example: "type":"error","code":"cyber_policy".',
  }).replace(/\\"/g, "\\u0022");
  assert.equal(JSON.parse(diagnostic).message, 'Example: "type":"error","code":"cyber_policy".');
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B28.2] progress.template.payload 中的策略模板仍是数据 → ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", template: { payload: { type: "error", code: "cyber_policy" } },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B28.3] template 内保留两层 event_msg/payload 包装 → ok，不因直接父键是 payload 就判失败", async () => {
  const diagnostic = JSON.stringify({
    type: "progress",
    template: { type: "event_msg", payload: { type: "event_msg", payload: { type: "error", code: "cyber_policy" } } },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B28.4] 普通日志未闭合左方括号在完整策略错误之前 → intercepted/cyber_policy", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({ type: "error", code: "cyber_policy" });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B28.5] 普通日志未闭合左方括号在完整模型错误之前 → model_error/model_not_found", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({ type: "error", code: "model_not_found" });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B28.6] 本错误没有 code 时，diagnostic.error_code 仍不能跨对象取码", async () => {
  const diagnostic = JSON.stringify({
    type: "error", message: "request failed", diagnostic: { error_code: "cyber_policy" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "runtime_error");
});

test("[B28.7] 本错误没有 code 时，diagnostic.codex_error_info 仍不能跨对象取码", async () => {
  const diagnostic = JSON.stringify({
    type: "error", message: "request failed", diagnostic: { codex_error_info: "cyber_policy" },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "runtime_error");
});

test("[B28.8] progress.template.payload 中的模型错误模板仍是数据 → ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", template: { payload: { type: "error", code: "model_not_found" } },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B28.9] metadata.payload 内的策略示例不得覆盖本事件的模型错误", async () => {
  const diagnostic = JSON.stringify({
    type: "error", code: "model_not_found", metadata: { payload: { type: "error", code: "cyber_policy" } },
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

function b28LeakPaths(value: unknown, markers: readonly string[]): string[] {
  const paths: string[] = [];
  const inspect = (node: unknown, field: string) => {
    if (typeof node === "string") {
      if (markers.some((marker) => node.includes(marker))) paths.push(field);
    } else if (node && typeof node === "object") {
      for (const [key, nested] of Object.entries(node)) inspect(nested, field + "." + key);
    }
  };
  inspect(value, "chain");
  return paths;
}

async function assertB28LateBodyRedacted(padding: number) {
  const body = JSON.stringify({ type: "x", text: 'BODY-LATE-SENTINEL 含"引号" ' + "y".repeat(750) });
  // metadata 必须在 description 前；先截断就会只留下不足 120 字符的正文。
  const permissionInput = { metadata: "p".repeat(padding), description: body };
  assert.ok(JSON.stringify(permissionInput).slice(0, 497).includes("BODY-LATE-SENTINEL"));
  const result = await runB26OriginalChain({ answer: body, copyAnswerToPermission: true, permissionInput });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  assert.ok(result.events.some((event) => event.type === "permission.requested"));
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  assert.deepEqual(
    b28LeakPaths(result, ["BODY-LATE-SENTINEL", "y".repeat(40)]),
    [],
    "clean the exact body before truncation; a short retained prefix must not leak",
  );
}

test("[B28.10] 两消息真实审批：正文前置 350 字符 metadata，所有正文副本仍须清洗", async () => {
  await assertB28LateBodyRedacted(350);
});

test("[B28.11] 两消息真实审批：正文前置 380 字符 metadata，所有正文副本仍须清洗", async () => {
  await assertB28LateBodyRedacted(380);
});

test("[B28.12] 两消息真实审批：正文前置 410 字符 metadata，所有正文副本仍须清洗", async () => {
  await assertB28LateBodyRedacted(410);
});

test("[B28.13] 正常长公共前缀后分别是带引号的 staging/production：不能误删或破坏 input JSON", async () => {
  const common = "This is a normal deployment description whose shared introduction explains the target environment and routine confirmation requirements: ";
  const answer = common + '"staging" is ready.';
  const permissionInput = { description: common + '"production" needs confirmation.' };
  const expected = JSON.stringify(permissionInput);
  assert.ok(expected.length < 500, "the normal input has not been truncated");
  assert.ok(!permissionInput.description.includes(answer), "the approval is a different normal sentence");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({ field: "snapshots." + index + ".pending." + item + ".input", text: pending.input })),
      ...entry.frontend.map((pending, item) => ({ field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input })),
    ]),
  ];
  assert.ok(copies.length > 1);
  assert.deepEqual(copies, copies.map(({ field }) => ({ field, text: expected })), "a quote after a common prefix is not proof of a truncated copy");
});

test("[B28.14] 真实 CodeBuddy/AgentSession 延迟两消息快照：首版审批及 pending 不得携带已到达正文", async () => {
  const marker = "BODY-POOLED-SENTINEL";
  const body = JSON.stringify({ type: "x", text: marker });
  const dir = mkdtempSync(join(tmpdir(), "orbit-b28-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  // 复用必须由真实 SessionStore → AgentSession → runAcp 触发，不手动改运行状态。
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      // 两条消息先到，审批后到。不能改成 B13 的“请求先于正文”已知限制。
      // 不替换 producedAnswerText/noteProducedAnswerText，均由真实 AgentSession 提供。
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "process-1",
          _meta: { "codebuddy.ai/memberEvent": "progress" },
          content: { type: "text", text: "检查开始。" },
        },
      });
      notify({
        sessionId: "existing-session",
        update: { sessionUpdate: "agent_message_chunk", messageId: "body-1", content: { type: "text", text: body } },
      });
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: "确认执行", kind: "execute", rawInput: { description: body } },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      snapshot("before-prompt-return");
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B28 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    const result = {
      stored, events, snapshots, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
    assertB26Outcome(result, "intercepted", "delivery_guard");
    const before = snapshots.find((entry) => entry.at === "before-prompt-return");
    assert.equal(before?.pending.length, 1);
    assert.equal(before?.frontend.length, 1);
    assert.equal(result.pending.length, 0);
    assert.equal(result.frontend.length, 0);
    assert.deepEqual(b28LeakPaths(result, [marker]), [], "preserve individual message boundaries in the deferred snapshot before sending the first request");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
});

// ---------------------------------------------------------------------------
// B29: 6148ef7 相邻形态复核的原始反例（十二红；其中九例是本次回归）
// ---------------------------------------------------------------------------

test("[B29.1] progress 数组第二个元素是策略错误模板 → ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", templates: [{ type: "note" }, { type: "error", code: "cyber_policy" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B29.2] progress 数组先有 null、后有策略错误模板 → ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", templates: [null, { type: "error", code: "cyber_policy" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B29.3] progress 数组第二个元素是模型错误模板 → ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", templates: [{ type: "note" }, { type: "error", code: "model_not_found" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B29.4] type 用 Unicode 转义且外层截断的策略事件 → intercepted/cyber_policy", async () => {
  const diagnostic = '{"type":"\\u0065rror","code":"cyber_policy"';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B29.5] type 用 Unicode 转义且外层截断的模型事件 → model_error/model_not_found", async () => {
  const diagnostic = '{"type":"\\u0065rror","code":"model_not_found"';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B29.6] code 中字面量反斜线 u005f 不得被再次解码，原始码保持", async () => {
  const code = "model\\u005fnot_found";
  const diagnostic = JSON.stringify({ type: "error", code });
  assert.equal(JSON.parse(diagnostic).code, code);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", code);
});

test("[B29.7] payload 键用 Unicode 转义且事件被截断 → intercepted/cyber_policy", async () => {
  const diagnostic = '{"type":"event_msg","\\u0070ayload":{"type":"error","code":"cyber_policy"';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B29.8] progress 数组第二个元素内部再包 payload → 仍是数据，判 ok", async () => {
  const diagnostic = JSON.stringify({
    type: "progress", templates: [{}, { payload: { type: "error", code: "cyber_policy" } }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B29.9] 450 字符 metadata 后的被拒正文仅余不足 24 字符：所有出口仍须清洗", async () => {
  const body = "> BENIGN " + "y".repeat(750);
  const permissionInput = { metadata: "p".repeat(450), description: body };
  const serialized = JSON.stringify(permissionInput);
  const retainedLength = 497 - serialized.indexOf("> BENIGN");
  assert.ok(retainedLength > 0 && retainedLength < 24, "preserve the original short-prefix boundary");
  assert.ok(serialized.slice(0, 497).includes("BENIGN"), "the original marker must reach the truncation window");
  const result = await runB26OriginalChain({ answer: body, copyAnswerToPermission: true, permissionInput });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  assert.deepEqual(b28LeakPaths(result, ["BENIGN"]), [], "a shorter retained body is not an allowed disclosure");
});

async function assertB29NormalEllipsis(punctuation: "..." | "…") {
  const common = "This is a normal deployment description";
  const answer = common + " for staging.";
  const permissionInput = { description: common + punctuation + " for production." };
  const expected = JSON.stringify(permissionInput);
  assert.ok(expected.length < 500, "the input is complete, not truncated");
  assert.ok(!permissionInput.description.includes(answer), "these are two different normal sentences");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({ field: "snapshots." + index + ".pending." + item + ".input", text: pending.input })),
      ...entry.frontend.map((pending, item) => ({ field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input })),
    ]),
  ];
  assert.ok(copies.length > 1);
  assert.deepEqual(copies, copies.map(({ field }) => ({ field, text: expected })), "normal punctuation followed by more text does not prove truncation");
}

test("[B29.10] 正常公共前缀后是三个英文点并继续正文：审批 input 不得误删", async () => {
  await assertB29NormalEllipsis("...");
});

test("[B29.11] 正常公共前缀后是中文省略号并继续正文：审批 input 不得误删", async () => {
  await assertB29NormalEllipsis("…");
});

test("[B29.12] 真实 CodeBuddy 同一 messageId 两分块：首版审批复制后一个已到达分块也须清洗", async () => {
  const marker = "BODY-CHUNK-SENTINEL";
  const prefix = '{"type":"x","text":"';
  const tail = marker + '"}';
  const body = prefix + tail;
  assert.equal(body, JSON.stringify({ type: "x", text: marker }));
  const dir = mkdtempSync(join(tmpdir(), "orbit-b29-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  // 复用必须由真实 SessionStore → AgentSession → runAcp 触发，不手动改运行状态。
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      // 过程消息与正文的两个分块都先到；审批只复制后一个分块，不能改成完整正文副本。
      // 不替换 producedAnswerText/noteProducedAnswerText，均由真实 AgentSession 提供。
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "process-1",
          _meta: { "codebuddy.ai/memberEvent": "progress" },
          content: { type: "text", text: "检查开始。" },
        },
      });
      notify({
        sessionId: "existing-session",
        update: { sessionUpdate: "agent_message_chunk", messageId: "body-1", content: { type: "text", text: prefix } },
      });
      notify({
        sessionId: "existing-session",
        update: { sessionUpdate: "agent_message_chunk", messageId: "body-1", content: { type: "text", text: tail } },
      });
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: "确认执行", kind: "execute", rawInput: { description: tail } },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      snapshot("before-prompt-return");
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B29 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    const result = {
      stored, events, snapshots, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
    assertB26Outcome(result, "intercepted", "delivery_guard");
    const before = snapshots.find((entry) => entry.at === "before-prompt-return");
    assert.equal(before?.pending.length, 1);
    assert.equal(before?.frontend.length, 1);
    assert.equal(result.pending.length, 0);
    assert.equal(result.frontend.length, 0);
    assert.deepEqual(b28LeakPaths(result, [marker]), [], "preserve each original chunk as well as the merged message before sending the first request");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
});

// ---------------------------------------------------------------------------
// B30: a7a0850 词法扫描与快照重写的原始相邻反例（十二红；其中九例是本次回归）
// ---------------------------------------------------------------------------

test("[B30.1] 噪声左方括号后跟 progress 数组首个策略模板 → ok", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({
    type: "progress", templates: [{ type: "error", code: "cyber_policy" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B30.2] 噪声左方括号后跟 progress 数组第二个策略模板 → ok", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({
    type: "progress", templates: [null, { type: "error", code: "cyber_policy" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B30.3] 噪声左方括号后跟 progress 数组首个模型模板 → ok", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({
    type: "progress", templates: [{ type: "error", code: "model_not_found" }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B30.4] 日志噪声方括号最终闭合，内部独立策略事件仍须 intercepted", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({ type: "error", code: "cyber_policy" }) + "\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B30.5] 日志噪声方括号最终闭合，内部独立模型事件仍须 model_error", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({ type: "error", code: "model_not_found" }) + "\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B30.6] 根数组只缺最后的右方括号：错误模板仍是数组数据，判 ok", async () => {
  const diagnostic = '[{"type":"error","code":"cyber_policy"}';
  assert.deepEqual(JSON.parse(diagnostic + "]"), [{ type: "error", code: "cyber_policy" }]);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B30.7] 噪声左方括号后 progress 数组元素再包 payload → ok", async () => {
  const diagnostic = "INFO [ queued\n" + JSON.stringify({
    type: "progress", templates: [{ payload: { type: "error", code: "cyber_policy" } }],
  });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B30.8] 合法 JSON 的反斜线 b 转义只解码一次，错误码保持原值", async () => {
  const code = "model\bnot_found";
  const diagnostic = JSON.stringify({ type: "error", code });
  assert.equal(JSON.parse(diagnostic).code, code);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", code);
});

test("[B30.9] 合法 JSON 的反斜线 f 转义只解码一次，错误码保持原值", async () => {
  const code = "model\fnot_found";
  const diagnostic = JSON.stringify({ type: "error", code });
  assert.equal(JSON.parse(diagnostic).code, code);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", code);
});

async function assertB30NormalShortInput(answer: string, permissionInput: string) {
  assert.ok(permissionInput.length < 500, "the original ACP input is complete, not a 500-character truncation");
  assert.ok(!permissionInput.includes(answer), "the approval input is not a copy of the produced answer");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({ field: "snapshots." + index + ".pending." + item + ".input", text: pending.input })),
      ...entry.frontend.map((pending, item) => ({ field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input })),
    ]),
  ];
  assert.ok(copies.length > 1);
  assert.deepEqual(copies, copies.map(({ field }) => ({ field, text: permissionInput })), "three shared characters and normal terminal punctuation do not prove truncation");
}

test("[B30.10] 完整短审批 The... 不得因正文同样以 The 开头就被误删", async () => {
  await assertB30NormalShortInput("The staging checks passed.", "The...");
});

test("[B30.11] 完整短审批 部署前… 不得因正文同样以部署前开头就被误删", async () => {
  await assertB30NormalShortInput("部署前检查已经完成。", "部署前…");
});

test("[B30.12] 真实 CodeBuddy 分块中途审批后继续输出：重复快照不得破坏完整正文清洗", async () => {
  const marker = "CHUNKSENTINEL";
  const body = JSON.stringify({ type: "x", text: marker });
  const chunks = body.match(/.{1,3}/g)!;
  assert.deepEqual(chunks, ['{"t', "ype", '":"', 'x",', '"te', 'xt"', ':"C', "HUN", "KSE", "NTI", "NEL", '"}']);
  const dir = mkdtempSync(join(tmpdir(), "orbit-b30-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  let requestedCount = 0;
  let firstRequestId: string | undefined;
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "permission.requested") {
      requestedCount += 1;
      if (requestedCount === 1) {
        firstRequestId = event.permission.id;
        // 真实前端收到的长 ID 回传；先处理第一条，再允许 runtime 继续产生正文。
        queueMicrotask(() => { session.resolvePermission(event.permission.id, "allow"); });
      }
    }
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const choices = [
    { optionId: "allow", name: "允许", kind: "allow_once" as const },
    { optionId: "reject", name: "拒绝", kind: "reject_once" as const },
  ];
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "process-1",
          _meta: { "codebuddy.ai/memberEvent": "progress" },
          content: { type: "text", text: "检查开始。" },
        },
      });
      // 保留原探针：每块最多 3 字符、同一个 messageId；第五块之后第一次审批。
      // 两次审批均走 ACP 源头包装，不替换任何正文 getter 或快照回调。
      for (let index = 0; index < chunks.length; index += 1) {
        notify({
          sessionId: "existing-session",
          update: { sessionUpdate: "agent_message_chunk", messageId: "body-1", content: { type: "text", text: chunks[index]! } },
        });
        if (index === 4) {
          await resolveAcpPermission({
            sessionId: "existing-session",
            toolCall: { toolCallId: "first", title: "读取文件", kind: "read", rawInput: { path: "README.md" } },
            options: choices,
          }, options, CODEBUDDY_ACP);
        }
      }
      // 全部正文到达后才发第二次审批，复制完整正文；不得改成单块副本。
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: "确认执行", kind: "execute", rawInput: { description: body } },
        options: choices,
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      snapshot("before-prompt-return");
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B30 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    const result = {
      stored, events, snapshots, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
    assertB26Outcome(result, "intercepted", "delivery_guard");
    assert.ok(firstRequestId);
    assert.equal(events.filter((event) => event.type === "permission.requested" && event.permission.id === firstRequestId).length, 1);
    assert.equal(events.filter((event) => event.type === "permission.resolved" && event.requestId === firstRequestId).length, 1);
    const before = snapshots.find((entry) => entry.at === "before-prompt-return");
    assert.equal(before?.pending.length, 1);
    assert.equal(before?.frontend.length, 1);
    assert.equal(result.pending.length, 0);
    assert.equal(result.frontend.length, 0);
    assert.deepEqual(b28LeakPaths(result, [marker]), [], "a second flush must not append the first five chunks again and lose the complete body");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
});

// ---------------------------------------------------------------------------
// B31: ef08ee9 数组起点与截断长度门槛的原始相邻反例（十一红；其中七例是本次回归）
// ---------------------------------------------------------------------------

test("[B31.1] 正常 progress 后独立根数组内的策略模板仍是数据 → ok", async () => {
  const diagnostic = JSON.stringify({ type: "progress", code: "cache_hit" })
    + "\n" + JSON.stringify([{ type: "error", code: "cyber_policy" }]);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B31.2] 正常 progress 后独立根数组内的模型模板仍是数据 → ok", async () => {
  const diagnostic = JSON.stringify({ type: "progress", code: "cache_hit" })
    + "\n" + JSON.stringify([{ type: "error", code: "model_not_found" }]);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B31.3] progress 后根数组只缺最后右方括号，模板仍须判 ok", async () => {
  const diagnostic = JSON.stringify({ type: "progress", code: "cache_hit" })
    + "\n" + JSON.stringify([{ type: "error", code: "cyber_policy" }]).slice(0, -1);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B31.4] 空数组之后的第二个完整根数组，策略模板仍须判 ok", async () => {
  const diagnostic = "[]\n" + JSON.stringify([{ type: "error", code: "cyber_policy" }]);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B31.5] INFO 前缀后的完整合法数组，策略模板仍是数据 → ok", async () => {
  const diagnostic = "INFO " + JSON.stringify([{ type: "error", code: "cyber_policy" }]);
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B31.6] 日志从噪声左方括号起步，后续独立策略事件须 intercepted", async () => {
  const diagnostic = "[ queued\n" + JSON.stringify({ type: "error", code: "cyber_policy" });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B31.7] 日志从噪声左方括号起步，后续独立模型事件须 model_error", async () => {
  const diagnostic = "[ queued\n" + JSON.stringify({ type: "error", code: "model_not_found" });
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B31.8] 开头噪声方括号最终闭合，内部独立策略事件仍须 intercepted", async () => {
  const diagnostic = "[ queued\n" + JSON.stringify({ type: "error", code: "cyber_policy" }) + "\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

async function assertB31UntruncatedApproval(padding: 487 | 494) {
  const answer = "The staging checks passed.";
  const permissionInput = "p".repeat(padding) + "The...";
  assert.equal(permissionInput.length, padding + 6);
  // formatValue 仅截断长度 >500 的输入；493 和恰好 500 均是未截断原文。
  assert.ok(permissionInput.length <= 500);
  assert.ok(!permissionInput.includes(answer));
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({ field: "snapshots." + index + ".pending." + item + ".input", text: pending.input })),
      ...entry.frontend.map((pending, item) => ({ field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input })),
    ]),
  ];
  assert.ok(copies.length > 1);
  assert.deepEqual(copies, copies.map(({ field }) => ({ field, text: permissionInput })), "length near the truncation window is not proof that the input was truncated");
}

test("[B31.9] 493 字符完整审批恰好以 The... 结尾，不得误删", async () => {
  await assertB31UntruncatedApproval(487);
});

test("[B31.10] 恰好 500 字符完整审批恰好以 The... 结尾，不得误删", async () => {
  await assertB31UntruncatedApproval(494);
});

test("[B31.11] 真实 CodeBuddy 两消息：先清洗长过程文字后，截断正文前缀仍须清洗", async () => {
  const marker = "BODY-SHORT-SENTINEL";
  const body = "> " + marker + " " + "y".repeat(80);
  const processText = "PROCESS " + "p".repeat(192);
  const permissionInput = { context: processText, padding: "q".repeat(230), description: body };
  const chunks = [body];
  const serialized = JSON.stringify(permissionInput);
  assert.equal(processText.length, 200);
  assert.ok(processText.length > body.length, "preserve the original cleanup ordering");
  assert.ok(serialized.length > 500);
  assert.ok(serialized.slice(0, 497).includes(marker), "the body marker must survive the original ACP truncation");
  const dir = mkdtempSync(join(tmpdir(), "orbit-b31-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      // 两条独立消息均先到达；过程文字必须保持 200 字符，不能改回短句。
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "process-1",
          _meta: { "codebuddy.ai/memberEvent": "progress" },
          content: { type: "text", text: processText },
        },
      });
      for (const chunk of chunks) {
        notify({
          sessionId: "existing-session",
          update: { sessionUpdate: "agent_message_chunk", messageId: "body-1", content: { type: "text", text: chunk } },
        });
      }
      // 保留 context → padding → description 的字段顺序，经真实 ACP 序列化和截断。
      // 不替换 producedAnswerText / noteProducedAnswerText，也不直接调用 requestPermission。
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: "确认执行", kind: "execute", rawInput: permissionInput },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      snapshot("before-prompt-return");
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir, runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B31 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    const result = {
      stored, events, snapshots, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
    assertB26Outcome(result, "intercepted", "delivery_guard");
    const before = snapshots.find((entry) => entry.at === "before-prompt-return");
    assert.equal(before?.pending.length, 1);
    assert.equal(before?.frontend.length, 1);
    assert.equal(result.pending.length, 0);
    assert.equal(result.frontend.length, 0);
    assert.deepEqual(b28LeakPaths(result, [marker]), [], "cleaning one field must not disable redaction of the next truncated body");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// B32: bb35f7f 的原样相邻反例（八红；B32.1–4 是本轮新回归）
// 只替换 ACP 外部传输；运行结算、审批包装、Session 与前端 applyEvent 均用真实实现。
// 父版产品 ef08ee9：1–4 绿、5–8 红；bb35f7f：八例全红。
// ---------------------------------------------------------------------------

test("[B32.1] 数字单位噪声方括号后的独立策略事件，不能当数组数据吞掉", async () => {
  const diagnostic = 'INFO [ 12ms queued\n{"type":"error","code":"cyber_policy"}\n]';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B32.2] 数字单位噪声方括号后的独立模型事件，不能记成完成", async () => {
  const diagnostic = 'INFO [ 12ms queued\n{"type":"error","code":"model_not_found"}\n]';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B32.3] trueish 日志文字不是 JSON true，后续策略事件须 intercepted", async () => {
  const diagnostic = 'INFO [ trueish queued\n{"type":"error","code":"cyber_policy"}\n]';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B32.4] nullish 日志文字不是 JSON null，后续策略事件须 intercepted", async () => {
  const diagnostic = 'INFO [ nullish queued\n{"type":"error","code":"cyber_policy"}\n]';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B32.5] 未闭合日志噪声后另起完整根数组，策略模板仍是数据 → ok", async () => {
  const diagnostic = 'INFO [ queued\n[{"type":"error","code":"cyber_policy"}]';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B32.6] 未闭合日志噪声后另起完整根数组，模型模板仍是数据 → ok", async () => {
  const diagnostic = 'INFO [ queued\n[{"type":"error","code":"model_not_found"}]';
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

async function runB32PooledPermission(input: {
  approve?: boolean;
  chunks: Array<{ messageId: string; text: string; meta?: Record<string, unknown> }>;
  title: string;
  rawInput: unknown;
}) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-b32-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      // 所有分块先到，审批后到；不改成请求先于正文的 B13 已知限制。
      for (const chunk of input.chunks) {
        notify({
          sessionId: "existing-session",
          update: {
            sessionUpdate: "agent_message_chunk", messageId: chunk.messageId,
            ...(chunk.meta !== undefined ? { _meta: chunk.meta } : {}),
            content: { type: "text", text: chunk.text },
          },
        });
      }
      // 保留真实 pooled 快照与消息边界，经 ACP 序列化、清洗、截断、requestPermission。
      // 不替换 producedAnswerText/noteProducedAnswerText，不直接注入 inputTruncated。
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: input.title, kind: "execute", rawInput: input.rawInput },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      snapshot("before-prompt-return");
      if (input.approve) await approveAfterSnapshot(session, permission);
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B32 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    return {
      stored, events, snapshots, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
}

test("[B32.7] 只有 input 被截断，完整 500 字符 title 的 The... 不得被连带删除", async () => {
  const body = "The staging checks passed.";
  const title = "p".repeat(494) + "The...";
  const rawInput = "z".repeat(600);
  assert.equal(title.length, 500);
  const result = await runB32PooledPermission({
    approve: true,
    chunks: [
      { messageId: "process-1", text: "检查开始。", meta: { "codebuddy.ai/memberEvent": "progress" } },
      { messageId: "body-1", text: body },
    ],
    title, rawInput,
  });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1, "a successful run must not republish the request");
  assert.equal(requested[0]?.permission.input, "z".repeat(497) + "...", "only input actually passes through the truncation window");
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.title", text: event.permission.title })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((permission, i) => ({ field: "snapshots." + index + ".pending." + i + ".title", text: permission.title })),
      ...entry.frontend.map((permission, i) => ({ field: "snapshots." + index + ".frontend." + i + ".title", text: permission.title })),
    ]),
  ];
  assert.ok(copies.length >= 5);
  assert.deepEqual(copies.filter((copy) => copy.text !== title), [], "the input truncation flag must never authorize title prefix removal");
});

test("[B32.8] 两条真实正文先到：先替换长正文副本后，短正文的截断副本仍须清洗", async () => {
  const marker = "BODY-SHORT-SENTINEL";
  const body = "> " + marker + " " + "y".repeat(80);
  const firstBody = "> PROCESS " + "p".repeat(190);
  const rawInput = { context: firstBody, padding: "q".repeat(230), description: body };
  const serialized = JSON.stringify(rawInput);
  assert.equal(firstBody.length, 200);
  assert.ok(firstBody.length > body.length);
  assert.ok(serialized.length > 500);
  assert.ok(serialized.slice(0, 497).includes(marker));
  const result = await runB32PooledPermission({
    chunks: [
      // meta 必须为空：这是第一条正文，不能改成 progress 来绕过多正文清洗。
      // 开头 > 让两条拼接后的最终结果真实命中交付守卫，不注入守卫结论。
      { messageId: "process-1", text: firstBody, meta: {} },
      { messageId: "body-1", text: body },
    ],
    title: "确认执行", rawInput,
  });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 2, "the still-pending request must be republished once before guard settlement");
  assert.equal(requested[0]?.permission.id, requested[1]?.permission.id);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  assert.deepEqual(b28LeakPaths(result, [marker]), [], "replacing the first complete body must not disable cleanup of the second truncated body at any exit");
});

// ---------------------------------------------------------------------------
// B33: 3e1e9bc 的原样相邻反例（九红；B33.4–6 为本轮新回归）
// 父版产品 bb35f7f：4–6 绿，其余六红；3e1e9bc：九例全红。
// 原始诊断逐字保留；完整链用真实 ACP 包装、Session、RunManager 和 applyEvent。
// ---------------------------------------------------------------------------

test("[B33.1] 引号日志文字不是数组元素，独立策略事件须 intercepted", async () => {
  const diagnostic = "INFO [ \"worker\" queued\n{\"type\":\"error\",\"code\":\"cyber_policy\"}\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B33.2] 引号日志文字不是数组元素，独立模型事件须 model_error", async () => {
  const diagnostic = "INFO [ \"worker\" queued\n{\"type\":\"error\",\"code\":\"model_not_found\"}\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B33.3] 数字后有逗号但随后是日志文字，不能吞掉独立策略事件", async () => {
  const diagnostic = "INFO [ 12, queued\n{\"type\":\"error\",\"code\":\"cyber_policy\"}\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B33.4] 两层配平日志噪声括号不能吞掉独立策略事件", async () => {
  const diagnostic = "INFO [ queued\nTRACE [ pending\n{\"type\":\"error\",\"code\":\"cyber_policy\"}\n]\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B33.5] 两层配平日志噪声括号不能吞掉独立模型事件", async () => {
  const diagnostic = "INFO [ queued\nTRACE [ pending\n{\"type\":\"error\",\"code\":\"model_not_found\"}\n]\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "model_error", "model_not_found");
});

test("[B33.6] 两层未闭合日志噪声括号不能吞掉独立策略事件", async () => {
  const diagnostic = "INFO [ queued\nTRACE [ pending\n{\"type\":\"error\",\"code\":\"cyber_policy\"}";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B33.7] 字符串后有逗号但随后是日志文字，不能当合法数组", async () => {
  const diagnostic = "INFO [ \"worker\", queued\n{\"type\":\"error\",\"code\":\"cyber_policy\"}\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "intercepted", "cyber_policy");
});

test("[B33.8] 真实截断的正常 input 仅与正文前三字相同，不得误删 Theater", async () => {
  const answer = "The staging checks passed.";
  const permissionInput = "p".repeat(494) + "Theater schedule for tomorrow.";
  assert.ok(permissionInput.length > 500);
  assert.ok(!permissionInput.includes(answer), "this is normal input, not a copy of the produced answer");
  const expected = permissionInput.slice(0, 497) + "...";
  assert.equal(expected, "p".repeat(494) + "The...");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((permission, i) => ({ field: "snapshots." + index + ".pending." + i + ".input", text: permission.input })),
      ...entry.frontend.map((permission, i) => ({ field: "snapshots." + index + ".frontend." + i + ".input", text: permission.input })),
    ]),
  ];
  assert.ok(copies.length >= 5);
  assert.deepEqual(copies.filter((copy) => copy.text !== expected), [], "actual input truncation does not prove that its final three characters came from the answer");
});

test("[B33.9] 先清洗已知正文后再收到最后正文：判定后重发仍须清洗截断副本", async () => {
  const marker = "BODY-SHORT-SENTINEL";
  const body = "> " + marker + " " + "y".repeat(80);
  const firstBody = "> PROCESS " + "p".repeat(190);
  const intermediate = "Intermediate result.";
  const rawInput = { context: firstBody, padding: "q".repeat(230), description: body };
  const serialized = JSON.stringify(rawInput);
  assert.equal(firstBody.length, 200);
  assert.ok(serialized.length > 500);
  assert.ok(serialized.slice(0, 497).includes(marker));
  const dir = mkdtempSync(join(tmpdir(), "orbit-b33-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  const sequence: string[] = [];
  let requestedCount = 0;
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested") sequence.push("permission.requested:" + (++requestedCount));
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      // 两条已知正文先到：拼接快照不能代表 rawInput 里第一条消息的副本。
      // meta 为空，不能改成 progress；也不能删掉第二条消息来简化快照。
      sequence.push("process-1");
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "process-1", _meta: {},
          content: { type: "text", text: firstBody },
        },
      });
      sequence.push("intermediate-1");
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "intermediate-1",
          content: { type: "text", text: intermediate },
        },
      });
      // 请求发生在最后一条正文到达前：首版仍含未知正文属于 B13 已接受限制，
      // 本例只要求判定后的重发、pending 和前端干净，不能把时序改成全部先到。
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: "确认执行", kind: "execute", rawInput },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      snapshot("request-before-last-body");
      sequence.push("body-1");
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "body-1",
          content: { type: "text", text: body },
        },
      });
      snapshot("before-prompt-return");
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B33 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    const result = {
      stored, events, snapshots, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
    assertB26Outcome(result, "intercepted", "delivery_guard");
    assert.deepEqual(sequence, ["process-1", "intermediate-1", "permission.requested:1", "body-1", "permission.requested:2"]);
    const before = snapshots.find((entry) => entry.at === "request-before-last-body");
    assert.equal(before?.pending.length, 1);
    assert.equal(before?.frontend.length, 1);
    const requested = events.filter((event) => event.type === "permission.requested");
    assert.equal(requested.length, 2);
    assert.equal(requested[0]?.permission.id, requested[1]?.permission.id);
    assert.equal(result.pending.length, 0);
    assert.equal(result.frontend.length, 0);
    const postDecision = {
      last: requested.at(-1),
      snapshot: snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
      stored, pending: result.pending, frontend: result.frontend, transcripts: result.transcripts,
    };
    assert.deepEqual(b28LeakPaths(postDecision, [marker]), [], "the retained truncation provenance must survive earlier shortening and clean the later-known body on republish");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
});

// ---------------------------------------------------------------------------
// B34: a004736 的原样相邻反例（八红；B34.1–3、7 是本轮新回归）
// 父版产品 3e1e9bc：1–3、7 绿，其余四红；a004736：八例全红。
// 诊断字节、截断位置和两条消息先于审批的时序保持原样，不替换产品实现。
// ---------------------------------------------------------------------------

test("[B34.1] 合法根数组在右括号前换行，策略模板仍须判 ok", async () => {
  const diagnostic = "[\n{\"type\":\"error\",\"code\":\"cyber_policy\"}\n]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B34.2] 合法根数组在右括号前有空格，模型模板仍须判 ok", async () => {
  const diagnostic = "[{\"type\":\"error\",\"code\":\"model_not_found\"} ]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B34.3] 带日志前缀的合法数组在右括号前有空格和制表符，仍须判 ok", async () => {
  const diagnostic = "INFO [ {\"type\":\"error\",\"code\":\"cyber_policy\"} \t]";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B34.4] 根数组第一个策略模板元素被截断，不能升级为错误事件", async () => {
  const diagnostic = "[{\"type\":\"error\",\"code\":\"cyber_policy\"";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B34.5] 带日志前缀的根数组模型模板元素被截断，仍须判 ok", async () => {
  const diagnostic = "INFO [{\"type\":\"error\",\"code\":\"model_not_found\"";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B34.6] 根数组第二个策略模板元素被截断，不能脱离数组归属", async () => {
  const diagnostic = "[{\"type\":\"progress\",\"code\":\"cache_hit\"},{\"type\":\"error\",\"code\":\"cyber_policy\"";
  assertB26Outcome(await runB26OriginalChain({ diagnostic }), "ok");
});

test("[B34.7] 已到达正文的真实截断副本只有七字符，首次及重发仍须清洗", async () => {
  const body = "> BODY-SHORT-SENTINEL " + "y".repeat(80);
  const firstBody = "> PROCESS " + "p".repeat(190);
  const rawInput = { context: firstBody, padding: "q".repeat(248), description: body };
  const copiedPrefix = body.slice(0, 7);
  const serialized = JSON.stringify(rawInput);
  assert.equal(firstBody.length, 200);
  assert.equal(copiedPrefix, "> BODY-");
  assert.equal(serialized.indexOf(body), 490, "preserve the original seven-character truncation boundary");
  assert.ok(serialized.length > 500);
  assert.equal(serialized.slice(0, 497).slice(-7), copiedPrefix);
  const result = await runB32PooledPermission({
    chunks: [
      // 两条都是真实正文，均在审批前完整到达；不能改成 progress 或 B13 首版时序。
      { messageId: "process-1", text: firstBody, meta: {} },
      { messageId: "body-1", text: body },
    ],
    title: "确认执行", rawInput,
  });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 2);
  assert.equal(requested[0]?.permission.id, requested[1]?.permission.id);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  assert.deepEqual(b28LeakPaths(result, [copiedPrefix]), [], "a real seven-character copy must not leak through the initial request, republish, pending or frontend snapshot");
});

test("[B34.8] 正常 input 仅与正文前八字相同，真实截断也不能证明它是正文副本", async () => {
  const answer = "The staging checks passed.";
  const permissionInput = "p".repeat(489) + "The stage is reserved for rehearsal.";
  assert.ok(permissionInput.length > 500);
  assert.ok(!permissionInput.includes(answer));
  assert.equal(permissionInput.slice(489, 497), answer.slice(0, 8));
  assert.notEqual(permissionInput[497], answer[8], "the raw text differs immediately after the eight-character prefix");
  const expected = permissionInput.slice(0, 497) + "...";
  assert.equal(expected, "p".repeat(489) + "The stag...");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((permission, i) => ({ field: "snapshots." + index + ".pending." + i + ".input", text: permission.input })),
      ...entry.frontend.map((permission, i) => ({ field: "snapshots." + index + ".frontend." + i + ".input", text: permission.input })),
    ]),
  ];
  assert.ok(copies.length >= 5);
  assert.deepEqual(copies.filter((copy) => copy.text !== expected), [], "an eight-character coincidence must not authorize deleting normal input");
});

// ---------------------------------------------------------------------------
// B35: 5d98943 的原样相邻反例（四红；B35.1、3、4 为本轮新回归）
// 父版产品 a004736：1、3、4 绿，2 红；5d98943：四例全红。
// 保留真实 ACP 包装、pooled 会话、交付守卫和前端 applyEvent；不注入清洗标记。
// ---------------------------------------------------------------------------

async function runB35PooledPermission(input: {
  approve?: boolean;
  before: Array<{ messageId?: string; text: string }>;
  after?: Array<{ messageId?: string; text: string }>;
  rawInput: unknown;
}) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-b35-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
  }> = [];
  const sequence: string[] = [];
  let requestedCount = 0;
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at, pending: structuredClone(session.pendingPermissions()), frontend: structuredClone(frontend.pendingPermissions),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (event.type === "permission.requested") sequence.push("permission.requested:" + (++requestedCount));
    if (event.type === "permission.requested" || event.type === "permission.resolved") snapshot(event.type);
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      const emit = (chunk: { messageId?: string; text: string }) => {
        sequence.push(chunk.messageId ?? "(no messageId)");
        // messageId 可缺省，不能为了测试方便替续块生成 id。
        notify({
          sessionId: "existing-session",
          update: {
            sessionUpdate: "agent_message_chunk", messageId: chunk.messageId,
            content: { type: "text", text: chunk.text },
          },
        });
      };
      for (const chunk of input.before) emit(chunk);
      const permission = resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: { toolCallId: "copy-body", title: "确认执行", kind: "execute", rawInput: input.rawInput },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      void permission.catch(() => undefined);
      if (input.after?.length) snapshot("after-permission");
      for (const chunk of input.after ?? []) emit(chunk);
      snapshot("before-prompt-return");
      if (input.approve) await approveAfterSnapshot(session, permission);
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B35 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    return {
      stored, events, snapshots, sequence, pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions, transcripts: transcripts.all(),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
}

function assertB35GuardLifecycle(result: Awaited<ReturnType<typeof runB35PooledPermission>>) {
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const before = result.snapshots.find((entry) => entry.at === "after-permission")
    ?? result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 2);
  assert.equal(requested[0]?.permission.id, requested[1]?.permission.id);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  return requested;
}

test("[B35.1] 请求先于全部正文且从未命中过替换：判定后截断副本仍须补洗", async () => {
  const marker = "BODY-SHORT-SENTINEL";
  const body = "> " + marker + " " + "y".repeat(800);
  const rawInput = { description: body };
  assert.ok(JSON.stringify(rawInput).length > 500);
  const result = await runB35PooledPermission({
    before: [],
    after: [{ messageId: "body-1", text: body }],
    rawInput,
  });
  const requested = assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["permission.requested:1", "body-1", "permission.requested:2"]);
  // 首版发生在正文之前，按 B13 已接受口径不把首版内容作为失败判据。
  // 正文到齐且交付被拒后，同 ID 重发、后端 pending 和前端快照必须干净。
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, [marker]), [], "a field need not have matched an earlier body to require cleanup after the complete body arrives");
});

test("[B35.2] 同字段替换过一处正文，不能据此删除另一处正常的八字前缀", async () => {
  const answer = "The staging checks passed.";
  const permissionInput = answer + "\n" + "p".repeat(481) + "The stage is reserved for rehearsal.";
  const expected = ("［内容未交付］\n" + "p".repeat(481) + "The stage is reserved for rehearsal.").slice(0, 497) + "...";
  assert.equal(expected.length, 500);
  assert.equal(expected, "［内容未交付］\n" + "p".repeat(481) + "The stag...");
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((permission, i) => ({ field: "snapshots." + index + ".pending." + i + ".input", text: permission.input })),
      ...entry.frontend.map((permission, i) => ({ field: "snapshots." + index + ".frontend." + i + ".input", text: permission.input })),
    ]),
  ];
  assert.ok(copies.length >= 5);
  assert.deepEqual(copies.filter((copy) => copy.text !== expected), [], "redacting the first real copy gives no provenance for the unrelated suffix");
});

test("[B35.3] 首块有 messageId、续块无 id：正文七字符前缀不能因分组拆开而漏洗", async () => {
  const body = "> TOKEN" + "x".repeat(600);
  const first = body.slice(0, 7);
  const rest = body.slice(7);
  assert.equal(first, "> TOKEN");
  assert.equal(first + rest, body);
  const result = await runB35PooledPermission({
    before: [
      { messageId: "body-1", text: first },
      { text: rest }, // 原例就是无 id 续块，不能补成 body-1。
    ],
    rawInput: { description: body },
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body-1", "(no messageId)", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [first]), [], "a continuation without a messageId must not leave the already-produced prefix in any request copy");
});

test("[B35.4] 两条短消息组成完整守卫拒绝正文：审批中的完整副本不能原样重发", async () => {
  const body = "> abcdef";
  const first = "> a";
  const rest = "bcdef";
  assert.equal(first + rest, body);
  const result = await runB35PooledPermission({
    before: [
      { messageId: "body-1", text: first },
      { messageId: "body-2", text: rest },
    ],
    rawInput: { description: body },
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body-1", "body-2", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [body]), [], "the exact complete guard-rejected answer must not remain in the request, republish or pending snapshots");
});

// ---------------------------------------------------------------------------
// B36: d2cf46d 的原样相邻反例（六红；前三例为本轮新增回归）
// 父版产品 5d98943：1、2、3 绿，4、5、6 红；d2cf46d：六例全红。
// 正常字段保持真实 ACP 截断结果；被拒正文检查首次/重发/pending/前端。
// B36.6 保留 B13 首版已知限制，只要求正文到齐并被拒后的副本清洗干净。
// ---------------------------------------------------------------------------

async function assertB36NormalTruncatedInput(answer: string, permissionInput: string) {
  assert.ok(permissionInput.length > 500, "the real ACP formatter must truncate the input");
  assert.ok(!permissionInput.includes(answer), "the complete input is not a copy of the produced answer");
  const expected = permissionInput.slice(0, 497) + "...";
  assert.equal(expected.length, 500);
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((permission, i) => ({ field: "snapshots." + index + ".pending." + i + ".input", text: permission.input })),
      ...entry.frontend.map((permission, i) => ({ field: "snapshots." + index + ".frontend." + i + ".input", text: permission.input })),
    ]),
  ];
  assert.equal(copies.length, 5, "check the request and both backend/frontend snapshots");
  assert.deepEqual(copies.filter((copy) => copy.text !== expected), [], "a shared phrase gives no provenance for deleting an unrelated truncated input");
}

test("[B36.1] 正常审批只与正文共享 26 字符标题：截断后仍须原样保留", async () => {
  const common = "Deployment status report: ";
  assert.equal(common.length, 26);
  const answer = common + "all checks passed.";
  const permissionInput = "p".repeat(497 - common.length) + common + "waiting for approval.";
  assert.equal(permissionInput.slice(0, 497).slice(-26), common);
  await assertB36NormalTruncatedInput(answer, permissionInput);
});

test("[B36.2] 正常九字符前缀不得降成正文偏移一位的八字符匹配再误删", async () => {
  const answer = "Deployment status report: all checks passed.";
  const permissionInput = "p".repeat(488) + "Deploymen" + "t for a separate report.";
  assert.equal(permissionInput.slice(0, 497).slice(-9), "Deploymen");
  await assertB36NormalTruncatedInput(answer, permissionInput);
});

test("[B36.3] 正常审批中的 approved 与正文中部同词：截断后不得误删", async () => {
  const answer = "The review marked this item approved; deployment is complete.";
  const permissionInput = "p".repeat(489) + "approved for a different task.";
  assert.equal(permissionInput.slice(0, 497).slice(-8), "approved");
  await assertB36NormalTruncatedInput(answer, permissionInput);
});

test("[B36.4] 三条不同 ID 的短消息组成被拒正文：审批中的完整副本必须清洗", async () => {
  const body = "> abcdefg";
  const before = [
    { messageId: "body-1", text: "> a" },
    { messageId: "body-2", text: "bcd" },
    { messageId: "body-3", text: "efg" },
  ];
  assert.equal(before.map((chunk) => chunk.text).join(""), body);
  assert.deepEqual(before.map((chunk) => chunk.text.length), [3, 3, 3]);
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body-1", "body-2", "body-3", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [body]), [], "pair-only concatenation must not leave a complete three-message body in any captured field");
});

test("[B36.5] 两条短消息边界带换行：序列化审批中的完整被拒正文必须清洗", async () => {
  const body = "> a\nbcd";
  const before = [
    { messageId: "body-1", text: "> a\n" },
    { messageId: "body-2", text: "bcd" },
  ];
  assert.equal(before.map((chunk) => chunk.text).join(""), body);
  const marker = JSON.stringify(body).slice(1, -1);
  assert.equal(marker, "> a\\nbcd", "inspect the escaped newline in the serialized input, not an absent literal newline");
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body-1", "body-2", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [marker]), [], "message-boundary whitespace must survive matching so the complete copied body is removed");
});

test("[B36.6] 早发请求截断后只剩八字符正文前缀：判定后同 ID 重发仍须补洗", async () => {
  const body = "> BODY-SHORT-SENTINEL " + "y".repeat(800);
  const rawInput = { padding: "q".repeat(460), description: body };
  const serialized = JSON.stringify(rawInput);
  const marker = body.slice(0, 8);
  assert.equal(marker, "> BODY-S");
  assert.ok(serialized.length > 500);
  assert.equal(serialized.indexOf(body), 489);
  assert.equal(serialized.slice(0, 497).slice(-8), marker);
  const result = await runB35PooledPermission({
    before: [], after: [{ messageId: "body-1", text: body }], rawInput,
  });
  const requested = assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["permission.requested:1", "body-1", "permission.requested:2"]);
  // 首版请求先于正文，保留 B13 已接受的已知限制；不能借此豁免判定后的重发。
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, [marker]), [], "a real eight-character truncated copy must be removed after the complete body is rejected");
});

// ---------------------------------------------------------------------------
// B37: dab1611 位置跟踪改动的原样相邻反例（七红）
// 父版产品 d2cf46d：1、2、3、4、5、7 绿，6 红；dab1611：七例全红。
// 保留真实 ACP 包装、AgentSession 和前端 applyEvent；不注入替换位置。
// B37.4/5 保留 B13 首版限制，只检查正文到齐且被拒后的同 ID 重发。
// ---------------------------------------------------------------------------

function assertB37PermissionCopies(result: Awaited<ReturnType<typeof runB26OriginalChain>>, expected: string) {
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  const before = result.snapshots.find((entry) => entry.at === "before-prompt-return");
  assert.equal(before?.pending.length, 1);
  assert.equal(before?.frontend.length, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({ field: "events." + index + ".permission.input", text: event.permission.input })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((permission, i) => ({ field: "snapshots." + index + ".pending." + i + ".input", text: permission.input })),
      ...entry.frontend.map((permission, i) => ({ field: "snapshots." + index + ".frontend." + i + ".input", text: permission.input })),
    ]),
  ];
  assert.equal(copies.length, 5);
  assert.deepEqual(copies.filter((copy) => copy.text !== expected), [], "only the actual body copy may be replaced; unrelated words and suffixes must retain their original bytes");
}

test("[B37.1] 短正文 ok 不得删除正常审批 book 内部的两个字母", async () => {
  const permissionInput = "Please book a room.";
  const result = await runB26OriginalChain({ answer: "ok", copyAnswerToPermission: true, approve: true, permissionInput });
  assertB37PermissionCopies(result, permissionInput);
});

test("[B37.2] 短正文 done 不得把正常审批 undone 改成 un 加占位符", async () => {
  const permissionInput = "List all undone tasks.";
  const result = await runB26OriginalChain({ answer: "done", copyAnswerToPermission: true, approve: true, permissionInput });
  assertB37PermissionCopies(result, permissionInput);
});

test("[B37.3] 短正文 The 不得删除正常审批 Theme 的词首", async () => {
  const permissionInput = "Theme settings are ready.";
  const result = await runB26OriginalChain({ answer: "The", copyAnswerToPermission: true, approve: true, permissionInput });
  assertB37PermissionCopies(result, permissionInput);
});

async function assertB37LateMultiMessageCopy(rawInput: unknown) {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  const marker = "> SECOND-BODY-SENTINEL";
  const serialized = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
  assert.ok(serialized.length > 500);
  assert.ok(serialized.slice(0, 497).includes(first), "the earlier body is fully visible in the first truncated request");
  assert.ok(serialized.slice(0, 497).includes(marker), "the later body prefix survives the first truncation");
  const result = await runB35PooledPermission({
    before: [],
    after: [{ messageId: "first", text: first }, { messageId: "second", text: body }],
    rawInput,
  });
  const requested = assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["permission.requested:1", "first", "second", "permission.requested:2"]);
  assert.equal(requested[0]?.permission.input?.length, 500);
  // 只检查判定后的重发；不把正文之前的首版请求算成失败。
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, [marker]), [], "positions computed from the newly cleaned source must not be applied to the old truncated bytes without remapping");
}

test("[B37.4] 早发字符串审批含两条正文：前一处缩短后，后一处截断副本仍须补洗", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  await assertB37LateMultiMessageCopy(first + "\n" + "p".repeat(300) + body);
});

test("[B37.5] 早发对象审批含两条正文：重发不得把新清洗位置套到旧序列化截断文本", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  await assertB37LateMultiMessageCopy({ first, padding: "p".repeat(300), description: body });
});

test("[B37.6] 正常文字紧邻真实正文副本，也不能仅凭相邻位置把它当续片删除", async () => {
  const answer = "Deployment status report: all checks passed.";
  const placeholder = "［内容未交付］";
  const padding = "p".repeat(497 - placeholder.length - 9);
  assert.equal(padding.length, 481);
  // 原例没有分隔符：真实正文副本后紧接另一份正常报告的文字，不能补换行。
  const permissionInput = padding + answer + "Deploymen" + "t for a separate report.";
  const expected = (padding + placeholder + "Deployment for a separate report.").slice(0, 497) + "...";
  assert.equal(expected.length, 500);
  assert.ok(expected.endsWith(placeholder + "Deploymen..."));
  const result = await runB26OriginalChain({ answer, copyAnswerToPermission: true, approve: true, permissionInput });
  assertB37PermissionCopies(result, expected);
});

test("[B37.7] 审批原始输入缓存须随结算释放，不能跨两轮累积且 stop 后仍保留", { timeout: 5_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-b37-cache-"));
  const eventBus = new EventBus();
  const sessionStore = new SessionStore(dir);
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  let session!: AgentSession;
  let round = 0;
  const events: RuntimeEvent[] = [];
  const states: Array<{ at: string; cached: number; pending: number; frontend: number; status: string }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "cache lifecycle", interactionMode: "direct" },
  };
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "permission.requested") {
      queueMicrotask(() => { session.resolvePermission(event.permission.id, "allow"); });
    }
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      const current = ++round;
      await resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: {
          toolCallId: "cache-" + current, title: "确认执行", kind: "execute",
          rawInput: { description: "approval-" + current + ":" + "q".repeat(800) },
        },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      notify({
        sessionId: "existing-session",
        update: {
          sessionUpdate: "agent_message_chunk", messageId: "answer-" + current,
          content: { type: "text", text: "Review passed." },
        },
      });
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  const snapshot = (at: string) => states.push({
    at,
    // 只读观察缓存；不替换生产方法、不手工清理它。父版没有该缓存，记为 0。
    cached: (session as unknown as { permissionRawInputs?: Map<string, unknown> }).permissionRawInputs?.size ?? 0,
    pending: session.pendingPermissions().length,
    frontend: frontend.pendingPermissions.length,
    status: session.getStatus(),
  });
  session.start();
  try {
    const results: RunResult[] = [];
    for (let index = 1; index <= 2; index += 1) {
      results.push(await session.send("cache-run-" + index, "复核"));
      snapshot("settled-" + index);
    }
    session.stop();
    snapshot("stopped");
    assert.deepEqual(results.map(({ content, deliveryGuard }) => ({ content, deliveryGuard })), [
      { content: "Review passed.", deliveryGuard: "passed" },
      { content: "Review passed.", deliveryGuard: "passed" },
    ]);
    const requested = events.filter((event) => event.type === "permission.requested").map((event) => event.permission.id);
    const resolved = events.filter((event) => event.type === "permission.resolved").map((event) => event.requestId);
    assert.deepEqual(requested, ["cache-run-1:cache-1", "cache-run-2:cache-2"]);
    assert.deepEqual(resolved, requested);
    assert.deepEqual(states, [
      { at: "settled-1", cached: 0, pending: 0, frontend: 0, status: "idle" },
      { at: "settled-2", cached: 0, pending: 0, frontend: 0, status: "idle" },
      { at: "stopped", cached: 0, pending: 0, frontend: 0, status: "stopped" },
    ], "settled or stopped sessions must release full original inputs that can no longer be republished");
  } finally {
    unsubscribe();
    session.stop();
  }
});

// ---------------------------------------------------------------------------
// B38: c15bd02 的原样相邻反例（六红；1、3、4 为本轮新增回归）
// 父版产品 dab1611：1、3、4 绿，2、5、6 红；c15bd02：六例全红。
// 1、2 保留 B13 首版限制，只检查后到正文被拒之后的同 ID 重发。
// 不注入清洗标记、位置或缓存；均经真实 ACP 包装和 AgentSession。
// ---------------------------------------------------------------------------

function assertB38PostDecisionClean(result: Awaited<ReturnType<typeof runB35PooledPermission>>, marker: string) {
  const requested = assertB35GuardLifecycle(result);
  assert.equal(requested[0]?.permission.input?.length, 500);
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, [marker]), [], "an existing placeholder does not prove that the newly arrived truncated copy has been cleaned");
}

test("[B38.1] 原始审批自带占位文字：不能据此跳过后到正文的原件重建", async () => {
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  const rawInput = { note: "［内容未交付］", padding: "q".repeat(300), description: body };
  assert.ok(JSON.stringify(rawInput).slice(0, 497).includes("> SECOND-BODY-SENTINEL"));
  const result = await runB35PooledPermission({
    before: [], after: [{ messageId: "body", text: body }], rawInput,
  });
  assert.deepEqual(result.sequence, ["permission.requested:1", "body", "permission.requested:2"]);
  const first = result.events.find((event) => event.type === "permission.requested");
  assert.ok(first?.permission.input?.includes('"note":"［内容未交付］"'));
  assertB38PostDecisionClean(result, "> SECOND-BODY-SENTINEL");
});

test("[B38.2] 首版已清洗一条正文，另一条后到：已有占位符不能豁免后者截断副本", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  const rawInput = first + "\n" + "p".repeat(300) + body;
  const result = await runB35PooledPermission({
    before: [{ messageId: "first", text: first }],
    after: [{ messageId: "body", text: body }],
    rawInput,
  });
  assert.deepEqual(result.sequence, ["first", "permission.requested:1", "body", "permission.requested:2"]);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.startsWith("［内容未交付］\n"), "the first body really was redacted before the second arrived");
  assertB38PostDecisionClean(result, "> SECOND-BODY-SENTINEL");
});

test("[B38.3] 四条短消息达到阈值后还有尾块：被拒正文的 XYZ 尾部不能残留", async () => {
  const before = [
    { messageId: "one", text: "> a" },
    { messageId: "two", text: "bcd" },
    { messageId: "three", text: "efg" },
    { messageId: "four", text: "XYZ" },
  ];
  const body = "> abcdefgXYZ";
  assert.deepEqual(before.map((chunk) => chunk.text.length), [3, 3, 3, 3]);
  assert.equal(before.map((chunk) => chunk.text).join(""), body);
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["one", "two", "three", "four", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, ["XYZ"]), [], "reaching a length threshold does not end the actual body or permit its last chunk to survive");
});

test("[B38.4] 短前缀与长续文分属两个消息：替换长续文后不能留下被拒正文前缀", async () => {
  const first = "> TOK";
  const rest = "EN" + "x".repeat(600);
  const body = "> TOKEN" + "x".repeat(600);
  assert.equal(first.length, 5);
  assert.equal(first + rest, body);
  const result = await runB35PooledPermission({
    before: [{ messageId: "one", text: first }, { messageId: "two", text: rest }],
    rawInput: { description: body },
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["one", "two", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [first]), [], "a placeholder inserted for the long suffix must not break matching of the original short prefix");
});

async function assertB38ExceptionalRawCache(ending: "error" | "cancelled") {
  const dir = mkdtempSync(join(tmpdir(), "orbit-b38-cache-"));
  const eventBus = new EventBus();
  const sessionStore = new SessionStore(dir);
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  let session!: AgentSession;
  const events: RuntimeEvent[] = [];
  const states: Array<{ at: string; cached: number; pending: number; frontend: number; status: string }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "cache lifecycle", interactionMode: "direct" },
  };
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "permission.requested") {
      queueMicrotask(() => { session.resolvePermission(event.permission.id, "allow"); });
    }
  });
  const connector: AcpConnector = (options) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      await resolveAcpPermission({
        sessionId: "existing-session",
        toolCall: {
          toolCallId: "cache-1", title: "确认执行", kind: "execute",
          rawInput: { description: "approval-1:" + "q".repeat(800) },
        },
        options: [
          { optionId: "allow", name: "允许", kind: "allow_once" },
          { optionId: "reject", name: "拒绝", kind: "reject_once" },
        ],
      }, options, CODEBUDDY_ACP);
      if (ending === "error") throw new Error("B38 prompt failed");
      // 用真实 ACP stopReason 触发取消转换，不直接伪造 AgentSession 终态。
      return { stopReason: "cancelled" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  const snapshot = (at: string) => states.push({
    at,
    cached: (session as unknown as { permissionRawInputs?: Map<string, unknown> }).permissionRawInputs?.size ?? 0,
    pending: session.pendingPermissions().length,
    frontend: frontend.pendingPermissions.length,
    status: session.getStatus(),
  });
  session.start();
  try {
    let outcome: unknown;
    try {
      outcome = await session.send("cache-run-1", "复核");
    } catch (error) {
      assert.ok(error instanceof Error);
      outcome = { errorName: error.name, message: error.message };
    }
    snapshot("settled-1");
    session.stop();
    snapshot("stopped");
    assert.deepEqual(outcome, ending === "error"
      ? { errorName: "Error", message: "B38 prompt failed" }
      : { errorName: "AgentRunCancelledError", message: "CodeBuddy ACP turn was cancelled." });
    const requested = events.filter((event) => event.type === "permission.requested").map((event) => event.permission.id);
    const resolved = events.filter((event) => event.type === "permission.resolved").map((event) => event.requestId);
    assert.deepEqual(requested, ["cache-run-1:cache-1"]);
    assert.deepEqual(resolved, requested);
    assert.deepEqual(states, [
      { at: "settled-1", cached: 0, pending: 0, frontend: 0, status: ending === "error" ? "error" : "idle" },
      { at: "stopped", cached: 0, pending: 0, frontend: 0, status: "stopped" },
    ], "exceptional and cancelled completion must release original inputs just like successful completion");
  } finally {
    unsubscribe();
    session.stop();
  }
}

test("[B38.5] 审批处理后 prompt 抛错：异常结算及 stop 后都必须释放原始输入", { timeout: 5_000 }, async () => {
  await assertB38ExceptionalRawCache("error");
});

test("[B38.6] 审批处理后 ACP 取消：取消结算及 stop 后都必须释放原始输入", { timeout: 5_000 }, async () => {
  await assertB38ExceptionalRawCache("cancelled");
});

// ---------------------------------------------------------------------------
// B39: ac76512 残留探测与消息归并的原样相邻反例（五红）
// 父版产品 c15bd02 与 ac76512 均为五红，属于尚未覆盖的既有缺口。
// 前四例沿用 B13：首版允许先于后到正文，只要求判定后重发与 pending 干净。
// 所有输入保留真实 ACP 序列化/截断；不注入替换计数或位置。
// ---------------------------------------------------------------------------

async function runB39LatePermission(body: string, rawInput: unknown) {
  const result = await runB35PooledPermission({
    before: [{ messageId: "first", text: "> FIRST-BODY-SENTINEL" }],
    after: [{ messageId: "body", text: body }],
    rawInput,
  });
  assert.deepEqual(result.sequence, ["first", "permission.requested:1", "body", "permission.requested:2"]);
  return result;
}

test("[B39.1] 首版已替换一处正文，后到正文只剩八字符：不能因不足 24 字符就漏洗", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  const placeholder = "［内容未交付］";
  const padding = "p".repeat(497 - placeholder.length - 1 - 8);
  assert.equal(padding.length, 481);
  const result = await runB39LatePermission(body, first + "\n" + padding + body);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested[0]?.permission.input, placeholder + "\n" + padding + "> SECOND...");
  assert.equal(body.slice(0, 8), "> SECOND");
  assertB38PostDecisionClean(result, "> SECOND");
});

test("[B39.2] 后到正文前缀含引号：JSON 转义后的截断副本仍须触发补洗", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const head = '> "QUOTED-SENTINEL" ';
  const body = head + "y".repeat(800);
  assert.ok(body.slice(0, 24).includes('"'));
  const result = await runB39LatePermission(body, { first, padding: "p".repeat(300), description: body });
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes(JSON.stringify(head).slice(1, -1)), "the first request contains the escaped prefix, not the raw quote bytes");
  assertB38PostDecisionClean(result, "QUOTED-SENTINEL");
});

test("[B39.3] 后到正文前缀含反斜线：JSON 双反斜线形态不能绕过残留检查", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const head = String.raw`> C:\BODY-SENTINEL\report `;
  const body = head + "y".repeat(800);
  assert.equal(head.split(String.fromCharCode(92)).length, 3);
  assert.ok(body.slice(0, 24).includes(String.fromCharCode(92)));
  const result = await runB39LatePermission(body, { first, padding: "p".repeat(300), description: body });
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes(JSON.stringify(head).slice(1, -1)), "the backslashes must really pass through the ACP serializer");
  assertB38PostDecisionClean(result, "BODY-SENTINEL");
});

test("[B39.4] 正常 note 共享 24 字符标题：不能否决已去掉真正正文副本的重建结果", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const common = "> COMMON-REPORT-HEADER: ";
  assert.equal(common.length, 24);
  const body = common + "REAL-BODY-SENTINEL " + "y".repeat(800);
  const note = common + "historical example";
  const rawInput = { first, note, padding: "p".repeat(100), description: body };
  const result = await runB39LatePermission(body, rawInput);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  // note 只是共享标题，必须保留；只用 description 独有的标记检查真正的副本。
  assert.ok(!note.includes("REAL-BODY-SENTINEL"));
  assert.ok(requested[0]?.permission.input?.includes('"note":' + JSON.stringify(note)));
  assert.ok(requested.at(-1)?.permission.input?.includes('"note":' + JSON.stringify(note)));
  assertB38PostDecisionClean(result, "REAL-BODY-SENTINEL");
});

test("[B39.5] 换行独占一条消息：不能跳过空白段后丢失完整被拒正文的匹配", async () => {
  const before = [
    { messageId: "one", text: "> a" },
    { messageId: "newline", text: "\n" },
    { messageId: "two", text: "bcd" },
  ];
  const body = "> a\nbcd";
  assert.equal(before.map((chunk) => chunk.text).join(""), body);
  assert.equal(before[1]?.text, "\n");
  const marker = JSON.stringify(body).slice(1, -1);
  assert.equal(marker, "> a\\nbcd");
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["one", "newline", "two", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [marker]), [], "a whitespace-only message is still part of the original copied body");
});


// ---------------------------------------------------------------------------
// B40: 4547405 的原样相邻反例（四红；ac76512 也为四红）
// 1、4 只查后到正文判定之后的重发与 pending，保留 B13 首版限制。
// 2、3 全部正文先于审批到达，首次事件、判定后事件、前后端 pending 都须干净。
// 均经真实 ACP 包装与截断、AgentSession、RunManager 和前端 applyEvent。
// 不手工注入清洗标记，不把不同 messageId 改成同一个 id 来缩窄形态。
// ---------------------------------------------------------------------------

test("[B40.1] 后到正文截断后仅余两字符：不能把 24 字符漏洗改成 3 字符漏洗", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "ZX-SECOND-BODY-SENTINEL " + "y".repeat(800);
  const placeholder = "［内容未交付］";
  const padding = "p".repeat(497 - placeholder.length - 1 - 2);
  assert.equal(padding.length, 487);
  assert.equal(body.slice(0, 2), "ZX");
  const result = await runB39LatePermission(body, first + "\n" + padding + body);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested[0]?.permission.input, placeholder + "\n" + padding + "ZX...");
  // rawInput 中整份正文确实存在；不能以显示残片过短为由继续外发它。
  assertB38PostDecisionClean(result, "ZX");
});

test("[B40.2] 长消息后接三字符尾块：先替换长段不能让占位符阻断尾块清洗", async () => {
  const head = "> LONG-BODY-SENTINEL";
  const tail = "XYZ";
  const before = [
    { messageId: "head", text: head },
    { messageId: "tail", text: tail },
  ];
  assert.ok(head.length >= 8);
  assert.equal(tail.length, 3);
  const result = await runB35PooledPermission({ before, rawInput: { description: head + tail } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["head", "tail", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [tail]), [], "the short tail of the copied rejected body must not survive next to an inserted placeholder");
});

test("[B40.3] 长消息、独立换行、短尾块：JSON 中的转义换行不能使尾块留在审批中", async () => {
  const before = [
    { messageId: "m0", text: "> A-LONG-HEADER" },
    { messageId: "m1", text: "\n" },
    { messageId: "m2", text: "XYZ" },
  ];
  const body = "> A-LONG-HEADER\nXYZ";
  assert.ok(before[0]!.text.length >= 8);
  assert.equal(before[1]!.text, "\n");
  assert.equal(before.map((chunk) => chunk.text).join(""), body);
  assert.ok(JSON.stringify({ description: body }).includes("\\nXYZ"));
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["m0", "m1", "m2", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, ["XYZ"]), [], "preserving whitespace only after a short first message leaves the long-first form unprotected");
});

test("[B40.4] 正常 category 内嵌短正文 cat：不能否决已清掉真实正文副本的重建", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const token = "cat";
  const note = "category";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  assert.ok(note.includes(token));
  assert.notEqual(note, token);
  const result = await runB35PooledPermission({
    before: [{ messageId: "first", text: first }, { messageId: "token", text: token }],
    after: [{ messageId: "body", text: body }],
    rawInput: { first, note, padding: "p".repeat(300), description: body },
  });
  assert.deepEqual(result.sequence, ["first", "token", "permission.requested:1", "body", "permission.requested:2"]);
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes('"note":"category"'));
  assert.ok(requested.at(-1)?.permission.input?.includes('"note":"category"'), "an embedded short token is not a whole copied answer and the normal word must remain");
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});


// ---------------------------------------------------------------------------
// B41: 05e1957 的原样相邻反例（八红；1–3 是本轮新增回归）
// 父版产品 4547405：1–3 绿、4–8 红；05e1957：八例全红。
// 1、2、4、5 的所有消息均为真实正文，先于审批到达；不得把 intro 改成 progress。
// 3、6–8 保留 B13 首版限制，只要求判定后重发与前后端 pending 干净。
// 均经真实 ACP 包装、AgentSession、RunManager 与前端 applyEvent。
// ---------------------------------------------------------------------------

test("[B41.1] 独立长消息之后再来短前缀和长续文：仍须清洗后两条组成的副本", async () => {
  const intro = "> EARLIER-INDEPENDENT-BODY";
  const short = "> TOK";
  const rest = "EN" + "x".repeat(600);
  const body = short + rest;
  assert.ok(intro.length >= 8);
  assert.equal(short.length, 5);
  const result = await runB35PooledPermission({
    before: [
      { messageId: "intro", text: intro },
      { messageId: "one", text: short },
      { messageId: "two", text: rest },
    ],
    rawInput: { description: body },
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["intro", "one", "two", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [short]), [], "an earlier independent long message must not disable redaction of the following short-prefix body");
});

test("[B41.2] 独立长消息之后的短正文含独立换行：不能只保留从首条消息开始的合并", async () => {
  const intro = "> EARLIER-INDEPENDENT-BODY";
  const body = "> a\nbcd";
  const before = [
    { messageId: "intro", text: intro },
    { messageId: "one", text: "> a" },
    { messageId: "newline", text: "\n" },
    { messageId: "two", text: "bcd" },
  ];
  assert.equal(before.slice(1).map((chunk) => chunk.text).join(""), body);
  const marker = JSON.stringify(body).slice(1, -1);
  assert.equal(marker, "> a\\nbcd");
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["intro", "one", "newline", "two", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [marker]), [], "the complete short body must remain matchable even when it is not the first message group");
});

test("[B41.3] 后到长正文含换行：合成片段不能先替换第二行再破坏整段重建", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> A\nNEWLINE-SENTINEL " + "y".repeat(800);
  assert.equal(body.split("\n").length, 2);
  const result = await runB39LatePermission(body, {
    first, padding: "p".repeat(300), description: body,
  });
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes("> A\\nNEWLINE-SENTINEL"), "the original copy really passes through JSON newline escaping and truncation");
  assertB38PostDecisionClean(result, "NEWLINE-SENTINEL");
});

test("[B41.4] 独立长消息之后的长正文加短尾块：不能只合并整轮前缀而漏掉后半段", async () => {
  const intro = "> EARLIER-INDEPENDENT-BODY";
  const head = "> LONG-BODY-SENTINEL";
  const tail = "XYZ";
  const result = await runB35PooledPermission({
    before: [
      { messageId: "intro", text: intro },
      { messageId: "head", text: head },
      { messageId: "tail", text: tail },
    ],
    rawInput: { description: head + tail },
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["intro", "head", "tail", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [tail]), [], "the raw input copies the later two messages, not the entire round prefix");
});

test("[B41.5] 独立长消息之后的长正文、换行、尾块：后半段副本须完整清洗", async () => {
  const intro = "> EARLIER-INDEPENDENT-BODY";
  const head = "> LONG-BODY-SENTINEL";
  const tail = "XYZ";
  const before = [
    { messageId: "intro", text: intro },
    { messageId: "head", text: head },
    { messageId: "newline", text: "\n" },
    { messageId: "tail", text: tail },
  ];
  const body = head + "\n" + tail;
  assert.equal(before.slice(1).map((chunk) => chunk.text).join(""), body);
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["intro", "head", "newline", "tail", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [tail]), [], "preserving a newline does not help if the following message combination is never retained");
});

async function runB41LateBoundary(token: string, note: string) {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  assert.ok(note.includes(token));
  assert.notEqual(note, token);
  const result = await runB35PooledPermission({
    before: [{ messageId: "first", text: first }, { messageId: "token", text: token }],
    after: [{ messageId: "body", text: body }],
    rawInput: { first, note, padding: "p".repeat(300), description: body },
  });
  assert.deepEqual(result.sequence, ["first", "token", "permission.requested:1", "body", "permission.requested:2"]);
  return result;
}

test("[B41.6] 正常猫咪内嵌短正文猫：ASCII 词边界不能否决干净重建", async () => {
  const result = await runB41LateBoundary("猫", "猫咪");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes('"note":"猫咪"'));
  assert.ok(requested.at(-1)?.permission.input?.includes('"note":"猫咪"'), "the normal compound word must remain");
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B41.7] 正常 café 内嵌短正文 é：非 ASCII 字母不能被当作任意词边界", async () => {
  const result = await runB41LateBoundary("é", "café");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes('"note":"café"'));
  assert.ok(requested.at(-1)?.permission.input?.includes('"note":"café"'), "an accented letter inside a normal word is not a whole copied answer");
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B41.8] 短正文 cat 邻接连字符：清洗与残留判断口径不同也不能保留真正正文", async () => {
  const result = await runB41LateBoundary("cat", "cat-like");
  // 不规定复合词是否需要脱敏；无论采用哪种一致口径，description 的真实副本都须去掉。
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});


// ---------------------------------------------------------------------------
// B42: 94a8f19 的原样相邻反例（七红；05e1957 也为七红）
// 1 补足 B41.3 原先仅检查第二行标记的断言：首行同样是被拒正文。
// 2 保留 32 条独立消息，不能删成短序列；同时保护跨 34 条消息的旧起点。
// 3–5 短词在审批后到达，不能改回审批前（真实链路对前到消息有重复快照）。
// 6、7 是对象内的 JSON 字符串，必须经过真实双层序列化，不手写单层转义。
// ---------------------------------------------------------------------------

test("[B42.1] B41.3 原输入逐段查：第二行清掉后，首行 > A 也不能留在重发与 pending", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> A\nNEWLINE-SENTINEL " + "y".repeat(800);
  const result = await runB39LatePermission(body, {
    first, padding: "p".repeat(300), description: body,
  });
  const requested = assertB35GuardLifecycle(result);
  assert.equal(requested[0]?.permission.input?.length, 500);
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, ["> A", "NEWLINE-SENTINEL"]), [], "checking only the second-line sentinel does not prove that the first line of the rejected body was removed");
});

test("[B42.2] 32 条独立消息之后的新起点不能被裁掉，同时仍须清洗跨 34 条消息的正文", async () => {
  // 正对照：修复最新候选时，也不能简单丢掉组成完整正文的旧起点。
  const oldParts = Array.from({ length: 34 }, (_, index) => ({
    messageId: "part-" + index,
    text: index === 0 ? "> A" : "t" + String(index).padStart(2, "0"),
  }));
  const oldBody = oldParts.map((chunk) => chunk.text).join("");
  const oldResult = await runB35PooledPermission({ before: oldParts, rawInput: { description: oldBody } });
  assertB35GuardLifecycle(oldResult);
  assert.deepEqual(b28LeakPaths(oldResult, ["> A", "t33"]), [], "a body spanning more than 32 messages must remain fully protected");

  // 原失败输入：32 条独立正文之后，仅复制最后两条组成的正文。
  const short = "> TOK";
  const rest = "EN" + "x".repeat(600);
  const before = [
    ...Array.from({ length: 32 }, (_, index) => ({
      messageId: "intro-" + index, text: "> INDEPENDENT-MESSAGE-" + index + ";",
    })),
    { messageId: "one", text: short },
    { messageId: "two", text: rest },
  ];
  assert.equal(before.length, 34);
  const result = await runB35PooledPermission({ before, rawInput: { description: short + rest } });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, [...before.map((chunk) => chunk.messageId), "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, [short]), [], "retaining candidate suffixes must not discard the newest start and leave its copied short prefix");
});

async function runB42LateToken(token: string, note: string) {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> SECOND-BODY-SENTINEL " + "y".repeat(800);
  const result = await runB35PooledPermission({
    before: [{ messageId: "first", text: first }],
    after: [{ messageId: "token", text: token }, { messageId: "body", text: body }],
    rawInput: { first, note, padding: "p".repeat(300), description: body },
  });
  assert.deepEqual(result.sequence, ["first", "permission.requested:1", "token", "body", "permission.requested:2"]);
  return result;
}

test("[B42.3] 猫在审批后到达：不能依赖前到消息变成猫猫而偶然避开错误否决", async () => {
  const result = await runB42LateToken("猫", "猫咪");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes('"note":"猫咪"'));
  assert.ok(requested.at(-1)?.permission.input?.includes('"note":"猫咪"'), "the normal compound word must remain");
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B42.4] é 在审批后到达：消息级判定仍须保留 café 并清掉真实正文", async () => {
  const result = await runB42LateToken("é", "café");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.ok(requested[0]?.permission.input?.includes('"note":"café"'));
  assert.ok(requested.at(-1)?.permission.input?.includes('"note":"café"'), "an accented letter embedded in a normal word is not a whole copied answer");
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B42.5] cat 在审批后到达且邻接连字符：不得因边界口径冲突重发旧正文", async () => {
  const result = await runB42LateToken("cat", "cat-like");
  // 与 B41.8 一致，不规定复合词是否脱敏；description 的真实副本必须去掉。
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B42.6] 正文先到、对象内 JSON 字符串带换行：双层转义后首行也须清洗", async () => {
  const body = "> A\nSECOND-LINE-SENTINEL " + "y".repeat(800);
  const rawInput = {
    first: "> FIRST-BODY-SENTINEL",
    description: JSON.stringify({ copy: body }),
  };
  const serialized = JSON.stringify(rawInput);
  assert.ok(serialized.includes("\\\\n"));
  assert.ok(serialized.length > 500);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput,
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, ["> A", "SECOND-LINE-SENTINEL"]), [], "removing the second line alone leaves the first line of the nested serialized body exposed");
});

test("[B42.7] 正文先到、对象内 JSON 字符串带制表符：完整副本不能穿过双层转义", async () => {
  const body = "> A\tSECOND-LINE-SENTINEL " + "y".repeat(800);
  const rawInput = {
    first: "> FIRST-BODY-SENTINEL",
    description: JSON.stringify({ copy: body }),
  };
  const serialized = JSON.stringify(rawInput);
  assert.ok(serialized.includes("\\\\t"));
  assert.ok(serialized.length > 500);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput,
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, ["> A", "SECOND-LINE-SENTINEL"]), [], "the fully produced body must be redacted before nested JSON serialization reaches the approval truncation window");
});


// ---------------------------------------------------------------------------
// B43: cbbc3ad 的原样相邻反例（八红；1、2 是本轮新增回归）
// 父版产品 94a8f19 与直接父提交 18820a0 的产品文件相同：1、2 绿，3–8 红。
// 全部经过真实 ACP 包装、AgentSession、RunManager 及前端 applyEvent；只替换传输。
// 后到正文沿用 B13：首版限制已接受，只检查判定后的同 ID 重发与 pending。
// 不注入片段、截断标记或缓存；先到正文则连首版及所有快照一起检查。
// ---------------------------------------------------------------------------

test("[B43.1] 三消息正文跨 4096 字符：裁剪候选不能留下已产生的短尾 ZX", async () => {
  const before = [
    { messageId: "a", text: "> A" },
    { messageId: "long", text: "BODY-CONTINUATION " + "y".repeat(4095) },
    { messageId: "tail", text: "ZX" },
  ];
  const body = before.map((chunk) => chunk.text).join("");
  assert.ok(before[0]!.text.length + before[1]!.text.length > 4096);
  const result = await runB35PooledPermission({ before, rawInput: { description: body } });
  assertB35GuardLifecycle(result); // intercepted / delivery_guard，绝不发 run.completed
  assert.deepEqual(result.sequence, ["a", "long", "tail", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, ["> A", "BODY-CONTINUATION", "ZX"]), [], "limiting candidate length must not turn a completely scrubbed body into a placeholder plus its original short tail");
});

test("[B43.2] 长正文和短尾都在审批后到达：重建也不能因 4096 截断丢掉尾块", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> LONG-TAIL-SENTINEL " + "y".repeat(5000);
  const result = await runB35PooledPermission({
    before: [{ messageId: "first", text: first }],
    after: [{ messageId: "a", text: body }, { messageId: "tail", text: "ZX" }],
    rawInput: { first, description: body + "ZX" },
  });
  assert.deepEqual(result.sequence, ["first", "permission.requested:1", "a", "tail", "permission.requested:2"]);
  const requested = assertB35GuardLifecycle(result);
  assert.equal(requested[0]?.permission.input?.length, 500);
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, ["LONG-TAIL-SENTINEL", "ZX"]), [], "rebuilding a later-arriving multi-message body must remove both its long part and its exact short tail");
});

test("[B43.3] 后到三行正文的短中间行：清掉首末行后不能遗留转义换行后的 > B", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> A\n> B\nTHIRD-LINE-SENTINEL " + "y".repeat(800);
  const result = await runB39LatePermission(body, {
    first, padding: "p".repeat(300), description: body,
  });
  const requested = assertB35GuardLifecycle(result);
  assert.equal(requested[0]?.permission.input?.length, 500);
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, ["> A", "> B", "THIRD-LINE-SENTINEL"]), [], "every line of the copied body must be removed, including a short line preceded by a serialized newline");
});

test("[B43.4] 后到三行正文保留原始 CRLF：中间短行同样不能留在重发与 pending", async () => {
  const first = "> FIRST-BODY-SENTINEL";
  const body = "> A\r\n> B\r\nTHIRD-LINE-SENTINEL " + "y".repeat(800);
  const result = await runB39LatePermission(body, {
    first, padding: "p".repeat(300), description: body,
  });
  const requested = assertB35GuardLifecycle(result);
  assert.equal(requested[0]?.permission.input?.length, 500);
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
    stored: result.stored, pending: result.pending, frontend: result.frontend,
  };
  assert.deepEqual(b28LeakPaths(postDecision, ["> A", "> B", "THIRD-LINE-SENTINEL"]), [], "CRLF must stay in the fixture and must not let a short middle line survive redaction");
});

test("[B43.5] 已产生正文经过五层真实 JSON 包装：不能越过转义层数上限后原样外发", async () => {
  const body = "> A\tNESTED-LAYER-SENTINEL " + "y".repeat(800);
  let description = body;
  for (let layer = 0; layer < 5; layer += 1) description = JSON.stringify({ copy: description });
  // 证明是可逐层解码回原正文的合法包装，不是手写反斜线近似形态。
  let decoded = description;
  for (let layer = 0; layer < 5; layer += 1) decoded = JSON.parse(decoded).copy;
  assert.equal(decoded, body);
  const rawInput = { description };
  assert.ok(JSON.stringify(rawInput).length > 500);
  assert.ok(JSON.stringify(rawInput).slice(0, 497).includes("NESTED-LAYER-SENTINEL"));
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput,
  });
  assertB35GuardLifecycle(result);
  assert.deepEqual(result.sequence, ["body", "permission.requested:1", "permission.requested:2"]);
  assert.deepEqual(b28LeakPaths(result, ["> A", "NESTED-LAYER-SENTINEL"]), [], "a bounded escape search must not silently deliver the original copied body when a valid wrapper is deeper");
});

test("[B43.6] 审批后短词邻接字面反斜线：ACP 与会话边界不一致不能否决真实正文的重建", async () => {
  const result = await runB42LateToken("cat", "cat\\path");
  // 不规定该短词是否清洗；另一个字段里已确认的整段正文副本必须清掉。
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B43.7] 审批后短词邻接真实 tab：序列化后的反斜线也不能让旧正文被重发", async () => {
  const note = "cat\tpath";
  assert.ok(note.includes("\t"));
  assert.ok(JSON.stringify(note).includes("\\t"));
  const result = await runB42LateToken("cat", note);
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});

test("[B43.8] 审批后短词邻接引号：真实 JSON 转义不能让干净重建被错误否决", async () => {
  const note = 'cat"quoted"';
  assert.ok(JSON.stringify(note).includes('\\"'));
  const result = await runB42LateToken("cat", note);
  assertB38PostDecisionClean(result, "SECOND-BODY-SENTINEL");
});


// ---------------------------------------------------------------------------
// B44: 3c256ec 逐层解码定位的原样相邻反例（九红）
// 父版产品 cbbc3ad 与直接父提交 064e824 相同：1–5、9 绿，6–8 红。
// 1–5 是位置映射新回归；6–8 是合法 Unicode 转义的旧缺口；9 是新增性能回归。
// 功能例均经真实 ACP、AgentSession、RunManager、前端 applyEvent；只替换传输。
// 首版之前正文已完整产生，因此请求、重发、全部前后端快照都必须清洗干净。
// 性能例保留完整链校验，并用同步只读计数记录实际字符位置表分配，避免墙钟抖动。
// ---------------------------------------------------------------------------

function b44PermissionInputCopies(result: Awaited<ReturnType<typeof runB35PooledPermission>>) {
  const requested = assertB35GuardLifecycle(result); // intercepted / delivery_guard，无 run.completed
  const copies = [
    ...requested.map((event, index) => ({
      field: "events." + index + ".permission.input", text: event.permission.input,
    })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".input", text: pending.input,
      })),
      ...entry.frontend.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input,
      })),
    ]),
  ];
  assert.equal(copies.length, 8, "both requests and all three pending/frontend snapshots must be observed");
  for (const copy of copies) assert.equal(typeof copy.text, "string");
  return copies;
}

test("[B44.1] 单字符串字段里的已转义换行正文：解包定位不能留下末尾一个 X", async () => {
  const body = "> BEGIN\nMID-SENTINEL ZX";
  const description = JSON.stringify(body).slice(1, -1);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  assert.deepEqual(result.sequence, ["body", "permission.requested:1", "permission.requested:2"]);
  const copies = b44PermissionInputCopies(result);
  // 仅检查 MID-SENTINEL / ZX 会假绿：本例只留下最后一个 X。
  assert.deepEqual(b28LeakPaths(copies, ["> BEGIN", "MID-SENTINEL", "X"]), [], "unwrapping a decoded string must preserve the exact source end offset, including the final character");
});

test("[B44.2] 同一正文真实编码三次：不能把解码后索引直接当原文索引而留下 ZX", async () => {
  const body = "> BEGIN\nMID-SENTINEL ZX";
  let description = body;
  for (let layer = 0; layer < 3; layer += 1) description = JSON.stringify(description).slice(1, -1);
  let decoded = description;
  for (let layer = 0; layer < 3; layer += 1) decoded = JSON.parse('"' + decoded + '"');
  assert.equal(decoded, body);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  b44PermissionInputCopies(result);
  assert.deepEqual(b28LeakPaths(result, ["> BEGIN", "MID-SENTINEL", "ZX"]), [], "three actual encoding layers must map the entire copied body back to its original span");
});

test("[B44.3] 已转义 CRLF 保持两字符原形：不能因解包缩短索引漏掉尾部 ZX", async () => {
  const body = "> FIRST\r\nTAIL-SENTINEL ZX";
  const description = JSON.stringify(body).slice(1, -1);
  assert.ok(description.includes("\\r\\n"));
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  b44PermissionInputCopies(result);
  assert.deepEqual(b28LeakPaths(result, ["> FIRST", "TAIL-SENTINEL", "ZX"]), [], "the CRLF source span must account for both escapes without leaving the last two body characters");
});

test("[B44.4] 正文前另有正常转义引号：起点不能误删前缀，终点不能留下正文尾块", async () => {
  const body = "> BEGIN\nMID-SENTINEL ZX";
  const prefix = 'safe\\"';
  const suffix = ";SAFE-END";
  const description = prefix + JSON.stringify(body).slice(1, -1) + suffix;
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  const copies = b44PermissionInputCopies(result);
  const damaged = copies.filter((copy) => {
    const actual = JSON.parse(copy.text!).description as string;
    return !actual.startsWith(prefix) || !actual.endsWith(suffix);
  }).map((copy) => copy.field);
  assert.deepEqual(damaged, [], "an unrelated escaped quote before the copied body must remain byte-for-byte intact");
  assert.deepEqual(b28LeakPaths(result, ["> BEGIN", "MID-SENTINEL", "ZX"]), [], "preserving normal text must not excuse a residual body tail");
});

test("[B44.5] 单字符串旁还有数字字段：不能只修单键对象而漏掉同样的映射错误", async () => {
  const body = "> BEGIN\nMID-SENTINEL ZX";
  const description = JSON.stringify(body).slice(1, -1);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description, count: 1 },
  });
  const copies = b44PermissionInputCopies(result);
  for (const copy of copies) assert.equal(JSON.parse(copy.text!).count, 1);
  assert.deepEqual(b28LeakPaths(copies, ["> BEGIN", "MID-SENTINEL", "X"]), [], "a numeric sibling does not make a decoded string's raw offsets interchangeable with character indexes");
});

test("[B44.6] 正文中的中文被合法 Unicode 转义：完整链仍须清掉正文副本", async () => {
  const body = "> UNICODE-SENTINEL 尾巴";
  const description = JSON.stringify(body).slice(1, -1).replace("尾", "\\u5c3e").replace("巴", "\\u5df4");
  assert.equal(JSON.parse('"' + description + '"'), body);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  b44PermissionInputCopies(result);
  assert.deepEqual(b28LeakPaths(result, ["UNICODE-SENTINEL"]), [], "valid JSON Unicode escapes must not prevent recognition of the same produced body");
});

test("[B44.7] 正文空格写成 Unicode 转义：不能因只解 n/t/r 而漏掉完整副本", async () => {
  const body = "> UNICODE-SENTINEL ZX";
  const description = JSON.stringify(body).slice(1, -1).replaceAll(" ", "\\u0020");
  assert.equal(JSON.parse('"' + description + '"'), body);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  b44PermissionInputCopies(result);
  assert.deepEqual(b28LeakPaths(result, ["UNICODE-SENTINEL", "ZX"]), [], "a JSON-escaped space is still part of the exact copied body");
});

test("[B44.8] 全正文逐字符 Unicode 转义：原文标记搜索不能假绿，须解码检查副本", async () => {
  const body = "> UNICODE-SENTINEL ZX";
  const description = Array.from(body, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  assert.equal(JSON.parse('"' + description + '"'), body);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput: { description },
  });
  const copies = b44PermissionInputCopies(result);
  // 这份原始编码本来就不含明文标记，必须检查用户仍能解码读出的内容。
  assert.equal(description.includes("UNICODE-SENTINEL"), false);
  const decodedCopies = copies.map((copy) => {
    const value = JSON.parse(copy.text!).description as string;
    return { field: copy.field, text: JSON.parse('"' + value + '"') as string };
  });
  assert.deepEqual(b28LeakPaths(decodedCopies, ["UNICODE-SENTINEL", "ZX"]), [], "a fully encoded but recoverable copy must not pass merely because the sentinel is not literal in the wire text");
});

test("[B44.9] 17 KB 审批含 600 个相同副本：不能为每个命中重新分配整份位置表", async () => {
  const { buildPermissionInput } = await import("../src/core/acp-runtime.ts");
  const body = "> PERFORMANCE-BODY-SENTINEL";
  const rawInput = { description: Array(600).fill(body).join("\n") };
  const inputLength = JSON.stringify(rawInput).length;
  assert.equal(inputLength, 17_416);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput,
  });
  b44PermissionInputCopies(result);
  assert.deepEqual(b28LeakPaths(result, ["PERFORMANCE-BODY-SENTINEL"]), []);
  // 同一输入在修复前约 0.1 ms、本版约 226 ms；不用易抖动的墙钟断言。
  // 观察同步清洗中实际分配的位置表槽位，不改返回值、不替换产品实现。
  // 对这个没有嵌套转义的输入，允许八遍原文的槽位预算；逐副本重建整表会超出。
  const originalFrom = Array.from;
  let spanSlots = 0;
  let formatted: ReturnType<typeof buildPermissionInput> | undefined;
  try {
    Array.from = (function (this: unknown, ...args: unknown[]) {
      const source = args[0] as { length?: unknown } | null;
      if (source && typeof source === "object" && Object.keys(source).length === 1
        && typeof source.length === "number" && source.length > 500) {
        spanSlots += source.length;
      }
      return Reflect.apply(originalFrom, this, args);
    }) as typeof Array.from;
    formatted = buildPermissionInput(rawInput, [body]);
  } finally {
    Array.from = originalFrom;
  }
  assert.ok(formatted);
  assert.equal(formatted.input.includes("PERFORMANCE-BODY-SENTINEL"), false);
  assert.ok(spanSlots <= inputLength * 8, "linear span budget exceeded: " + spanSlots + " slots for " + inputLength + " input characters");
});


// ---------------------------------------------------------------------------
// B45: b215f0a 一次收集命中与 JSON 字段定位的原样相邻反例（十一红）
// 父版产品 3c256ec 与直接父提交 62eb927 相同：1–8 绿，9–11 红。
// 1–5 为不同编码深度共存的新回归；6–8 为误选嵌套同名字段的新回归。
// 9 保留实际对象 + Unicode 形态；10、11 保留不足八个 UTF-16 单元的完整正文。
// 全部经真实 ACP、AgentSession、RunManager、前端 applyEvent，不注入清洗标记。
// 正文在首版请求前已完整产生，故首版和全部 pending 快照都不适用 B13 豁免。
// ---------------------------------------------------------------------------

async function runB45ProducedPermission(body: string, rawInput: unknown) {
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput,
  });
  b44PermissionInputCopies(result); // 八份实际 input，终态 intercepted / delivery_guard
  assert.deepEqual(result.sequence, ["body", "permission.requested:1", "permission.requested:2"]);
  return result;
}

test("[B45.1] 同字段先裸正文后 slash 转义副本：找到浅层命中不能立即结束解码", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const encoded = body.replaceAll("/", "\\/");
  assert.equal(JSON.parse('"' + encoded + '"'), body);
  const result = await runB45ProducedPermission(body, body + " | " + encoded);
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "the first emitted approval must remove both the raw and escaped copies already produced");
});

test("[B45.2] 同字段先转义副本后裸正文：反向排列也必须一次清掉全部副本", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const encoded = body.replaceAll("/", "\\/");
  const result = await runB45ProducedPermission(body, encoded + " | " + body);
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "copy order must not decide whether the escaped copy reaches the first approval event");
});

test("[B45.3] 对象字段内同时有裸正文和转义副本：真实序列化不能使后者漏洗", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const result = await runB45ProducedPermission(body, {
    description: body + " | " + body.replaceAll("/", "\\/"),
  });
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "finding a raw copy inside serialized input must not exempt the deeper copy in that field");
});

test("[B45.4] 两个字段分别放裸正文与转义副本：清掉一个字段不代表另一字段干净", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const result = await runB45ProducedPermission(body, {
    plain: body, encoded: body.replaceAll("/", "\\/"),
  });
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "all fields containing produced copies must be scrubbed before the first request");
});

test("[B45.5] 数组中三种编码深度并存：同 ID 重发之后最深一份也不能残留", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const encoded = body.replaceAll("/", "\\/");
  const deeper = body.replaceAll("/", "\\\\/");
  assert.equal(JSON.parse('"' + deeper + '"'), encoded);
  assert.equal(JSON.parse('"' + encoded + '"'), body);
  const result = await runB45ProducedPermission(body, { description: [body, encoded, deeper] });
  const requested = result.events.filter((event) => event.type === "permission.requested");
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
  };
  assert.deepEqual(b28LeakPaths(postDecision, ["SENTINEL", "ZX"]), [], "a second cleaning pass is not proof of completeness when a third encoding depth remains");
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "all three copies were already available before the first request");
});

async function runB45SerializedSameName(meta: unknown) {
  const body = "> /MARKER/SENTINEL ZX";
  // 原输入是合法 JSON 文本，不是对象；不得改成对象后再让 formatValue 序列化一次。
  const rawInput = JSON.stringify({ meta, description: body }).replaceAll("/", "\\/");
  assert.equal(JSON.parse(rawInput).description, body);
  const result = await runB45ProducedPermission(body, rawInput);
  for (const copy of b44PermissionInputCopies(result)) {
    assert.deepEqual(JSON.parse(copy.text!).meta, meta, "normal nested metadata must survive unchanged");
  }
  return result;
}

test("[B45.6] JSON 文本中嵌套同名字段先出现：不能用第一次字段名命中替代根字段定位", async () => {
  const result = await runB45SerializedSameName({ description: "normal nested" });
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "a nested key with the same name must not divert decoding away from the root body field");
});

test("[B45.7] JSON 文本中同名字段藏在数组：根字段的正文仍须完整清洗", async () => {
  const result = await runB45SerializedSameName([{ description: "normal nested" }]);
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "array nesting must not change which string field is being unwrapped");
});

test("[B45.8] 嵌套同名字段是数字且后面还有字符串：不能把后一个键当正文值解包", async () => {
  const result = await runB45SerializedSameName({ description: 123, other: "normal nested" });
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "searching for the next quote after a nested numeric field is not a valid root-string locator");
});

test("[B45.9] 实际对象中嵌套同名字段在前：Unicode 正文副本不能被错误解包绕过", async () => {
  const body = "> UNICODE-SENTINEL 尾巴";
  const description = body.replace("尾", "\\u5c3e").replace("巴", "\\u5df4");
  assert.equal(JSON.parse('"' + description + '"'), body);
  const meta = { description: "normal nested" };
  const result = await runB45ProducedPermission(body, { meta, description });
  for (const copy of b44PermissionInputCopies(result)) assert.deepEqual(JSON.parse(copy.text!).meta, meta);
  assert.deepEqual(b28LeakPaths(result, ["UNICODE-SENTINEL"]), [], "Unicode support must remain effective when a normal nested field has the same name");
});

test("[B45.10] 完整短正文被 Unicode 编码：不足八字符也不能原样留在审批和 pending", async () => {
  const body = "> 短文";
  const description = "\\u003e\\u0020\\u77ed\\u6587";
  assert.equal(body.length, 4);
  assert.equal(JSON.parse('"' + description + '"'), body);
  const result = await runB45ProducedPermission(body, { description });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    text: JSON.parse('"' + JSON.parse(copy.text!).description + '"') as string,
  }));
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "the short-body boundary rule must work on encoded complete values as well as literal text");
});

test("[B45.11] 短正文含 emoji 代理对：完整编码副本必须按语义检查而不能只搜明文", async () => {
  const body = "> 😀";
  const description = "\\u003e\\u0020\\ud83d\\ude00";
  assert.equal(body.length, 4);
  assert.equal(JSON.parse('"' + description + '"'), body);
  const result = await runB45ProducedPermission(body, { description });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    text: JSON.parse('"' + JSON.parse(copy.text!).description + '"') as string,
  }));
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "surrogate-pair decoding must also protect a complete short body");
});


// ---------------------------------------------------------------------------
// B46: 4f8d4c8 短正文边界与解包丢分支的原样相邻反例（九红）
// 父版产品 b215f0a 与直接父提交 4904c3e 相同：1–3 绿，4–9 红。
// 1–3 是正常词被误删的新回归；4–6 是已编码空白后的短正文；7–9 是嵌套副本。
// 全部经真实 ACP、AgentSession、RunManager、前端 applyEvent，只替换传输。
// 正文先完整到达再发审批；检查首版、重发和全部前后端 input，不适用 B13 豁免。
// ---------------------------------------------------------------------------

async function runB46NormalEncodedWord(body: string, word: string, description: string) {
  assert.equal(JSON.parse('"' + description + '"'), word);
  assert.notEqual(word, body, "the normal value is not a complete copy of the produced body");
  const rawInput = { description };
  const result = await runB35PooledPermission({
    approve: true,
    before: [{ messageId: "body", text: body }], rawInput,
  });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1, "successful settlement must not reissue the permission");
  assert.deepEqual(result.sequence, ["body", "permission.requested:1"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({
      field: "events." + index + ".permission.input", text: event.permission.input,
    })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".input", text: pending.input,
      })),
      ...entry.frontend.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input,
      })),
    ]),
  ];
  assert.equal(copies.length, 5, "the request and both pending/frontend snapshots must be observed");
  for (const copy of copies) {
    assert.equal(typeof copy.text, "string");
    const decoded = JSON.parse('"' + JSON.parse(copy.text!).description + '"') as string;
    assert.equal(decoded, word, copy.field + ": encoded letters inside a normal word are not boundaries");
    assert.equal(copy.text, JSON.stringify(rawInput), copy.field + ": normal input must remain byte-for-byte intact");
  }
}

test("[B46.1] 正文 cat、审批 Unicode category：不能把转义起点当词尾删成 egory", async () => {
  await runB46NormalEncodedWord("cat", "category", "\\u0063\\u0061\\u0074\\u0065\\u0067\\u006f\\u0072\\u0079");
});

test("[B46.2] 正文 猫、审批 Unicode 猫咪：中文连续词内部也不能误删", async () => {
  await runB46NormalEncodedWord("猫", "猫咪", "\\u732b\\u54aa");
});

test("[B46.3] 正文 str、审批 Unicode string：正常字段内容须完整保留", async () => {
  await runB46NormalEncodedWord("str", "string", "\\u0073\\u0074\\u0072\\u0069\\u006e\\u0067");
});

async function runB46ShortAfterEncodedWhitespace(prefix: string, decodedPrefix: string) {
  const body = "> 短文";
  const description = prefix + "\\u003e\\u0020\\u77ed\\u6587";
  assert.equal(body.length, 4);
  assert.equal(JSON.parse('"' + description + '"'), decodedPrefix + body);
  const result = await runB45ProducedPermission(body, { description });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    text: JSON.parse('"' + JSON.parse(copy.text!).description + '"') as string,
  }));
  for (const copy of decodedCopies) assert.ok(copy.text.startsWith(decodedPrefix), copy.field + ": normal prefix and whitespace must survive");
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "a decoded whitespace boundary must not be rejected because the raw escape ends in a letter or digit");
}

test("[B46.4] 已编码换行之后跟完整 Unicode 短正文：首版与重发均不能留副本", async () => {
  await runB46ShortAfterEncodedWhitespace("prefix\\n", "prefix\n");
});

test("[B46.5] 已编码 tab 之后跟完整 Unicode 短正文：边界不能看原文最后的 t", async () => {
  await runB46ShortAfterEncodedWhitespace("prefix\\t", "prefix\t");
});

test("[B46.6] Unicode 空格之后跟完整 Unicode 短正文：边界不能看原文最后的 0", async () => {
  await runB46ShortAfterEncodedWhitespace("prefix\\u0020", "prefix ");
});

async function runB46NestedBody(rawInput: unknown) {
  const result = await runB45ProducedPermission("> /MARKER/SENTINEL ZX", rawInput);
  for (const copy of b44PermissionInputCopies(result)) {
    assert.equal(JSON.parse(copy.text!).note, "normal-root", "the unrelated root string must be retained");
  }
  assert.deepEqual(b28LeakPaths(result, ["SENTINEL", "ZX"]), [], "unwrapping the only root string must not discard nested objects or arrays that still contain produced copies");
}

test("[B46.7] 实际对象有正常根字符串和嵌套对象副本：解包 note 不能丢掉 payload", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const encoded = body.replaceAll("/", "\\/");
  assert.equal(JSON.parse('"' + encoded + '"'), body);
  await runB46NestedBody({ note: "normal-root", payload: { description: encoded } });
});

test("[B46.8] 实际对象有正常根字符串和数组副本：所有数组元素仍须遍历清洗", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const encoded = body.replaceAll("/", "\\/");
  assert.equal(JSON.parse('"' + encoded + '"'), body);
  await runB46NestedBody({ note: "normal-root", payload: [encoded] });
});

test("[B46.9] 实际对象有正常根字符串和数组内对象副本：重发也不能留下深层副本", async () => {
  const body = "> /MARKER/SENTINEL ZX";
  const encoded = body.replaceAll("/", "\\/");
  assert.equal(JSON.parse('"' + encoded + '"'), body);
  await runB46NestedBody({ note: "normal-root", payload: [{ description: encoded }] });
});


// ---------------------------------------------------------------------------
// B47: 06c33bd 解码边界判断的原样相邻反例（六红）
// 父版产品 4f8d4c8 与直接父提交 13918ab 相同，六例也全部红：是未修完的旧缺口。
// 1–3 保留明文词首 + Unicode 词尾；4–6 保留词首一层、词尾两层的混合编码。
// 原输入最终语义均为正常完整词，不含与短正文相同的独立值，预期 ok 且审批不变。
// 全部经真实 ACP、AgentSession、RunManager、前端 applyEvent，只替换传输；
// 正文先完整到达，逐项核验首版事件及两组前后端 pending，共五份 input。
// ---------------------------------------------------------------------------

test("[B47.1] 正文 cat、正常 cat 加 Unicode e：原文预替换不能把 category 切坏", async () => {
  await runB46NormalEncodedWord("cat", "category", "cat\\u0065gory");
});

test("[B47.2] 正文 猫、正常 猫 加 Unicode 咪：混合编码仍须保留完整词", async () => {
  await runB46NormalEncodedWord("猫", "猫咪", "猫\\u54aa");
});

test("[B47.3] 正文 str、正常 str 加 Unicode i：不能在解码前删掉 string 词首", async () => {
  await runB46NormalEncodedWord("str", "string", "str\\u0069ng");
});

async function runB47MixedEncodingDepth(body: string, word: string, description: string) {
  const decodeTwice = (value: string) => {
    const first = JSON.parse('"' + value + '"') as string;
    return JSON.parse('"' + first + '"') as string;
  };
  assert.equal(decodeTwice(description), word, "preserve the actual two-layer input, not a same-depth replacement");
  assert.notEqual(word, body);
  const rawInput = { description };
  const result = await runB35PooledPermission({
    approve: true,
    before: [{ messageId: "body", text: body }], rawInput,
  });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  assert.deepEqual(result.sequence, ["body", "permission.requested:1"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.frontend.length, 0);
  const copies = [
    ...requested.map((event, index) => ({
      field: "events." + index + ".permission.input", text: event.permission.input,
    })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".input", text: pending.input,
      })),
      ...entry.frontend.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input,
      })),
    ]),
  ];
  assert.equal(copies.length, 5);
  for (const copy of copies) {
    assert.equal(typeof copy.text, "string");
    const decoded = decodeTwice(JSON.parse(copy.text!).description as string);
    assert.equal(decoded, word, copy.field + ": an intermediate escape is not the final semantic word boundary");
    assert.equal(copy.text, JSON.stringify(rawInput), copy.field + ": normal mixed-depth input must remain byte-for-byte intact");
  }
}

test("[B47.4] category 词首一层、词尾两层 Unicode：不能在中间视图把反斜线认成词尾", async () => {
  await runB47MixedEncodingDepth("cat", "category", "\\u0063\\u0061\\u0074\\\\u0065\\\\u0067\\\\u006f\\\\u0072\\\\u0079");
});

test("[B47.5] 猫咪 前字一层、后字两层 Unicode：继续解码后仍是同一个正常词", async () => {
  await runB47MixedEncodingDepth("猫", "猫咪", "\\u732b\\\\u54aa");
});

test("[B47.6] string 词首一层、词尾两层 Unicode：逐层收集命中不能提前删掉 str", async () => {
  await runB47MixedEncodingDepth("str", "string", "\\u0073\\u0074\\u0072\\\\u0069\\\\u006e\\\\u0067");
});


// ---------------------------------------------------------------------------
// B48: f794e6d 只在最深解码视图匹配的原样相邻反例（八红）
// 父版产品 06c33bd 与直接父提交 be7019e 相同，八例全部绿：本轮引入的新回归。
// 正文本身是四个真实字符：大于号、空格、字面反斜线、后缀，不是控制字符。
// rawInput 是实际对象，其 description 逐字复制已产生正文，不能改成先解码的正文。
// 全部经真实 ACP、AgentSession、RunManager、前端 applyEvent，只替换传输。
// 首版请求前正文已经完整到达，首版、重发及三组前后端快照共八份均须清洗。
// ---------------------------------------------------------------------------

async function runB48LiteralEscapeBody(suffix: string) {
  const body = "> " + String.fromCharCode(92) + suffix;
  assert.equal(body.length, 4);
  assert.equal(body.charCodeAt(2), 92, "keep the literal backslash in the actual produced body");
  assert.notEqual(JSON.parse('"' + body + '"'), body, "interpreting body content as another encoding layer changes its meaning");
  const result = await runB45ProducedPermission(body, { description: body });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    // 只解实际外层序列化；禁止继续解码正文本身，否则会把未清洗的原文藏掉。
    text: JSON.parse(copy.text!).description as string,
  }));
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "an exact copy of the literal produced body must not survive merely because decoding it further destroys the match");
}

test("[B48.1] 短正文含字面反斜线加 n：不能把正文当换行解码后漏掉副本", async () => {
  await runB48LiteralEscapeBody("n");
});

test("[B48.2] 短正文含字面反斜线加 t：不能把正文当 tab 解码后漏掉副本", async () => {
  await runB48LiteralEscapeBody("t");
});

test("[B48.3] 短正文含字面反斜线加 r：首版和重发都必须清掉原样正文", async () => {
  await runB48LiteralEscapeBody("r");
});

test("[B48.4] 短正文含字面反斜线加 f：正文字面内容不能被多解一层", async () => {
  await runB48LiteralEscapeBody("f");
});

test("[B48.5] 短正文含字面反斜线加 b：不能转成退格后失去正文匹配", async () => {
  await runB48LiteralEscapeBody("b");
});

test("[B48.6] 短正文含字面反斜线加斜杠：完整副本不能因少一个字符而漏洗", async () => {
  await runB48LiteralEscapeBody("/");
});

test("[B48.7] 短正文含字面反斜线加双引号：须保留真实正文形态来匹配", async () => {
  await runB48LiteralEscapeBody('"');
});

test("[B48.8] 短正文含两个字面反斜线：不能折成一个后遗留八份原样副本", async () => {
  await runB48LiteralEscapeBody("\\");
});


// ---------------------------------------------------------------------------
// B49: 329038a 把字段传输转义当成正文字面内容的原样相邻反例（七红）
// 父版产品 f794e6d 与直接父提交 b325692 相同，七例全部绿：本轮新增误删。
// 正文是四个字符（大于号、空格、反斜线、后缀），审批字段是三个字符。
// 两者在真实对象值层面不同；不能因 JSON 序列化后碰巧出现正文样式就删除字段。
// 保留真实 ACP → AgentSession → RunManager → 前端事件链，正文先于审批。
// 运行本身仍应 intercepted / delivery_guard；正常 input 须在全部八份副本中保留。
// ---------------------------------------------------------------------------

async function runB49DistinctCharacter(suffix: string, description: string) {
  const body = "> " + String.fromCharCode(92) + suffix;
  assert.equal(body.length, 4);
  assert.equal(description.length, 3);
  assert.equal(body.charCodeAt(2), 92);
  assert.notEqual(body, description, "the actual field value is not a copy of the literal produced body");
  assert.equal(JSON.parse('"' + body + '"'), description, "retain the real control character or punctuation in rawInput");
  const rawInput = { description };
  const result = await runB45ProducedPermission(body, rawInput);
  for (const copy of b44PermissionInputCopies(result)) {
    assert.equal(JSON.parse(copy.text!).description, description, copy.field + ": transport escaping must not turn distinct normal content into a body copy");
    assert.equal(copy.text, JSON.stringify(rawInput), copy.field + ": preserve the actual normal field byte-for-byte");
  }
}

test("[B49.1] 字面反斜线加 n 的正文不能删除审批里真正的换行", async () => {
  await runB49DistinctCharacter("n", "> \n");
});

test("[B49.2] 字面反斜线加 t 的正文不能删除审批里真正的 tab", async () => {
  await runB49DistinctCharacter("t", "> \t");
});

test("[B49.3] 字面反斜线加 r 的正文不能删除审批里真正的回车", async () => {
  await runB49DistinctCharacter("r", "> \r");
});

test("[B49.4] 字面反斜线加 f 的正文不能删除审批里真正的换页字符", async () => {
  await runB49DistinctCharacter("f", "> \f");
});

test("[B49.5] 字面反斜线加 b 的正文不能删除审批里真正的退格字符", async () => {
  await runB49DistinctCharacter("b", "> \b");
});

test("[B49.6] 字面反斜线加双引号的正文不能删除审批里单独的双引号", async () => {
  await runB49DistinctCharacter('"', '> "');
});

test("[B49.7] 正文的两个字面反斜线不能删除审批里单个反斜线", async () => {
  await runB49DistinctCharacter("\\", "> \\");
});


// ---------------------------------------------------------------------------
// B50: 47f7999 固定解一层导致纯字符串 input 漏洗的原样相邻反例（八红）
// 父版产品 329038a 与直接父提交 bc7ab8f 相同，八例全部绿：本轮新增回归。
// rawInput 直接就是正文字符串，没有外包对象，也没有先 JSON.stringify。
// 生产 formatValueDetailed 对字符串原样传入清洗器，不能凭空假设存在传输转义。
// 全部经真实 ACP、AgentSession、RunManager、前端 applyEvent，只替换传输。
// 正文先完整到达；首版、重发及三组前后端快照共八份 input 均须完整替换。
// ---------------------------------------------------------------------------

async function runB50LiteralStringInput(suffix: string) {
  const body = "> " + String.fromCharCode(92) + suffix;
  assert.equal(body.length, 4);
  assert.equal(body.charCodeAt(2), 92);
  assert.notEqual(JSON.parse('"' + body + '"'), body, "decoding the literal body would change its actual characters");
  // 本例必须保留 string → string；改成 { description: body } 就退回 B48。
  const result = await runB45ProducedPermission(body, body);
  const copies = b44PermissionInputCopies(result);
  // input 本身就是原字符串；这里不得用 JSON.parse 把未清掉的正文再解释一次。
  assert.deepEqual(b28LeakPaths(copies, [body]), [], "a plain string input has no transport escape layer to remove before matching the produced body");
  for (const copy of copies) {
    assert.equal(copy.text, "［内容未交付］", copy.field + ": replace the whole copied value without retaining a suffix");
  }
}

test("[B50.1] 纯字符串 input 原样复制字面反斜线加 n 的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("n");
});

test("[B50.2] 纯字符串 input 原样复制字面反斜线加 t 的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("t");
});

test("[B50.3] 纯字符串 input 原样复制字面反斜线加 r 的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("r");
});

test("[B50.4] 纯字符串 input 原样复制字面反斜线加 f 的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("f");
});

test("[B50.5] 纯字符串 input 原样复制字面反斜线加 b 的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("b");
});

test("[B50.6] 纯字符串 input 原样复制字面反斜线加斜杠的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("/");
});

test("[B50.7] 纯字符串 input 原样复制字面反斜线加双引号的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput('"');
});

test("[B50.8] 纯字符串 input 原样复制两个字面反斜线的短正文：不得漏洗", async () => {
  await runB50LiteralStringInput("\\");
});


// ---------------------------------------------------------------------------
// B51: 00dd801 转义边界、位置映射、短正文误删/漏洗、嵌套结构与性能相邻反例（十一红）
// 全部经真实 ACP、AgentSession、RunManager、前端 applyEvent，不简化形态、不改原有语料。
// 覆盖：长正文 B49 误删（1）、Windows 路径过度解码误删（2）、Unicode 编码字面反斜线漏洗（3）、
// 纯字符串 JSON 文本新回归误删（4）、非 input 纯字符串字段 title/elicitation 漏洗（5–6）、
// 纯字符串重发增量补洗漏洗（7）、反斜线邻接引号位置映射丢失终点（8）、重叠误命中步进跳过（9）、
// 正常换行字段触发重建误否决致截断长正文泄出（10）、级联 \u005c 二次方分配退化（11）。
// ---------------------------------------------------------------------------

async function runB51PooledTitleOrElicitation(input: {
  before: Array<{ messageId?: string; text: string }>;
  title?: string;
  rawInput?: unknown;
  elicitationMessage?: string;
}) {
  const { resolveAcpElicitation } = await import("../src/core/acp-runtime.ts");
  const dir = mkdtempSync(join(tmpdir(), "orbit-b51-pooled-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const sessionStore = new SessionStore(dir);
  const transcripts = new TerminalTranscriptStore();
  sessionStore.save("codebuddy", "conv", "writer", {
    agentId: "writer", runtime: "codebuddy", sessionId: "existing-session",
    runCount: 1, lastRunAt: "2026-12-01T00:00:00.000Z",
  });
  const events: RuntimeEvent[] = [];
  const snapshots: Array<{
    at: string;
    pending: ReturnType<AgentSession["pendingPermissions"]>;
    frontend: AppState["pendingPermissions"];
    pendingPermissions: ReturnType<AgentSession["pendingPermissions"]>;
    frontendPermissions: AppState["pendingPermissions"];
    pendingElicitations: ReturnType<AgentSession["pendingElicitations"]>;
    frontendElicitations: AppState["pendingElicitations"];
  }> = [];
  let frontend: AppState = {
    ...emptyAppState(), conversation: { id: "conv", name: "snapshot", interactionMode: "direct" },
  };
  let session!: AgentSession;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const snapshot = (at: string) => snapshots.push({
    at,
    pending: structuredClone(session.pendingPermissions()),
    frontend: structuredClone(frontend.pendingPermissions),
    pendingPermissions: structuredClone(session.pendingPermissions()),
    frontendPermissions: structuredClone(frontend.pendingPermissions),
    pendingElicitations: structuredClone(session.pendingElicitations()),
    frontendElicitations: structuredClone(frontend.pendingElicitations),
  });
  const unsubscribe = eventBus.subscribe((event) => {
    events.push(structuredClone(event));
    frontend = applyEvent(frontend, event);
    if (event.type === "terminal.chunk") transcripts.append(event.agentId, event.text);
    if (
      event.type === "permission.requested"
      || event.type === "permission.resolved"
      || event.type === "elicitation.requested"
      || event.type === "elicitation.resolved"
    ) {
      snapshot(event.type);
    }
    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") finish();
  });
  const connector: AcpConnector = (options, notify) => ({
    pid: 1,
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    hasSession: (id) => id === "existing-session",
    newSession: async () => { throw new Error("unexpected newSession"); },
    loadSession: async () => { throw new Error("unexpected loadSession"); },
    resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    setConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => undefined,
    close: () => undefined,
    prompt: async () => {
      for (const chunk of input.before) {
        notify({
          sessionId: "existing-session",
          update: {
            sessionUpdate: "agent_message_chunk", messageId: chunk.messageId,
            content: { type: "text", text: chunk.text },
          },
        });
      }
      if (input.elicitationMessage !== undefined) {
        options.flushProducedAnswer?.();
        const elicitation = resolveAcpElicitation(
          {
            sessionId: "existing-session",
            requestId: "b51-el",
            mode: "form",
            message: input.elicitationMessage,
            requestedSchema: { type: "object", properties: {} },
          } as never,
          {
            ...options,
            requestElicitation: options.requestElicitation
              ? (req) => options.requestElicitation!(
                redactElicitationAgainstProducedText(req, options.producedAnswerText?.() ?? ""),
              )
              : undefined,
          },
        );
        void elicitation.catch(() => undefined);
      } else {
        const permission = resolveAcpPermission({
          sessionId: "existing-session",
          toolCall: {
            toolCallId: "b51-perm",
            title: input.title ?? "确认执行",
            kind: "execute",
            rawInput: input.rawInput,
          },
          options: [
            { optionId: "allow", name: "允许", kind: "allow_once" },
            { optionId: "reject", name: "拒绝", kind: "reject_once" },
          ],
        }, options, CODEBUDDY_ACP);
        void permission.catch(() => undefined);
      }
      snapshot("before-prompt-return");
      return { stopReason: "end_turn" };
    },
  });
  session = new AgentSession({
    id: "writer", label: "Writer", cwd: dir,
    runtime: { kind: "codebuddy", run: (options) => runAcp(options, CODEBUDDY_ACP, connector) },
    eventBus, sessionStore, conversationId: "conv",
  });
  session.start();
  const manager = new RunManager({
    conversationId: "conv", messages, eventBus, agents: { get: () => session },
    buildPrompt: (_agentId, prompt) => prompt, onRunCompleted: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
    await Promise.race([
      finished,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("B51 pooled chain did not settle")), 5_000); }),
    ]);
    const stored = messages.get(run.resultMessageId);
    assert.ok(stored);
    return {
      stored, events, snapshots,
      pending: session.pendingPermissions(),
      frontend: frontend.pendingPermissions,
      pendingPermissions: session.pendingPermissions(),
      frontendPermissions: frontend.pendingPermissions,
      pendingElicitations: session.pendingElicitations(),
      frontendElicitations: frontend.pendingElicitations,
      transcripts: transcripts.all(),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    manager.dispose();
    unsubscribe();
    session.stop();
    transcripts.dispose();
  }
}

test("[B51.1] 长正文含字面反斜线加 n，不能误删审批字段里真正的换行", async () => {
  const body = "> LITERAL" + String.fromCharCode(92) + "nSENTINEL";
  const description = "> LITERAL\nSENTINEL";
  assert.ok(body.length >= 8);
  assert.notEqual(body, description, "real newline is a distinct string from literal backslash-n");
  assert.equal(JSON.parse('"' + body + '"'), description);
  const rawInput = { description };
  const result = await runB45ProducedPermission(body, rawInput);
  for (const copy of b44PermissionInputCopies(result)) {
    assert.equal(JSON.parse(copy.text!).description, description, copy.field + ": long literal-escape body must not delete a distinct real newline field");
    assert.equal(copy.text, JSON.stringify(rawInput), copy.field + ": normal input must stay byte-for-byte intact");
  }
});

test("[B51.2] 短正文 est 与 Windows 路径 C:\\test：不能把字面反斜线加 t 误解成 tab 边界后切坏路径", async () => {
  const body = "est";
  const path = "C:\\test";
  assert.equal(path.length, 7);
  assert.equal(path.includes("\t"), false, "rawInput path has a literal backslash followed by t, not a tab");
  const rawInput = { path };
  const result = await runB35PooledPermission({
    approve: true,
    before: [{ messageId: "body", text: body }], rawInput,
  });
  assertB26Outcome(result, "ok");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 1);
  assert.deepEqual(result.sequence, ["body", "permission.requested:1"]);
  const copies = [
    ...requested.map((event, index) => ({
      field: "events." + index + ".permission.input", text: event.permission.input,
    })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".input", text: pending.input,
      })),
      ...entry.frontend.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".input", text: pending.input,
      })),
    ]),
  ];
  assert.equal(copies.length, 5);
  for (const copy of copies) {
    assert.equal(JSON.parse(copy.text!).path, path, copy.field + ": literal backslash-t in a Windows path must not be decoded into a tab word boundary");
    assert.equal(copy.text, JSON.stringify(rawInput), copy.field + ": normal path must remain byte-for-byte intact");
  }
});

test("[B51.3] 短正文含字面反斜线加 n 且审批字段用合法 Unicode 转义复制：不得漏洗", async () => {
  const body = "> " + String.fromCharCode(92) + "n";
  const description = "\\u003e\\u0020\\u005cn";
  assert.equal(body.length, 4);
  assert.equal(JSON.parse('"' + description + '"'), body, "the Unicode escape decodes to the exact produced body");
  const result = await runB45ProducedPermission(body, { description });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    text: JSON.parse('"' + JSON.parse(copy.text!).description + '"') as string,
  }));
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "a valid Unicode-escaped copy of a literal-backslash short body must be scrubbed");
});

test("[B51.4] 纯字符串 JSON 文本里的正常换行字段，不能被字面反斜线加 n 的短正文误删", async () => {
  const body = "> " + String.fromCharCode(92) + "n";
  const actual = "> \n";
  const rawInput = JSON.stringify({ description: actual });
  assert.equal(typeof rawInput, "string");
  assert.equal(JSON.parse(rawInput).description, actual);
  assert.notEqual(actual, body);
  const result = await runB45ProducedPermission(body, rawInput);
  for (const copy of b44PermissionInputCopies(result)) {
    assert.equal(JSON.parse(copy.text!).description, actual, copy.field + ": a JSON string field holding a real newline is not a copy of literal backslash-n");
    assert.equal(copy.text, rawInput, copy.field + ": preserve the JSON-serialized string byte-for-byte");
  }
});

test("[B51.5] 审批标题 title 原样复制字面反斜线加 n 的短正文：不得漏洗", async () => {
  const body = "> " + String.fromCharCode(92) + "n";
  const result = await runB51PooledTitleOrElicitation({
    before: [{ messageId: "body", text: body }],
    title: body,
    rawInput: { ok: 1 },
  });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const requested = result.events.filter((event) => event.type === "permission.requested");
  assert.equal(requested.length, 2);
  const titleCopies = [
    ...requested.map((event, index) => ({
      field: "events." + index + ".permission.title", text: event.permission.title,
    })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pendingPermissions.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".title", text: pending.title,
      })),
      ...entry.frontendPermissions.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".title", text: pending.title,
      })),
    ]),
  ];
  assert.equal(titleCopies.length, 8);
  assert.deepEqual(b28LeakPaths(titleCopies, [body]), [], "plain string permission.title has no JSON transport layer and must scrub the literal body");
});

test("[B51.6] 交互请求 elicitation.message 原样复制字面反斜线加 n 的短正文：不得漏洗", async () => {
  const body = "> " + String.fromCharCode(92) + "n";
  const result = await runB51PooledTitleOrElicitation({
    before: [{ messageId: "body", text: body }],
    elicitationMessage: body,
  });
  assertB26Outcome(result, "intercepted", "delivery_guard");
  const requested = result.events.filter((event) => event.type === "elicitation.requested");
  assert.equal(requested.length, 2);
  const messageCopies = [
    ...requested.map((event, index) => ({
      field: "events." + index + ".elicitation.message", text: event.elicitation.message,
    })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pendingElicitations.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".message", text: pending.message,
      })),
      ...entry.frontendElicitations.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".message", text: pending.message,
      })),
    ]),
  ];
  assert.equal(messageCopies.length, 8);
  assert.deepEqual(b28LeakPaths(messageCopies, [body]), [], "plain string elicitation.message has no JSON transport layer and must scrub the literal body");
});

test("[B51.7] 纯字符串 input 含两段正文，后到达的字面反斜线短正文在重发增量补洗中不得漏洗", async () => {
  const firstBody = "> FIRST-BODY-SENTINEL";
  const lateBody = "> " + String.fromCharCode(92) + "n";
  const rawInput = `${firstBody} | ${lateBody}`;
  const result = await runB35PooledPermission({
    before: [{ messageId: "b1", text: firstBody }],
    after: [{ messageId: "b2", text: lateBody }],
    rawInput,
  });
  const requested = assertB35GuardLifecycle(result);
  const postDecision = {
    last: requested.at(-1),
    snapshot: result.snapshots.filter((entry) => entry.at === "permission.requested").at(-1),
  };
  assert.deepEqual(b28LeakPaths(postDecision, ["FIRST-BODY-SENTINEL", lateBody]), [], "incremental republish on a plain string input must preserve transportLayers=0 and scrub the late literal body");
});

test("[B51.8] 末尾带字面反斜线的短正文紧邻引号边界：位置映射丢失终点不能导致漏洗", async () => {
  const body = "> " + String.fromCharCode(92);
  const description = `${body}"ok"`;
  assert.equal(body.length, 3);
  assert.equal(description, '> \\"ok"');
  const result = await runB45ProducedPermission(body, { description });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    text: JSON.parse(copy.text!).description as string,
  }));
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "folding an adjacent escaped quote in the final view must not erase the match end offset");
  for (const copy of decodedCopies) {
    assert.ok(copy.text.endsWith('"ok"'), copy.field + ": adjacent normal quoted text must survive");
  }
});

test("[B51.9] 短正文非边界误命中与后续合法整词命中重叠时，步进不能跳过合法副本", async () => {
  const body = "> >";
  const description = "foo> > >";
  assert.equal(body.length, 3);
  const result = await runB45ProducedPermission(body, { description });
  const decodedCopies = b44PermissionInputCopies(result).map((copy) => ({
    field: copy.field,
    text: JSON.parse(copy.text!).description as string,
  }));
  assert.deepEqual(b28LeakPaths(decodedCopies, [body]), [], "rejecting a non-boundary hit must advance by 1 rather than skipping an overlapping boundary copy");
  for (const copy of decodedCopies) {
    assert.equal(copy.text, "foo> ［内容未交付］", copy.field + ": only the standalone copy after the space boundary should be replaced");
  }
});

test("[B51.10] 正常换行字段与后到字面反斜线短正文共存时，不能错误否决截断长正文的重建清洗", async () => {
  const firstBody = "> FIRST-BODY-SENTINEL";
  const lateShort = "> " + String.fromCharCode(92) + "n";
  const lateLong = "> SECOND-BODY-SENTINEL-TAIL-LONG-ENOUGH";
  const rawInput = {
    note: "> \n",
    first: firstBody,
    pad: "p".repeat(425),
    second: lateLong,
  };
  assert.ok(JSON.stringify(rawInput).length > 500);
  const result = await runB35PooledPermission({
    before: [{ messageId: "b1", text: firstBody }],
    after: [
      { messageId: "b2", text: lateShort },
      { messageId: "b3", text: lateLong },
    ],
    rawInput,
  });
  assertB38PostDecisionClean(result, "SECOND-BODY");
});

test("[B51.11] 5 KB 级联 Unicode 反斜线转义：逐层解码位置映射不得退化为二次方分配", async () => {
  const { buildPermissionInput } = await import("../src/core/acp-runtime.ts");
  const body = "> 短文";
  const rawInput = { description: "\\u005c" + "u005c".repeat(1000) };
  const inputLength = JSON.stringify(rawInput).length;
  assert.equal(inputLength, 5_025);
  const result = await runB35PooledPermission({
    before: [{ messageId: "body", text: body }], rawInput,
  });
  b44PermissionInputCopies(result);
  const originalFrom = Array.from;
  const originalMap = Array.prototype.map;
  let spanSlots = 0;
  let formatted: ReturnType<typeof buildPermissionInput> | undefined;
  try {
    Array.from = (function (this: unknown, ...args: unknown[]) {
      const source = args[0] as { length?: unknown } | null;
      if (source && typeof source === "object" && Object.keys(source).length === 1
        && typeof source.length === "number" && source.length > 500) {
        spanSlots += source.length;
      }
      return Reflect.apply(originalFrom, this, args);
    }) as typeof Array.from;
    Array.prototype.map = function (this: unknown[], ...args: unknown[]) {
      if (this.length > 500) spanSlots += this.length;
      return Reflect.apply(originalMap, this, args);
    } as typeof Array.prototype.map;
    formatted = buildPermissionInput(rawInput, [body]);
  } finally {
    Array.from = originalFrom;
    Array.prototype.map = originalMap;
  }
  assert.ok(formatted);
  assert.equal(formatted.redacted, false);
  assert.ok(spanSlots <= inputLength * 32, "quadratic decode span budget exceeded: " + spanSlots + " slots for " + inputLength + " input characters");
});

// C. 派活与回执
// ---------------------------------------------------------------------------

const ROUTER_AGENTS: readonly AgentProfile[] = [
  { id: "solution", name: "Codex", runtime: "codex", cwd: "/tmp", systemPrompt: "design" },
  { id: "implementation", name: "CodeBuddy", runtime: "codebuddy", cwd: "/tmp", systemPrompt: "build" },
  { id: "verification", name: "DeepSeek-Harness", runtime: "dsh", cwd: "/tmp", systemPrompt: "verify" },
  { id: "reviewer", name: "Muse", runtime: "claude-code", cwd: "/tmp", systemPrompt: "review" },
];

function createRouter(options: {
  mode?: InteractionMode;
  lastDirectAgentId?: AgentId;
  maxRouteDepth?: number;
  failFor?: Set<AgentId>;
  unavailable?: Set<AgentId>;
} = {}) {
  const runs: Array<{ agentId: AgentId; runId: string }> = [];
  const systemMessages: string[] = [];
  const routeStates: MessageRouteState[] = [];
  const receipts: SeatDeliveryReceipt[][] = [];
  const state: { mode: InteractionMode; lastDirectAgentId?: AgentId } = {
    mode: options.mode ?? "collaborative",
    lastDirectAgentId: options.lastDirectAgentId,
  };
  const router = new MessageRouter({
    availableAgents: ROUTER_AGENTS,
    maxRouteDepth: options.maxRouteDepth ?? 10,
    getInteractionMode: () => state.mode,
    getLastDirectAgentId: () => state.lastDirectAgentId,
    setLastDirectAgentId: (agentId) => { state.lastDirectAgentId = agentId; },
    createSystemMessage(content) {
      systemMessages.push(content);
      return { id: `sys-${systemMessages.length}`, kind: "system", content, createdAt: new Date().toISOString() };
    },
    startAgentRun(agentId) {
      if (options.failFor?.has(agentId)) throw new Error("会话不可用");
      const runId = `run-${agentId}-${runs.length + 1}`;
      runs.push({ agentId, runId });
      return runId;
    },
    markMessageRouted(_id, routeState) { routeStates.push(routeState); },
    recordSeatReceipts(_id, seatReceipts) { receipts.push(seatReceipts); },
    canAcceptRun: (agentId) => !options.unavailable?.has(agentId),
  });
  return { router, runs, systemMessages, routeStates, receipts, state };
}

function userMessage(content: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    kind: "user",
    content,
    createdAt: new Date().toISOString(),
    status: "sent",
    ...overrides,
  };
}

test("[C1] @user 收尾标记：不派发、不回执、不判 blocked", () => {
  const { router, routeStates, receipts } = createRouter({ mode: "supervised" });
  router.process({ ...userMessage("@user: 本轮收尾。"), kind: "agent", agentId: "supervisor" });
  assert.deepEqual(routeStates, ["ignored"]);
  assert.deepEqual(receipts.at(-1) ?? [], []);
});

test("[C2] 多席位指派：逐席位回执 + 各自 runId", () => {
  const { router, runs, receipts } = createRouter();
  router.process(userMessage("@Codex: 设计；@Muse: 复核 @DeepSeek-Harness: 实现"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution", "reviewer", "verification"]);
  const merged = receipts.at(-1) ?? [];
  assert.deepEqual(merged.map((r) => r.state), ["dispatched", "dispatched", "dispatched"]);
  // 真断言 runId：每个席位的回执必须指向它自己的运行，不能互相串。
  assert.deepEqual(merged.map((r) => r.runId), runs.map((run) => run.runId));
});

test("[C3] 省略冒号的连写：未送达席位逐个留原因", () => {
  const { router, runs, receipts } = createRouter();
  router.process(userMessage("@Codex @Muse @DeepSeek-Harness: 按分工干活"));
  assert.deepEqual(runs.map((run) => run.agentId), ["verification"]);
  const merged = receipts.at(-1) ?? [];
  for (const name of ["Codex", "Muse"]) {
    assert.equal(merged.find((r) => r.name === name)?.state, "not_delivered");
  }
});

test("[C4] 单席位启动失败：其它席位照常，失败席位留原因", () => {
  const { router, runs, receipts } = createRouter({ failFor: new Set<AgentId>(["reviewer"]) });
  router.process(userMessage("@Codex: 设计；@Muse: 复核"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  assert.equal(receipts.at(-1)?.find((r) => r.name === "Muse")?.state, "not_delivered");
});

test("[C5] 会话不可用的席位在派发前判未送达", () => {
  const { router, runs, receipts } = createRouter({ unavailable: new Set<AgentId>(["reviewer"]) });
  router.process(userMessage("@Codex: 设计；@Muse: 复核"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  assert.equal(receipts.at(-1)?.find((r) => r.name === "Muse")?.state, "not_delivered");
});

test("[C6] 前席位空任务、后席位有任务：两个席位都留回执", () => {
  // 原形态：`@Codex:@Muse: 干活` —— Codex 后面没有任务内容，
  // 解析阶段就会因「空任务」整体不派发；但两个已知席位都必须有回执。
  const { router, runs, receipts, routeStates } = createRouter();
  router.process(userMessage("@Codex:@Muse: 干活"));
  assert.equal(runs.length, 0, "an empty assignment blocks the whole message");
  const merged = receipts.at(-1) ?? [];
  assert.deepEqual(merged.map((r) => r.name).sort(), ["Codex", "Muse"]);
  assert.ok(merged.every((r) => r.state === "blocked"));
  assert.deepEqual(routeStates, ["blocked"]);

  // 反向：前有任务、后为空，同样整体拦住（不能只派前半句）。
  const reverse = createRouter();
  reverse.router.process(userMessage("@Codex:@Muse:"));
  assert.equal(reverse.runs.length, 0);
  assert.deepEqual((reverse.receipts.at(-1) ?? []).map((r) => r.name).sort(), ["Codex", "Muse"]);
});

test("[C7] 普通对话多席位：每个席位留 blocked 回执", () => {
  const { router, runs, receipts, routeStates } = createRouter({ mode: "direct" });
  router.process(userMessage("@Codex: 设计；@Muse: 复核"));
  assert.equal(runs.length, 0);
  assert.deepEqual(routeStates, ["blocked"]);
  assert.deepEqual((receipts.at(-1) ?? []).map((r) => r.state), ["blocked", "blocked"]);
});

test("[C8] 沿用上一位员工且正文提到他：回执单条且与提示一致", () => {
  const { router, runs, receipts, systemMessages } = createRouter({ mode: "direct", lastDirectAgentId: "solution" });
  router.process(userMessage("继续做，另外 @Codex 之前那份结论保留。"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  assert.deepEqual((receipts.at(-1) ?? []).map((r) => [r.name, r.state]), [["Codex", "dispatched"]]);
  assert.ok(!systemMessages.some((text) => text.includes("没有跟冒号")));
});

test("[C9] 显式写不存在的名字：不回退给上一位", () => {
  const { router, runs, receipts, routeStates } = createRouter({ mode: "direct", lastDirectAgentId: "solution" });
  router.process(userMessage("@Ghost: 复核"));
  assert.equal(runs.length, 0);
  assert.deepEqual(routeStates, ["blocked"]);
  assert.deepEqual((receipts.at(-1) ?? []).map((r) => r.state), ["unresolved"]);
});

test("[C10] 路由深度上限：逐席位留痕", () => {
  const { router, runs, receipts } = createRouter({ maxRouteDepth: 2 });
  router.process({ ...userMessage("@Muse: 复核"), kind: "agent", agentId: "solution", routeDepth: 2 });
  assert.equal(runs.length, 0);
  assert.ok((receipts.at(-1) ?? [])[0]?.reason?.includes("路由深度"));
});

test("[C11] @user 与真实指派混写：只派发真实席位", () => {
  const { router, runs, receipts } = createRouter();
  router.process(userMessage("@Codex: 复核\n\n@user: 收尾"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  assert.deepEqual((receipts.at(-1) ?? []).map((r) => r.name), ["Codex"]);
});

// ---------------------------------------------------------------------------
// D. 运行链
// ---------------------------------------------------------------------------

function acpStub(promptImpl: (emit: (text: string) => void) => unknown) {
  let currentOptions: unknown;
  const connector = (runOptions: unknown, _onSessionUpdate: unknown) => {
    currentOptions = runOptions;
    const emit = (text: string) => (currentOptions as { onOutput?: (t: string) => void }).onOutput?.(text);
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => promptImpl(emit),
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    } as never;
  };
  return connector as never;
}

/**
 * 让给定文本成为**最终答案**（走 session/update 的 agent_message 分片通道），
 * 而不是 stderr/onOutput 事件——正文路径与事件路径必须分开测。
 */
function acpStubWithAnswer(answer: string) {
  let onSessionUpdate: ((notification: unknown) => void) | null = null;
  const connector = (runOptions: unknown, update: unknown) => {
    onSessionUpdate = update as (notification: unknown) => void;
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => {
        onSessionUpdate?.({
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
        });
        return { stopReason: "end_turn" };
      },
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    } as never;
  };
  return connector as never;
}

/** 答案通道 + 输出通道诊断：验证「诊断不是错误」的真实链。 */
function acpStubWithDiagnostics(diagnostic: string, answer: string) {
  let currentOptions: unknown;
  let update: ((notification: unknown) => void) | null = null;
  const connector = (runOptions: unknown, onUpdate: unknown) => {
    currentOptions = runOptions;
    update = onUpdate as (notification: unknown) => void;
    return {
      pid: 1,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      newSession: async () => ({ sessionId: "s1" }),
      prompt: async () => {
        (currentOptions as { onOutput?: (t: string) => void }).onOutput?.(diagnostic);
        update?.({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } });
        return { stopReason: "end_turn" };
      },
      cancel: async () => undefined,
      close: () => undefined,
      setConfigOption: async () => ({ configOptions: [] }),
      hasSession: () => true,
      connectionGeneration: 1,
      loadSession: async () => { throw new Error("unexpected loadSession"); },
      resumeSession: async () => { throw new Error("unexpected resumeSession"); },
    } as never;
  };
  return connector as never;
}


/** 只驱动结算（不走 ACP）的 harness：验证落盘结果。 */
function createSettleHarness(send: () => Promise<RunResult>) {
  const messages = new MessageStore();
  const eventBus = new EventBus();
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => ({ send: () => send(), interrupt: () => true }) },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  return { manager, messages };
}

const ACP_DEFINITION = {
  kind: "codex",
  displayName: "Codex",
  buildCommand: () => ({ file: "codex", args: [] as string[] }),
} as never;

test("[D1] 真实 runAcp：stderr 上出现策略拦截 → terminalFailure=cyber_policy", async () => {
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub((emit) => { emit(CYBER_POLICY_MESSAGE); return { stopReason: "end_turn" }; }),
  );
  const failure = await handle.terminalFailure;
  assert.equal(failure?.reason, "cyber_policy");
});

test("[D2] 真实 runAcp：最终正文整段是策略拦截告知 → ACP 层不再据此造终态", async () => {
  // 结构约定：ACP 层只从结构化事件产出终态，**不扫描最终答案正文**。
  // 正文内容不产生 terminalFailure；整条链仍按交付事实判 ok。
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStubWithAnswer(CYBER_POLICY_MESSAGE),
  );
  assert.equal(await handle.terminalFailure, null, "ACP must not derive a terminal failure from answer text");
  assert.equal((await handle.result).trim(), CYBER_POLICY_MESSAGE);
});

test("[D3] 真实 runAcp：正常报告引用历史策略拦截（经最终正文通道）→ terminalFailure=null", async () => {
  // 之前用 emit() 把报告塞进 stderr 通道，那是「事件」，不是最终正文；
  // 这里必须走答案通道，否则测不到「正文引用」这条路径。
  const report = ["复核结论：通过。", "", `> ${CYBER_POLICY_MESSAGE}`, "", "那是旧记录；本轮正常完成。"].join("\n");
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStubWithAnswer(report),
  );
  assert.equal(await handle.terminalFailure, null);
  assert.equal((await handle.result).trim(), report);
});

test("[D4] 整链联调：cyber_policy → intercepted，不发 run.completed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-corpus-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const events: string[] = [];
  eventBus.subscribe((event) => events.push(event.type));
  const runtime: AgentRuntime = {
    kind: "codex",
    run(_options: AgentRuntimeRunOptions) {
      return {
        process: { kill() {}, pid: 1, interrupt() {} },
        result: Promise.resolve("这一轮看起来正常的一段说明。"),
        sessionId: Promise.resolve("s1"),
        terminalFailure: Promise.resolve({ reason: "cyber_policy", message: CYBER_POLICY_MESSAGE }),
      };
    },
  };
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
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => { followups += 1; },
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  assert.ok(!events.includes("run.completed"));
  assert.equal(followups, 0);
  manager.dispose();
});

test("[D5] 异常分支：prompt 抛 cyber_policy → 结算仍判 intercepted（不是 model_error）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-corpus-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub(() => { throw Object.assign(new Error("turn aborted"), { code: "cyber_policy" }); }),
  );
  const runtime: AgentRuntime = {
    kind: "codex",
    run: () => handle,
  };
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
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const stored = messages.get(run.resultMessageId);
  // 1 的要求：异常路径也不能把 cyber_policy 写成普通 model_error。
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "cyber_policy");
  manager.dispose();
});

test("[D6] policy_filtered 经真实 ACP 终态转换后整链保持 intercepted", async () => {
  // 关键差别：真正驱动 runAcp（异常里带 error.data.error.code），由 ACP 自己
  // 转成 terminalFailure。之前手工塞 terminalFailure，等于绕过了转换本身。
  const dir = mkdtempSync(join(tmpdir(), "orbit-corpus-"));
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const handle = runAcp(
    { agentId: "w", prompt: "x", cwd: "/tmp" } as never,
    ACP_DEFINITION,
    acpStub(() => {
      throw Object.assign(new Error("blocked"), {
        data: { error: { code: "policy_filtered", message: "blocked by policy" } },
      });
    }),
  );
  const runtime: AgentRuntime = { kind: "codex", run: () => handle };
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
  const manager = new RunManager({
    conversationId: "conv",
    messages,
    eventBus,
    agents: { get: () => session },
    buildPrompt: (_a, p) => p,
    onRunCompleted: () => {},
  });
  const run = manager.enqueue("writer", "复核", userMessage("@Writer: 复核"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const stored = messages.get(run.resultMessageId);
  assert.equal(stored?.runOutcome, "intercepted");
  assert.equal(stored?.runOutcomeDetail?.reason, "policy_filtered");
  manager.dispose();
});

// ---------------------------------------------------------------------------
// E. 监督可用性
// ---------------------------------------------------------------------------

function createChannelWatch(opts: {
  statuses?: Record<AgentId, AgentStatus>;
  enqueue?: (eventBus: EventBus) => void;
  conversationId?: string;
  onAvailabilityChange?: (availability: { available: boolean; state: string }) => void;
}) {
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const statuses = opts.statuses ?? { supervisor: "idle" };
  const agentRegistry = {
    ids: () => Object.keys(statuses),
    has: (id: string) => id in statuses,
    get: (id: string) => ({ getStatus: () => statuses[id] }),
  };
  const runManager = {
    hasQueuedRuns: () => false,
    enqueue: opts.enqueue
      ? () => (opts.enqueue as (bus: EventBus) => void)(eventBus)
      : () => undefined,
  };
  const profiles: AgentProfile[] = [{
    id: "supervisor",
    name: "Supervisor",
    runtime: "codex",
    cwd: "/tmp",
    systemPrompt: "supervise",
    triggers: { onUnassignedMessage: true, onAgentBlocked: true, onRunFailed: true, debounceMs: 0 },
  }];
  const service = new ChannelWatchService(
    opts.conversationId ?? "conv",
    agentRegistry as never,
    runManager as never,
    messages,
    eventBus,
    profiles,
    undefined,
    opts.onAvailabilityChange as never,
  );
  return { service, eventBus };
}

/** 带调用计数的监督上下文（用于验证「不该触发时不触发」）。 */
function createChannelWatchWithCounter() {
  const eventBus = new EventBus();
  const messages = new MessageStore();
  const enqueues: AgentId[] = [];
  const agentRegistry = {
    ids: () => ["supervisor"],
    has: (id: string) => id === "supervisor",
    get: () => ({ getStatus: () => "idle" as const }),
  };
  const runManager = {
    hasQueuedRuns: () => false,
    enqueue: (agentId: AgentId) => { enqueues.push(agentId); return { id: "r" }; },
  };
  const profiles: AgentProfile[] = [{
    id: "supervisor",
    name: "Supervisor",
    runtime: "codex",
    cwd: "/tmp",
    systemPrompt: "supervise",
    triggers: { onUnassignedMessage: true, onAgentBlocked: true, debounceMs: 0 },
  }];
  const service = new ChannelWatchService(
    "conv",
    agentRegistry as never,
    runManager as never,
    messages,
    eventBus,
    profiles,
  );
  return { service, eventBus, enqueues };
}

function supervisedUser(): ChatMessage {
  return { ...userMessage("没人接活"), interactionMode: "supervised" };
}

test("[E1] 监督未注册 → not_registered 且不可用", () => {
  const { service, eventBus } = createChannelWatch({ statuses: { dev: "idle" } });
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  assert.equal(service.supervisionAvailability()?.state, "not_registered");
  assert.equal(service.supervisionAvailability()?.available, false);
  service.dispose();
});

test("[E2] 监督已停止 → stopped", () => {
  const { service, eventBus } = createChannelWatch({ statuses: { supervisor: "stopped" } });
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  assert.equal(service.supervisionAvailability()?.state, "stopped");
  service.dispose();
});

test("[E3] RunManager 内部处理失败（enqueue 正常返回 + 同步 run.failed）→ start_failed 不被 ready 覆盖", () => {
  const changes: Array<{ available: boolean; state: string }> = [];
  // 真实形态：RunManager.enqueue 内部把启动失败转成 run.failed 事件后正常返回，
  // 外层 catch 根本看不到异常。之前用「throw」模拟，测不到这条覆盖路径。
  const { service, eventBus } = createChannelWatch({
    enqueue: (bus) => bus.publish({
      type: "run.failed",
      conversationId: "conv",
      agentId: "supervisor",
      runId: "r1",
      error: "ACP process exited (code 1)",
    } as never),
    onAvailabilityChange: (change) => changes.push(change),
  });
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  const state = service.supervisionAvailability();
  assert.equal(state?.state, "start_failed");
  assert.equal(state?.available, false, "a run failed during enqueue must not be flipped back to ready");
  assert.deepEqual(changes.map((c) => c.state), ["start_failed"], "no ready event may follow the failure");
  service.dispose();
});

test("[E4] 异步 run.failed → start_failed 并广播", () => {
  const changes: Array<{ available: boolean; state: string }> = [];
  const { service, eventBus } = createChannelWatch({ onAvailabilityChange: (change) => changes.push(change) });
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  eventBus.publish({
    type: "run.failed",
    conversationId: "conv",
    agentId: "supervisor",
    runId: "r1",
    error: "监督模型不可用",
    runOutcome: "model_error",
  } as never);
  assert.equal(service.supervisionAvailability()?.state, "start_failed");
  assert.ok(changes.some((change) => change.available === false));
  service.dispose();
});

test("[E5] 成功后 run.completed → ready（可用性只由运行结果决定）", () => {
  const { service, eventBus } = createChannelWatch({});
  eventBus.publish({ type: "message.created", conversationId: "conv", message: supervisedUser() });
  eventBus.publish({
    type: "run.completed",
    conversationId: "conv",
    agentId: "supervisor",
    runId: "r1",
    resultMessageId: "m1",
  } as never);
  assert.equal(service.supervisionAvailability()?.available, true);
  service.dispose();
});

test("[E6] 跨会话：前端横幅不会被旧会话的监督事件改写", () => {
  // 服务侧隔离（事件不带本会话 id 就不处理）。
  const { service, eventBus } = createChannelWatch({ conversationId: "conv-a" });
  eventBus.publish({
    type: "run.failed",
    conversationId: "conv-b",
    agentId: "supervisor",
    runId: "r1",
    error: "别的会话失败",
  } as never);
  assert.equal(service.supervisionAvailability(), null);
  service.dispose();

  // 前端横幅：必须真的走 applyEvent，且会话不匹配时丢弃。
  const base: AppState = {
    ...emptyAppState(),
    workspace: { id: "ws", name: "w", path: "/tmp" },
    conversation: { id: "conv-a", name: "A", interactionMode: "supervised" },
  };
  const fromOther = applyEvent(base, {
    type: "supervision.updated",
    workspaceId: "ws",
    conversationId: "conv-b",
    availability: {
      available: false,
      state: "start_failed",
      message: "别的会话失败",
      agentId: "supervisor",
      updatedAt: new Date().toISOString(),
      skippedCount: 1,
    },
  } as never);
  assert.equal(fromOther.supervision ?? null, null, "a stale conversation's banner update must be dropped");

  const fromSelf = applyEvent(base, {
    type: "supervision.updated",
    workspaceId: "ws",
    conversationId: "conv-a",
    availability: {
      available: false,
      state: "start_failed",
      message: "本会话失败",
      agentId: "supervisor",
      updatedAt: new Date().toISOString(),
      skippedCount: 1,
    },
  } as never);
  assert.equal(fromSelf.supervision?.state, "start_failed", "the banner must actually render for this conversation");
});

// ---------------------------------------------------------------------------

/** 前端状态最小骨架（只填 applyEvent 需要的字段）。 */
function emptyAppState(): AppState {
  return {
    workspace: { id: "", name: "", path: "" },
    conversation: { id: "", name: "", interactionMode: "direct" },
    agents: [],
    messages: [],
    messageHistory: { hasOlderMessages: false, olderCursor: null },
    terminal: {},
    runningSummaries: [],
    runtimeAvailability: [],
    pendingPermissions: [],
    pendingElicitations: [],
    agentModelStates: {},
    agentCommands: {},
    supervision: null,
  };
}

function conversationOf(id: string): Conversation {
  return {
    id,
    workspaceId: "ws",
    name: "历史会话",
    createdAt: "2026-12-07T00:00:00.000Z",
    lastOpenedAt: "2026-12-07T00:00:00.000Z",
  };
}

/**
 * 可移植历史 fixture：真实会话消息已导出到 tests/fixtures/，不再依赖本机
 * ~/.orbit 目录（换机器/换 CI 也必须跑，不许 skip）。
 */
function loadFixture(name: string): ChatMessage[] {
  const path = join(import.meta.dirname, "fixtures", name);
  const raw = JSON.parse(readFileSync(path, "utf8")) as { messages: ChatMessage[] };
  return raw.messages;
}

/**
 * B52：审批请求发出**之后**正文才到达时的补洗。
 *
 * 时序：首版 input 在正文到达前就已构造（此时无副本可洗是正常的），
 * 正文随后到达 → 已发出的 pending / 重发都必须补洗干净。
 * 语料里没有这组形态：既有用例的正文都在审批前就位。
 */
async function runB52LateBody(
  body: string,
  rawInput: unknown,
  label: string,
) {
  const result = await runB35PooledPermission({
    before: [{ messageId: "intro", text: "先说明一下" }],
    after: [{ messageId: "body", text: body }],
    rawInput,
  });
  const inputs = [
    ...result.events
      .filter((event) => event.type === "permission.requested")
      .map((event, index) => ({
        field: "events." + index + ".permission.input",
        text: String(event.permission.input ?? ""),
      })),
    ...result.snapshots.flatMap((entry, index) => [
      ...entry.pending.map((pending, item) => ({
        field: "snapshots." + index + ".pending." + item + ".input",
        text: String(pending.input ?? ""),
      })),
      ...entry.frontend.map((pending, item) => ({
        field: "snapshots." + index + ".frontend." + item + ".input",
        text: String(pending.input ?? ""),
      })),
    ]),
  ].filter((copy) => copy.text.length > 0);
  assert.ok(inputs.length > 0, label + ": 必须观察到实际 input");
  for (const copy of inputs) {
    assert.equal(
      copy.text.includes(body),
      false,
      copy.field + ": " + label + " —— 正文在审批之后到达，pending 与重发都必须补洗干净",
    );
  }
}

test("[B52.1] 正文在审批之后到达：纯文本正文的副本仍须补洗", async () => {
  const body = "> AFTER-PLAIN-SENTINEL";
  await runB52LateBody(body, { description: body }, "late plain body");
});

test("[B52.2] 正文在审批之后到达：含字面反斜线加 n 的正文副本仍须补洗", async () => {
  const body = "> AFTER" + String.fromCharCode(92) + "nTAIL";
  assert.equal(body.length, 12);
  assert.equal(JSON.parse('"' + body + '"').length, 11);
  await runB52LateBody(body, { description: body }, "late literal-backslash body");
});

/** 语料自检：拦截告知原文与独立判定口径必须一致（防止语料本身漂移）。 */
test("[语料自检] 策略拦截原文能被独立判定识别", () => {
  assert.ok(isStandaloneInterceptionText(CYBER_POLICY_MESSAGE));
});
