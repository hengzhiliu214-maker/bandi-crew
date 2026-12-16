import { readState, dataError, isTimestamp } from "./data-safety.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isAgentRuntimeKind, type AgentRuntimeKind } from "../shared/types.ts";

export type SessionRecord = {
  agentId: string;
  runtime: AgentRuntimeKind;
  sessionId: string;
  lastRunAt: string;
  runCount: number;
  transport?: "cli" | "acp";
  protocolVersion?: number;
};

function validateSession(row: SessionRecord, runtime: AgentRuntimeKind, agentId: string, file: string): void {
  if (row?.agentId !== agentId || !agentId.trim() || row.runtime !== runtime || !isAgentRuntimeKind(runtime)
    || typeof row.sessionId !== "string" || !row.sessionId.trim() || !isTimestamp(row.lastRunAt)
    || !Number.isSafeInteger(row.runCount) || row.runCount < 0
    || (row.transport !== undefined && row.transport !== "cli" && row.transport !== "acp")
    || (row.protocolVersion !== undefined && (!Number.isSafeInteger(row.protocolVersion) || row.protocolVersion < 0))) {
    throw dataError(file);
  }
}

export class SessionStore {
  private readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? path.join(process.cwd(), ".orbit", "sessions");
  }

  load(runtime: AgentRuntimeKind, conversationId: string, agentId: string): SessionRecord | null {
    const filePath = this.filePath(runtime, conversationId, agentId);
    return readState(filePath, (value) => {
      const session = value as SessionRecord;
      validateSession(session, runtime, agentId, filePath);
      return session;
    }) ?? null;
  }

  save(runtime: AgentRuntimeKind, conversationId: string, agentId: string, record: SessionRecord): void {
    const filePath = this.filePath(runtime, conversationId, agentId);
    this.load(runtime, conversationId, agentId);
    validateSession(record, runtime, agentId, filePath);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    const tmpFile = filePath + ".tmp";
    fs.writeFileSync(tmpFile, JSON.stringify(record, null, 2) + os.EOL);
    fs.renameSync(tmpFile, filePath);
  }

  clear(runtime: AgentRuntimeKind, conversationId: string, agentId: string): void {
    const filePath = this.filePath(runtime, conversationId, agentId);
    this.load(runtime, conversationId, agentId);
    try {
      fs.unlinkSync(filePath);
    } catch {
      // already gone
    }
  }

  private filePath(runtime: AgentRuntimeKind, conversationId: string, agentId: string): string {
    return path.join(this.baseDir, runtime, conversationId, `${agentId}.json`);
  }
}
