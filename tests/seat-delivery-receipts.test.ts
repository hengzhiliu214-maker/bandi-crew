import assert from "node:assert/strict";
import test from "node:test";

import { MessageRouter } from "../src/core/message-router.ts";
import { findBareMentions, routeMention } from "../src/core/mention-router.ts";
import type {
  AgentId,
  AgentProfile,
  ChatMessage,
  InteractionMode,
  MessageRouteState,
  SeatDeliveryReceipt,
} from "../src/shared/types.ts";

/**
 * 地基二：派活逐席位回执。
 *
 * 先查清「为什么只认带冒号的后一个名字」：指派标记正则是
 *   @([^\s@:：]+)\s*(?::|：)
 * 名称里带 `@` 与冒号都不行，所以 `@Codex @Muse @DeepSeek-Harness: 干活` 里
 * 只有紧跟冒号的最后一个名字成为标记，前面的 `@Codex`、`@Muse` 被当成正文
 * 静默丢掉——既没派发、也没提示。修复后：
 *  1. 不带冒号的点名被识别并逐个给出「未送达 + 原因」回执；
 *  2. 带冒号的多个席位逐个回执（已送达 / 未送达 / 无此席位 / 未派发）；
 *  3. 单个席位启动失败不会让别的席位静默失败。
 */

const agents: readonly AgentProfile[] = [
  { id: "solution", name: "Codex", runtime: "codex", cwd: "/tmp", systemPrompt: "design" },
  { id: "implementation", name: "CodeBuddy", runtime: "codebuddy", cwd: "/tmp", systemPrompt: "build" },
  { id: "verification", name: "DeepSeek-Harness", runtime: "dsh", cwd: "/tmp", systemPrompt: "verify" },
  { id: "reviewer", name: "Muse", runtime: "claude-code", cwd: "/tmp", systemPrompt: "review" },
];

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

function createRouter(options: {
  mode?: InteractionMode;
  maxRouteDepth?: number;
  failFor?: Set<AgentId>;
  unavailable?: Set<AgentId>;
  lastDirectAgentId?: AgentId;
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
    availableAgents: agents,
    maxRouteDepth: options.maxRouteDepth ?? 10,
    getInteractionMode: () => state.mode,
    getLastDirectAgentId: () => state.lastDirectAgentId,
    setLastDirectAgentId: (agentId) => { state.lastDirectAgentId = agentId; },
    createSystemMessage(content) {
      systemMessages.push(content);
      return { id: `sys-${systemMessages.length}`, kind: "system", content, createdAt: new Date().toISOString() };
    },
    startAgentRun(agentId) {
      if (options.failFor?.has(agentId)) {
        throw new Error("会话不可用");
      }
      const runId = `run-${agentId}-${runs.length + 1}`;
      runs.push({ agentId, runId });
      return runId;
    },
    markMessageRouted(_id, state) { routeStates.push(state); },
    recordSeatReceipts(_id, seatReceipts) { receipts.push(seatReceipts); },
    canAcceptRun: (agentId) => !options.unavailable?.has(agentId),
  });

  return { router, runs, systemMessages, routeStates, receipts, state };
}

// --- 解析层 -----------------------------------------------------------------

test("不带冒号的连写在解析层只认最后一个名字（问题根因）", () => {
  const result = routeMention("@Codex @Muse @DeepSeek-Harness: 干活", agents);
  assert.equal(result.kind, "assignments");
  if (result.kind === "assignments") {
    // 根因复现：只有带冒号的最后一个名字成为指派标记。
    assert.deepEqual(result.agentIds, ["verification"]);
    // 但不带冒号的点名不再凭空消失，全部进入解析结果备查。
    assert.deepEqual(result.seats.map((seat) => seat.name), ["DeepSeek-Harness"]);
  }
  const bare = findBareMentions("@Codex @Muse @DeepSeek-Harness: 干活", agents);
  assert.deepEqual(bare.map((mention) => mention.name), ["Codex", "Muse"]);
});

test("带冒号的多个席位按出现顺序逐个解析，未知名字与自身也保留", () => {
  const result = routeMention("@Codex: a；@Muse: b @Ghost: c", agents);
  assert.equal(result.kind, "assignments");
  if (result.kind === "assignments") {
    assert.deepEqual(result.agentIds, ["solution", "reviewer"]);
    assert.deepEqual(result.seats.map((seat) => [seat.name, seat.resolution]), [
      ["Codex", "assigned"],
      ["Muse", "assigned"],
      ["Ghost", "unknown"],
    ]);
  }
  // 员工自己 @ 自己不算指派，但席位仍要出现在回执里。
  const selfMention = routeMention("@Codex: 继续", agents, "solution");
  if (selfMention.kind === "none") {
    assert.deepEqual(selfMention.seats, [{ name: "Codex", agentId: "solution", resolution: "self" }]);
  } else {
    assert.fail("self mention must not route");
  }
});

// --- 路由层回执 -------------------------------------------------------------

test("一条消息 @ 多个带冒号席位：每个席位都有独立回执与运行 id", () => {
  const { router, runs, receipts, routeStates } = createRouter();
  router.process(message("@Codex: 设计；@Muse: 复核 @DeepSeek-Harness: 实现"));

  assert.deepEqual(runs.map((run) => run.agentId), ["solution", "reviewer", "verification"]);
  assert.deepEqual(routeStates, ["routed"]);
  const seatReceipts = receipts.at(-1) ?? [];
  assert.deepEqual(seatReceipts.map((receipt) => [receipt.name, receipt.state]), [
    ["Codex", "dispatched"],
    ["Muse", "dispatched"],
    ["DeepSeek-Harness", "dispatched"],
  ]);
  // 回执带回每个席位自己的运行 id，界面据此追到对应员工消息。
  assert.deepEqual(seatReceipts.map((receipt) => receipt.runId), runs.map((run) => run.runId));
});

test("省略冒号的连写不再静默漏触发：未派发席位逐个给出原因", () => {
  const { router, runs, receipts, systemMessages } = createRouter();
  router.process(message("@Codex @Muse @DeepSeek-Harness: 按分工干活"));

  // 只有带冒号的席位真的被派发。
  assert.deepEqual(runs.map((run) => run.agentId), ["verification"]);
  const seatReceipts = receipts.at(-1) ?? [];
  const byName = new Map(seatReceipts.map((receipt) => [receipt.name, receipt]));
  assert.equal(byName.get("DeepSeek-Harness")?.state, "dispatched");
  // 漏掉的两个席位必须可见，且说明原因（没写冒号）。
  for (const name of ["Codex", "Muse"]) {
    const receipt = byName.get(name);
    assert.ok(receipt, `${name} must keep a receipt`);
    assert.equal(receipt.state, "not_delivered");
    assert.ok(receipt.reason?.includes("冒号"), "reason must explain the missing colon");
  }
  assert.equal(seatReceipts.length, 3);
  // 界面上还要有一条系统提示，明确告诉用户该改写成 @名字: 再说；
  // 但它只提示「没写冒号」这次，不冒充「没收到」——收到的那位不在提示里。
  assert.equal(systemMessages.length, 1);
  assert.ok(systemMessages[0]?.includes("@Codex"));
  assert.ok(systemMessages[0]?.includes("@Muse"));
  assert.ok(!systemMessages[0]?.includes("DeepSeek-Harness"));
});

test("全部席位都没送达时整体 blocked，且每个席位都有回执", () => {
  const { router, runs, systemMessages, routeStates, receipts } = createRouter();
  router.process(message("@Codex @Muse @Ghost: 干活"));
  // 只有 Ghost 带冒号，但 Ghost 不存在 → 没有任何席位被派发。
  assert.equal(runs.length, 0);
  assert.deepEqual(routeStates, ["blocked"]);
  const seatReceipts = receipts.at(-1) ?? [];
  assert.deepEqual(seatReceipts.map((receipt) => [receipt.name, receipt.state]), [
    ["Ghost", "unresolved"],
    ["Codex", "not_delivered"],
    ["Muse", "not_delivered"],
  ]);
  assert.ok(systemMessages.length > 0, "nothing dispatched must surface a user-visible hint");
});

test("单个席位启动失败不会吞掉其它席位，失败的那个记为未送达", () => {
  const { router, runs, receipts, systemMessages } = createRouter({ failFor: new Set<AgentId>(["reviewer"]) });
  router.process(message("@Codex: 设计；@Muse: 复核"));

  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  const seatReceipts = receipts.at(-1) ?? [];
  const muse = seatReceipts.find((receipt) => receipt.name === "Muse");
  assert.equal(muse?.state, "not_delivered");
  assert.ok(muse?.reason?.includes("启动失败"));
  assert.equal(seatReceipts.find((receipt) => receipt.name === "Codex")?.state, "dispatched");
  // 失败原因不能只躺在回执里，还要有用户可见的系统消息。
  assert.ok(systemMessages.some((text) => text.includes("Muse")));
});

test("会话已停止的席位在派发前就判为未送达", () => {
  const { router, runs, receipts } = createRouter({ unavailable: new Set<AgentId>(["reviewer"]) });
  router.process(message("@Codex: 设计；@Muse: 复核"));
  assert.deepEqual(runs.map((run) => run.agentId), ["solution"]);
  const muse = receipts.at(-1)?.find((receipt) => receipt.name === "Muse");
  assert.equal(muse?.state, "not_delivered");
  assert.ok(muse?.reason?.includes("不可用"));
});

test("普通对话多席位被拦时，每个席位都有 blocked 回执而不是一句整体提示", () => {
  const { router, runs, receipts, routeStates } = createRouter({ mode: "direct" });
  router.process(message("@Codex: 设计；@Muse: 复核"));
  assert.equal(runs.length, 0);
  assert.deepEqual(routeStates, ["blocked"]);
  assert.deepEqual(receipts.at(-1)?.map((receipt) => [receipt.name, receipt.state]), [
    ["Codex", "blocked"],
    ["Muse", "blocked"],
  ]);
});

test("路由深度上限被拦时同样逐席位留痕", () => {
  const { router, runs, receipts } = createRouter({ maxRouteDepth: 2 });
  router.process(message("@Muse: 复核", { kind: "agent", agentId: "solution", routeDepth: 2 }));
  assert.equal(runs.length, 0);
  assert.equal(receipts.at(-1)?.[0]?.state, "blocked");
  assert.ok(receipts.at(-1)?.[0]?.reason?.includes("路由深度"));
});
