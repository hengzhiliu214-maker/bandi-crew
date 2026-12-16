import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

export function dataError(file: string): Error {
  return new Error(`[ORBIT_DATA] 文件不可读、损坏或状态不一致，已停止写入，请核对：${file}`);
}

export function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/** Only a genuinely absent file can initialize a new store. Never echo JSON contents. */
export function readState<T>(file: string, decode: (value: unknown) => T): T | undefined {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
    return decode(JSON.parse(text));
  } catch {
    throw dataError(file);
  }
}

export function readLastActive(file: string) {
  return readState(file, value => {
    const last = value as { workspaceId: string; conversationId: string };
    // An empty conversationId is a valid workspace without a selected conversation.
    if (typeof last?.workspaceId !== "string" || !last.workspaceId.trim()
      || typeof last.conversationId !== "string") throw dataError(file);
    return last;
  });
}

/** No timeout takeover: an old PID or timestamp is not proof that a writer has stopped. */
export function ownDataRoot(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.realpathSync(dir);
  const lock = path.join(root, ".orbit-writer.lock");
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString(), token: randomUUID() });
  try {
    fs.writeFileSync(lock, owner, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`[orbit] ORBIT_DATA_ROOT 已被占用或留有旧锁：${lock}。拒绝重复启动；请先核实并停止原实例，或指定其他数据根。`);
  }
  process.once("exit", () => {
    try {
      if (fs.readFileSync(lock, "utf8") === owner) fs.unlinkSync(lock);
    } catch {
      console.warn(`[orbit] 请核对数据根锁：${lock}`);
    }
  });
  return root;
}

/** Detect out-of-band damage or another in-process store replacing the loaded generation. */
export function fileVersion(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat && [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}
