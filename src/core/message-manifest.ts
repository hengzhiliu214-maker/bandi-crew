import fs from "node:fs";
import path from "node:path";
import type { MessageManifest } from "./message-store.ts";
import { dataError, readState } from "./data-safety.ts";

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
        || typeof shard.firstCreatedAt !== "string" || typeof shard.lastCreatedAt !== "string") throw dataError(file);
    }
    if (disk.size) throw dataError(file);
    return index;
  });
}
