import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 版本事实读取：只报**能真正读到**的值，读不到返回 null（不猜、不编）。
 *
 * 缓存：进程内 5 分钟。版本在一个进程生命周期里不会变，重复探测没意义。
 */

/** 版本探测超时（毫秒）。 */
const PROBE_TIMEOUT_MS = 5_000;

/** 缓存有效期（毫秒）。 */
const CACHE_TTL_MS = 5 * 60 * 1000;

export type VersionFacts = {
  orbitBuildId: string | null;
  adapterVersion: string | null;
  cliVersion: string | null;
  /** 读取来源说明，便于审计"这个值怎么来的"。 */
  sources: Record<string, string>;
};

type CacheEntry = { at: number; facts: VersionFacts };

/** 缓存按"运行时 + CLI + 项目根"分键：同目录先后查两种 runtime 不会互相串值（P1-5）。 */
const cache = new Map<string, CacheEntry>();

/** 清缓存（测试与长驻进程手动刷新用）。 */
export function resetVersionCache(): void {
  cache.clear();
}

/**
 * 读取版本事实。
 *
 * - `orbitBuildId`：包版本（package.json 的 version）。构建号专用 env 优先。
 * - `adapterVersion`：`@agentclientprotocol/<runtime>-acp` 的包版本，从
 *   `node_modules` 实际安装的 package.json 读，不读安装声明。
 * - `cliVersion`：runtime CLI 的 `--version` 输出（单行取版本号）。
 */
export async function readVersionFacts(
  options: {
    /** 仓库根（含 node_modules）。 */
    projectRoot: string;
    /** runtime kind，如 codex。 */
    runtimeKind?: string;
    /** CLI 可执行文件名，如 codex。 */
    cliCommand?: string | null;
    now?: () => number;
  },
): Promise<VersionFacts> {
  const now = options.now ?? (() => Date.now());
  const cacheKey = `${options.runtimeKind ?? ""}\u0000${options.cliCommand ?? ""}\u0000${options.projectRoot}`;
  const hit = cache.get(cacheKey);
  if (hit && now() - hit.at < CACHE_TTL_MS) return hit.facts;

  const sources: Record<string, string> = {};

  // 1) 构建号：env 优先，其次 package.json 版本
  let orbitBuildId: string | null = process.env.ORBIT_BUILD_ID?.trim() || null;
  if (orbitBuildId !== null) {
    sources.orbitBuildId = "env:ORBIT_BUILD_ID";
  } else {
    orbitBuildId = readPackageVersion(join(options.projectRoot, "package.json"));
    sources.orbitBuildId = orbitBuildId === null ? "unavailable" : "package.json";
  }

  // 2) 适配器版本：从实际安装的包读，而不是依赖声明
  let adapterVersion: string | null = null;
  if (options.runtimeKind) {
    const adapterPath = join(
      options.projectRoot, "node_modules", "@agentclientprotocol",
      options.runtimeKind === "claude-code" ? "claude-agent-acp" : `${options.runtimeKind}-acp`, "package.json",
    );
    adapterVersion = readPackageVersion(adapterPath);
    sources.adapterVersion = adapterVersion === null ? "unavailable" : adapterPath;
  } else {
    sources.adapterVersion = "unavailable:no-runtime";
  }

  // 3) CLI 版本：执行 `--version`
  let cliVersion: string | null = null;
  if (options.cliCommand) {
    cliVersion = await probeCliVersion(options.cliCommand, options.projectRoot);
    sources.cliVersion = cliVersion === null ? "unavailable" : `${options.cliCommand} --version`;
  } else {
    sources.cliVersion = "unavailable:no-command";
  }

  const facts: VersionFacts = { orbitBuildId, adapterVersion, cliVersion, sources };
  cache.set(cacheKey, { at: now(), facts });
  return facts;
}

function readPackageVersion(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim().length > 0 ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

/** 执行 `<cli> --version` 并抽出第一段版本号。失败返回 null。 */
async function probeCliVersion(command: string, cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(command, ["--version"], {
      cwd,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    const match = stdout.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
    return match ? match[0] : null;
  } catch {
    return null;
  }
}
