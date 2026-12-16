import { modelRejection } from "../shared/model-policy.ts";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, normalize, resolve, sep } from "node:path";

/**
 * 派前预检：任一硬项不过即拒绝，且**绝不创建 run**。
 *
 * 版本快照原则：能拿到的如实记，拿不到标 `unknown`，**不许编**。
 */

export type CheckStatus = "pass" | "fail" | "unknown";

export type PreflightCheck = {
  /** 机器可读的检查项名。 */
  check: "seat" | "runtime" | "model" | "requiredFiles" | "versions";
  status: CheckStatus;
  /** 不通过的机器码（通过时不填）。 */
  reasonCode?: string;
  /** 面向人的说明。 */
  message?: string;
  /** 期望值（受控，不含敏感信息）。 */
  expected?: string;
  /** 实际观察到的值。 */
  observed?: string;
  observedAt: string;
};

export type VersionSnapshot = {
  orbitBuildId: string | null;
  /** 适配器/CLI 版本；拿不到就是 unknown，不填猜测值。 */
  adapterVersion: string | null;
  cliVersion: string | null;
  unknown: string[];
};

export type PreflightInput = {
  /** 席位是否存在且启用。 */
  seat: { agentId: string; enabled: boolean } | null;
  /** runtime 是否可启动（来自现有 runtime-probe / availability）。 */
  runtime: { kind: string; available: boolean } | null;
  /** 席位首选模型与当前可选列表。 */
  model: { preferredModelId: string | null; choices: string[] };
  /** 必需文件（相对 workspace 根）。 */
  requiredFiles: string[];
  /** workspace 根目录绝对路径。 */
  workspacePath: string;
  /** 版本快照（可为空，内部会标 unknown）。 */
  versions: { orbitBuildId?: string | null; adapterVersion?: string | null; cliVersion?: string | null };
};

export type PreflightResult = {
  ok: boolean;
  checks: PreflightCheck[];
  versions: VersionSnapshot;
  /** 汇总：不通过的检查项名。 */
  failed: string[];
};

/** 必需文件数量上限，超过直接拒绝（避免一次预检扫爆目录）。 */
export const MAX_REQUIRED_FILES = 64;

/**
 * 执行预检。
 *
 * 注意：本函数**只读**，不创建任何 run、不写任何状态。
 */
export function runPreflight(input: PreflightInput): PreflightResult {
  const now = new Date().toISOString();
  const checks: PreflightCheck[] = [];

  // 1) 席位
  if (input.seat === null) {
    checks.push({ check: "seat", status: "fail", reasonCode: "SEAT_NOT_FOUND", message: `席位不存在：${input.seat === null ? "未注册" : ""}`, observedAt: now });
  } else if (!input.seat.enabled) {
    checks.push({ check: "seat", status: "fail", reasonCode: "SEAT_DISABLED", message: `席位未启用：${input.seat.agentId}`, observedAt: now });
  } else {
    checks.push({ check: "seat", status: "pass", observed: input.seat.agentId, observedAt: now });
  }

  // 2) runtime
  if (input.runtime === null) {
    checks.push({ check: "runtime", status: "fail", reasonCode: "RUNTIME_UNKNOWN", message: "运行时未注册", observedAt: now });
  } else if (!input.runtime.available) {
    checks.push({ check: "runtime", status: "fail", reasonCode: "RUNTIME_UNAVAILABLE", message: `运行时不可用：${input.runtime.kind}`, observedAt: now });
  } else {
    checks.push({ check: "runtime", status: "pass", observed: input.runtime.kind, observedAt: now });
  }

  // 3) 模型：首选模型必须在当前列表里。列表为空时无法确认 → unknown 也是阻断。
  const preferred = input.model.preferredModelId;
  const rejection = modelRejection(input.runtime?.kind ?? "", preferred ?? undefined);
  if (!preferred) {
    checks.push({ check: "model", status: "fail", reasonCode: "MODEL_NOT_SELECTED", message: "席位未设定首选模型", observedAt: now });
  } else if (rejection) {
    checks.push({ check: "model", status: "fail", reasonCode: "MODEL_RETIRED", message: rejection, observedAt: now });
  } else if (input.model.choices.length === 0) {
    checks.push({ check: "model", status: "unknown", reasonCode: "MODEL_LIST_UNAVAILABLE", message: "当前模型列表不可得，无法确认首选模型", observed: preferred, observedAt: now });
  } else if (input.runtime?.kind === "antigravity"
    ? !input.model.choices.includes(preferred)
    : !modelChoiceMatches(preferred, input.model.choices)) {
    checks.push({ check: "model", status: "fail", reasonCode: "MODEL_MISMATCH", message: `首选模型不在当前列表：${preferred}`, expected: preferred, observed: input.model.choices.slice(0, 5).join(","), observedAt: now });
  } else {
    checks.push({ check: "model", status: "pass", observed: preferred, observedAt: now });
  }

  // 4) 必需文件：逐个存在性 + 必须是普通文件（目录不算齐）
  const fileChecks = checkRequiredFiles(input.requiredFiles, input.workspacePath, now);
  checks.push(...fileChecks);

  // 5) 版本快照：**记录用，不阻断**。
  //    版本是审计信息，不是执行前提：拿不到时标 unknown 并如实上报，
  //    但不因此拦下任务（否则适配器版本读取路径一变就全站阻断）。
  //    真正的阻断项只有：席位、runtime、模型、必需文件。
  const versions = buildVersionSnapshot(input.versions);
  checks.push({
    check: "versions",
    status: versions.unknown.length === 0 ? "pass" : "unknown",
    ...(versions.unknown.length > 0 ? { reasonCode: "VERSION_UNKNOWN", message: `未能确认：${versions.unknown.join("、")}` } : {}),
    observedAt: now,
  });

  // 硬项：只有 fail 阻断。versions 的 unknown 不参与阻断。
  const blocking = checks.filter((item) => item.check !== "versions");
  const failed = blocking.filter((item) => item.status !== "pass").map((item) => item.check);
  return { ok: failed.length === 0, checks, versions, failed };
}

/**
 * 首选模型是否落在可选列表里。
 *
 * runtime 的模型选项常带推理档位后缀（`gpt-6.3-astra[high]`），而配置里存的是
 * 不带档位的模型 id。两种写法都视为同一模型；不做模糊前缀匹配，避免把
 * `gpt-6.3` 误配到 `gpt-6.30`。
 */
function modelChoiceMatches(preferred: string, choices: readonly string[]): boolean {
  if (choices.includes(preferred)) return true;
  // A dsh channel/model tuple and an explicit effort must match exactly.
  if (preferred.includes("[")) return false;
  return choices.some((choice) => choice.replace(/\[[a-z0-9_-]+\]$/i, "") === preferred);
}

function checkRequiredFiles(files: readonly string[], workspacePath: string, now: string): PreflightCheck[] {
  if (files.length === 0) return [];
  if (files.length > MAX_REQUIRED_FILES) {
    return [{
      check: "requiredFiles", status: "fail", reasonCode: "TOO_MANY_FILES",
      message: `必需文件超过上限 ${MAX_REQUIRED_FILES}`, observed: `${files.length}`, observedAt: now,
    }];
  }
  const root = resolve(workspacePath);
  const results: PreflightCheck[] = [];
  for (const file of files) {
    // 越界检查：不允许绝对路径或跳出工作区。
    if (isAbsolute(file) || normalize(file).split(sep).includes("..")) {
      results.push({ check: "requiredFiles", status: "fail", reasonCode: "INPUT_OUT_OF_ROOT", message: `路径必须在工作区内：${file}`, observed: file, observedAt: now });
      continue;
    }
    const target = join(root, file);
    if (!existsSync(target)) {
      results.push({ check: "requiredFiles", status: "fail", reasonCode: "INPUT_MISSING", message: `必需文件不存在：${file}`, expected: file, observedAt: now });
      continue;
    }
    let isFile = false;
    try {
      isFile = statSync(target).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      // 目录存在不等于文件齐全。
      results.push({ check: "requiredFiles", status: "fail", reasonCode: "INPUT_NOT_FILE", message: `必需路径不是普通文件：${file}`, expected: file, observedAt: now });
      continue;
    }
    results.push({ check: "requiredFiles", status: "pass", observed: file, observedAt: now });
  }
  return results;
}

function buildVersionSnapshot(
  input: { orbitBuildId?: string | null; adapterVersion?: string | null; cliVersion?: string | null },
): VersionSnapshot {
  const unknown: string[] = [];
  const orbitBuildId = input.orbitBuildId ?? null;
  const adapterVersion = input.adapterVersion ?? null;
  const cliVersion = input.cliVersion ?? null;
  if (orbitBuildId === null) unknown.push("orbitBuildId");
  if (adapterVersion === null) unknown.push("adapterVersion");
  if (cliVersion === null) unknown.push("cliVersion");
  return { orbitBuildId, adapterVersion, cliVersion, unknown };
}

/** 安全路径拼接：只接受相对路径，已在调用前过滤越界。 */
function join(root: string, relative: string): string {
  return resolve(root, relative);
}
