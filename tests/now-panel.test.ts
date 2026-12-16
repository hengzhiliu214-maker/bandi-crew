import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  computeLiveSeconds,
  extractTaskSummaryFromMessages,
  findMissingLookupTargets,
  formatIdleDuration,
  formatNowDuration,
  formatStuckThreshold,
  normalizeNowSnapshot,
  resolvePhaseBadge,
  resolveRightPanelTab,
  resolveSeatLabel,
  resolveTaskSummary,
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
  assert.ok(html.includes("在跑 0"));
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
