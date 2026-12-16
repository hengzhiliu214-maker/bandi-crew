import fs from "node:fs";
import path from "node:path";
import type { ChatMessage } from "../shared/types.ts";
import type { MessageManifest } from "./message-store.ts";
import { dataError, readState, isTimestamp } from "./data-safety.ts";

/** Both the writer and destructive retention must agree on the complete shard set. */
export function readManifest(dir: string): MessageManifest | undefined {
  const file = path.join(dir, "manifest.json");
  return readState(file, (value) => {
    const index = value as MessageManifest;
    if (index?.version !== 1 || !Number.isSafeInteger(index.nextId) || index.nextId < 1
      || !Array.isArray(index.shards)) throw dataError(file);
    const disk = new Set(fs.readdirSync(dir).filter((name) => name.endsWith(".ndjson")));
    for (const shard of index.shards) {
      if (!disk.delete(shard?.name) || !fs.lstatSync(path.join(dir, shard.name)).isFile()
        || !Number.isSafeInteger(shard.count) || shard.count <= 0
        || !Number.isSafeInteger(shard.bytes) || shard.bytes < 0
        || !isTimestamp(shard.firstCreatedAt) || !isTimestamp(shard.lastCreatedAt)) throw dataError(file);
    }
    if (disk.size) throw dataError(file);
    return index;
  });
}

export function isMessage(value: unknown): value is ChatMessage {
  const row = value as ChatMessage;
  return typeof row?.id === "string" && !!row.id.trim() && isTimestamp(row.createdAt)
    && ["user", "agent", "system"].includes(row.kind) && typeof row.content === "string";
}

/** Keep readable rows available without ever rewriting a partially decoded file. */
export function readShardFile(file: string) {
  try {
    if (!fs.lstatSync(file).isFile()) throw dataError(file);
    const bytes = fs.readFileSync(file);
    const messages: ChatMessage[] = [];
    let corruptLines = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let start = 0; start < bytes.length;) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf + 1;
      const raw = bytes.subarray(start, end);
      start = end;
      try {
        const line = decoder.decode(raw);
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!isMessage(row)) throw dataError(file);
        messages.push(row);
      } catch {
        corruptLines++;
      }
    }
    return { messages, corruptLines, partial: bytes.length > 0 && bytes.at(-1) !== 10 };
  } catch {
    throw dataError(file);
  }
}

/** Call with a freshly read manifest, before the first mutation of a conversation. */
export function assertComplete(dir: string, manifest: MessageManifest, visit?: (row: ChatMessage) => void): void {
  const seen = new Set<string>();
  for (const shard of manifest.shards) {
    const file = path.join(dir, shard.name);
    const { messages, corruptLines } = readShardFile(file);
    if (corruptLines || messages.length !== shard.count) throw dataError(file);
    for (const row of messages) {
      const { id } = row;
      visit?.(row);
      if (seen.has(id)) throw dataError(file);
      seen.add(id);
      const match = /^msg_(\d+)$/.exec(id);
      if (match && Number(match[1]) >= manifest.nextId) throw dataError(file);
    }
  }
}
