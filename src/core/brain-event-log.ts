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
  | "permission.requested";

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
  /** 下一位可用的 since 游标（最后一条的 occurredAt）。 */
  nextSince: string | null;
  /** 文件里的坏行数（容错读，不抛错）。 */
  badLines: number;
  /** 文件是否不存在（首次运行）。 */
  empty: boolean;
};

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

  constructor(private readonly filePath: string) {
    this.sequence = this.lastSequence();
  }

  private lastSequence(): number {
    if (!existsSync(this.filePath)) return 0;
    let last = 0;
    for (const line of readFileSync(this.filePath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { sequence?: unknown };
        if (typeof parsed.sequence === "number" && parsed.sequence > last) last = parsed.sequence;
      } catch {
        // 坏行跳过。
      }
    }
    return last;
  }

  append(event: Omit<BrainEvent, "schemaVersion" | "sequence" | "eventId">): BrainEvent {
    this.sequence += 1;
    const record: BrainEvent = {
      schemaVersion: 1,
      sequence: this.sequence,
      eventId: `be-${this.sequence}`,
      ...event,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  /** 增量读：返回 `occurredAt > since` 的事件。 */
  read(since?: string): ReadResult {
    if (!existsSync(this.filePath)) {
      return { events: [], nextSince: null, badLines: 0, empty: true };
    }
    const sinceMs = since ? Date.parse(since) : NaN;
    const events: BrainEvent[] = [];
    let badLines = 0;
    for (const line of readFileSync(this.filePath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let parsed: BrainEvent;
      try {
        parsed = JSON.parse(line) as BrainEvent;
      } catch {
        badLines += 1;
        continue;
      }
      if (!Number.isFinite(sinceMs) || Date.parse(parsed.occurredAt) > sinceMs) events.push(parsed);
    }
    return {
      events,
      nextSince: events.length > 0 ? events[events.length - 1]!.occurredAt : (since ?? null),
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
