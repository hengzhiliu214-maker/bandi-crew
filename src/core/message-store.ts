import { assertComplete, readManifest, readShardFile, isMessage } from "./message-manifest.ts";
import { readState, dataError, fileVersion } from "./data-safety.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatMessage, MessageHistoryState, MessagePage, MessageRouteState, NewChatMessage, SeatDeliveryReceipt } from "../shared/types.ts";
import { parsePositiveIntEnv } from "./history-retention.ts";

type PersistedData = { messages: ChatMessage[]; nextId: number };

export type MessageShard = {
  name: string;
  firstCreatedAt: string;
  lastCreatedAt: string;
  count: number;
  bytes: number;
};

export type MessageManifest = {
  version: 1;
  nextId: number;
  shards: MessageShard[];
};

export type MessageStoreOptions = {
  recentShardCount?: number;
  now?: () => Date;
  /**
   * Open the manifest only, skipping the full shard load and nextId validation.
   * Use this for read-only history scans (e.g. work analysis) where only a
   * date-bounded subset of shards will be read via historySince(). The full
   * load reads every shard and is wasted I/O for that path.
   */
  historyRead?: boolean;
};

const MANIFEST_FILE = "manifest.json";
const DEFAULT_RECENT_SHARDS = parsePositiveIntEnv("ORBIT_MESSAGE_RECENT_SHARDS", 3);
const FILE_REPLACE_RETRIES = 5;
const FILE_REPLACE_RETRY_DELAY_MS = 25;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export class MessageStore {
  private messages: ChatMessage[] = [];
  private nextId = 1;
  private generation?: string;
  private readonly versions = new Map<string, string | undefined>();
  private readonly partial = new Set<string>();
  private readonly damaged = new Set<string>();
  private readonly historyOnly: boolean;
  private manifest: MessageManifest = { version: 1, nextId: 1, shards: [] };
  private readonly filePath?: string;
  private readonly recentShardCount: number;
  private readonly now: () => Date;
  private readonly warnedPersistenceTargets = new Set<string>();
  private readonly warnedShardIssues = new Set<string>();

  constructor(filePath?: string, options: MessageStoreOptions = {}) {
    this.filePath = filePath;
    this.historyOnly = !!options.historyRead;
    this.recentShardCount = Math.max(1, options.recentShardCount ?? DEFAULT_RECENT_SHARDS);
    this.now = options.now ?? (() => new Date());
    if (filePath) {
      if (options.historyRead) {
        this.openForHistoryRead();
      } else {
        this.load();
      }
    }
  }

  /**
   * Lightweight opener for read-only history scans: loads the manifest (and
   * migrates a legacy blob once, matching normal load) but skips the per-shard
   * nextId validation and the recent-shard preload. historySince() reads only
   * the shards it needs directly from the manifest.
   */
  private openForHistoryRead(): void {
    this.ensureMigrated();
    this.manifest = this.loadManifest();
    this.nextId = this.manifest.nextId;
  }

  /**
   * Read messages from shards whose latest activity could fall inside
   * [sinceMs, now]. A one-day buffer is subtracted from sinceMs so the local-day
   * window boundary (vs UTC shard dates) and tasks rooted just before the window
   * are still covered. Shards fully older than the cutoff are never opened, which
   * bounds I/O for work analysis over long histories. Callers (buildWorkAnalysis)
   * still apply the precise window filter, so this only needs to be a safe
   * over-inclusive lower bound.
   *
   * Trade-off: a task whose root message predates the window by more than a day
   * but which completed inside it (e.g. an abandoned run re-stamped on restart)
   * lives in an older shard and won't be surfaced. Normal tasks complete within
   * minutes, so this only affects genuinely long-spanning edge cases.
   */
  historySince(sinceMs: number): ChatMessage[] {
    const cutoff = sinceMs - ONE_DAY_MS;
    const relevant = this.manifest.shards.filter((shard) => Date.parse(shard.lastCreatedAt) >= cutoff);
    return sortMessages(relevant.flatMap((shard) => this.readShard(shard.name)));
  }

  append(message: NewChatMessage): ChatMessage {
    const createdAt = this.now().toISOString();
    const id = `msg_${String(this.nextId).padStart(6, "0")}`;
    const stored: ChatMessage = { ...message, id, createdAt };
    this.checkWritable();
    if (this.filePath && (!isMessage(stored) || !Number.isSafeInteger(this.nextId + 1))) throw dataError(this.manifestPath());
    this.nextId += 1;
    this.manifest.nextId = this.nextId;
    this.saveMessage(stored);
    this.messages.push(stored);
    this.messages = sortMessages(this.messages);
    return stored;
  }

  add(message: NewChatMessage): ChatMessage {
    return this.append(message);
  }

  update(id: string, patch: Partial<Omit<ChatMessage, "id" | "createdAt">>): ChatMessage {
    this.checkWritable();
    const existing = this.get(id);
    if (!existing) {
      throw new Error(`Message not found: ${id}`);
    }

    const updated = { ...existing, ...patch };
    if (this.filePath && (!isMessage(updated) || updated.id !== id || updated.createdAt !== existing.createdAt)) {
      throw dataError(this.manifestPath());
    }
    const index = this.messages.findIndex((message) => message.id === id);
    if (index !== -1) {
      this.messages[index] = updated;
      this.messages = sortMessages(this.messages);
    }
    this.rewriteMessageShard(updated);
    return updated;
  }

  list(): ChatMessage[] {
    return [...this.messages];
  }

  /** Find a client-created user message across the whole durable history. */
  findByClientMessageId(clientMessageId: string): ChatMessage | null {
    const loaded = this.messages.find(
      (message) => message.kind === "user" && message.clientMessageId === clientMessageId,
    );
    if (loaded) return loaded;
    if (!this.filePath) return null;

    for (const shard of this.manifest.shards) {
      const message = this.readShard(shard.name).find(
        (candidate) => candidate.kind === "user" && candidate.clientMessageId === clientMessageId,
      );
      if (message) return message;
    }
    return null;
  }

  get(id: string): ChatMessage | null {
    const loaded = this.messages.find((message) => message.id === id);
    if (loaded) return loaded;
    if (!this.filePath) return null;

    for (const shard of this.manifest.shards) {
      const message = this.readShard(shard.name).find((candidate) => candidate.id === id);
      if (message) return message;
    }
    return null;
  }

  /**
   * Find the user-facing filename recorded for an attachment id in any shard.
   * Used to name downloads: stored files are named `<id>.<ext>`, so the
   * original filename only exists in the channel history metadata. Scans all
   * shards (not just the preloaded recent window) so older messages resolve.
   */
  attachmentFilename(attachmentId: string): string | null {
    for (const message of this.historySince(0)) {
      for (const attachment of message.attachments ?? []) {
        if (attachment.id === attachmentId) return attachment.filename;
      }
    }
    return null;
  }

  markAbandonedActiveRuns(): ChatMessage[] {
    const completedAt = this.now().toISOString();
    const allMessages = this.readAllMessages();
    const updatedMessages: ChatMessage[] = [];
    const abandoned: ChatMessage[] = [];

    for (const message of allMessages) {
      const isActiveAgentRun = message.kind === "agent" && (
        message.runStatus === "running" || message.runStatus === "cancelling" || message.runStatus === "queued" || (message.status === "running" && Boolean(message.runId))
      );
      if (isActiveAgentRun) {
        const updated: ChatMessage = {
          ...message,
          content: message.runStatus === "queued"
            ? "排队任务已取消：Orbit 服务已关闭或重启，请重新发送任务。"
            : "运行已中断：Orbit 服务已关闭或重启，之前的数字员工进程已停止，请重新发送任务。",
          status: "cancelled",
          runStatus: "cancelled",
          startedAt: message.startedAt ?? message.createdAt,
          completedAt,
        };
        updatedMessages.push(updated);
        abandoned.push(updated);
      } else {
        updatedMessages.push(message);
      }
    }

    if (abandoned.length > 0) {
      if (this.filePath) {
        // Preflight the entire set before rewriting even the first active shard.
        this.checkWritable();
        const byId = new Map(abandoned.map((row) => [row.id, row]));
        for (const { name } of this.manifest.shards) {
          const rows = this.readShard(name);
          if (!rows.some((row) => byId.has(row.id))) continue;
          if (!this.writeShard(name, rows.map((row) => byId.get(row.id) ?? row))) throw dataError(this.shardPath(name));
        }
        this.saveManifest();
      } else {
        this.messages = updatedMessages;
      }
      this.load();
    }

    return abandoned;
  }

  /**
   * 写入逐席位派送回执。与 routeState 独立落盘：一条消息的 routeState 只表达
   * 「整体有没有派出去」，具体每个席位送到了没有看这里。
   */
  markSeatReceipts(id: string, seatReceipts: SeatDeliveryReceipt[]): ChatMessage | null {
    this.checkWritable();
    const existing = this.get(id);
    if (!existing) {
      return null;
    }

    const updated: ChatMessage = { ...existing, seatReceipts };
    const index = this.messages.findIndex((message) => message.id === id);
    if (index !== -1) {
      this.messages[index] = updated;
      this.messages = sortMessages(this.messages);
    }
    this.rewriteMessageShard(updated);
    return updated;
  }

  markRouteState(id: string, routeState: MessageRouteState): ChatMessage | null {
    this.checkWritable();
    const existing = this.get(id);
    if (!existing) {
      return null;
    }

    const updated = { ...existing, routeState };
    const index = this.messages.findIndex((message) => message.id === id);
    if (index !== -1) {
      this.messages[index] = updated;
      this.messages = sortMessages(this.messages);
    }
    this.rewriteMessageShard(updated);
    return updated;
  }

  historyState(): MessageHistoryState {
    if (!this.filePath || this.messages.length === 0) {
      return { hasOlderMessages: false, olderCursor: null };
    }

    const firstLoaded = this.messages[0];
    const firstLoadedShard = shardNameFor(firstLoaded.createdAt);
    const firstLoadedShardIndex = this.manifest.shards.findIndex((shard) => shard.name === firstLoadedShard);
    const hasOlderMessages = firstLoadedShardIndex > 0;
    return {
      hasOlderMessages,
      olderCursor: hasOlderMessages ? firstLoaded.id : null,
    };
  }

  listBefore(beforeId: string | null | undefined, limit = 50): MessagePage {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));

    if (!this.filePath) {
      const all = this.messages;
      const beforeIndex = beforeId ? all.findIndex((message) => message.id === beforeId) : all.length;
      const end = beforeIndex === -1 ? all.length : beforeIndex;
      const start = Math.max(0, end - boundedLimit);
      const messages = all.slice(start, end);
      return {
        messages,
        hasOlderMessages: start > 0,
        olderCursor: start > 0 ? messages[0]?.id ?? null : null,
      };
    }

    return this.listBeforeFromShards(beforeId, boundedLimit);
  }

  private load(): void {
    this.ensureMigrated();
    this.manifest = this.loadManifest();
    this.nextId = this.manifest.nextId;
    this.validateAndFixNextId();
    const recentShards = this.manifest.shards.slice(-this.recentShardCount);
    this.messages = sortMessages(recentShards.flatMap((shard) => this.readShard(shard.name)));
  }

  private validateAndFixNextId(): void {
    if (!this.filePath || this.manifest.shards.length === 0) return;
    const seen = new Set<string>();
    let maxId = 0;
    for (const shard of this.manifest.shards) {
      const rows = this.readShard(shard.name);
      if (rows.length !== shard.count) {
        this.damaged.add(shard.name);
        console.warn("[ORBIT_DATA] message count mismatch", this.shardPath(shard.name));
      }
      for (const message of rows) {
        if (seen.has(message.id)) throw dataError(this.shardPath(shard.name));
        seen.add(message.id);
        const match = /^msg_(\d+)$/.exec(message.id);
        if (match) {
          maxId = Math.max(maxId, Number(match[1]));
        }
      }
    }
    const needed = maxId + 1;
    if (!Number.isSafeInteger(needed)) throw dataError(this.manifestPath());
    if (!this.damaged.size && this.nextId < needed) {
      this.nextId = needed;
      this.manifest.nextId = needed;
      this.saveManifest();
    }
  }

  private ensureMigrated(): void {
    if (!this.filePath) return;
    this.generation = fileVersion(this.manifestPath());
    if (this.generation !== undefined) return;

    const file = this.filePath;
    if (fileVersion(this.shardDir()) !== undefined) {
      // A stale legacy blob must never overwrite newer shards after index loss.
      if (fileVersion(file) !== undefined) throw dataError(file);
      if (this.isEmptyShardDirectory()) return;
      this.manifest = this.rebuildManifest();
      if (!this.manifest.shards.length || this.damaged.size) throw dataError(this.shardDir());
      this.nextId = this.manifest.nextId;
      this.validateAndFixNextId();
      if (this.damaged.size) throw dataError(this.shardDir());
      this.saveManifest();
      return;
    }
    const legacy = readLegacyMessages(file);
    if (legacy) {
      this.nextId = Math.max(legacy.nextId ?? 1, nextIdFromMessages(legacy.messages));
      if (!Number.isSafeInteger(this.nextId)) throw dataError(file);
      this.manifest = { version: 1, nextId: this.nextId, shards: [] };
      this.writeAllMessages(sortMessages(legacy.messages));
    }
  }

  private loadManifest(): MessageManifest {
    const index = readManifest(this.shardDir());
    return index ? { ...index, shards: sortShards(index.shards) } : this.manifest;
  }

  private isEmptyShardDirectory(): boolean {
    const dir = this.shardDir();
    return fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0;
  }

  private checkWritable(): void {
    if (!this.filePath) return;
    const dir = this.shardDir();
    if (this.historyOnly || this.damaged.size || this.generation !== fileVersion(this.manifestPath())) {
      throw dataError(this.manifestPath());
    }
    if (this.generation === undefined) {
      // A new store may have been opened before another writer left orphan shards.
      if ((fileVersion(dir) !== undefined && !this.isEmptyShardDirectory()) || fileVersion(this.filePath) !== undefined) throw dataError(dir);
      return;
    }
    const disk = readManifest(dir);
    if (!disk || disk.nextId !== this.nextId) throw dataError(this.manifestPath());
    assertComplete(dir, disk);
    for (const { name } of disk.shards) {
      if (this.versions.get(name) !== fileVersion(this.shardPath(name))) throw dataError(this.shardPath(name));
    }
  }

  private saveMessage(message: ChatMessage): void {
    if (!this.filePath) return;
    const shardName = shardNameFor(message.createdAt);
    const shardPath = this.shardPath(shardName);
    try {
      fs.mkdirSync(path.dirname(shardPath), { recursive: true });
      const line = (this.partial.has(shardName) ? "\n" : "") + JSON.stringify(message) + os.EOL;
      fs.appendFileSync(shardPath, line);
      this.partial.delete(shardName);
      this.versions.set(shardName, fileVersion(shardPath));
      this.clearPersistenceWarning(shardPath);
      this.incrementShardMetadata(shardName, message, Buffer.byteLength(line));
      this.saveManifest();
    } catch (error) {
      this.damaged.add(shardName);
      this.warnPersistenceFailure("message shard", shardPath, error);
      throw error;
    }
  }

  private rewriteMessageShard(message: ChatMessage): void {
    if (!this.filePath) return;
    const shardName = this.findShardForMessage(message.id) ?? shardNameFor(message.createdAt);
    const messages = this.readShard(shardName).map((candidate) => (candidate.id === message.id ? message : candidate));
    if (this.damaged.size || !messages.some((row) => row.id === message.id)) throw dataError(this.shardPath(shardName));
    if (this.writeShard(shardName, sortMessages(messages))) {
      this.saveManifest();
    }
  }

  private writeAllMessages(messages: ChatMessage[]): void {
    const grouped = new Map<string, ChatMessage[]>();
    for (const message of messages) {
      const shardName = shardNameFor(message.createdAt);
      grouped.set(shardName, [...(grouped.get(shardName) ?? []), message]);
    }

    for (const [shardName, shardMessages] of grouped) {
      if (!this.writeShard(shardName, sortMessages(shardMessages))) throw dataError(this.shardPath(shardName));
    }
    this.saveManifest();
  }

  private writeShard(shardName: string, messages: ChatMessage[]): boolean {
    if (!this.filePath) return false;
    const shardPath = this.shardPath(shardName);
    if (this.damaged.size || !messages.every(isMessage)) throw dataError(shardPath);
    // Guard: never overwrite a non-empty shard with empty content. An empty
    // write only happens when readShard() parsed nothing (e.g. every line was
    // truncated/corrupted by a crash). Clobbering the file would permanently
    // destroy whatever bytes remain — keep the file and warn instead.
    if (messages.length === 0 && this.shardFileSize(shardPath) > 0) {
      this.warnEmptyWriteRefused(shardPath);
      return false;
    }
    try {
      fs.mkdirSync(path.dirname(shardPath), { recursive: true });
      const tmp = shardPath + ".tmp";
      const body = messages.map((message) => JSON.stringify(message) + os.EOL).join("");
      fs.writeFileSync(tmp, body);
      if (!this.replaceFileWithRetry(tmp, shardPath, "message shard")) {
        return false;
      }
      this.versions.set(shardName, fileVersion(shardPath));
      this.partial.delete(shardName);
      this.upsertShardMetadata(shardName, messages);
      return true;
    } catch (error) {
      this.warnPersistenceFailure("message shard", shardPath, error);
      return false;
    }
  }

  private listBeforeFromShards(beforeId: string | null | undefined, limit: number): MessagePage {
    const shards = this.manifest.shards;
    if (shards.length === 0) {
      const all = this.messages;
      const beforeIndex = beforeId ? all.findIndex((message) => message.id === beforeId) : all.length;
      const end = beforeIndex === -1 ? all.length : beforeIndex;
      const start = Math.max(0, end - limit);
      const messages = all.slice(start, end);
      return { messages, hasOlderMessages: start > 0, olderCursor: start > 0 ? messages[0]?.id ?? null : null };
    }

    // Find the shard containing the beforeId cursor
    let endShardIndex = shards.length; // default: include up to last shard
    let messagesBeforeCursor: ChatMessage[] = [];
    if (beforeId) {
      for (let i = shards.length - 1; i >= 0; i--) {
        const shardMessages = this.readShard(shards[i].name);
        const cursorIndex = shardMessages.findIndex((message) => message.id === beforeId);
        if (cursorIndex !== -1) {
          endShardIndex = i;
          messagesBeforeCursor = shardMessages.slice(0, cursorIndex);
          break;
        }
      }
      if (endShardIndex === shards.length) {
        // cursor not found, treat as end
        messagesBeforeCursor = [];
      }
    }

    // Walk backwards through shards accumulating messages until we have `limit`
    const collected: ChatMessage[] = [];
    let earliestShardRead = endShardIndex;
    let skippedInEarliestShard = 0;

    // First, take from messagesBeforeCursor (already in the cursor's shard)
    for (let i = messagesBeforeCursor.length - 1; i >= 0 && collected.length < limit; i--) {
      collected.unshift(messagesBeforeCursor[i]);
    }
    if (messagesBeforeCursor.length > 0 && collected.length < messagesBeforeCursor.length) {
      skippedInEarliestShard = messagesBeforeCursor.length - collected.length;
    }

    // Then walk backwards through older shards
    for (let i = endShardIndex - 1; i >= 0 && collected.length < limit; i--) {
      const shardMessages = sortMessages(this.readShard(shards[i].name));
      earliestShardRead = i;
      const toTake = Math.min(limit - collected.length, shardMessages.length);
      if (toTake < shardMessages.length) {
        skippedInEarliestShard = shardMessages.length - toTake;
      } else {
        skippedInEarliestShard = 0;
      }
      collected.unshift(...shardMessages.slice(shardMessages.length - toTake));
    }

    // Determine hasOlderMessages without re-reading shards:
    // - If we skipped messages in the earliest shard we read
    // - Or if there are shards before the earliest one we read
    const hasOlderMessages = skippedInEarliestShard > 0 || earliestShardRead > 0;

    return {
      messages: collected,
      hasOlderMessages,
      olderCursor: hasOlderMessages ? collected[0]?.id ?? null : null,
    };
  }

  private readAllMessages(): ChatMessage[] {
    if (!this.filePath) return [...this.messages];
    return sortMessages(this.manifest.shards.flatMap((shard) => this.readShard(shard.name)));
  }

  private readShard(shardName: string): ChatMessage[] {
    const file = this.shardPath(shardName);
    const { messages, corruptLines, partial } = readShardFile(file);
    // A later read must not silently accept an external replacement as our generation.
    if (!this.versions.has(shardName)) this.versions.set(shardName, fileVersion(file));
    if (partial) this.partial.add(shardName);
    if (corruptLines) {
      this.damaged.add(shardName);
      this.warnCorruptShard(shardName, corruptLines);
    }
    return messages;
  }

  private findShardForMessage(id: string): string | null {
    for (const shard of this.manifest.shards) {
      if (this.readShard(shard.name).some((message) => message.id === id)) {
        return shard.name;
      }
    }
    return null;
  }

  private incrementShardMetadata(shardName: string, message: ChatMessage, lineBytes: number): void {
    const existing = this.manifest.shards.find((s) => s.name === shardName);
    if (existing) {
      if (message.createdAt < existing.firstCreatedAt) existing.firstCreatedAt = message.createdAt;
      if (message.createdAt > existing.lastCreatedAt) existing.lastCreatedAt = message.createdAt;
      existing.count += 1;
      existing.bytes += lineBytes;
    } else {
      this.manifest.shards = sortShards([...this.manifest.shards, {
        name: shardName,
        firstCreatedAt: message.createdAt,
        lastCreatedAt: message.createdAt,
        count: 1,
        bytes: lineBytes,
      }]);
    }
    this.manifest.nextId = Math.max(this.manifest.nextId, this.nextId);
  }

  private upsertShardMetadata(shardName: string, messages: ChatMessage[]): void {
    const existing = this.manifest.shards.filter((shard) => shard.name !== shardName);
    if (messages.length === 0) {
      this.manifest.shards = sortShards(existing);
      return;
    }

    const sorted = sortMessages(messages);
    const shardPath = this.shardPath(shardName);
    const metadata: MessageShard = {
      name: shardName,
      firstCreatedAt: sorted[0].createdAt,
      lastCreatedAt: sorted[sorted.length - 1].createdAt,
      count: sorted.length,
      bytes: fs.existsSync(shardPath) ? fs.statSync(shardPath).size : 0,
    };
    this.manifest.shards = sortShards([...existing, metadata]);
    this.manifest.nextId = Math.max(this.manifest.nextId, this.nextId);
  }

  private rebuildManifest(): MessageManifest {
    const shards: MessageShard[] = [];
    for (const entry of fs.readdirSync(this.shardDir())) {
      if (!entry.endsWith(".ndjson")) continue;
      const messages = sortMessages(this.readShard(entry));
      if (messages.length === 0) throw dataError(this.shardPath(entry));
      shards.push({
        name: entry,
        firstCreatedAt: messages[0].createdAt,
        lastCreatedAt: messages[messages.length - 1].createdAt,
        count: messages.length,
        bytes: fs.statSync(this.shardPath(entry)).size,
      });
    }
    return { version: 1, nextId: nextIdFromMessages(this.readAllFromShards(shards)), shards: sortShards(shards) };
  }

  private readAllFromShards(shards: MessageShard[]): ChatMessage[] {
    return sortMessages(shards.flatMap((shard) => this.readShard(shard.name)));
  }

  private saveManifest(): void {
    if (!this.filePath) return;
    const manifestPath = this.manifestPath();
    try {
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
      const tmp = manifestPath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.manifest, null, 2) + os.EOL);
      if (!this.replaceFileWithRetry(tmp, manifestPath, "message manifest")) throw dataError(manifestPath);
      this.generation = fileVersion(manifestPath);
    } catch (error) {
      this.warnPersistenceFailure("message manifest", manifestPath, error);
      throw error;
    }
  }

  private replaceFileWithRetry(tmpPath: string, targetPath: string, kind: string): boolean {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= FILE_REPLACE_RETRIES; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        this.clearPersistenceWarning(targetPath);
        return true;
      } catch (error) {
        lastError = error;
        if (!isRetryableFileLockError(error) || attempt === FILE_REPLACE_RETRIES) {
          break;
        }
        sleepSync(FILE_REPLACE_RETRY_DELAY_MS);
      }
    }

    this.warnPersistenceFailure(kind, targetPath, lastError);
    return false;
  }

  private warnPersistenceFailure(kind: string, targetPath: string, error: unknown): void {
    if (this.warnedPersistenceTargets.has(targetPath)) return;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[orbit] failed to persist ${kind} ${targetPath}: ${message}`);
    this.warnedPersistenceTargets.add(targetPath);
  }

  private clearPersistenceWarning(targetPath: string): void {
    this.warnedPersistenceTargets.delete(targetPath);
  }

  private shardFileSize(shardPath: string): number {
    try {
      return fs.existsSync(shardPath) ? fs.statSync(shardPath).size : 0;
    } catch {
      return 0;
    }
  }

  private warnCorruptShard(shardName: string, corruptLines: number): void {
    if (this.warnedShardIssues.has(shardName)) return;
    console.warn(`[orbit] skipped ${corruptLines} corrupt line(s) in message shard ${this.shardPath(shardName)}; the affected messages may be unreadable`);
    this.warnedShardIssues.add(shardName);
  }

  private warnEmptyWriteRefused(shardPath: string): void {
    if (this.warnedShardIssues.has(shardPath)) return;
    console.warn(`[orbit] refused to overwrite non-empty message shard ${shardPath} with empty content to prevent data loss`);
    this.warnedShardIssues.add(shardPath);
  }

  private shardDir(): string {
    if (!this.filePath) throw new Error("Message path is not configured.");
    return path.join(path.dirname(this.filePath), "messages");
  }

  private shardPath(shardName: string): string {
    return path.join(this.shardDir(), shardName);
  }

  private manifestPath(): string {
    return path.join(this.shardDir(), MANIFEST_FILE);
  }
}

export function readLegacyMessages(file: string) {
  return readState(file, (value) => {
    const data = value as PersistedData;
    if (!Array.isArray(data?.messages) || !data.messages.every(isMessage)
      || new Set(data.messages.map((m) => m.id)).size !== data.messages.length
      || (data.nextId !== undefined && (!Number.isSafeInteger(data.nextId) || data.nextId < 1))) throw dataError(file);
    return data;
  });
}

function shardNameFor(createdAt: string): string {
  const date = createdAt.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}.ndjson` : "unknown-date.ndjson";
}

function sortMessages(messages: ChatMessage[]): ChatMessage[] {
  return [...messages].sort((a, b) => {
    const byDate = a.createdAt.localeCompare(b.createdAt);
    if (byDate !== 0) return byDate;
    return a.id.localeCompare(b.id);
  });
}

function sortShards(shards: MessageShard[]): MessageShard[] {
  return [...shards].sort((a, b) => a.name.localeCompare(b.name));
}

function nextIdFromMessages(messages: ChatMessage[]): number {
  let max = 0;
  for (const message of messages) {
    const match = /^msg_(\d+)$/.exec(message.id);
    if (match) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return max + 1;
}

function isRetryableFileLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EBUSY";
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
