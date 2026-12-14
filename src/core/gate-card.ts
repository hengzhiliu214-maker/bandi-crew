import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 终止闸最小版：**持久待裁定卡**。
 *
 * 只做三件事，不做自动验收器、不做自动分级、不做自动停机：
 *   1. 给明确加入复核循环的**阶段**建一张卡，记五行（验收线/轮次/发现/预算/裁定）；
 *   2. 到线时先把卡落盘，再写 `gate.decision_required` 事件；
 *   3. 卡未裁定时，正门只拦**该阶段下一轮续派**，不取消在跑、不拦无关任务。
 *
 * 关键语义（来自 11 号讨论）：
 *   - 默认 3 轮、6 个相邻探针，但**建卡时可调，不写死**；
 *   - 换会话、换人、改提交**不清零**；口头"继续"不自动加额度；
 *   - 第七个相邻探针**不能默认获批**；余额为零时日常 P0 **仍能登记并叫醒**；
 *   - **签收不等于放行**：签收只是"人看到了"，放行要显式裁定。
 */

/** 卡片生命周期。`decided` 之后才允许按裁定范围续派。 */
export type GateCardStatus = "open" | "decision_required" | "decided" | "closed";

/** 发现级别。系统不自动定级，只登记 Muse/复核给的值。 */
export type FindingLevel = "P0" | "P1" | "P2";

export type AcceptanceItem = {
  /** 稳定的必过项 ID（跨轮沿用，用于判断"是否关闭原项"）。 */
  id: string;
  /** 可观察结果，不是"应该没问题"。 */
  statement: string;
  /** 证据在哪（文件、测试名、命令）。 */
  evidence: string;
};

export type AcceptanceLine = {
  /** 任务/阶段标识。 */
  stage: string;
  /** 修订号：验收线被改动时递增，便于审计谁改了什么。 */
  revision: number;
  /** 基线（提交号/分支）。 */
  baseline: string;
  /** 必过项。 */
  items: AcceptanceItem[];
  /** 明确不做的事，防止范围蔓延。 */
  outOfScope: string[];
};

export type RoundRecord = {
  round: number;
  candidate: string;
  /** 本轮关闭的必过项 ID。 */
  closed: string[];
  /** 本轮仍失败的必过项 ID。 */
  stillFailing: string[];
  recordedAt: string;
};

export type Finding = {
  id: string;
  /** 关联的必过项 ID（可为空：不在验收线内的发现）。 */
  acceptanceItemId: string | null;
  /** 建议级别：由复核给出，系统不自动判定。 */
  suggestedLevel: FindingLevel;
  /** 日常入口是否可达 + 影响。 */
  impact: string;
  /** 证据位置。 */
  evidence: string;
  status: "open" | "closed" | "backlog";
  createdAt: string;
};

export type ProbeRecord = {
  id: string;
  purpose: string;
  /** 该探针是否计入相邻探索额度（复验原项不计费）。 */
  counted: boolean;
  usedAt: string;
};

export type BudgetState = {
  /** 相邻探针上限。 */
  adjacencyLimit: number;
  /** 已用相邻探针（只计 counted）。 */
  adjacencyUsed: ProbeRecord[];
  /** 轮次上限。 */
  roundLimit: number;
};

export type DecisionRecord = {
  triggeredAt: string;
  /** 触发原因（机器码 + 可读说明）。 */
  reasons: Array<{ code: GateTriggerCode; detail: string }>;
  /** Muse 回执：只表示"看到了"，**不等于放行**。 */
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  /** Muse 的决定。 */
  decision?: GateDecision;
  decidedAt?: string;
};

export type GateDecision = {
  /** `close-stage`：关闭阶段；`approve-increment`：只批增量。 */
  kind: "close-stage" | "approve-increment";
  /** 批准追加的轮次额度。 */
  extraRounds?: number;
  /** 批准追加的相邻探针额度。 */
  extraProbes?: number;
  /** 限定复验项（必过项 ID）。未列出的项不要求复验。 */
  recheckItems?: string[];
  /** 决定说明。 */
  note?: string;
};

export type GateTriggerCode =
  | "trusted_p0"
  | "all_required_passed"
  | "probe_budget_exhausted"
  | "round_limit_reached"
  | "no_items_closed_two_rounds";

export type GateCard = {
  schemaVersion: 1;
  /** 卡片 ID：`stage` 稳定。 */
  cardId: string;
  status: GateCardStatus;
  createdAt: string;
  updatedAt: string;
  acceptance: AcceptanceLine;
  rounds: RoundRecord[];
  findings: Finding[];
  budget: BudgetState;
  /** 每次待决一条；同阶段同次待决合并不重复追加。 */
  decisions: DecisionRecord[];
  /** 最近一次裁定生效的额度（增量），累加到上限用。 */
  grantedExtraRounds: number;
  grantedExtraProbes: number;
  /** 最近一次裁定限定的复验项；空数组表示不限定。 */
  recheckScope: string[];
};

/** 建卡入参：验收线必填，额度可调（默认 3 轮 / 6 探针）。 */
export type CreateCardInput = {
  stage: string;
  baseline: string;
  items: AcceptanceItem[];
  outOfScope?: string[];
  roundLimit?: number;
  adjacencyProbeLimit?: number;
};

export const DEFAULT_ROUND_LIMIT = 3;
export const DEFAULT_ADJACENCY_PROBE_LIMIT = 6;

/**
 * 卡仓库：单文件 JSON，按 stage 索引。
 *
 * 为什么落盘：换会话、换人、重启都不能清零（11 号明确要求）。
 */
export class GateCardStore {
  private readonly cards = new Map<string, GateCard>();

  constructor(private readonly filePath: string | null = null) {
    if (filePath) this.restore();
  }

  get(stage: string): GateCard | undefined {
    return this.cards.get(stage);
  }

  list(): GateCard[] {
    return [...this.cards.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** 待决卡（需要 Muse 看的）。 */
  pending(): GateCard[] {
    return this.list().filter((card) => card.status === "decision_required");
  }

  put(card: GateCard): void {
    this.cards.set(card.acceptance.stage, card);
    this.persist();
  }

  /** 建卡：同 stage 已存在则返回既有卡（不重置额度、不清轮次）。 */
  create(input: CreateCardInput, now: () => Date = () => new Date()): GateCard {
    const existing = this.cards.get(input.stage);
    if (existing) return existing;
    const at = now().toISOString();
    const card: GateCard = {
      schemaVersion: 1,
      cardId: input.stage,
      status: "open",
      createdAt: at,
      updatedAt: at,
      acceptance: {
        stage: input.stage,
        revision: 1,
        baseline: input.baseline,
        items: input.items,
        outOfScope: input.outOfScope ?? [],
      },
      rounds: [],
      findings: [],
      budget: {
        roundLimit: input.roundLimit ?? DEFAULT_ROUND_LIMIT,
        adjacencyLimit: input.adjacencyProbeLimit ?? DEFAULT_ADJACENCY_PROBE_LIMIT,
        adjacencyUsed: [],
      },
      decisions: [],
      grantedExtraRounds: 0,
      grantedExtraProbes: 0,
      recheckScope: [],
    };
    this.put(card);
    return card;
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload = { schemaVersion: 1, cards: [...this.cards.values()] };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.tmp`;
    writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
    renameSync(temp, this.filePath);
  }

  private restore(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as { cards?: GateCard[] };
      for (const card of raw.cards ?? []) {
        if (card?.acceptance?.stage) this.cards.set(card.acceptance.stage, card);
      }
    } catch {
      // 坏文件不影响启动。
    }
  }
}

export function gateCardsPath(baseDir: string): string {
  return join(baseDir, "control", "v1", "gate-cards.json");
}

/** 已用相邻探针数（只计 counted）。 */
export function usedProbes(card: GateCard): number {
  return card.budget.adjacencyUsed.filter((probe) => probe.counted).length;
}

/** 有效相邻探针上限（基础 + 裁定增量）。 */
export function probeLimit(card: GateCard): number {
  return card.budget.adjacencyLimit + card.grantedExtraProbes;
}

/** 有效轮次上限（基础 + 裁定增量）。 */
export function roundLimit(card: GateCard): number {
  return card.budget.roundLimit + card.grantedExtraRounds;
}

/**
 * 计算该卡当前应触发待决的原因。
 *
 * 只看事实，不替人判断"该不该继续"：
 *   - `trusted_p0`：有 open 状态、建议级别为 P0 的发现（可信 P0 立即待决，
 *     **不受探针余额限制** —— 余额为零时日常 P0 仍能叫醒）；
 *   - `all_required_passed`：所有必过项均在最近一轮被关闭；
 *   - `probe_budget_exhausted`：相邻探针用尽；
 *   - `round_limit_reached`：轮次到上限；
 *   - `no_items_closed_two_rounds`：连续两轮没关闭任何原必过失败项。
 */
export function evaluateTriggers(card: GateCard): Array<{ code: GateTriggerCode; detail: string }> {
  const reasons: Array<{ code: GateTriggerCode; detail: string }> = [];
  if (card.status === "closed") return reasons;

  const openP0 = card.findings.filter((finding) => finding.status === "open" && finding.suggestedLevel === "P0");
  if (openP0.length > 0) {
    reasons.push({
      code: "trusted_p0",
      detail: `未解决的 P0：${openP0.map((finding) => finding.id).join(", ")}`,
    });
  }

  const required = card.acceptance.items.map((item) => item.id);
  const lastRound = card.rounds.at(-1);
  if (required.length > 0 && lastRound && required.every((id) => lastRound.closed.includes(id))) {
    reasons.push({ code: "all_required_passed", detail: `必过项已全部关闭：${required.join(", ")}` });
  }

  const used = usedProbes(card);
  if (used >= probeLimit(card)) {
    reasons.push({ code: "probe_budget_exhausted", detail: `相邻探针 ${used}/${probeLimit(card)} 已用尽` });
  }

  if (card.rounds.length >= roundLimit(card)) {
    reasons.push({ code: "round_limit_reached", detail: `轮次 ${card.rounds.length}/${roundLimit(card)}` });
  }

  // 连续两轮都没关闭任何**原必过失败项**（即上一轮仍在失败的项）。
  if (card.rounds.length >= 2) {
    const previous = card.rounds.at(-2)!;
    const current = card.rounds.at(-1)!;
    const carried = previous.stillFailing.filter((id) => required.includes(id));
    if (carried.length > 0 && carried.every((id) => !current.closed.includes(id))) {
      reasons.push({
        code: "no_items_closed_two_rounds",
        detail: `连续两轮未关闭原必过失败项：${carried.join(", ")}`,
      });
    }
  }

  return reasons;
}

/**
 * 该阶段是否允许下一轮续派。
 *
 * 未裁定时拦；已裁定按批准增量放行；关闭则永久拦。
 * 返回 `allowed:true` 时也必须仍然通过常规预检。
 */
export function canContinue(card: GateCard): { allowed: boolean; reasonCode?: string; message?: string } {
  if (card.status === "closed") {
    return { allowed: false, reasonCode: "STAGE_CLOSED", message: `阶段已关闭：${card.acceptance.stage}` };
  }
  if (card.status === "decision_required") {
    const last = card.decisions.at(-1);
    const why = last?.reasons.map((reason) => reason.detail).join("；") ?? "已到线";
    return {
      allowed: false,
      reasonCode: "GATE_DECISION_REQUIRED",
      message: `阶段待 Muse 裁定（${why}），未获裁定前不得续派下一轮`,
    };
  }
  if (card.status === "decided") {
    // 裁定后只按**批准的增量**放行：轮次与探针都还有余额才允许。
    const roundsLeft = roundLimit(card) - card.rounds.length;
    const probesLeft = probeLimit(card) - usedProbes(card);
    if (roundsLeft <= 0) {
      return {
        allowed: false,
        reasonCode: "GATE_ROUNDS_EXHAUSTED",
        message: `裁定批准的轮次已用尽（${card.rounds.length}/${roundLimit(card)}）`,
      };
    }
    if (probesLeft < 0) {
      return {
        allowed: false,
        reasonCode: "GATE_PROBES_EXHAUSTED",
        message: `裁定批准的探针已用尽（${usedProbes(card)}/${probeLimit(card)}）`,
      };
    }
  }
  return { allowed: true };
}

// ---------- 变更操作（全部落盘） ----------

export type GateMutationResult =
  | { ok: true; card: GateCard; triggered?: Array<{ code: GateTriggerCode; detail: string }> }
  | { ok: false; reasonCode: string; message: string };

export class GateService {
  constructor(
    private readonly store: GateCardStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  create(input: CreateCardInput): GateMutationResult {
    if (!input.stage || !input.stage.trim()) {
      return { ok: false, reasonCode: "STAGE_REQUIRED", message: "stage 必填" };
    }
    const card = this.store.create(input, this.now);
    return { ok: true, card };
  }

  /** 登记一轮。轮次只能递增，不能回退。 */
  recordRound(stage: string, input: { candidate: string; closed: string[]; stillFailing: string[] }): GateMutationResult {
    const card = this.store.get(stage);
    if (!card) return { ok: false, reasonCode: "CARD_NOT_FOUND", message: `没有该阶段的卡：${stage}` };
    if (card.status === "closed") {
      return { ok: false, reasonCode: "STAGE_CLOSED", message: `阶段已关闭：${stage}` };
    }
    card.rounds.push({
      round: card.rounds.length + 1,
      candidate: input.candidate,
      closed: [...new Set(input.closed)],
      stillFailing: [...new Set(input.stillFailing)],
      recordedAt: this.now().toISOString(),
    });
    card.updatedAt = this.now().toISOString();
    return this.afterMutation(card);
  }

  /** 登记发现。P0 即使在余额为零时也能登记（并触发叫醒）。 */
  recordFinding(
    stage: string,
    input: { id: string; acceptanceItemId?: string | null; suggestedLevel: FindingLevel; impact: string; evidence: string },
  ): GateMutationResult {
    const card = this.store.get(stage);
    if (!card) return { ok: false, reasonCode: "CARD_NOT_FOUND", message: `没有该阶段的卡：${stage}` };
    if (card.findings.some((finding) => finding.id === input.id)) {
      return { ok: false, reasonCode: "FINDING_EXISTS", message: `发现已存在：${input.id}` };
    }
    card.findings.push({
      id: input.id,
      acceptanceItemId: input.acceptanceItemId ?? null,
      suggestedLevel: input.suggestedLevel,
      impact: input.impact,
      evidence: input.evidence,
      status: "open",
      createdAt: this.now().toISOString(),
    });
    card.updatedAt = this.now().toISOString();
    return this.afterMutation(card);
  }

  /**
   * 登记相邻探针。
   *
   * **额度已满时拒绝**（第七个相邻探针不能默认获批）；复验原项（counted=false）
   * 不占额度。
   */
  recordProbe(stage: string, input: { id: string; purpose: string; counted?: boolean }): GateMutationResult {
    const card = this.store.get(stage);
    if (!card) return { ok: false, reasonCode: "CARD_NOT_FOUND", message: `没有该阶段的卡：${stage}` };
    const counted = input.counted !== false;
    if (counted && usedProbes(card) >= probeLimit(card)) {
      return {
        ok: false,
        reasonCode: "PROBE_BUDGET_EXHAUSTED",
        message: `相邻探针已用尽（${usedProbes(card)}/${probeLimit(card)}），需要 Muse 追加额度`,
      };
    }
    if (card.budget.adjacencyUsed.some((probe) => probe.id === input.id)) {
      return { ok: false, reasonCode: "PROBE_EXISTS", message: `探针已登记：${input.id}` };
    }
    card.budget.adjacencyUsed.push({ id: input.id, purpose: input.purpose, counted, usedAt: this.now().toISOString() });
    card.updatedAt = this.now().toISOString();
    return this.afterMutation(card);
  }

  /** 签收：只表示 Muse 看到了，**不等于放行**。 */
  acknowledge(stage: string, by: string): GateMutationResult {
    const card = this.store.get(stage);
    if (!card) return { ok: false, reasonCode: "CARD_NOT_FOUND", message: `没有该阶段的卡：${stage}` };
    const decision = card.decisions.at(-1);
    if (!decision) return { ok: false, reasonCode: "NO_PENDING_DECISION", message: "该卡没有待决记录" };
    if (decision.acknowledgedAt) {
      return { ok: false, reasonCode: "ALREADY_ACKNOWLEDGED", message: `已于 ${decision.acknowledgedAt} 签收` };
    }
    decision.acknowledgedAt = this.now().toISOString();
    decision.acknowledgedBy = by;
    card.updatedAt = this.now().toISOString();
    // 签收**不改 status**：卡片仍待决，续派仍被拦。
    this.store.put(card);
    return { ok: true, card };
  }

  /** 裁定：关闭阶段，或批准明确的增量轮次/探针与限定复验项。 */
  decide(stage: string, decision: GateDecision): GateMutationResult {
    const card = this.store.get(stage);
    if (!card) return { ok: false, reasonCode: "CARD_NOT_FOUND", message: `没有该阶段的卡：${stage}` };
    const pending = card.decisions.at(-1);
    if (!pending) return { ok: false, reasonCode: "NO_PENDING_DECISION", message: "该卡没有待决记录" };
    if (pending.decision) {
      return { ok: false, reasonCode: "ALREADY_DECIDED", message: `已于 ${pending.decidedAt} 裁定` };
    }
    if (decision.kind === "approve-increment") {
      const extraRounds = decision.extraRounds ?? 0;
      const extraProbes = decision.extraProbes ?? 0;
      if (extraRounds <= 0 && extraProbes <= 0) {
        return {
          ok: false,
          reasonCode: "INCREMENT_REQUIRED",
          message: "批准增量必须给出 extraRounds 或 extraProbes（口头继续不自动加额度）",
        };
      }
      card.grantedExtraRounds += extraRounds;
      card.grantedExtraProbes += extraProbes;
      card.recheckScope = decision.recheckItems ?? [];
    }
    pending.decision = decision;
    pending.decidedAt = this.now().toISOString();
    card.status = decision.kind === "close-stage" ? "closed" : "decided";
    card.updatedAt = this.now().toISOString();
    this.store.put(card);
    return { ok: true, card };
  }

  /**
   * 变更之后统一评估：到线则**先把卡落盘、再返回触发原因**
   * （调用方据此写 `gate.decision_required` 事件）。
   */
  private afterMutation(card: GateCard): GateMutationResult {
    const reasons = evaluateTriggers(card);
    if (reasons.length === 0) {
      this.store.put(card);
      return { ok: true, card };
    }
    // 同阶段同次待决合并：已在待决且触发集合未变时不重复追加。
    const last = card.decisions.at(-1);
    const signature = reasons.map((reason) => reason.code).sort().join(",");
    const lastSignature = last?.reasons.map((reason) => reason.code).sort().join(",") ?? "";
    const alreadyPending = card.status === "decision_required" && !last?.decision;
    if (!alreadyPending || signature !== lastSignature) {
      card.decisions.push({ triggeredAt: this.now().toISOString(), reasons });
    }
    card.status = "decision_required";
    card.updatedAt = this.now().toISOString();
    this.store.put(card);
    return { ok: true, card, triggered: reasons };
  }
}
