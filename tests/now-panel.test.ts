import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  NOW_STALE_AFTER_MS,
  computeLiveSeconds,
  deriveNowSummary,
  describeFailureBoundary,
  describeSendFacts,
  extractTaskSummaryFromMessages,
  findMissingLookupTargets,
  formatIdleDuration,
  formatNowDocumentTitle,
  formatNowDuration,
  formatStuckThreshold,
  normalizeNowSnapshot,
  resolveNowFreshness,
  resolveOutcomeBadge,
  resolvePhaseBadge,
  resolveRightPanelTab,
  resolveSeatLabel,
  resolveTaskSummary,
  sortNowRows,
  type NowContextLookup,
  type NowRow,
  type NowSnapshot,
} from "../src/ui/now-panel-model.ts";
import {
  NOW_POLL_INTERVAL_MS,
  NowFetchGeneration,
  NowPoller,
  type NowPollReason,
  type NowPollerTimers,
} from "../src/ui/now-panel-poller.ts";
import { NowPanelContent } from "../src/ui/NowPanel.tsx";
import type { ChatMessage } from "../src/shared/types.ts";

class FakeClock {
  nowMs = 1_700_000_000_000;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private nextId = 1;

  timersApi(): NowPollerTimers {
    return {
      now: () => this.nowMs,
      setTimeout: (fn, ms) => {
        const id = this.nextId++;
        this.timers.set(id, { at: this.nowMs + ms, fn });
        return id;
      },
      clearTimeout: (id) => {
        this.timers.delete(id as number);
      },
    };
  }

  advance(ms: number): void {
    const end = this.nowMs + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, timer] of this.timers) {
        if (timer.at <= end && (!next || timer.at < next.at)) {
          next = { id, ...timer };
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.nowMs = next.at;
      next.fn();
    }
    this.nowMs = end;
  }

  pendingCount(): number {
    return this.timers.size;
  }
}

test("NowPoller: 启动立即拉取，随后固定每 5 秒轮询（不依赖聊天消息）", () => {
  const clock = new FakeClock();
  const calls: Array<{ at: number; reason: NowPollReason }> = [];
  let poller!: NowPoller;
  poller = new NowPoller((reason) => {
    calls.push({ at: clock.nowMs, reason });
    const token = poller.onFetchStarted();
    poller.onFetchSettled(token);
  }, NOW_POLL_INTERVAL_MS, clock.timersApi());

  const startMs = clock.nowMs;
  poller.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reason, "poll");

  clock.advance(4_999);
  assert.equal(calls.length, 1);

  clock.advance(1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].at - startMs, 5_000);

  clock.advance(10_000);
  assert.equal(calls.length, 4);
  assert.equal(calls[2].at - startMs, 10_000);
  assert.equal(calls[3].at - startMs, 15_000);

  poller.dispose();
  assert.equal(clock.pendingCount(), 0);
  clock.advance(20_000);
  assert.equal(calls.length, 4);
});

test("NowPoller: 单次在途不叠发，在途期间手动刷新结算后立即补刷一次", () => {
  const clock = new FakeClock();
  const calls: Array<{ at: number; reason: NowPollReason }> = [];
  const pending: number[] = [];
  let poller!: NowPoller;
  poller = new NowPoller((reason) => {
    calls.push({ at: clock.nowMs, reason });
    pending.push(poller.onFetchStarted());
  }, 5_000, clock.timersApi());

  poller.start();
  assert.equal(calls.length, 1);

  // 请求挂起 12 秒不返回，也不应并发叠发
  clock.advance(12_000);
  assert.equal(calls.length, 1);

  // 在途期间点击手动刷新，记下补刷并在结算后立刻触发
  poller.refreshNow();
  assert.equal(calls.length, 1);

  poller.onFetchSettled(pending.shift()!);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].reason, "manual");

  poller.onFetchSettled(pending.shift()!);
  clock.advance(5_000);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].reason, "poll");

  poller.dispose();
});

test("NowFetchGeneration: 较旧请求晚到不得覆盖新代次", () => {
  const gen = new NowFetchGeneration();
  const first = gen.next();
  const second = gen.next();
  assert.equal(gen.isCurrent(first), false);
  assert.equal(gen.isCurrent(second), true);
});

test("normalizeNowSnapshot: 校验 /api/brain/now 契约并容错坏行", () => {
  assert.equal(normalizeNowSnapshot(null), null);
  assert.equal(normalizeNowSnapshot({ running: "bad", recentAbnormal: [] }), null);

  const snap = normalizeNowSnapshot({
    generatedAt: "2026-12-14T04:37:18.594Z",
    stuckAfterMs: 300000,
    running: [
      {
        workspaceId: "ws_1",
        conversationId: "conv_1",
        agentId: "solution",
        runId: "run_1",
        lifecycle: "running",
        phase: "tool",
        elapsedSeconds: 42.4,
        idleSeconds: 15,
        stuck: false,
        toolRunning: true,
        model: "gpt-5.3-codex",
      },
      { bad: true },
    ],
    recentAbnormal: [
      {
        workspaceId: "ws_2",
        conversationId: "conv_2",
        agentId: "qa",
        runId: "run_2",
        lifecycle: "terminal",
        phase: "unknown",
        elapsedSeconds: 18,
        idleSeconds: 600,
        stuck: false,
        toolRunning: false,
        outcome: "failed",
        reason: "超时退出",
      },
    ],
  });

  assert.ok(snap);
  assert.equal(snap.stuckAfterMs, 300_000);
  assert.equal(snap.running.length, 1);
  assert.equal(snap.running[0].elapsedSeconds, 42);
  assert.equal(snap.running[0].toolRunning, true);
  assert.equal(snap.running[0].model, "gpt-5.3-codex");
  assert.equal(snap.recentAbnormal.length, 1);
  assert.equal(snap.recentAbnormal[0].outcome, "failed");
  assert.equal(snap.recentAbnormal[0].reason, "超时退出");
});

test("normalizeNowSnapshot: 在跑和异常行展示通道/模型，不改原始 ID", () => {
  const model = '["workbuddy-cn","deepseek-v4.1-flash"]';
  const raw = {
    running: [{ runId: "a", model }, { runId: "b", model: "  gpt-6.3-astra[high] " }],
    recentAbnormal: [
      { runId: "c", model: '  [" other ", " model-v2 "]  ' },
      { runId: "d", model: ["vendor", "family", "variant"] },
    ],
  };
  const snap = normalizeNowSnapshot(raw);
  assert.ok(snap);
  assert.deepEqual(snap.running.map((row) => row.model), ["workbuddy-cn/deepseek-v4.1-flash", "gpt-6.3-astra[high]"]);
  assert.deepEqual(snap.recentAbnormal.map((row) => row.model), ["other/model-v2", "vendor/family/variant"]);
  assert.equal(raw.running[0].model, model);
});

test("normalizeNowSnapshot: 空值、坏 JSON 和无效数组不拼出错误型号，也不丢行", () => {
  const invalid = [undefined, null, "  ", '["cut",', "[]", '["a"," "]', '["a",null]', [["nested"]], {}, 42];
  const snap = normalizeNowSnapshot({
    running: invalid.map((model, i) => ({ runId: String(i), model })),
    recentAbnormal: [{ runId: "ok", model: "vendor/model" }],
  });
  assert.ok(snap);
  assert.deepEqual(snap.running.map((row) => row.model), invalid.map(() => undefined));
  assert.equal(snap.recentAbnormal[0].model, "vendor/model");
});

test("computeLiveSeconds: 员工沉默时在跑任务数字随时间推进，异常终态保持冻结", () => {
  const receivedAt = 1_000_000;
  assert.equal(computeLiveSeconds(12, receivedAt, receivedAt + 4_200, true), 16);
  assert.equal(computeLiveSeconds(12, receivedAt, receivedAt + 4_200, false), 12);
  assert.equal(computeLiveSeconds(null, receivedAt, receivedAt + 9_000, true), null);
  assert.equal(formatNowDuration(0), "0秒");
  assert.equal(formatNowDuration(65), "1分05秒");
  assert.equal(formatNowDuration(3665), "1时01分");
  assert.equal(formatIdleDuration(null), "暂无活动");
  assert.equal(formatStuckThreshold(300_000), "5 分钟");
});

test("resolveRightPanelTab 与席位/任务摘要解析: 绝不暴露 supervisor", () => {
  assert.equal(resolveRightPanelTab(null), "graph");
  assert.equal(resolveRightPanelTab("graph"), "graph");
  assert.equal(resolveRightPanelTab("now"), "now");
  assert.equal(resolveRightPanelTab("unknown"), "graph");

  const messages: ChatMessage[] = [
    {
      id: "m1",
      kind: "user",
      content: "@蔡一平: 修复现在看板的跨工作区统计\n第二行细节",
      createdAt: "2026-12-14T04:00:00.000Z",
      status: "sent",
    },
    {
      id: "m2",
      kind: "agent",
      agentId: "impl",
      runId: "run_impl_1",
      parentMessageId: "m1",
      content: "",
      createdAt: "2026-12-14T04:00:01.000Z",
      status: "running",
      runStatus: "running",
    },
  ];
  const summaries = extractTaskSummaryFromMessages(messages);
  assert.equal(summaries.run_impl_1, "修复现在看板的跨工作区统计");

  const lookup: NowContextLookup = {
    workspacesById: { ws_a: "主仓", ws_b: "插件仓" },
    conversationsByWorkspace: {
      ws_a: { conv_a: "日常排查" },
      ws_b: { conv_b: "跨工作区发布检查" },
    },
    agentsByWorkspace: {
      ws_a: { impl: "蔡一平" },
      ws_b: { qa: "田小坑" },
    },
    taskSummaryByRunId: summaries,
  };

  const supRow: NowRow = {
    workspaceId: "ws_a",
    conversationId: "conv_a",
    agentId: "supervisor",
    runId: "run_sup",
    lifecycle: "running",
    phase: "waiting_approval",
    elapsedSeconds: 30,
    idleSeconds: 25,
    stuck: false,
    toolRunning: false,
  };
  assert.equal(resolveSeatLabel(supRow, lookup), "监工");
  assert.equal(resolvePhaseBadge(supRow).label, "等待审批");

  const crossRow: NowRow = {
    workspaceId: "ws_b",
    conversationId: "conv_b",
    agentId: "qa",
    runId: "run_qa_2",
    lifecycle: "running",
    phase: "model",
    elapsedSeconds: 10,
    idleSeconds: 4,
    stuck: false,
    toolRunning: false,
  };
  assert.equal(resolveSeatLabel(crossRow, lookup), "田小坑");
  assert.equal(resolveTaskSummary(crossRow, lookup), "跨工作区发布检查");
});

test("findMissingLookupTargets: 按缺失 ID 去重补拉跨工作区元数据", () => {
  const rows: NowRow[] = [
    {
      workspaceId: "ws_new",
      conversationId: "conv_new",
      agentId: "worker_1",
      runId: "run_x",
      lifecycle: "running",
      phase: "model",
      elapsedSeconds: 5,
      idleSeconds: 5,
      stuck: false,
      toolRunning: false,
    },
  ];
  const emptyLookup: NowContextLookup = {
    workspacesById: {},
    conversationsByWorkspace: {},
    agentsByWorkspace: {},
    taskSummaryByRunId: {},
  };
  const first = findMissingLookupTargets(rows, emptyLookup, {
    workspaceIds: new Set(),
    agentKeys: new Set(),
    conversationKeys: new Set(),
  });
  assert.deepEqual(first.missingWorkspaceIds, ["ws_new"]);
  assert.deepEqual(first.agentWorkspaceIds, ["ws_new"]);
  assert.deepEqual(first.conversationWorkspaceIds, ["ws_new"]);

  const second = findMissingLookupTargets(rows, emptyLookup, {
    workspaceIds: new Set(first.missingWorkspaceIds),
    agentKeys: new Set(first.agentKeys),
    conversationKeys: new Set(first.conversationKeys),
  });
  assert.deepEqual(second.missingWorkspaceIds, []);
  assert.deepEqual(second.agentWorkspaceIds, []);
  assert.deepEqual(second.conversationWorkspaceIds, []);
});

test("NowPanelContent 渲染: 空状态明确提示「现在没有在跑的任务」", () => {
  const emptySnapshot: NowSnapshot = {
    generatedAt: "2026-12-14T04:40:00.000Z",
    stuckAfterMs: 300_000,
    running: [],
    recentAbnormal: [],
  };
  const html = renderToStaticMarkup(
    createElement(NowPanelContent, {
      snapshot: emptySnapshot,
      receivedAtMs: 1_000_000,
      nowMs: 1_000_000,
      loading: false,
      refreshing: false,
      error: null,
      refreshError: null,
      lookup: {
        workspacesById: {},
        conversationsByWorkspace: {},
        agentsByWorkspace: {},
        taskSummaryByRunId: {},
      },
      onManualRefresh: () => {},
      onOpenConversation: () => {},
    }),
  );

  assert.ok(html.includes("现在没有在跑的任务"), "空状态必须明确写清「现在没有在跑的任务」");
  assert.ok(html.includes("执行 0"));
  assert.ok(html.includes("排队 0"));
  assert.ok(html.includes("取消中 0"));
  assert.ok(html.includes("近 1 小时异常 0"));
});

test("NowPanelContent 渲染: 跨工作区在跑任务 + 卡住红标 + 工具进行中 + 近 1 小时异常", () => {
  const snapshot: NowSnapshot = {
    generatedAt: "2026-12-14T04:45:00.000Z",
    stuckAfterMs: 300_000,
    running: [
      {
        workspaceId: "ws_alpha",
        conversationId: "conv_1",
        agentId: "solution",
        runId: "run_alpha_1",
        lifecycle: "running",
        phase: "tool",
        elapsedSeconds: 120,
        idleSeconds: 45,
        stuck: false,
        toolRunning: true,
        model: "gpt-5.3-codex",
      },
      {
        workspaceId: "ws_beta",
        conversationId: "conv_2",
        agentId: "supervisor",
        runId: "run_beta_2",
        lifecycle: "running",
        phase: "model",
        elapsedSeconds: 380,
        idleSeconds: 320,
        stuck: true,
        toolRunning: false,
      },
    ],
    recentAbnormal: [
      {
        workspaceId: "ws_gamma",
        conversationId: "conv_3",
        agentId: "qa",
        runId: "run_gamma_3",
        lifecycle: "terminal",
        phase: "unknown",
        elapsedSeconds: 54,
        idleSeconds: 900,
        stuck: false,
        toolRunning: false,
        model: "claude-sonnet-4-6",
        outcome: "failed",
        reason: "构建命令返回非零退出码",
      },
    ],
  };

  const lookup: NowContextLookup = {
    workspacesById: { ws_alpha: "核心后端", ws_beta: "前端面板", ws_gamma: "回归测试仓" },
    conversationsByWorkspace: {
      ws_alpha: { conv_1: "排查跑批耗时" },
      ws_beta: { conv_2: "协同推进看板验收" },
      ws_gamma: { conv_3: "夜间回归验证" },
    },
    agentsByWorkspace: {
      ws_alpha: { solution: "蔡一平" },
      ws_gamma: { qa: "田小坑" },
    },
    taskSummaryByRunId: {},
  };

  // 模拟距上次轮询过去 3 秒且员工沉默：在跑任务数字应推进 +3 秒
  const html = renderToStaticMarkup(
    createElement(NowPanelContent, {
      snapshot,
      receivedAtMs: 2_000_000,
      nowMs: 2_003_000,
      loading: false,
      refreshing: false,
      error: null,
      refreshError: null,
      lookup,
      onManualRefresh: () => {},
      onOpenConversation: () => {},
    }),
  );

  // 跨工作区席位/工作区/模型/摘要/时长/卡住红标/工具状态全部可见
  assert.ok(html.includes("蔡一平"));
  assert.ok(html.includes("核心后端"));
  assert.ok(html.includes("gpt-5.3-codex"));
  assert.ok(html.includes("排查跑批耗时"));
  assert.ok(html.includes("2分03秒"), "在跑任务已跑时长应从 120 秒推进到 123 秒");
  assert.ok(html.includes("48秒"), "在跑任务距最后活动应从 45 秒推进到 48 秒");
  assert.ok(html.includes("工具进行中"));

  // 卡住红标 + 监工（严禁暴露内部名 supervisor）
  assert.ok(html.includes("监工"));
  assert.ok(!html.includes("supervisor"), "UI 文本不得暴露内部名 supervisor");
  assert.ok(html.includes("nowStuckBadge"));
  assert.ok(html.includes(">卡住<"));
  assert.ok(html.includes("6分23秒"), "卡住任务已跑时长应从 380 秒推进到 383 秒");

  // 近 1 小时异常（终态已跑时长不递增，保持 54 秒）
  assert.ok(html.includes("近 1 小时异常（1）"));
  assert.ok(html.includes("田小坑"));
  assert.ok(html.includes("已失败"));
  assert.ok(html.includes("构建命令返回非零退出码"));
  assert.ok(html.includes("54秒"));
  assert.ok(!html.includes("run_alpha_1"), "UI 文本不得暴露内部 runId");
});

// ---------- 终止闸：待裁定提示 ----------

test("[NP-GATE-1] 待决卡渲染：显示阶段、触发原因、轮次/探针余额", () => {
  const snapshot = {
    generatedAt: "2026-12-14T00:00:00.000Z",
    stuckAfterMs: 300_000,
    running: [],
    recentAbnormal: [],
    pendingCards: [{
      stage: "stage-synthetic",
      status: "decision_required",
      triggeredAt: "2026-12-14T00:00:00.000Z",
      reasons: ["相邻探针 6/6 已用尽", "轮次 3/3"],
      rounds: { used: 3, limit: 3 },
      probes: { used: 6, limit: 6 },
      acknowledgedAt: null,
    }],
  };
  const html = renderToStaticMarkup(
    createElement(NowPanelContent, {
      snapshot: snapshot as never, receivedAtMs: Date.parse(snapshot.generatedAt), nowMs: Date.parse(snapshot.generatedAt),
      loading: false, refreshing: false, error: null, refreshError: null,
      lookup: { workspacesById: {}, conversationsByWorkspace: {}, agentsByWorkspace: {}, taskSummaryByRunId: {} }, onManualRefresh: () => {}, onOpenConversation: () => {},
    }),
  );
  assert.match(html, /待裁定/);
  assert.match(html, /stage-synthetic/);
  assert.match(html, /相邻探针 6\/6 已用尽/);
  assert.match(html, /轮次 3\/3/);
  assert.match(html, /探针 6\/6/);
});

test("[NP-GATE-2] 无待决卡时不渲染该区块", () => {
  const snapshot = {
    generatedAt: "2026-12-14T00:00:00.000Z", stuckAfterMs: 300_000,
    running: [], recentAbnormal: [], pendingCards: [],
  };
  const html = renderToStaticMarkup(
    createElement(NowPanelContent, {
      snapshot: snapshot as never, receivedAtMs: Date.parse(snapshot.generatedAt), nowMs: Date.parse(snapshot.generatedAt),
      loading: false, refreshing: false, error: null, refreshError: null,
      lookup: { workspacesById: {}, conversationsByWorkspace: {}, agentsByWorkspace: {}, taskSummaryByRunId: {} }, onManualRefresh: () => {}, onOpenConversation: () => {},
    }),
  );
  assert.equal(html.includes("nowPendingCard"), false);
});

test("[NP-GATE-3] normalizeNowSnapshot 容错：缺 pendingCards 不报错", () => {
  const snapshot = normalizeNowSnapshot({ running: [], recentAbnormal: [] });
  assert.ok(snapshot);
  assert.deepEqual(snapshot!.pendingCards, []);
});

test("Antigravity pending tool must not obscure approval, input or cancellation", () => {
  const row: NowRow = {
    workspaceId: "ws", conversationId: "conv", agentId: "google", agentLabel: "Antigravity",
    model: "gemini-4-neon", runId: "run", lifecycle: "running", phase: "waiting_approval",
    elapsedSeconds: 1, idleSeconds: 1, stuck: false, toolRunning: true,
  };
  for (const [lifecycle, phase, label] of [
    ["running", "waiting_approval", "等待审批"],
    ["running", "waiting_input", "等待输入"],
    ["cancelling", "tool", "取消中"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(NowPanelContent, {
      snapshot: { generatedAt: new Date().toISOString(), stuckAfterMs: 300000,
        running: [{ ...row, lifecycle, phase }], recentAbnormal: [] },
      receivedAtMs: 1, nowMs: 1, loading: false, refreshing: false, error: null, refreshError: null,
      lookup: { workspacesById: {}, conversationsByWorkspace: {}, agentsByWorkspace: {}, taskSummaryByRunId: {} },
      onManualRefresh: () => {}, onOpenConversation: () => {},
    }));
    assert.ok(html.includes("Antigravity") && html.includes("gemini-4-neon"));
    assert.ok(html.includes(label), label);
    assert.doesNotMatch(html, /工具进行中/);
  }
});


// ---------- 可信首屏：合成快照 ----------

const fullNoRequestLookup: NowContextLookup = {
  workspacesById: { ws_a: "甲区", ws_b: "乙区" },
  conversationsByWorkspace: { ws_a: { conv_a: "甲会话" }, ws_b: { conv_b: "乙会话" } },
  agentsByWorkspace: { ws_a: { shared: "甲区同名席位" }, ws_b: { shared: "乙区同名席位" } },
  taskSummaryByRunId: {},
};

function rowFixture(overrides: Partial<NowRow> = {}): NowRow {
  return {
    workspaceId: "ws_a",
    conversationId: "conv_a",
    agentId: "shared",
    runId: "run_1",
    lifecycle: "running",
    phase: "model",
    elapsedSeconds: 60,
    idleSeconds: 10,
    stuck: false,
    toolRunning: false,
    pendingApprovals: [],
    pendingInputs: [],
    ...overrides,
  };
}

test("[NOW-TRUTH-1] 执行/排队/取消中分开计数，等待按请求集合而非 phase 计数", () => {
  const snapshot: NowSnapshot = {
    generatedAt: "2026-12-16T04:00:00.000Z",
    stuckAfterMs: 300_000,
    running: [
      rowFixture({
        runId: "run_exec", lifecycle: "running", phase: "waiting_input",
        pendingApprovals: ["p1", "p2", "p2"], pendingInputs: ["e1"],
      }),
      rowFixture({ runId: "run_stuck", lifecycle: "running", phase: "model", stuck: true, elapsedSeconds: 400 }),
      rowFixture({ runId: "run_queue", lifecycle: "queued", phase: "unknown", elapsedSeconds: null, idleSeconds: null, queuePosition: 1, queuedSeconds: 120 }),
      rowFixture({ runId: "run_cancel", lifecycle: "cancelling", phase: "tool", elapsedSeconds: 30 }),
    ],
    unknown: [],
    recentAbnormal: [],
    pendingCards: [],
  };
  const summary = deriveNowSummary(snapshot);
  assert.equal(summary.executing, 2, "只有 lifecycle=running 计入执行，排队/取消中不得混入");
  assert.equal(summary.queued, 1);
  assert.equal(summary.cancelling, 1);
  assert.equal(summary.stuck, 1);
  assert.equal(summary.pendingApprovalRequests, 2, "按请求 ID 去重，不按 phase");
  assert.equal(summary.pendingInputRequests, 1);

  // 解决输入后，同一 run 仍有 2 个审批请求：审批计数不因 phase 改变而漏报。
  const afterResolve: NowSnapshot = {
    ...snapshot,
    running: [
      rowFixture({ runId: "run_exec", lifecycle: "running", phase: "waiting_input", pendingApprovals: ["p1", "p2"], pendingInputs: [] }),
    ],
  };
  assert.equal(deriveNowSummary(afterResolve).pendingApprovalRequests, 2);
  assert.equal(deriveNowSummary(afterResolve).pendingInputRequests, 0);
});

test("[NOW-TRUTH-2] 旧协议缺请求集合时计数为未知，不造绿色 0", () => {
  const legacy = rowFixture({ pendingApprovals: undefined, pendingInputs: undefined });
  const summary = deriveNowSummary({
    generatedAt: "2026-12-16T04:00:00.000Z", stuckAfterMs: 300_000,
    running: [legacy], unknown: [], recentAbnormal: [], pendingCards: [],
  });
  assert.equal(summary.pendingApprovalRequests, null);
  assert.equal(summary.pendingInputRequests, null);
  const html = renderToStaticMarkup(createElement(NowPanelContent, {
    snapshot: { generatedAt: "2026-12-16T04:00:00.000Z", stuckAfterMs: 300_000, running: [legacy], unknown: [], recentAbnormal: [], pendingCards: [] },
    receivedAtMs: 1_000_000, nowMs: 1_000_000, loading: false, refreshing: false, error: null, refreshError: null,
    lookup: fullNoRequestLookup, onManualRefresh: () => {}, onOpenConversation: () => {},
  }));
  assert.ok(html.includes("等你审批 未知"));
  assert.ok(html.includes("等你输入 未知"));
});

test("[NOW-TRUTH-3] 卡住置顶，其次待人处理、取消中、排队位置、其余运行", () => {
  const rows = [
    rowFixture({ runId: "normal-long", lifecycle: "running", elapsedSeconds: 900, agentId: "a1" }),
    rowFixture({ runId: "queue-2", lifecycle: "queued", queuePosition: 2, elapsedSeconds: null, agentId: "a2" }),
    rowFixture({ runId: "cancel", lifecycle: "cancelling", elapsedSeconds: 200, agentId: "a3" }),
    rowFixture({ runId: "wait", lifecycle: "running", pendingApprovals: ["p1"], elapsedSeconds: 10, agentId: "a4" }),
    rowFixture({ runId: "queue-1", lifecycle: "queued", queuePosition: 1, elapsedSeconds: null, agentId: "a5" }),
    rowFixture({ runId: "stuck-short", lifecycle: "running", stuck: true, elapsedSeconds: 5, agentId: "a6" }),
  ];
  assert.deepEqual(sortNowRows(rows).map((row) => row.runId), [
    "stuck-short", "wait", "cancel", "queue-1", "queue-2", "normal-long",
  ]);
});

test("[NOW-TRUTH-4] 跨工作区不借名：缺失席位只显示本区 ID/待加载", () => {
  // 甲区没有 shared 的配置名；乙区有同名 shared。甲区行绝不能显示乙区名字。
  const row = rowFixture({ workspaceId: "ws_a", agentId: "shared", agentLabel: undefined });
  const label = resolveSeatLabel(row, {
    workspacesById: {},
    conversationsByWorkspace: {},
    agentsByWorkspace: { ws_b: { shared: "乙区同名席位" } },
    taskSummaryByRunId: {},
  });
  assert.ok(!label.includes("乙区同名席位"), "不得借用其他工作区的席位名");
  assert.ok(label.includes("shared") && label.includes("名称待加载"));
  // 本区名称存在时正常使用
  assert.equal(resolveSeatLabel(row, fullNoRequestLookup), "甲区同名席位");
});

test("[NOW-TRUTH-5] normalize 保留服务端全量卡详情、unknown、发送事实与 health", () => {
  const snap = normalizeNowSnapshot({
    generatedAt: "2026-12-16T04:00:00.000Z",
    stuckAfterMs: 300000,
    running: [{
      workspaceId: "ws_a", conversationId: "conv_a", agentId: "shared", runId: "run_exec",
      lifecycle: "running", phase: "waiting_input", elapsedSeconds: 5, idleSeconds: 2, stuck: false, toolRunning: false,
      pendingApprovals: ["p1", "p2"], pendingInputs: ["e1"],
      queuedAt: "2026-12-16T03:59:00.000Z", queuedSeconds: 12, queuePosition: 2,
      toolSeconds: 30, longTool: false,
    }],
    unknown: [{
      workspaceId: "ws_b", conversationId: "conv_b", agentId: "shared", runId: "run_unknown",
      lifecycle: "terminal", phase: "model", elapsedSeconds: null, idleSeconds: null, stuck: false, toolRunning: false,
      outcome: "unknown", unknownSince: "2026-12-16T03:00:00.000Z", reasonCode: "restart_unknown",
    }],
    recentAbnormal: [{
      workspaceId: "ws_b", conversationId: "conv_b", agentId: "shared", runId: "run_failed",
      lifecycle: "terminal", phase: "unknown", elapsedSeconds: 4, idleSeconds: 9, stuck: false, toolRunning: false,
      outcome: "failed", reasonCode: "before_send", promptCalls: 0, bindingChanged: true, reason: "准备失败",
    }],
    pendingCards: [{
      cardId: "stage-full", stage: "stage-full", status: "decision_required", acceptanceRevision: 3, baseline: "deafae2",
      requiredItems: [
        { id: "A", statement: "必过项甲", evidence: "测试甲" },
        { id: "B", statement: "必过项乙", evidence: "测试乙" },
      ],
      outOfScope: ["不做额度采样"],
      rounds: [{ round: 3, candidate: "cand-3", closed: ["A"], stillFailing: ["B"], recordedAt: "2026-12-16T03:50:00.000Z" }],
      findings: [{ id: "F1", acceptanceItemId: "B", suggestedLevel: "P0", impact: "阻断", evidence: "日志", status: "open", createdAt: "2026-12-16T03:49:00.000Z" }],
      budget: { rounds: { used: 3, limit: 3 }, probes: { used: 6, limit: 6 } },
      pending: {
        triggeredAt: "2026-12-16T03:55:00.000Z",
        reasons: [{ code: "trusted_p0", detail: "未解决的 P0：F1" }],
        acknowledgedAt: "2026-12-16T03:56:00.000Z",
        acknowledgedBy: "muse",
      },
      canContinue: false,
      blockedReason: { code: "GATE_DECISION_REQUIRED", message: "阶段待 Muse 裁定" },
      recheckScope: ["B"],
    }, {
      cardId: "stage-missing-budget", stage: "stage-missing-budget", status: "decision_required",
      requiredItems: [], outOfScope: [], rounds: [], findings: [], pending: { reasons: [{ detail: "仅原因" }] },
    }],
    health: {
      monitor: { ticks: 9, failures: 3, lastTickAt: "2026-12-16T04:00:00.000Z", lastSuccessAt: "", degraded: true },
      events: { pending: 2, failures: 1, overflow: 1, badLines: 0, blocked: true },
      log: { enabled: true, writable: false, failures: 4, lastWriteAt: null },
    },
  });
  assert.ok(snap);
  assert.deepEqual(snap!.running[0].pendingApprovals, ["p1", "p2"]);
  assert.deepEqual(snap!.running[0].pendingInputs, ["e1"]);
  assert.equal(snap!.running[0].queuePosition, 2);
  assert.equal(snap!.running[0].queuedSeconds, 12);
  assert.equal(snap!.unknown!.length, 1);
  assert.equal(snap!.unknown![0].unknownSince, "2026-12-16T03:00:00.000Z");
  assert.equal(snap!.recentAbnormal[0].reasonCode, "before_send");
  assert.equal(snap!.recentAbnormal[0].promptCalls, 0);
  assert.equal(snap!.recentAbnormal[0].bindingChanged, true);
  const card = snap!.pendingCards![0];
  assert.equal(card.cardId, "stage-full");
  assert.equal(card.acceptanceRevision, 3);
  assert.equal(card.baseline, "deafae2");
  assert.equal(card.requiredItems.length, 2);
  assert.equal(card.requiredItems[1].evidence, "测试乙");
  assert.deepEqual(card.outOfScope, ["不做额度采样"]);
  assert.equal(card.roundHistory.length, 1);
  assert.equal(card.roundHistory[0].stillFailing[0], "B");
  assert.equal(card.findings[0].suggestedLevel, "P0");
  assert.equal(card.pending!.reasons[0].code, "trusted_p0");
  assert.equal(card.pending!.acknowledgedBy, "muse");
  assert.equal(card.canContinue, false);
  assert.equal(card.blockedReason!.code, "GATE_DECISION_REQUIRED");
  assert.deepEqual(card.recheckScope, ["B"]);
  // 缺预算字段保留 null，不填 0。
  assert.deepEqual(snap!.pendingCards![1].rounds, { used: null, limit: null });
  assert.equal(snap!.health!.monitor.degraded, true);
  assert.equal(snap!.health!.events.pending, 2);
  assert.equal(snap!.health!.log.writable, false);
});

test("[NOW-TRUTH-6] SSR 合成快照：计数、卡住置顶、队列、分责、待裁定全量详情", () => {
  const snapshot: NowSnapshot = normalizeNowSnapshot({
    generatedAt: "2026-12-16T04:00:00.000Z",
    stuckAfterMs: 300000,
    running: [
      {
        workspaceId: "ws_a", conversationId: "conv_a", agentId: "shared", runId: "run_normal",
        lifecycle: "running", phase: "model", elapsedSeconds: 50, idleSeconds: 5, stuck: false, toolRunning: false,
        pendingApprovals: [], pendingInputs: [], agentLabel: "甲区同名席位", workspaceName: "甲区",
        taskSummary: "普通运行",
      },
      {
        workspaceId: "ws_a", conversationId: "conv_a", agentId: "shared", runId: "run_stuck",
        lifecycle: "running", phase: "model", elapsedSeconds: 400, idleSeconds: 320, stuck: true, toolRunning: false,
        pendingApprovals: ["p1", "p2"], pendingInputs: ["e1"], agentLabel: "甲区同名席位", workspaceName: "甲区",
        taskSummary: "卡住的运行",
      },
      {
        workspaceId: "ws_b", conversationId: "conv_b", agentId: "shared", runId: "run_queue",
        lifecycle: "queued", phase: "unknown", elapsedSeconds: null, idleSeconds: null, stuck: false, toolRunning: false,
        pendingApprovals: [], pendingInputs: [], queuedAt: "2026-12-16T03:58:00.000Z", queuedSeconds: 120, queuePosition: 2,
        agentLabel: "乙区同名席位", workspaceName: "乙区", taskSummary: "排队的运行",
      },
      {
        workspaceId: "ws_b", conversationId: "conv_b", agentId: "shared", runId: "run_cancel",
        lifecycle: "cancelling", phase: "tool", elapsedSeconds: 30, idleSeconds: 2, stuck: false, toolRunning: false,
        pendingApprovals: [], pendingInputs: [], agentLabel: "乙区同名席位", workspaceName: "乙区", taskSummary: "取消中的运行",
      },
    ],
    unknown: [{
      workspaceId: "ws_b", conversationId: "conv_b", agentId: "shared", runId: "run_unknown",
      lifecycle: "terminal", phase: "model", elapsedSeconds: null, idleSeconds: null, stuck: false, toolRunning: false,
      outcome: "unknown", unknownSince: "2026-12-16T03:00:00.000Z", agentLabel: "乙区同名席位", workspaceName: "乙区",
      taskSummary: "重启前的运行",
    }],
    recentAbnormal: [{
      workspaceId: "ws_a", conversationId: "conv_a", agentId: "shared", runId: "run_before",
      lifecycle: "terminal", phase: "unknown", elapsedSeconds: 4, idleSeconds: 9, stuck: false, toolRunning: false,
      outcome: "failed", reasonCode: "before_send", promptCalls: 0, bindingChanged: true, reason: "准备失败",
      agentLabel: "甲区同名席位", workspaceName: "甲区", taskSummary: "发送前中止的任务", model: "gpt-test",
    }, {
      workspaceId: "ws_a", conversationId: "conv_a", agentId: "shared", runId: "run_unknown_send",
      lifecycle: "terminal", phase: "unknown", elapsedSeconds: 4, idleSeconds: 9, stuck: false, toolRunning: false,
      outcome: "failed", reasonCode: "send_unknown", promptCalls: 1, reason: "发送未知",
      agentLabel: "甲区同名席位", workspaceName: "甲区", taskSummary: "结果待核的任务",
    }],
    pendingCards: [{
      cardId: "stage-full", stage: "stage-full", status: "decision_required", acceptanceRevision: 3, baseline: "deafae2",
      requiredItems: [{ id: "A", statement: "必过项甲", evidence: "测试甲" }, { id: "B", statement: "必过项乙", evidence: "测试乙" }],
      outOfScope: ["不做额度采样"],
      rounds: [{ round: 3, candidate: "cand-3", closed: ["A"], stillFailing: ["B"], recordedAt: "2026-12-16T03:50:00.000Z" }],
      findings: [{ id: "F1", acceptanceItemId: "B", suggestedLevel: "P0", impact: "阻断", evidence: "日志证据", status: "open", createdAt: "2026-12-16T03:49:00.000Z" }],
      budget: { rounds: { used: 3, limit: 3 }, probes: { used: 6, limit: 6 } },
      pending: { triggeredAt: "2026-12-16T03:55:00.000Z", reasons: [{ code: "trusted_p0", detail: "未解决的 P0：F1" }], acknowledgedAt: "2026-12-16T03:56:00.000Z", acknowledgedBy: "muse" },
      canContinue: false, blockedReason: { code: "GATE_DECISION_REQUIRED", message: "阶段待 Muse 裁定" }, recheckScope: ["B"],
    }],
    health: {
      monitor: { ticks: 9, failures: 3, lastTickAt: "2026-12-16T04:00:00.000Z", lastSuccessAt: "", degraded: true },
      events: { pending: 2, failures: 1, overflow: 1, badLines: 0, blocked: true },
      log: { enabled: true, writable: false, failures: 4, lastWriteAt: null },
    },
  })!;
  const html = renderToStaticMarkup(createElement(NowPanelContent, {
    snapshot, receivedAtMs: 1_000_000, nowMs: 1_000_000,
    loading: false, refreshing: false, error: null, refreshError: null,
    lookup: fullNoRequestLookup, onManualRefresh: () => {}, onOpenConversation: () => {},
  }));

  assert.ok(html.includes("执行 2"), "只有 2 条 lifecycle=running，不是 running.length=4");
  assert.ok(html.includes("排队 1"));
  assert.ok(html.includes("取消中 1"));
  assert.ok(html.includes("卡住 1"));
  assert.ok(html.includes("等你审批 2 项"));
  assert.ok(html.includes("等你输入 1 项"));
  assert.ok(html.includes("待 Muse 裁定 1 张"));
  assert.ok(html.includes("重启待核 1"));
  assert.ok(html.includes("近 1 小时异常 2"));
  assert.ok(html.includes("等你审批 ×2"));
  assert.ok(html.includes("等你输入 ×1"));
  assert.ok(html.includes("排队第 2 位"));
  assert.ok(html.includes("已排 2分00秒"));
  assert.ok(html.includes("入队≈"));
  assert.ok(html.includes("取消中：已请求停止"));
  // 卡住行在普通行前
  assert.ok(html.indexOf("卡住的运行") < html.indexOf("普通运行"), "卡住必须置顶");
  // 待裁定卡全量详情
  for (const text of ["stage-full", "必过项甲", "必过项乙", "测试甲", "测试乙", "不做额度采样", "F1", "P0", "阻断", "日志证据",
    "验收线修订", "deafae2", "能否续派", "不可以", "GATE_DECISION_REQUIRED", "阶段待 Muse 裁定", "trusted_p0", "未解决的 P0：F1", "muse", "裁定限定复验项"]) {
    assert.ok(html.includes(text), `待裁定卡详情缺少：${text}`);
  }
  // unknown 单列 + failed 边界
  assert.ok(html.includes("重启待核（1）"));
  assert.ok(html.includes("不是失败也不是完成"));
  assert.ok(html.includes("原因码：未记录（不推断）"));
  assert.ok(html.includes("发送前中止"));
  assert.ok(html.includes("原因码 before_send"));
  assert.ok(html.includes("本地 prompt 调用 0 次"));
  assert.ok(html.includes("不代表对方未收到任何字节"));
  assert.ok(html.includes("结果待核"));
  assert.ok(html.includes("原因码 send_unknown"));
  assert.ok(html.includes("本地 prompt 调用 1 次"));
  assert.ok(html.includes("外部效果未知"));
  assert.doesNotMatch(html, /<button[^>]*>[^<]*重派/);
  // 监控降级 + 口径
  assert.ok(html.includes("监控降级"));
  assert.ok(html.includes("事件账本待写 2 条"));
  assert.ok(html.includes("事件账本溢出丢弃 1 条"));
  assert.ok(html.includes("不是故障次数"));
  assert.ok(html.includes("blocked 不是持久保护"));
  assert.ok(html.includes("queuedAt"));
  assert.ok(html.includes("promptCalls"));
  assert.ok(html.includes("failures"));
});

test("[NOW-TRUTH-7] 数据过期/断网：冻结本地秒数并显著标识；监控降级可见", () => {
  const base = normalizeNowSnapshot({
    generatedAt: "2026-12-16T04:00:00.000Z", stuckAfterMs: 300000,
    running: [{
      workspaceId: "ws_a", conversationId: "conv_a", agentId: "shared", runId: "run_1",
      lifecycle: "running", phase: "model", elapsedSeconds: 100, idleSeconds: 20,
      stuck: false, toolRunning: false, pendingApprovals: [], pendingInputs: [],
    }],
    unknown: [], recentAbnormal: [], pendingCards: [],
    health: {
      monitor: { ticks: 1, failures: 0, lastTickAt: null, lastSuccessAt: "2026-12-16T04:00:00.000Z", degraded: false },
      events: { pending: 0, failures: 0, overflow: 0, badLines: 0, blocked: false },
      log: { enabled: false, writable: null, failures: null, lastWriteAt: null },
    },
  })!;
  const staleHtml = renderToStaticMarkup(createElement(NowPanelContent, {
    snapshot: base, receivedAtMs: 1_000_000, nowMs: 1_000_000 + NOW_STALE_AFTER_MS + 10_000,
    loading: false, refreshing: false, error: null, refreshError: null,
    lookup: fullNoRequestLookup, onManualRefresh: () => {}, onOpenConversation: () => {},
  }));
  assert.ok(staleHtml.includes("数据已过期"));
  assert.ok(staleHtml.includes("已 25秒 未更新"));
  assert.ok(staleHtml.includes("本地秒数已冻结"));
  assert.ok(staleHtml.includes("1分40秒"), "过期时不得把本地 10 秒加到服务端秒数上");
  assert.ok(!staleHtml.includes("1分50秒"));

  const failedHtml = renderToStaticMarkup(createElement(NowPanelContent, {
    snapshot: base, receivedAtMs: 1_000_000, nowMs: 1_003_000,
    loading: false, refreshing: false, error: null, refreshError: "实时看板请求失败",
    consecutiveFailures: 2, lookup: fullNoRequestLookup, onManualRefresh: () => {}, onOpenConversation: () => {},
  }));
  assert.ok(failedHtml.includes("轮询失败（连续 2 次）"));
  assert.ok(failedHtml.includes("暂停本地秒数"));
  assert.ok(failedHtml.includes("1分40秒"), "轮询失败后本地秒数冻结");

  const offlineHtml = renderToStaticMarkup(createElement(NowPanelContent, {
    snapshot: base, receivedAtMs: 1_000_000, nowMs: 1_003_000,
    loading: false, refreshing: false, error: null, refreshError: null,
    offline: true, lookup: fullNoRequestLookup, onManualRefresh: () => {}, onOpenConversation: () => {},
  }));
  assert.ok(offlineHtml.includes("网络已断开"));
  assert.ok(offlineHtml.includes("本地秒数已冻结"));
});

test("[NOW-TRUTH-8] 新鲜度/标题/失败语义纯函数", () => {
  assert.deepEqual(resolveNowFreshness(null, 1000), { ageMs: null, ageSeconds: null, stale: false, live: false });
  assert.equal(resolveNowFreshness(1000, 1000 + NOW_STALE_AFTER_MS).stale, false);
  assert.equal(resolveNowFreshness(1000, 1000 + NOW_STALE_AFTER_MS + 1).stale, true);
  assert.equal(resolveNowFreshness(1000, 2000, NOW_STALE_AFTER_MS, 1).live, false);

  const snapshot: NowSnapshot = {
    generatedAt: "2026-12-16T04:00:00.000Z", stuckAfterMs: 300000,
    running: [
      rowFixture({ runId: "r1", stuck: true, pendingApprovals: ["p1"], pendingInputs: [] }),
    ],
    unknown: [rowFixture({ runId: "r2", lifecycle: "terminal", outcome: "unknown" })],
    recentAbnormal: [],
    pendingCards: [{
      cardId: "c1", stage: "c1", status: "decision_required", triggeredAt: null, reasons: [],
      rounds: { used: null, limit: null }, probes: { used: null, limit: null }, acknowledgedAt: null,
      acceptanceRevision: null, baseline: null, requiredItems: [], outOfScope: [], roundHistory: [],
      findings: [], budget: { rounds: { used: null, limit: null }, probes: { used: null, limit: null } },
      pending: null, acknowledgedBy: null, canContinue: null, blockedReason: null, recheckScope: [],
    }],
  };
  assert.equal(formatNowDocumentTitle(snapshot), "（卡住 1 · 等你 1 · 待裁定 1 · 待核 1）Orbit");
  assert.equal(formatNowDocumentTitle(null), "Orbit");

  assert.deepEqual(resolveOutcomeBadge("failed", "before_send"), { label: "发送前中止", tone: "warning" });
  assert.deepEqual(resolveOutcomeBadge("send_unknown"), { label: "结果待核", tone: "warning" });
  assert.deepEqual(resolveOutcomeBadge("unknown"), { label: "重启待核", tone: "muted" });
  const row = rowFixture({ outcome: "failed", reasonCode: "before_send", promptCalls: 0, bindingChanged: true });
  assert.deepEqual(describeSendFacts(row), ["原因码 before_send", "本地 prompt 调用 0 次", "会话绑定已变化"]);
  assert.ok(describeFailureBoundary(row).includes("不代表对方未收到任何字节"));
});
