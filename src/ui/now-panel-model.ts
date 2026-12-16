import type { ChatMessage } from "../shared/types.ts";

/**
 * 现在看板前端数据模型与纯展示解析逻辑。
 *
 * 接口契约对应 `GET /api/brain/now`（见 `src/core/run-observer.ts`）：
 * - 只展示 `running`（在跑）与 `recentAbnormal`（近 1 小时异常），跨工作区汇总。
 * - 不消费 `/api/brain/events`（不存在 `run.started` 事件，且审批事件的 `runId`
 *   实际为审批 ID），完全以 `/api/brain/now` 为单一事实源。
 */

export type RightPanelTab = "graph" | "now" | "quota";

export function resolveRightPanelTab(stored: string | null): RightPanelTab {
  return stored === "now" || stored === "quota" ? stored : "graph";
}

export type NowRunLifecycle = "queued" | "running" | "cancelling" | "terminal";
export type NowRunPhase = "model" | "tool" | "waiting_approval" | "waiting_input" | "unknown";

export type NowRow = {
  workspaceId: string;
  conversationId: string;
  agentId: string;
  runId: string;
  lifecycle: NowRunLifecycle;
  phase: NowRunPhase;
  elapsedSeconds: number | null;
  idleSeconds: number | null;
  stuck: boolean;
  toolRunning: boolean;
  model?: string;
  startedAt?: string;
  lastProgressAt?: string;
  outcome?: string;
  reason?: string;
  /** 预留给后端后续补齐的可选展示字段；未提供时由前端上下文回落解析。 */
  taskSummary?: string;
  summary?: string;
  title?: string;
  agentLabel?: string;
  workspaceName?: string;
  conversationName?: string;
};

/** 待裁定卡摘要：看板只显示"哪个阶段卡住了、为什么、还剩多少额度"。 */
export type NowPendingCard = {
  stage: string;
  status: string;
  triggeredAt: string | null;
  reasons: string[];
  rounds: { used: number; limit: number };
  probes: { used: number; limit: number };
  acknowledgedAt: string | null;
};

export type NowSnapshot = {
  generatedAt: string;
  stuckAfterMs: number;
  running: NowRow[];
  recentAbnormal: NowRow[];
  /** 待决卡。缺省/空数组表示没有需要 Muse 裁定的阶段。 */
  pendingCards?: NowPendingCard[];
};

export type NowContextLookup = {
  workspacesById: Record<string, string>;
  conversationsByWorkspace: Record<string, Record<string, string>>;
  agentsByWorkspace: Record<string, Record<string, string>>;
  taskSummaryByRunId: Record<string, string>;
};

const VALID_LIFECYCLES: ReadonlySet<string> = new Set(["queued", "running", "cancelling", "terminal"]);
const VALID_PHASES: ReadonlySet<string> = new Set(["model", "tool", "waiting_approval", "waiting_input", "unknown"]);
const DEFAULT_STUCK_AFTER_MS = 300_000;
const SUMMARY_MAX_CHARS = 72;

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 部分运行时把通道和型号编码成 JSON 数组 ID；仅在看板展示时展开。 */
function nowModelLabel(value: unknown): string | undefined {
  if (typeof value === "string") {
    const id = value.trim();
    if (!id.startsWith("[")) return id || undefined;
    try {
      value = JSON.parse(id);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(value) || !value.length) return undefined;
  const parts = value.map(asNonEmptyString);
  return parts.includes(undefined) ? undefined : parts.join("/");
}

function asNullableSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function normalizeNowRow(raw: unknown): NowRow | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const runId = asNonEmptyString(record.runId);
  if (!runId) return null;
  const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId : "";
  const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
  const agentId = typeof record.agentId === "string" ? record.agentId : "";
  const lifecycle = typeof record.lifecycle === "string" && VALID_LIFECYCLES.has(record.lifecycle)
    ? (record.lifecycle as NowRunLifecycle)
    : "running";
  const phase = typeof record.phase === "string" && VALID_PHASES.has(record.phase)
    ? (record.phase as NowRunPhase)
    : "unknown";
  const row: NowRow = {
    workspaceId,
    conversationId,
    agentId,
    runId,
    lifecycle,
    phase,
    elapsedSeconds: asNullableSeconds(record.elapsedSeconds),
    idleSeconds: asNullableSeconds(record.idleSeconds),
    stuck: record.stuck === true,
    toolRunning: record.toolRunning === true,
  };
  const model = nowModelLabel(record.model);
  if (model) row.model = model;
  const startedAt = asNonEmptyString(record.startedAt);
  if (startedAt) row.startedAt = startedAt;
  const lastProgressAt = asNonEmptyString(record.lastProgressAt);
  if (lastProgressAt) row.lastProgressAt = lastProgressAt;
  const outcome = asNonEmptyString(record.outcome);
  if (outcome) row.outcome = outcome;
  const reason = asNonEmptyString(record.reason);
  if (reason) row.reason = reason;
  const taskSummary = asNonEmptyString(record.taskSummary);
  if (taskSummary) row.taskSummary = taskSummary;
  const summary = asNonEmptyString(record.summary);
  if (summary) row.summary = summary;
  const title = asNonEmptyString(record.title);
  if (title) row.title = title;
  const agentLabel = asNonEmptyString(record.agentLabel) ?? asNonEmptyString(record.agentName);
  if (agentLabel) row.agentLabel = agentLabel;
  const workspaceName = asNonEmptyString(record.workspaceName);
  if (workspaceName) row.workspaceName = workspaceName;
  const conversationName = asNonEmptyString(record.conversationName);
  if (conversationName) row.conversationName = conversationName;
  return row;
}

/** 容错解析 `/api/brain/now` 响应，防止缺字段或异常结构导致界面崩溃。 */
export function normalizeNowSnapshot(raw: unknown): NowSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.running) || !Array.isArray(record.recentAbnormal)) return null;
  const generatedAt = asNonEmptyString(record.generatedAt) ?? new Date().toISOString();
  const stuckAfterMs = typeof record.stuckAfterMs === "number" && Number.isFinite(record.stuckAfterMs) && record.stuckAfterMs > 0
    ? record.stuckAfterMs
    : DEFAULT_STUCK_AFTER_MS;
  const running = record.running.map(normalizeNowRow).filter((row): row is NowRow => row !== null);
  const recentAbnormal = record.recentAbnormal.map(normalizeNowRow).filter((row): row is NowRow => row !== null);
  const pendingCards = Array.isArray(record.pendingCards)
    ? record.pendingCards.map(normalizePendingCard).filter((card): card is NowPendingCard => card !== null)
    : [];
  return { generatedAt, stuckAfterMs, running, recentAbnormal, pendingCards };
}

/** 归一化一张待决卡；缺关键字段返回 null（不猜）。 */
function normalizePendingCard(raw: unknown): NowPendingCard | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const stage = asNonEmptyString(record.stage);
  if (!stage) return null;
  const budget = (record.budget ?? {}) as Record<string, unknown>;
  const pick = (value: unknown): { used: number; limit: number } => {
    const bag = (value ?? {}) as Record<string, unknown>;
    return {
      used: typeof bag.used === "number" && Number.isFinite(bag.used) ? bag.used : 0,
      limit: typeof bag.limit === "number" && Number.isFinite(bag.limit) ? bag.limit : 0,
    };
  };
  const pending = (record.pending ?? null) as Record<string, unknown> | null;
  return {
    stage,
    status: asNonEmptyString(record.status) ?? "decision_required",
    triggeredAt: typeof pending?.triggeredAt === "string" ? pending.triggeredAt : null,
    reasons: Array.isArray(pending?.reasons)
      ? (pending!.reasons as Array<{ detail?: unknown } | string>).map((reason) =>
          typeof reason === "string" ? reason : String(reason?.detail ?? ""))
      : [],
    rounds: pick(budget.rounds),
    probes: pick(budget.probes),
    acknowledgedAt: typeof pending?.acknowledgedAt === "string" ? pending.acknowledgedAt : null,
  };
}

/**
 * 计算界面实时展示秒数：/**
 * 计算界面实时展示秒数：
 * - 在两次 5 秒轮询之间，活跃行按本地时钟递增，保证员工沉默时数字平滑走动；
 * - 每次 5 秒轮询返回后以服务端快照重新校准；
 * - 终态行（近 1 小时异常）的已跑时长固定，不再递增。
 */
export function computeLiveSeconds(
  baseSeconds: number | null,
  receivedAtMs: number,
  nowMs: number,
  active: boolean,
): number | null {
  if (baseSeconds === null || !Number.isFinite(baseSeconds)) return null;
  const clampedBase = Math.max(0, Math.round(baseSeconds));
  if (!active) return clampedBase;
  const deltaSeconds = Math.max(0, Math.floor((nowMs - receivedAtMs) / 1000));
  return clampedBase + deltaSeconds;
}

export function formatNowDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}时${String(minutes).padStart(2, "0")}分`;
  if (minutes > 0) return `${minutes}分${String(secs).padStart(2, "0")}秒`;
  return `${secs}秒`;
}

export function formatIdleDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "暂无活动";
  return formatNowDuration(seconds);
}

export function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatStuckThreshold(stuckAfterMs: number): string {
  const seconds = Math.max(1, Math.round(stuckAfterMs / 1000));
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  if (seconds > 60) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${seconds} 秒`;
}

export function stripAssignmentPrefix(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(/^@[^\s:：]+[:：]\s*/, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

function summarizeText(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  if (!firstLine) return "";
  const cleaned = stripAssignmentPrefix(firstLine).replace(/\s+/g, " ").trim();
  if (cleaned.length <= SUMMARY_MAX_CHARS) return cleaned;
  return `${cleaned.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

/** 从当前会话消息提取每条执行记录的任务摘要（优先父消息首行，其次当前计划步）。 */
export function extractTaskSummaryFromMessages(messages: readonly ChatMessage[]): Record<string, string> {
  const byId = new Map<string, ChatMessage>();
  for (const message of messages) {
    byId.set(message.id, message);
  }
  const result: Record<string, string> = {};
  for (const message of messages) {
    if (!message.runId) continue;
    let summary = "";
    if (message.parentMessageId) {
      const parent = byId.get(message.parentMessageId);
      if (parent?.content) summary = summarizeText(parent.content);
    }
    if (!summary && message.plan?.format === "items") {
      const activeStep = message.plan.entries.find((entry) => entry.status === "in_progress");
      if (activeStep?.content) summary = summarizeText(activeStep.content);
    }
    if (summary) result[message.runId] = summary;
  }
  return result;
}

/** 席位名称：绝不在界面暴露内部保留 ID `supervisor`。 */
export function resolveSeatLabel(row: NowRow, lookup: NowContextLookup): string {
  if (row.agentLabel) return row.agentLabel;
  if (row.agentId === "supervisor") return "监工";
  const fromWorkspace = row.workspaceId ? lookup.agentsByWorkspace[row.workspaceId]?.[row.agentId] : undefined;
  if (fromWorkspace) return fromWorkspace;
  for (const map of Object.values(lookup.agentsByWorkspace)) {
    if (map[row.agentId]) return map[row.agentId];
  }
  return row.agentId || "未知席位";
}

export function resolveWorkspaceLabel(row: NowRow, lookup: NowContextLookup): string {
  if (row.workspaceName) return row.workspaceName;
  if (row.workspaceId && lookup.workspacesById[row.workspaceId]) {
    return lookup.workspacesById[row.workspaceId];
  }
  return row.workspaceId || "未归属工作区";
}

export function resolveTaskSummary(row: NowRow, lookup: NowContextLookup): string {
  const direct = row.taskSummary ?? row.summary ?? row.title;
  if (direct) return summarizeText(direct) || direct;
  const fromMessages = lookup.taskSummaryByRunId[row.runId];
  if (fromMessages) return fromMessages;
  const fromConversation = row.conversationName
    ?? (row.workspaceId && row.conversationId
      ? lookup.conversationsByWorkspace[row.workspaceId]?.[row.conversationId]
      : undefined);
  if (fromConversation && fromConversation.trim().length > 0) {
    return summarizeText(fromConversation) || fromConversation.trim();
  }
  return "未命名任务";
}

export function resolvePhaseBadge(row: NowRow): { label: string; tone: "active" | "tool" | "warning" | "muted" } {
  if (row.lifecycle === "queued") return { label: "排队中", tone: "muted" };
  if (row.lifecycle === "cancelling") return { label: "取消中", tone: "warning" };
  if (row.phase === "waiting_approval") return { label: "等待审批", tone: "warning" };
  if (row.phase === "waiting_input") return { label: "等待输入", tone: "warning" };
  if (row.toolRunning || row.phase === "tool") return { label: "工具执行中", tone: "tool" };
  if (row.phase === "model") return { label: "模型输出中", tone: "active" };
  return { label: "执行中", tone: "active" };
}

export function resolveOutcomeBadge(outcome: string | undefined): { label: string; tone: "error" | "warning" | "muted" } {
  if (outcome === "failed") return { label: "已失败", tone: "error" };
  if (outcome === "cancelled") return { label: "已取消", tone: "warning" };
  return { label: "异常结束", tone: "muted" };
}

export type NowAttemptedLookups = {
  workspaceIds: ReadonlySet<string>;
  agentKeys: ReadonlySet<string>;
  conversationKeys: ReadonlySet<string>;
};

export function findMissingLookupTargets(
  rows: readonly NowRow[],
  lookup: NowContextLookup,
  attempted: NowAttemptedLookups,
): {
  missingWorkspaceIds: string[];
  agentWorkspaceIds: string[];
  agentKeys: string[];
  conversationWorkspaceIds: string[];
  conversationKeys: string[];
} {
  const missingWorkspaceIds = new Set<string>();
  const agentWorkspaceIds = new Set<string>();
  const agentKeys = new Set<string>();
  const conversationWorkspaceIds = new Set<string>();
  const conversationKeys = new Set<string>();

  for (const row of rows) {
    if (!row.workspaceId) continue;
    if (!row.workspaceName && !lookup.workspacesById[row.workspaceId] && !attempted.workspaceIds.has(row.workspaceId)) {
      missingWorkspaceIds.add(row.workspaceId);
    }
    const agentKey = `${row.workspaceId}:${row.agentId}`;
    if (
      !row.agentLabel
      && row.agentId
      && row.agentId !== "supervisor"
      && !lookup.agentsByWorkspace[row.workspaceId]?.[row.agentId]
      && !attempted.agentKeys.has(agentKey)
    ) {
      agentWorkspaceIds.add(row.workspaceId);
      agentKeys.add(agentKey);
    }
    const convKey = `${row.workspaceId}:${row.conversationId}`;
    if (
      row.conversationId
      && !row.taskSummary
      && !row.summary
      && !row.title
      && !row.conversationName
      && !lookup.taskSummaryByRunId[row.runId]
      && !lookup.conversationsByWorkspace[row.workspaceId]?.[row.conversationId]
      && !attempted.conversationKeys.has(convKey)
    ) {
      conversationWorkspaceIds.add(row.workspaceId);
      conversationKeys.add(convKey);
    }
  }

  return {
    missingWorkspaceIds: [...missingWorkspaceIds],
    agentWorkspaceIds: [...agentWorkspaceIds],
    agentKeys: [...agentKeys],
    conversationWorkspaceIds: [...conversationWorkspaceIds],
    conversationKeys: [...conversationKeys],
  };
}
