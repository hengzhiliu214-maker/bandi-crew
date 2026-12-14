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
  const statusRaw = await git(root, ["status", "--porcelain"], gaps, "STATUS_UNAVAILABLE");
  const diffStat = await git(root, ["diff", "--stat"], gaps, "DIFFSTAT_UNAVAILABLE");

  let statusPorcelain = statusRaw === null ? [] : statusRaw.split("\n").filter((line) => line.trim().length > 0);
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
    if (change === "deleted" || !existsSync(absolute)) {
      changedFiles.push({ path, change: change === "added" ? "added" : "deleted", sha256: null, bytes: null });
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

/** 解析 `git status --porcelain` 的一行。 */
function parsePorcelainLine(line: string, _root: string): { path: string; change: ChangedFile["change"] } | null {
  if (line.length < 4) return null;
  const code = line.slice(0, 2);
  // 重命名形态 `R  old -> new`：取新路径。
  let path = line.slice(3);
  const arrow = path.indexOf(" -> ");
  if (arrow >= 0) path = path.slice(arrow + 4);
  if (!path) return null;
  if (code.includes("D")) return { path, change: "deleted" };
  if (code.includes("A") || code === "??") return { path, change: "added" };
  return { path, change: "modified" };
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
