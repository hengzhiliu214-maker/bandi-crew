import { isTimestamp, readState, dataError, fileVersion } from "./data-safety.ts";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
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
  /**
   * **已裁定的触发水位**：裁定时记下当时已处理的触发原因与其度量值。
   *
   * 用途：裁定后某些耗尽事实（如探针 6/6）并不会因为批准复验而消失，
   * 若每次都重算全部旧条件，登记一次不计费的复验就会立刻把卡打回待决
   * （P1-1）。记录水位后，只有**超过水位**的新事实才重新触发。
   */
  settledTriggers: Record<string, number>;
  /** 已经发过提醒的 P0 发现 ID：同一 P0 不重复提醒（P1-2）。 */
  notifiedP0Ids?: string[];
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

function quantity(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function validItems(items: AcceptanceItem[]): boolean {
  return Array.isArray(items) && items.every(item => typeof item?.id === "string" && item.id.trim()
    && typeof item.statement === "string" && typeof item.evidence === "string")
    && new Set(items.map(item => item.id)).size === items.length;
}

function inScope(card: GateCard, ids: string[]): boolean {
  return Array.isArray(ids) && ids.every(id => card.acceptance.items.some(item => item.id === id));
}

function validDecision(card: GateCard, decision: GateDecision): boolean {
  return (decision?.kind === "approve-increment" || decision?.kind === "close-stage")
    && (decision.extraRounds === undefined || quantity(decision.extraRounds))
    && (decision.extraProbes === undefined || quantity(decision.extraProbes))
    && (decision.recheckItems === undefined || inScope(card, decision.recheckItems))
    && (decision.note === undefined || typeof decision.note === "string");
}

function validateCard(card: GateCard, file: string): void {
  const stage = card?.acceptance?.stage;
  if (typeof stage !== "string" || !stage.trim() || stage !== card.cardId
    || card.schemaVersion !== 1 || !["open", "decision_required", "decided", "closed"].includes(card.status)
    || !Array.isArray(card.acceptance.items) || !Array.isArray(card.rounds) || !Array.isArray(card.findings)
    || !Array.isArray(card.decisions) || !Array.isArray(card.budget?.adjacencyUsed)
    || !Number.isSafeInteger(card.budget.roundLimit) || !Number.isSafeInteger(card.budget.adjacencyLimit)
    || stage !== stage.trim() || !validItems(card.acceptance.items)
    || !isTimestamp(card.createdAt) || !isTimestamp(card.updatedAt)
    || ![card.grantedExtraRounds, card.grantedExtraProbes, card.budget.roundLimit,
      card.budget.adjacencyLimit, roundLimit(card), probeLimit(card)].every(quantity)
    || !inScope(card, card.recheckScope)
    || !card.settledTriggers || typeof card.settledTriggers !== "object" || Array.isArray(card.settledTriggers)
    || !Object.values(card.settledTriggers).every(quantity)
    || card.rounds.some(r => !quantity(r?.round) || !Array.isArray(r.closed) || !Array.isArray(r.stillFailing))
    || card.findings.some(f => !["P0", "P1", "P2"].includes(f?.suggestedLevel)
      || !["open", "closed", "backlog"].includes(f.status))
    || card.budget.adjacencyUsed.some(p => typeof p?.counted !== "boolean")) throw dataError(file);

  let rounds = 0, probes = 0;
  for (const record of card.decisions) {
    if (!isTimestamp(record?.triggeredAt) || !Array.isArray(record.reasons) || !record.reasons.length
      || record.reasons.some(r => !TRIGGER_CODES.includes(r?.code) || typeof r.detail !== "string")
      || (record.acknowledgedAt !== undefined && !isTimestamp(record.acknowledgedAt))
      || (record.decision === undefined) !== (record.decidedAt === undefined)) throw dataError(file);
    if (record.decision !== undefined) {
      if (!validDecision(card, record.decision) || !isTimestamp(record.decidedAt)) throw dataError(file);
      if (record.decision.kind === "approve-increment") {
        const { extraRounds = 0, extraProbes = 0 } = record.decision;
        if (!extraRounds && !extraProbes) throw dataError(file);
        rounds += extraRounds;
        probes += extraProbes;
      } else if (record !== card.decisions.at(-1)) throw dataError(file);
    }
  }
  const last = card.decisions.at(-1);
  const hasActivity = card.rounds.length + card.findings.length + card.budget.adjacencyUsed.length > 0;
  const expected = !last ? "open" : !last.decision ? "decision_required"
    : last.decision.kind === "close-stage" ? "closed" : "decided";
  if (card.status !== expected || rounds !== card.grantedExtraRounds || probes !== card.grantedExtraProbes
    || (card.status === "decided" && evaluateTriggers(card).length > 0)
    || (card.status === "open" && (Object.keys(card.settledTriggers).length > 0
      || (hasActivity && evaluateTriggers(card).length > 0)))) {
    throw dataError(file);
  }
}

/**
 * 卡仓库：单文件 JSON，按 stage 索引。
 *
 * 为什么落盘：换会话、换人、重启都不能清零（11 号明确要求）。
 */
export class GateCardStore {
  private cards = new Map<string, GateCard>();

  constructor(private readonly filePath: string | null = null) {
    if (filePath) this.restore();
  }

  get(stage: string): GateCard | undefined {
    this.checkGeneration();
    return structuredClone(this.cards.get(stage));
  }

  list(): GateCard[] {
    this.checkGeneration();
    return structuredClone([...this.cards.values()]).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** 待决卡（需要 Muse 看的）。 */
  pending(): GateCard[] {
    return this.list().filter((card) => card.status === "decision_required");
  }

  put(card: GateCard): void {
    validateCard(card, this.filePath ?? "gate-cards");
    const next = new Map(this.cards);
    next.set(card.acceptance.stage, structuredClone(card));
    this.persist(next);
    this.cards = next;
  }

  /** 建卡：同 stage 已存在则返回既有卡（不重置额度、不清轮次）。 */
  create(input: CreateCardInput, now: () => Date = () => new Date()): GateCard {
    const existing = this.get(input.stage);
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
      settledTriggers: {},
    };
    this.put(card);
    return card;
  }

  private persist(cards: Map<string, GateCard>): void {
    if (!this.filePath) return;
    this.checkGeneration();
    const payload = { schemaVersion: 1, cards: [...cards.values()] };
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
      const raw = value as { schemaVersion: number; cards: GateCard[] };
      if (raw?.schemaVersion !== 1 || !Array.isArray(raw.cards)) throw dataError(file);
      for (const card of raw.cards) {
        validateCard(card, file);
        const stage = card.acceptance.stage;
        if (this.cards.has(stage)) throw dataError(file);
        this.cards.set(stage, card);
      }
    });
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
/**
 * 每条触发原因的**度量值**，用于与已裁定水位比较。
 *
 * 只在度量真正推进时才算"新到线"：例如探针耗尽后批准了复验，
 * 已用数不变则不重新触发（P1-1）。
 */
function triggerMetric(card: GateCard, code: GateTriggerCode): number {
  switch (code) {
    case "trusted_p0":
      // 度量 = 已登记的 P0 发现数量：新增一个 P0 才推进一步。
      return card.findings.filter((finding) => finding.suggestedLevel === "P0").length;
    case "probe_budget_exhausted":
      // 同理用已用数：裁定时记下当时的已用探针数，
      // 之后只有再登记计费探针才会推进（复验不计费，不会推进）。
      return usedProbes(card);
    case "round_limit_reached":
      // 度量用**绝对轮次**：裁定提高上限后交卷，轮次仍会推进，
      // 因此再次触发的判断不受上限变化影响（P1-1 反向）。
      return card.rounds.length;
    case "all_required_passed":
      return card.rounds.length;
    case "no_items_closed_two_rounds":
      return card.rounds.length;
    default:
      return 0;
  }
}

/**
 * 计算该卡当前应触发待决的原因。
 *
 * 只看事实，不替人判断"该不该继续"。水位过滤：
 *   - `settledTriggers` 记录裁定时已处理的度量值；
 *   - 当前度量 **> 水位** 才算新到线（严格大于，避免复验登记重复引爆）；
 *   - 没有水位记录（首次）视为全部新到线。
 */
export function evaluateTriggers(card: GateCard): Array<{ code: GateTriggerCode; detail: string }> {
  const all = computeTriggerCandidates(card);
  if (card.status === "closed") return [];
  return all.filter((reason) => {
    const settled = card.settledTriggers?.[reason.code];
    if (settled === undefined) return true;
    return triggerMetric(card, reason.code) > settled;
  });
}

/** 全部触发码（裁定时统一记水位用）。 */
const TRIGGER_CODES: readonly GateTriggerCode[] = [
  "trusted_p0", "all_required_passed", "probe_budget_exhausted",
  "round_limit_reached", "no_items_closed_two_rounds",
];

/** 不过滤水位的原始候选（裁定时据此记录水位）。 *//** 不过滤水位的原始候选（裁定时据此记录水位）。 */
function computeTriggerCandidates(card: GateCard): Array<{ code: GateTriggerCode; detail: string }> {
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
  try {
    validateCard(card, "gate-cards");
  } catch {
    return { allowed: false, reasonCode: "GATE_INVALID", message: "阶段卡状态不一致，请核对" };
  }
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
    if (typeof input.stage !== "string" || !input.stage.trim() || input.stage !== input.stage.trim()) {
      return { ok: false, reasonCode: "STAGE_REQUIRED", message: "stage 必填" };
    }
    if (!validItems(input.items) || (input.roundLimit !== undefined && !quantity(input.roundLimit))
      || (input.adjacencyProbeLimit !== undefined && !quantity(input.adjacencyProbeLimit))) {
      return { ok: false, reasonCode: "INVALID_CARD", message: "请核对验收项与非负整数额度" };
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
    if (!["P0", "P1", "P2"].includes(input.suggestedLevel)) {
      return { ok: false, reasonCode: "INVALID_LEVEL", message: "发现级别必须为 P0、P1 或 P2" };
    }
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
    if (!decision || card.status !== "decision_required") return { ok: false, reasonCode: "NO_PENDING_DECISION", message: "该卡没有待决记录" };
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
    if (card.status !== "decision_required" || !validDecision(card, decision)
      || !quantity(roundLimit(card) + (decision.extraRounds ?? 0))
      || !quantity(probeLimit(card) + (decision.extraProbes ?? 0))) {
      return { ok: false, reasonCode: "INVALID_DECISION", message: "请核对裁定类型、非负整数增量及本卡复验项" };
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
    // 记录**已裁定的触发水位**：裁定这一刻的**所有**触发度量都视为已处理，
    // 而不只是当前已触发的那几条。
    // 例：裁定时还没到轮次上限（度量为 0），若不记水位，之后交卷推进到 1
    // 就会被当成"新到线"，而实际上那是裁定批准的正常推进。
    // 记录全部码后，只有度量真正继续推进才重新触发（P1-1）。
    for (const code of TRIGGER_CODES) {
      card.settledTriggers[code] = triggerMetric(card, code);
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
  /**
   * 变更之后统一评估。
   *
   * 区分两件事（P1-2）：
   *   - **当前原因**（`reasons`）：卡此刻为什么仍待决，供看板展示；
   *   - **本次需通知的变化**（`notify`）：这一次调用是否该写一条新事件。
   *     同次待决只发一次；补录普通 P1 不发；新增 P0 按**发现 ID** 各发一次。
   */
  private afterMutation(card: GateCard): GateMutationResult {
    const reasons = evaluateTriggers(card);
    if (reasons.length === 0) {
      this.store.put(card);
      return { ok: true, card };
    }
    const last = card.decisions.at(-1);
    const alreadyPending = card.status === "decision_required" && last !== undefined && !last.decision;
    const isFirstPending = !alreadyPending;
    card.status = "decision_required";
    card.updatedAt = this.now().toISOString();

    // 当前应通知的 P0 发现 ID 集合（按发现 ID 逐个提醒）。
    const p0Ids = card.findings
      .filter((finding) => finding.status === "open" && finding.suggestedLevel === "P0")
      .map((finding) => finding.id);
    const notifiedP0 = new Set(card.notifiedP0Ids ?? []);

    // 非 P0 的触发码签名（不含 trusted_p0，P0 单独按 ID 处理）。
    const nonP0Signature = reasons
      .filter((reason) => reason.code !== "trusted_p0")
      .map((reason) => reason.code)
      .sort()
      .join(",");
    const lastNonP0Signature = last?.reasons
      .filter((reason) => reason.code !== "trusted_p0")
      .map((reason) => reason.code)
      .sort()
      .join(",") ?? "";

    const newP0Ids = p0Ids.filter((id) => !notifiedP0.has(id));
    const nonP0Changed = nonP0Signature !== lastNonP0Signature;

    // 是否需要新增一条待决记录（= 是否需要发新事件）。
    const shouldAppend = isFirstPending || newP0Ids.length > 0 || nonP0Changed;

    if (shouldAppend) {
      card.decisions.push({ triggeredAt: this.now().toISOString(), reasons });
      // 已提醒过的 P0 记入水位，避免同一 P0 反复提醒。
      card.notifiedP0Ids = [...notifiedP0, ...newP0Ids];
    } else if (last) {
      // 同在途待决：**更新摘要**（让看板能看到新增项），但不新增事件。
      last.reasons = reasons;
    }

    this.store.put(card);
    return {
      ok: true,
      card,
      // 只有 shouldAppend 才让调用方写事件。
      ...(shouldAppend ? { triggered: reasons } : {}),
    };
  }
}
