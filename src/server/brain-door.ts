import type { IncomingMessage, ServerResponse } from "node:http";

import { brainEventsPath, BrainEventLog, StallReporter } from "../core/brain-event-log.ts";
import { collectEvidence } from "../core/brain-evidence.ts";
import { DispatchRegistry, dispatchRegistryPath, performDispatch, type DispatchRequest } from "../core/brain-dispatch.ts";
import type { PreflightInput } from "../core/brain-preflight.ts";
import { observerSnapshotPath, RunObserver } from "../core/run-observer.ts";
import type { AgentConfig, ChatMessage } from "../shared/types.ts";

/**
 * 大脑正门 v1：四个端点，全部只绑本地（沿用服务端既有 Host 校验）。
 *
 * 范围严格限定为工单四件：结构化派活、预检硬拦、运行观察、事件账本+证据。
 * 终止闸自动化不在本版。
 */

export type BrainDoorDeps = {
  /** 数据目录（`~/.orbit`）。 */
  baseDir: string;
  /** 工作区是否存在与它的根路径。 */
  getWorkspace: (workspaceId: string) => { id: string; path: string } | null;
  /** 会话是否存在。 */
  hasConversation: (workspaceId: string, conversationId: string) => boolean;
  /** 席位配置列表。 */
  listAgents: (workspaceId: string) => AgentConfig[];
  /** 席位首选模型与当前可选模型列表。 */
  modelFacts: (workspaceId: string, agentId: string) => { preferredModelId: string | null; choices: string[] };
  /** runtime 可用性。 */
  runtimeAvailable: (kind: string) => boolean;
  /** 版本事实：拿不到的返回 null，绝不猜。 */
  versions: (runtimeKind: string) => Promise<{ orbitBuildId: string | null; adapterVersion: string | null; cliVersion: string | null }>;
  /** 建会话（conversationId 为空时）。 */
  createConversation: (workspaceId: string, name: string) => { id: string };
  /** 派活：写用户消息 + 入队，返回 runId。不走 @ 解析。 */
  dispatchRun: (args: {
    workspaceId: string;
    conversationId: string;
    agentId: string;
    content: string;
    approvalMode: "ask" | "full-access";
  }) => { runId: string };
  /** 运行观察器（与事件总线接线由调用方负责）。 */
  observer: RunObserver;
  /** 事件账本。 */
  eventLog: BrainEventLog;
};

export type BrainDoor = {
  handle: (req: IncomingMessage, url: URL, res: ServerResponse, sendJson: SendJson) => Promise<boolean>;
  /** 供服务端在事件总线上调用。 */
  observeEvent: (event: unknown) => void;
  /** 立即采样一次（启动基线）。 */
  sample: () => void;
  /** 停止定时采样。 */
  stop: () => void;
};

/** 采样间隔：足够快以便及时发现卡住，又不至于刷事件。 */
const MONITOR_INTERVAL_MS = 5_000;

type SendJson = (res: ServerResponse, status: number, body: unknown) => void;

export function createBrainDoor(deps: BrainDoorDeps): BrainDoor {
  const registry = new DispatchRegistry(dispatchRegistryPath(deps.baseDir));
  const stallReporter = new StallReporter(deps.eventLog);

  const handle = async (req: IncomingMessage, url: URL, res: ServerResponse, sendJson: SendJson): Promise<boolean> => {
    const { pathname } = url;
    if (!pathname.startsWith("/api/brain/")) return false;

    // 1) 结构化派活
    if (pathname === "/api/brain/dispatch" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body === null) {
        sendJson(res, 400, { ok: false, message: "请求体必须是合法 JSON" });
        return true;
      }
      const outcome = await performDispatch(body, {
        registry,
        buildPreflight: async (request) => buildPreflight(deps, request),
        dispatch: async (request) => {
          const conversationId = request.conversationId
            ?? deps.createConversation(request.workspaceId, titleFrom(request.content)).id;
          const { runId } = deps.dispatchRun({
            workspaceId: request.workspaceId,
            conversationId,
            agentId: request.agentId,
            content: request.content,
            approvalMode: request.approvalMode ?? "ask",
          });
          return { runId, conversationId };
        },
      });
      switch (outcome.kind) {
        case "invalid":
          sendJson(res, 400, { ok: false, message: outcome.reason });
          return true;
        case "conflict":
          sendJson(res, 409, {
            ok: false, reasonCode: "IDEMPOTENCY_CONFLICT",
            message: outcome.reason, operationId: outcome.existingOperationId,
          });
          return true;
        case "ok": {
          const receipt = outcome.receipt;
          // 预检不过 → 422；其余按受理语义返回。绝不把 blocked 写成 200。
          const status = receipt.status === "blocked" ? 422 : receipt.status === "failed" ? 500 : 200;
          sendJson(res, status, { ok: receipt.status !== "blocked" && receipt.status !== "failed", receipt });
          return true;
        }
      }
    }

    // 2) 现在看板：**只读**。
    //    卡住/恢复的事件转换由服务端定时采样负责（见 startMonitor）。
    //    GET 只读快照，所以关掉看板、只轮询 events 也能收到卡住通知（P0-5）。
    if (pathname === "/api/brain/now" && req.method === "GET") {
      sendJson(res, 200, deps.observer.snapshot());
      return true;
    }

    // 3) 事件账本增量读
    if (pathname === "/api/brain/events" && req.method === "GET") {
      // 游标优先级：sinceSequence（单调序号，推荐）> since（ISO，兼容）。
      const sinceSequenceRaw = url.searchParams.get("sinceSequence");
      const sinceRaw = url.searchParams.get("since");
      const sinceSequence = sinceSequenceRaw !== null && /^\d+$/.test(sinceSequenceRaw.trim())
        ? Number(sinceSequenceRaw.trim())
        : undefined;
      const since = sinceSequence !== undefined ? sinceSequence : (sinceRaw ?? undefined);
      const result = deps.eventLog.read(since);
      sendJson(res, 200, {
        ok: true,
        since: sinceRaw ?? null,
        sinceSequence: sinceSequence ?? null,
        nextSince: result.nextSince,
        nextSequence: result.nextSequence,
        events: result.events,
        badLines: result.badLines,
        empty: result.empty,
      });
      return true;
    }

    // 4) 证据采集
    if (pathname === "/api/brain/evidence" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body === null || typeof body !== "object") {
        sendJson(res, 400, { ok: false, message: "请求体必须是合法 JSON 对象" });
        return true;
      }
      const record = body as Record<string, unknown>;
      const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId.trim() : "";
      const repoPathRaw = typeof record.repoPath === "string" ? record.repoPath.trim() : "";
      let target = repoPathRaw;
      if (!target && workspaceId) {
        const workspace = deps.getWorkspace(workspaceId);
        if (!workspace) {
          sendJson(res, 404, { ok: false, message: "工作区不存在" });
          return true;
        }
        target = workspace.path;
      }
      if (!target) {
        sendJson(res, 400, { ok: false, message: "必须提供 workspaceId 或 repoPath" });
        return true;
      }
      const bundle = await collectEvidence(target);
      sendJson(res, 200, { ok: true, evidence: bundle });
      return true;
    }

    sendJson(res, 404, { ok: false, message: "未知的大脑正门端点" });
    return true;
  };

  /**
   * 定时采样：把"卡住/恢复"转换成持久事件。
   *
   * 不依赖任何 GET 读取——看板关着、只消费事件流时同样能收到通知。
   * 一次异常进入只登记一次；恢复或进入终态时关闭该状态并写一次 recovered。
   */
  const tick = (): void => {
    const snapshot = deps.observer.snapshot();
    const active = new Set(snapshot.running.map((row) => row.runId));
    for (const row of snapshot.running) {
      if (row.stuck) stallReporter.noteStuck(row);
      else stallReporter.noteRecovered(row);
    }
    // 已不在运行中的行（完成/失败/取消）：关闭其停滞状态，写一次 recovered。
    for (const runId of stallReporter.tracked()) {
      if (active.has(runId)) continue;
      const ended = deps.observer.findRun(runId);
      if (ended) stallReporter.noteRecovered(ended);
      else stallReporter.forget(runId);
    }
    deps.observer.persist();
  };

  const monitor = setInterval(tick, MONITOR_INTERVAL_MS);
  // 后台定时器不阻止进程退出。
  if (typeof monitor.unref === "function") monitor.unref();

  return {
    handle,
    observeEvent: (event) => deps.observer.observe(event as never),
    /** 立即采样一次（服务端启动时调用，保证基线）。 */
    sample: tick,
    stop: () => clearInterval(monitor),
  };
}

/** 预检输入：把「席位 / runtime / 模型 / 文件 / 版本」五项事实组装好。 */
async function buildPreflight(deps: BrainDoorDeps, request: DispatchRequest): Promise<PreflightInput | { error: string }> {
  const workspace = deps.getWorkspace(request.workspaceId);
  if (!workspace) return { error: "工作区不存在" };
  if (request.conversationId && !deps.hasConversation(request.workspaceId, request.conversationId)) {
    return { error: "会话不存在" };
  }
  const agents = deps.listAgents(request.workspaceId);
  const seat = agents.find((agent) => agent.id === request.agentId);
  const modelFacts = deps.modelFacts(request.workspaceId, request.agentId);
  const versions = await deps.versions(seat?.runtime ?? "");
  return {
    seat: seat ? { agentId: seat.id, enabled: seat.enabled } : null,
    runtime: seat ? { kind: seat.runtime, available: deps.runtimeAvailable(seat.runtime) } : null,
    model: modelFacts,
    requiredFiles: request.requiredFiles ?? [],
    workspacePath: workspace.path,
    versions,
  };
}

function titleFrom(content: string): string {
  const firstLine = content.split("\n")[0]?.trim() ?? "";
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine || "新会话";
}

async function readJsonBody(req: IncomingMessage): Promise<unknown | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > 1024 * 1024) return null;
    chunks.push(buffer);
  }
  if (total === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** 便捷构造：路径常量，供服务端初始化时使用。 */
export function brainPaths(baseDir: string) {
  return {
    events: brainEventsPath(baseDir),
    observations: observerSnapshotPath(baseDir),
    registry: dispatchRegistryPath(baseDir),
  };
}

export type { ChatMessage };
