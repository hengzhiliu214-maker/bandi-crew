import type { AgentModelChoice } from "./types.ts";
import { modelKey } from "./model-key.ts";
import { policy } from "./model-registry.generated.ts";

const retired = new Set<string>(policy.retiredPolicy.ids);
const currentAgyModels = new Set<string>(policy.antigravity.ids);
const codeBuddy = new Set<string>(policy.exceptions.codebuddy.deny);
const claude = new Set<string>(policy.exceptions["claude-code"].deny);

export function modelRejection(runtime: string, value?: string): string | undefined {
  if (!value) return;
  if (runtime === "antigravity" && !currentAgyModels.has(value.trim())) return policy.antigravity.message;
  const key = modelKey(value);
  if (retired.has(key)) return policy.retiredPolicy.message;
  if (runtime === "codebuddy" && codeBuddy.has(key)) return policy.exceptions.codebuddy.message;
  if (runtime === "claude-code" && claude.has(value.trim())) return policy.exceptions["claude-code"].message;
}

export function selectableModels(runtime: string, choices: AgentModelChoice[]): AgentModelChoice[] {
  const filtered = choices.filter(({ value }) => !modelRejection(runtime, value));
  if (runtime === "antigravity") {
    filtered.sort((a, b) => Number(/^gemini-/i.test(b.value)) - Number(/^gemini-/i.test(a.value)));
  }
  return filtered;
}
