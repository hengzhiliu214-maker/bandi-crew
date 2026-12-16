export const quotaSources = ["codex", "antigravity", "tencent", "deepseekApi", "deepseekAccount"] as const;
export type QuotaSource = typeof quotaSources[number];
export type QuotaWindow = {
  group: "Codex" | "Gemini" | "Claude / GPT";
  window: "weekly" | "5h";
  remaining: number;
  resetsAt?: number;
};
export type QuotaValue =
  | { windows: QuotaWindow[] }
  | { unit: "CNY" | "积分"; balance: string; bonus?: string };
export type QuotaEntry = {
  source: QuotaSource;
  status: "ok" | "unauthorized" | "unconfigured" | "error";
  checkedAt: number;
  observedAt?: number;
  stale: boolean;
  value?: QuotaValue;
};
export type QuotaSnapshot = QuotaEntry[];
