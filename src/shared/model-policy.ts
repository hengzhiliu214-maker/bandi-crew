import type { AgentModelChoice } from "./types.ts";

// Verified releases before 2026-09-15 only. No ordering by version, no
// substring/label heuristics: aliases and later variants may be independent.
const retired = new Set([
  "gpt-6-astra", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol",
  "gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.3-codex",
  "gpt-5.2", "gpt-5.2-codex", "gpt-5.1", "gpt-5", "gpt-4o", "gpt-4.1",
  "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6",
  "claude-opus-5", "claude-sonnet-5", "claude-fable-5", "claude-haiku-4-5",
  "deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v3-2-volc", "deepseek-v3.2",
  "glm-4.7", "glm-5", "glm-5.0", "glm-5.0-turbo", "glm-5-turbo", "glm-5v-turbo",
  "glm-5.1", "glm-5.2", "glm-5.3", "glm-5.3-flash", "minimax-m2.7", "minimax-m3", "minimax-m3-pay",
  "kimi-k2.5", "kimi-k2.8-preview", "kimi-k3", "kimi-k3-2",
]);

function modelKey(raw: string): string {
  let id = raw.trim();
  if (id.startsWith("[")) {
    try {
      const pair: unknown = JSON.parse(id);
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[1] === "string") id = pair[1];
    } catch { return id; }
  }
  return id.trim().toLowerCase().replace(/^custom-local:/, "").replace(/\[[a-z0-9_-]+\]$/, "");
}

// agy 1.5.31 configOptions.model; legacy model-effort pairs are not select IDs.
const currentAgyModels = new Set([
  "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen",
  "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon",
  "claude-opus-5-5", "claude-sonnet-5-5",
]);

export function modelRejection(runtime: string, value?: string): string | undefined {
  if (!value) return;
  if (runtime === "antigravity" && !currentAgyModels.has(value.trim())) {
    return "请选择 Antigravity 当前会话提供的 Gemini 4、Orchestrator 或 Claude 5.5 模型。";
  }
  const key = modelKey(value);
  if (retired.has(key)) return "该模型已从可选列表移除（早于 2026-09-15），请重新选择模型并保存。";
  if (runtime === "codebuddy" && /^kimi-k3\.1-pro(?:-highspeed)?$/.test(key)) {
    return "CodeBuddy 不使用 Kimi K3.1 Pro，请重新选择模型并保存。";
  }
  if (runtime === "claude-code" && value.trim() === "opus[1m]") {
    return "旧版 Claude 选项 opus[1m] 已变更，请确认新版上下文能力后重新选择模型并保存。";
  }
}

export function selectableModels(runtime: string, choices: AgentModelChoice[]): AgentModelChoice[] {
  const filtered = choices.filter(({ value }) => !modelRejection(runtime, value));
  if (runtime === "antigravity") {
    filtered.sort((a, b) => Number(/^gemini-/i.test(b.value)) - Number(/^gemini-/i.test(a.value)));
  }
  return filtered;
}
