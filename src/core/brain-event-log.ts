import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 事件账本：run 完成/失败/卡住首次检出/待审批，写持久 jsonl，可按时间增量读。
 *
 * 与现有 `engine-events.ndjson` 同风格（append-only、容错读），但**独立文件**：
 * 不碰既有引擎事件格式，避免影响 run-outcome 的读侧重放。
 */

export type BrainEventKind =
  | "run.started"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.stalled"
  | "run.recovered"
  | "permission.requested"
  /** 终止闸：阶段到线，需要 Muse 裁定。 */
  | "gate.decision_required";

export type BrainEvent = {
  schemaVersion: 1;
  /** 单调递增序号，进程内唯一；重启后从文件末尾续。 */
  sequence: number;
  eventId: string;
  kind: BrainEventKind;
  occurredAt: string;
  workspaceId: string;
  conversationId: string;
  agentId: string;
  runId: string;
  /** 受控摘要，绝不包含正文。 */
  reasonCode?: string;
  /** 该事件首次被计入账本的依据（观察器采样/运行时终态）。 */
  source: "runtime" | "observer";
};

export type ReadResult = {
  events: BrainEvent[];
  /** 兼容游标（最后一条的 occurredAt）。同毫秒场景请用 nextSequence。 */
  nextSince: string | null;
  /** **推荐游标**：最后一条的单调 sequence。 */
  nextSequence: number | null;
  /** 文件里的坏行数（容错读，不抛错）。 */
  badLines: number;
  /** 文件是否不存在（首次运行）。 */
  empty: boolean;
};

function parseEvent(line: string): BrainEvent {
  const event = JSON.parse(line) as BrainEvent;
  if (!Number.isSafeInteger(event?.sequence) || event.sequence < 1) throw new Error("Invalid log sequence");
  return event;
}

const FILE_NAME = "brain-events.ndjson";

export function brainEventsPath(baseDir: string): string {
  return join(baseDir, "control", "v1", FILE_NAME);
}

/**
 * 事件账本。
 *
 * 写入是 append-only；读取按 `since` 增量返回，并给出下一次游标。
 */
export class BrainEventLog {
  private sequence = 0;
  private separateTail = false;

  constructor(private readonly filePath: string) {
    this.sequence = this.lastSequence();
  }

  private lastSequence(): number {
    if (!existsSync(this.filePath)) return 0;
    let last = 0;
    const content = readFileSync(this.filePath, "utf8");
    this.separateTail = !!content && !content.endsWith("\n");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        last = Math.max(last, parseEvent(line).sequence);
      } catch {
        // Preserve an interrupted record and reserve at least one sequence slot.
        const partial = /"sequence"\s*:\s*(\d+)/.exec(line);
        last = Math.max(last + 1, Number(partial?.[1] ?? 0));
      }
    }
    return last;
  }

  append(event: Omit<BrainEvent, "schemaVersion" | "sequence" | "eventId">): BrainEvent {
    if (!Number.isSafeInteger(this.sequence + 1)) throw new Error("ORBIT_DATA: invalid event sequence");
    this.sequence += 1;
    const record: BrainEvent = {
      schemaVersion: 1,
      sequence: this.sequence,
      eventId: `be-${this.sequence}`,
      ...event,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const prefix = this.separateTail ? "\n" : "";
    this.separateTail = true; // a failed append may itself have written a partial line
    appendFileSync(this.filePath, `${prefix}${JSON.stringify(record)}\n`, "utf8");
    this.separateTail = false;
    return record;
  }

  /**
   * 增量读。
   *
   * **游标是单调 sequence，不是时间**：同一毫秒可能写入多条事件，
   * 按 `occurredAt > since` 过滤会漏掉同毫秒的后续事件（P1-1）。
   * `since` 仍接受 ISO 时间以兼容旧调用方，但内部换算成 sequence 下限。
   */
  read(since?: string | number): ReadResult {
    if (!existsSync(this.filePath)) {
      return { events: [], nextSince: null, nextSequence: null, badLines: 0, empty: true };
    }
    const all: BrainEvent[] = [];
    let badLines = 0;
    for (const line of readFileSync(this.filePath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        all.push(parseEvent(line));
      } catch {
        badLines += 1;
      }
    }
    // 游标下限：数字 → 直接当 sequence；ISO 字符串 → 换算成"最后一条 <= 该时间"的 sequence。
    let afterSequence = 0;
    if (typeof since === "number" && Number.isFinite(since)) {
      afterSequence = since;
    } else if (typeof since === "string" && since.length > 0) {
      const sinceMs = Date.parse(since);
      if (Number.isFinite(sinceMs)) {
        for (const event of all) {
          const eventMs = Date.parse(event.occurredAt);
          if (Number.isFinite(eventMs) && eventMs <= sinceMs) {
            afterSequence = Math.max(afterSequence, event.sequence);
          }
        }
      }
    }
    const events = all
      .filter((event) => event.sequence > afterSequence)
      .sort((left, right) => left.sequence - right.sequence);
    const last = events.length > 0 ? events[events.length - 1]! : null;
    return {
      events,
      // 兼容字段：仍给最后一条的 occurredAt。
      nextSince: last !== null ? last.occurredAt : (typeof since === "string" ? since : null),
      // 推荐游标：单调序号，同毫秒也不会漏。
      nextSequence: last !== null ? last.sequence : (typeof since === "number" ? since : null),
      badLines,
      empty: false,
    };
  }
}

/**
 * 卡住首次检出 / 恢复的去重器。
 *
 * 一次异常进入只产生**一个**持久事件；后续采样更新同一 incident；
 * 恢复时发一次 `run.recovered`。避免每 5 秒刷一条。
 */
export class StallReporter {
  private readonly stalled = new Set<string>();

  constructor(private readonly log: BrainEventLog, private readonly now: () => number = () => Date.now()) {}

  /** 当前被判定为卡住的行：首次进入写事件，重复不发。 */
  noteStuck(row: {
    runId: string; workspaceId: string; conversationId: string; agentId: string; idleSeconds: number | null;
  }): boolean {
    if (this.stalled.has(row.runId)) return false;
    this.stalled.add(row.runId);
    this.log.append({
      kind: "run.stalled",
      occurredAt: new Date(this.now()).toISOString(),
      workspaceId: row.workspaceId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      runId: row.runId,
      reasonCode: row.idleSeconds !== null ? `no_progress_${row.idleSeconds}s` : "no_progress",
      source: "observer",
    });
    return true;
  }

  /** 当前被标记为卡住的 runId 列表。 */
  tracked(): string[] {
    return [...this.stalled];
  }

  /** 该 run 已彻底消失（无记录可查）：从集合中移除，不写事件。 */
  forget(runId: string): void {
    this.stalled.delete(runId);
  }

  /** 该 run 已不再卡住（重新有进展或已终态）：发一次恢复事件。 */
  noteRecovered(row: { runId: string; workspaceId: string; conversationId: string; agentId: string }): boolean {
    if (!this.stalled.delete(row.runId)) return false;
    this.log.append({
      kind: "run.recovered",
      occurredAt: new Date(this.now()).toISOString(),
      workspaceId: row.workspaceId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      runId: row.runId,
      source: "observer",
    });
    return true;
  }
}
