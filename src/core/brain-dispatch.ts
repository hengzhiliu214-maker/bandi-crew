import { randomUUID } from "node:crypto";
import { readState, dataError, fileVersion } from "./data-safety.ts";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { SeatDeliveryReceipt } from "../shared/types.ts";
import { runPreflight, type PreflightInput, type PreflightResult } from "./brain-preflight.ts";

/**
 * 结构化派活正门：显式给定 workspaceId / agentId，**不经过 @ 文本解析**。
 *
 * 幂等：同 `idempotencyKey` 重发返回原回执，不重复派活。
 */

export type DispatchRequest = {
  workspaceId: string;
  /** 空 = 由服务端新建会话。 */
  conversationId?: string;
  agentId: string;
  content: string;
  idempotencyKey: string;
  retryOfKey?: string;
  requiredFiles?: string[];
  approvalMode?: "ask" | "full-access";
  /** 显式关联终止闸阶段：该阶段未裁定时，预检拒派下一轮。 */
  stage?: string;
};

export type DispatchReceiptStatus = "accepted" | "blocked" | "dispatched" | "failed" | "unknown" | "receipt_pending" | "unavailable";

export type DispatchReceipt = {
  schemaVersion: 1 | 2;
  retryOfKey?: string;
  reservedRunId?: string;
  /** 幂等键作用域内的稳定操作号。 */
  operationId: string;
  status: DispatchReceiptStatus;
  /** 请求摘要：同键不同摘要 → 409。 */
  requestDigest: string;
  workspaceId: string;
  conversationId: string | null;
  agentId: string;
  createdAt: string;
  /** 预检逐项结果（仅 blocked 时带）。 */
  preflight?: PreflightResult;
  /** 失败原因（仅 failed 时带）。 */
  reason?: string;
  /** 复用现有逐席位回执结构。 */
  seatReceipt?: SeatDeliveryReceipt;
  runId?: string;
  /** 明确 false 表示未创建任何 run。 */
  runCreated: boolean | null;
};

function validateReceipt(row: DispatchReceipt | undefined, file: string): asserts row is DispatchReceipt {
  if ((row?.schemaVersion !== 1 && row?.schemaVersion !== 2) || ![row.operationId, row.workspaceId, row.agentId, row.requestDigest, row.createdAt]
    .every(value => typeof value === "string" && value.trim())
    || (row.conversationId !== null && typeof row.conversationId !== "string")
    || (row.retryOfKey !== undefined && !asNonEmptyString(row.retryOfKey))
    || (row.reservedRunId !== undefined && !asNonEmptyString(row.reservedRunId))) throw dataError(file);
  if (row.schemaVersion === 2 && row.status === "unknown") {
    if (row.runCreated !== null || !row.reservedRunId || row.runId || row.seatReceipt) throw dataError(file);
    return;
  }
  if (!["accepted", "blocked", "dispatched", "failed"].includes(row.status)
    || typeof row.runCreated !== "boolean"
    || (row.status === "dispatched" && (!row.runCreated || !asNonEmptyString(row.runId)))
    || (["failed", "blocked"].includes(row.status) && row.runCreated)) throw dataError(file);
}

export type DispatchOutcome =
  | { kind: "ok"; receipt: DispatchReceipt }
  | { kind: "conflict"; reason: string; existingOperationId: string }
  | { kind: "invalid"; reason: string };

/** 幂等登记的文件名。 */
const REGISTRY_FILE = "dispatch-registry.json";

export function dispatchRegistryPath(baseDir: string): string {
  return join(baseDir, "control", "v1", REGISTRY_FILE);
}

/**
 * 幂等登记：`idempotencyKey` → 回执，并持久化以便重启后仍幂等。
 *
 * 作用域为 workspaceId + idempotencyKey（第一版单客户端，不再叠加客户端身份）。
 */
export class DispatchRegistry {
  // Only v1 keyless receipts need reverse matching. Hash the candidate key
  // with the STORED digest first; a changed body must still find that key.
  private readonly legacy: DispatchReceipt[] = [];

  private lookup(workspaceId: string, idempotencyKey: string): DispatchReceipt | undefined {
    const key = this.key(workspaceId, idempotencyKey);
    const direct = this.unconfirmed.get(key) ?? this.entries.get(key);
    if (direct) return direct;
    let match: DispatchReceipt | undefined;
    for (const row of this.legacy) {
      if (row.workspaceId !== workspaceId || operationFor(workspaceId, idempotencyKey, row.requestDigest) !== row.operationId) continue;
      if (match) throw dataError(this.filePath ?? REGISTRY_FILE);
      match = row;
    }
    return match;
  }

  private readonly unconfirmed = new Map<string, DispatchReceipt>();
  private entries = new Map<string, DispatchReceipt>();
  /** 在途占位：同键同摘要的并发请求共享这一份结果。 */
  private readonly inflight = new Map<string, { digest: string; settled: Promise<DispatchReceipt> }>();

  constructor(private readonly filePath: string | null = null) {
    if (filePath) this.restore();
  }

  private key(workspaceId: string, idempotencyKey: string): string {
    return `${workspaceId}\u0000${idempotencyKey}`;
  }

  get(workspaceId: string, idempotencyKey: string): DispatchReceipt | undefined {
    return structuredClone(this.lookup(workspaceId, idempotencyKey));
  }

  /**
   * 原子占位：同键同摘要的并发请求共享同一个在途结果。
   *
   * 四种返回：
   *   - `done`：已有最终回执，直接返回；
   *   - `pending`：同摘要在途，等 `settled`；
   *   - `owner`：本次成为持有者，后续必须调用 `settle`；
   *   - `conflict`：同键不同摘要。
   */
  begin(workspaceId: string, idempotencyKey: string, digest: string, preStageDigest?: string):
    | { kind: "done"; receipt: DispatchReceipt }
    | { kind: "pending"; settled: Promise<DispatchReceipt> }
    | { kind: "conflict"; operationId: string }
    | { kind: "owner"; settle: (receipt: DispatchReceipt) => void } {
    this.checkGeneration();
    const key = this.key(workspaceId, idempotencyKey);
    const inflight = this.inflight.get(key);
    if (inflight) {
      return inflight.digest === digest
        ? { kind: "pending", settled: inflight.settled }
        : { kind: "conflict", operationId: operationFor(workspaceId, idempotencyKey, inflight.digest) };
    }
    const existing = this.lookup(workspaceId, idempotencyKey);
    if (existing) {
      const sameKey = existing.operationId === operationFor(workspaceId, idempotencyKey, existing.requestDigest);
      const sameBody = existing.requestDigest === digest
        || (existing.schemaVersion === 1 && existing.requestDigest === preStageDigest);
      return sameKey && sameBody
        ? { kind: "done", receipt: structuredClone(existing) }
        : { kind: "conflict", operationId: existing.operationId };
    }
    let resolve!: (receipt: DispatchReceipt) => void;
    const settled = new Promise<DispatchReceipt>((done) => { resolve = done; });
    this.inflight.set(key, { digest, settled });
    return {
      kind: "owner",
      settle: (receipt) => {
        if (receipt.status === "receipt_pending") this.unconfirmed.set(key, structuredClone(receipt));
        this.inflight.delete(key);
        resolve(receipt);
      },
    };
  }

  put(receipt: DispatchReceipt, idempotencyKey: string): void {
    if (this.filePath) validateReceipt(receipt, this.filePath);
    if (!idempotencyKey || receipt.workspaceId.includes("\0")) throw dataError(this.filePath ?? REGISTRY_FILE);
    const key = this.key(receipt.workspaceId, idempotencyKey);
    const previous = this.entries.get(key) ?? this.lookup(receipt.workspaceId, idempotencyKey);
    if (receipt.operationId !== operationFor(receipt.workspaceId, idempotencyKey, receipt.requestDigest)
      || (previous && !this.entries.has(key))) throw dataError(this.filePath ?? REGISTRY_FILE);
    if (previous && (previous.status !== "unknown" || receipt.status !== "dispatched"
      || previous.operationId !== receipt.operationId || previous.requestDigest !== receipt.requestDigest
      || previous.agentId !== receipt.agentId || previous.reservedRunId !== receipt.reservedRunId)) {
      throw dataError(this.filePath ?? REGISTRY_FILE);
    }
    for (const [other, row] of this.entries) {
      if (other !== key && row.workspaceId === receipt.workspaceId && row.operationId === receipt.operationId) {
        throw dataError(this.filePath ?? REGISTRY_FILE);
      }
    }
    const next = new Map(this.entries);
    next.set(key, structuredClone(receipt));
    this.persist(next);
    this.entries = next;
    this.unconfirmed.delete(key);
  }

  private persist(next: Map<string, DispatchReceipt>): void {
    if (!this.filePath) return;
    this.checkGeneration();
    // **必须连同原始幂等键一起落盘**：恢复时若不还原键，重启后同键查询
    // 会落空，于是同一次派活被重复执行（跨重启幂等失效）。
    const payload = {
      schemaVersion: 2,
      entries: [...next.entries()].map(([key, receipt]) => ({ key, receipt })),
    };
    for (const { key, receipt } of payload.entries) {
      validateReceipt(receipt, this.filePath);
      if (!key.startsWith(receipt.workspaceId + "\u0000")) throw dataError(this.filePath);
    }
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.tmp`;
    writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
    renameSync(temp, this.filePath);
    this.generation = fileVersion(this.filePath);
  }

  private generation?: string;

  private checkGeneration(): void {
    if (this.filePath && fileVersion(this.filePath) !== this.generation) throw dataError(this.filePath);
  }

  private restore(): void {
    const file = this.filePath;
    if (!file) return;
    this.generation = fileVersion(file);
    readState(file, (value) => {
      const raw = value as {
        schemaVersion?: number;
        entries?: Array<{ key?: unknown; receipt?: DispatchReceipt }>;
        // 兼容 v1：只有回执数组、无键。
        receipts?: DispatchReceipt[];
      };
      if (raw.schemaVersion === 2 && Array.isArray(raw.entries) && raw.receipts === undefined) {
        for (const entry of raw.entries) {
          validateReceipt(entry.receipt, file);
          if (typeof entry.key !== "string" || !entry.key || this.entries.has(entry.key)
            || !entry.key.startsWith(entry.receipt.workspaceId + "\u0000")) throw dataError(file);
          this.entries.set(entry.key, entry.receipt);
        }
      } else if ((raw.schemaVersion === 1 || raw.schemaVersion === undefined)
        && Array.isArray(raw.receipts) && raw.entries === undefined) {
        // v1 only stored operation ids, not the original request keys.
        for (const receipt of raw.receipts) {
          validateReceipt(receipt, file);
          if (receipt.schemaVersion !== 1) throw dataError(file);
          const key = this.key(receipt.workspaceId, "ops:" + receipt.operationId);
          if (this.entries.has(key)) throw dataError(file);
          this.entries.set(key, receipt);
        }
      } else {
        throw dataError(file);
      }
      const seen = new Set<string>();
      for (const [stored, row] of this.entries) {
        if (row.workspaceId.includes("\0")) throw dataError(file);
        const id = this.key(row.workspaceId, row.operationId);
        if (seen.has(id)) throw dataError(file);
        seen.add(id);
        const key = stored.slice(row.workspaceId.length + 1);
        if (row.schemaVersion === 1 && key === "ops:" + row.operationId) this.legacy.push(row);
        else if (!key || row.operationId !== operationFor(row.workspaceId, key, row.requestDigest)) throw dataError(file);
      }
      for (const [stored, row] of this.entries) {
        const key = stored.slice(row.workspaceId.length + 1);
        if (key === "ops:" + row.operationId && row.schemaVersion === 1) continue;
        if (this.legacy.some(old => old.workspaceId === row.workspaceId
          && operationFor(row.workspaceId, key, old.requestDigest) === old.operationId)) throw dataError(file);
      }
    });
  }
}

function operationFor(workspace: string, key: string, digest: string): string {
  return "op-" + simpleHash([workspace, key, digest].join("|"));
}

/** 稳定的请求摘要：只含业务字段，不含时间。 */
export function requestDigestOf(request: DispatchRequest): string {
  return digestFields(request, true);
}

function digestFields(request: DispatchRequest, includeStage: boolean): string {
  const normalized = {
    workspaceId: request.workspaceId,
    conversationId: request.conversationId ?? "",
    agentId: request.agentId,
    content: request.content,
    requiredFiles: [...(request.requiredFiles ?? [])].sort(),
    approvalMode: request.approvalMode ?? "ask",
    ...(includeStage ? { stage: request.stage ?? "" } : {}),
    ...(request.retryOfKey ? { retryOfKey: request.retryOfKey } : {}),
  };
  // 用 JSON 稳定序列化 + 简单哈希，避免引入额外依赖。
  return simpleHash(JSON.stringify(normalized));
}

function simpleHash(input: string): string {
  // FNV-1a 64 位近似（足够做同键冲突检测，不用于安全用途）。
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** 请求校验：缺项、空任务、超长、非法模式都拒绝。 */
export function validateDispatchRequest(raw: unknown): { ok: true; request: DispatchRequest } | { ok: false; reason: string } {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "请求体必须是对象" };
  const record = raw as Record<string, unknown>;
  const workspaceId = asNonEmptyString(record.workspaceId);
  if (!workspaceId || workspaceId.includes("\0")) return { ok: false, reason: "workspaceId 必填" };
  const agentId = asNonEmptyString(record.agentId);
  if (!agentId) return { ok: false, reason: "agentId 必填" };
  const content = asNonEmptyString(record.content);
  if (!content) return { ok: false, reason: "content 必填且不能为空白" };
  if (content.length > 20_000) return { ok: false, reason: "content 超过 20000 字符上限" };
  const idempotencyKey = asNonEmptyString(record.idempotencyKey);
  if (!idempotencyKey) return { ok: false, reason: "idempotencyKey 必填" };
  if (idempotencyKey.length > 200) return { ok: false, reason: "idempotencyKey 超过 200 字符上限" };

  const retryOfKey = asNonEmptyString(record.retryOfKey);
  if (record.retryOfKey !== undefined && (!retryOfKey || retryOfKey === idempotencyKey || retryOfKey.length > 200)) {
    return { ok: false, reason: "重试须关联原键并使用新键" };
  }

  const conversationIdRaw = record.conversationId;
  const conversationId: string | null = conversationIdRaw === undefined || conversationIdRaw === null
    ? null
    : asNonEmptyString(conversationIdRaw);
  if (conversationIdRaw !== undefined && conversationIdRaw !== null && !conversationId) {
    return { ok: false, reason: "conversationId 必须是非空字符串或省略" };
  }

  const requiredFilesRaw = record.requiredFiles;
  let requiredFiles: string[] = [];
  if (requiredFilesRaw !== undefined) {
    if (!Array.isArray(requiredFilesRaw)) return { ok: false, reason: "requiredFiles 必须是数组" };
    requiredFiles = requiredFilesRaw.map((item) => String(item));
  }

  const stageRaw = record.stage;
  const stage = stageRaw === undefined || stageRaw === null ? null : asNonEmptyString(stageRaw);
  if (stageRaw !== undefined && stageRaw !== null && !stage) {
    return { ok: false, reason: "stage 必须是非空字符串或省略" };
  }
  const approvalModeRaw = record.approvalMode;
  if (approvalModeRaw !== undefined && approvalModeRaw !== "ask" && approvalModeRaw !== "full-access") {
    return { ok: false, reason: "approvalMode 只能是 ask 或 full-access" };
  }

  return {
    ok: true,
    request: {
      workspaceId,
      ...(conversationId !== null ? { conversationId } : {}),
      agentId,
      content,
      idempotencyKey,
      ...(retryOfKey ? { retryOfKey } : {}),
      ...(requiredFiles.length > 0 ? { requiredFiles } : {}),
      ...(approvalModeRaw !== undefined ? { approvalMode: approvalModeRaw as "ask" | "full-access" } : {}),
      ...(stage !== null ? { stage } : {}),
    },
  };
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type DispatchReservation = { operationId: string; reservedRunId: string };

/**
 * 执行正门派活。
 *
 * 顺序固定：幂等检查 → 预检 → （通过才）创建 run。
 * 预检不过返回 422 语义，**绝不创建 run**。
 */
export async function performDispatch(
  raw: unknown,
  deps: {
    registry: DispatchRegistry;
    /** 组装预检输入（由调用方提供 workspace/seat/runtime/model 事实）。 */
    buildPreflight: (request: DispatchRequest) => Promise<PreflightInput | { error: string }>;
    /** Synchronous commit check, after all asynchronous preflight work. */
    recheck?: (request: DispatchRequest, input: PreflightInput) => PreflightInput | { error: string };
    reconcile?: (intent: DispatchReceipt) => { runId: string; conversationId: string } | undefined;
    /** 通过预检后才调用；负责建会话 + 派活，返回 runId 与 conversationId。 */
    dispatch: (request: DispatchRequest, reservation: DispatchReservation) => Promise<{ runId: string; conversationId: string }>;
    now?: () => Date;
  },
): Promise<DispatchOutcome> {
  const validated = validateDispatchRequest(raw);
  if (!validated.ok) return { kind: "invalid", reason: validated.reason };
  const request = validated.request;
  const now = deps.now ?? (() => new Date());

  // 1) **在第一个 await 之前**完成幂等占位。
  //
  // 只在"完成后登记"会让重叠请求各自穿过：两个请求同时到达时都查不到登记，
  // 于是各做一次预检、各派一次活（P0-1）。必须先原子占位，后来者共享同一
  // 在途结果；占位落定后再换成最终回执。
  const digest = requestDigestOf(request);
  const key = request.idempotencyKey;
  if (request.retryOfKey) {
    const previous = deps.registry.get(request.workspaceId, request.retryOfKey);
    // Legacy failed receipts can be false negatives following a save failure.
    if (!previous || previous.runCreated !== false
      || !(previous.status === "blocked" || (previous.status === "failed" && previous.schemaVersion === 2))) {
      return { kind: "invalid", reason: "只能关联同工作区已明确拒绝的派活" };
    }
  }
  const operationId = operationFor(request.workspaceId, key, digest);
  const base = {
    schemaVersion: 2 as const, operationId, requestDigest: digest,
    workspaceId: request.workspaceId, agentId: request.agentId,
    conversationId: request.conversationId ?? null, createdAt: now().toISOString(),
    ...(request.retryOfKey ? { retryOfKey: request.retryOfKey } : {}),
  };
  // Pre-gate v1 never carried stage or retry. Do not erase either dimension
  // to force a digest match on a modern request.
  const preStageDigest = !request.stage && !request.retryOfKey ? digestFields(request, false) : undefined;
  const slot = deps.registry.begin(request.workspaceId, key, digest, preStageDigest);
  if (slot.kind === "conflict") {
    return { kind: "conflict", reason: "相同 idempotencyKey 但请求内容不同", existingOperationId: slot.operationId };
  }
  if (slot.kind === "pending") return { kind: "ok", receipt: await slot.settled };

  // Only this transition confirms creation. A failed replacement leaves the
  // durable intent in place; never run the dispatch error path from here.
  function confirm(intent: DispatchReceipt, result: { runId: string; conversationId: string }): DispatchReceipt {
    const receipt: DispatchReceipt = {
      ...intent, status: "dispatched", runCreated: true, runId: result.runId, conversationId: result.conversationId,
      seatReceipt: { name: request.agentId, agentId: request.agentId, state: "dispatched", runId: result.runId },
    };
    delete receipt.reason;
    try {
      deps.registry.put(receipt, key);
      return receipt;
    } catch {
      return { ...receipt, status: "receipt_pending", reason: "已创建任务，回执保存待核；请勿重派" };
    }
  }

  if (slot.kind === "done") {
    const receipt = slot.receipt;
    if (receipt.status === "receipt_pending" && receipt.runId && receipt.conversationId) {
      return { kind: "ok", receipt: confirm(receipt, { runId: receipt.runId, conversationId: receipt.conversationId }) };
    }
    if (receipt.status === "unknown") {
      try {
        const match = deps.reconcile?.(receipt);
        if (match && match.runId === receipt.reservedRunId) return { kind: "ok", receipt: confirm(receipt, match) };
      } catch { /* Damaged or missing evidence is not proof of non-delivery. */ }
    }
    return { kind: "ok", receipt };
  }

  // Until durable intent, infrastructure failure has no dispatch effects
  // and is not an immutable business refusal.
  let receipt: DispatchReceipt = {
    ...base, status: "unavailable", runCreated: false, reason: "预检或登记不可用，未创建任务",
  };
  try {
    const initial = await deps.buildPreflight(request);
    const input = "error" in initial ? initial : deps.recheck?.(request, initial) ?? initial;
    const preflight = "error" in input ? undefined : runPreflight(input);
    if ("error" in input || !preflight?.ok) {
      const rejection: DispatchReceipt = "error" in input
        ? { ...base, status: "failed", reason: input.error, runCreated: false }
        : { ...base, status: "blocked", preflight, runCreated: false };
      deps.registry.put(rejection, key);
      receipt = rejection;
    } else {
      const reservedRunId = `run_${request.agentId}_${randomUUID()}`;
      const intent: DispatchReceipt = {
        ...base, status: "unknown", reservedRunId, runCreated: null, reason: "任务是否创建待核；请勿重派",
      };
      deps.registry.put(intent, key);
      receipt = intent;
      const result = await deps.dispatch(request, { operationId, reservedRunId });
      receipt = confirm(intent, result);
    }
  } catch {
    // Preserve the last proven state (pre-effect or intent); never save a
    // negative receipt for an exception after the side-effect boundary.
  } finally {
    slot.settle(receipt);
  }
  return { kind: "ok", receipt };
}
