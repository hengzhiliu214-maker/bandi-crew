import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 交付证据采集：系统实采，**不下通过结论**、**不自动跑测试**。
 *
 * 只做只读 git 查询与文件字节摘要；任何一步失败都写进 gaps，不吞掉。
 */

/** 单文件摘要上限：超过则跳过并记 gap（避免读巨大二进制）。 */
export const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;

/** 摘要文件数量上限。 */
export const MAX_HASH_FILES = 200;

/** git 命令超时（毫秒）。 */
const GIT_TIMEOUT_MS = 15_000;

export type ChangedFile = {
  path: string;
  change: "added" | "modified" | "deleted";
  /** 跳过摘要时写 null 并记 gap。 */
  sha256: string | null;
  bytes: number | null;
};

export type EvidenceBundle = {
  schemaVersion: 1;
  collectedAt: string;
  repoPath: string;
  git: {
    head: string | null;
    branch: string | null;
    /** `git status --porcelain` 原始行（受控数量上限）。 */
    statusPorcelain: string[];
    statusTruncated: boolean;
    diffStat: string | null;
  };
  changedFiles: ChangedFile[];
  /** 采集缺口：跳过的大文件、失败的命令等。 */
  gaps: Array<{ code: string; detail: string }>;
  /** 明确声明：不跑测试、不判定通过。 */
  disclaimer: string;
};

const DISCLAIMER = "系统仅采集事实，不运行测试、不判断通过与否；真伪与验收由 Muse 决定。";

export async function collectEvidence(repoPath: string): Promise<EvidenceBundle> {
  const root = resolve(repoPath);
  const collectedAt = new Date().toISOString();
  const gaps: Array<{ code: string; detail: string }> = [];

  if (!existsSync(root)) {
    return {
      schemaVersion: 1, collectedAt, repoPath: root,
      git: { head: null, branch: null, statusPorcelain: [], statusTruncated: false, diffStat: null },
      changedFiles: [],
      gaps: [{ code: "REPO_NOT_FOUND", detail: root }],
      disclaimer: DISCLAIMER,
    };
  }

  // 1) git 事实（只读命令）
  const head = await git(root, ["rev-parse", "HEAD"], gaps, "HEAD_UNAVAILABLE");
  const branch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"], gaps, "BRANCH_UNAVAILABLE");
  // `-z`：NUL 分隔、**路径不做引号/八进制转义**，中文等非 ASCII 文件名原样返回。
  // 用默认 porcelain 会得到 `"\346\212\245..."` 这类转义串，按显示串去查找
  // 必然找不到文件，从而把"已修改"误记成"删除"（P1-2）。
  const statusRaw = await gitRaw(root, ["status", "--porcelain", "-z"], gaps, "STATUS_UNAVAILABLE");
  const diffStat = await git(root, ["diff", "--stat"], gaps, "DIFFSTAT_UNAVAILABLE");

  let statusPorcelain = statusRaw === null ? [] : splitPorcelainZ(statusRaw);
  let statusTruncated = false;
  if (statusPorcelain.length > MAX_HASH_FILES) {
    statusPorcelain = statusPorcelain.slice(0, MAX_HASH_FILES);
    statusTruncated = true;
    gaps.push({ code: "STATUS_TRUNCATED", detail: `超过 ${MAX_HASH_FILES} 行，只保留前 ${MAX_HASH_FILES} 行` });
  }

  // 2) 变更文件字节摘要
  const changedFiles: ChangedFile[] = [];
  for (const line of statusPorcelain) {
    const parsed = parsePorcelainLine(line, root);
    if (parsed === null) {
      gaps.push({ code: "STATUS_LINE_UNPARSED", detail: line });
      continue;
    }
    const { path, change } = parsed;
    const absolute = resolve(root, path);
    const present = existsSync(absolute);
    if (change === "deleted") {
      changedFiles.push({ path, change: "deleted", sha256: null, bytes: null });
      continue;
    }
    if (!present) {
      // 状态说存在、实际读不到：不臆断成删除，明确记缺口（P1-2）。
      gaps.push({ code: "PATH_UNRESOLVED", detail: path });
      changedFiles.push({ path, change, sha256: null, bytes: null });
      continue;
    }
    const digest = hashFile(absolute, path, gaps);
    changedFiles.push({ path, change, sha256: digest.sha256, bytes: digest.bytes });
  }

  return {
    schemaVersion: 1,
    collectedAt,
    repoPath: root,
    git: {
      head: head === null ? null : head.trim(),
      branch: branch === null ? null : branch.trim(),
      statusPorcelain,
      statusTruncated,
      diffStat: diffStat === null ? null : diffStat.trimEnd(),
    },
    changedFiles,
    gaps,
    disclaimer: DISCLAIMER,
  };
}

function hashFile(absolute: string, relative: string, gaps: Array<{ code: string; detail: string }>): { sha256: string | null; bytes: number | null } {
  let size = 0;
  try {
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      gaps.push({ code: "SKIP_NOT_FILE", detail: relative });
      return { sha256: null, bytes: null };
    }
    size = stat.size;
  } catch {
    gaps.push({ code: "STAT_UNREADABLE", detail: relative });
    return { sha256: null, bytes: null };
  }
  if (size > MAX_HASH_FILE_BYTES) {
    // 明确跳过规则：超过上限不摘要，记 gap，不默默省略。
    gaps.push({ code: "SKIP_TOO_LARGE", detail: `${relative} (${size} bytes > ${MAX_HASH_FILE_BYTES})` });
    return { sha256: null, bytes: size };
  }
  try {
    return { sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"), bytes: size };
  } catch {
    gaps.push({ code: "HASH_UNREADABLE", detail: relative });
    return { sha256: null, bytes: size };
  }
}

/**
 * 切分 `git status --porcelain -z` 的输出。
 *
 * 每条以 NUL 结尾；重命名/复制形态后**紧跟一条 NUL 分隔的旧路径**，
 * 需要一起消费掉，否则会把旧路径当成独立条目。
 */
function splitPorcelainZ(raw: string): string[] {
  const entries: string[] = [];
  const parts = raw.split("\u0000");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.length === 0) continue;
    entries.push(part);
    const code = part.slice(0, 2);
    // R（重命名）与 C（复制）后跟旧路径，跳过它。
    if (code.includes("R") || code.includes("C")) index += 1;
  }
  return entries;
}

/** 解析 `git status --porcelain` 的一行。 */
function parsePorcelainLine(line: string, _root: string): { path: string; change: ChangedFile["change"] } | null {
  // `-z` 形态：`XY<space>path`，路径不含引号与转义。
  if (line.length < 4) return null;
  const code = line.slice(0, 2);
  let path = line.slice(3);
  // 兼容非 -z 形态的 `old -> new`。
  const arrow = path.indexOf(" -> ");
  if (arrow >= 0) path = path.slice(arrow + 4);
  if (!path) return null;
  if (code.includes("D")) return { path, change: "deleted" };
  if (code.includes("A") || code === "??") return { path, change: "added" };
  return { path, change: "modified" };
}

/** 与 `git` 相同但**不经 trim/换行处理**，用于 -z 输出。 */
async function gitRaw(
  cwd: string,
  args: string[],
  gaps: Array<{ code: string; detail: string }>,
  failureCode: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.pager=cat", ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    });
    return stdout;
  } catch (error) {
    gaps.push({ code: failureCode, detail: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return null;
  }
}

async function git(
  cwd: string,
  args: string[],
  gaps: Array<{ code: string; detail: string }>,
  failureCode: string,
): Promise<string | null> {
  try {
    // 禁用外部 diff/textconv，避免被仓库配置影响；不解释任何用户输入。
    const { stdout } = await execFileAsync("git", ["-c", "core.pager=cat", ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    gaps.push({ code: failureCode, detail: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return null;
  }
}
