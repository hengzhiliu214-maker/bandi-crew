// Identity is tied to the configured runtime, never roster order or a mutable display name.
const tones = ["codex", "antigravity", "claude-code", "workbuddy", "dsh"] as const;

export function seatTone(id: string, runtime?: string): string {
  const key = (runtime || id).toLowerCase();
  if (key === "claude") return "claude-code";
  if (key === "deepseek" || key === "deepseek-harness") return "dsh";
  if (key === "agy") return "antigravity";
  if (key === "codebuddy") return "codebuddy";
  const known = tones.find((tone) => tone === key);
  if (known) return known;
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return tones[hash % tones.length];
}
