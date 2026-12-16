import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { agyProxyEnv, resolveAgy } from "../core/antigravity-acp-runtime.ts";
import type { QuotaSource, QuotaValue, QuotaWindow } from "../shared/quotas.ts";

const timeout = 20_000;
const maxBytes = 1024 * 1024;
export class QuotaFailure extends Error {
  constructor(readonly status: "unconfigured" | "unauthorized" | "error" = "error") {
    super(status);
  }
}

function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new QuotaFailure();
  return x as Record<string, unknown>;
}
function array(x: unknown): unknown[] {
  if (!Array.isArray(x)) throw new QuotaFailure();
  return x;
}
function decimal(x: unknown): string {
  if ((typeof x !== "string" && typeof x !== "number") || !/^-?\d{1,12}(?:\.\d{1,24})?$/.test(String(x))) {
    throw new QuotaFailure();
  }
  return String(x);
}
function cny(values: unknown[]): Record<string, unknown> {
  const matches = values.map(object).filter((item) => item.currency === "CNY");
  if (matches.length !== 1) throw new QuotaFailure();
  return matches[0];
}
function range(value: unknown, max: number): number {
  if (typeof value !== "number" || !(value >= 0 && value <= max)) throw new QuotaFailure();
  return value;
}
function reset(ms: number): { resetsAt?: number } {
  return Number.isFinite(ms) && ms > 0 && ms < 4102444800000 ? { resetsAt: ms } : {};
}

// Explicit projection. Never send upstream labels, identifiers or response fragments to the client.
export function projectQuota(source: QuotaSource, response: unknown): QuotaValue {
  const doc = object(response);
  if (source === "codex") {
    const limits = object(doc.rateLimits ?? object(doc.rateLimitsByLimitId).codex);
    if (limits.limitId && limits.limitId !== "codex") throw new QuotaFailure();
    const week = [limits.primary, limits.secondary].find((x) => x && object(x).windowDurationMins === 10080);
    const bucket = object(week);
    return { windows: [{ group: "Codex", window: "weekly", remaining: 100 - range(bucket.usedPercent, 100),
      ...reset(typeof bucket.resetsAt === "number" ? bucket.resetsAt * 1000 : NaN) }] };
  }
  if (source === "antigravity") {
    if (doc.status === "error") throw new QuotaFailure();
    const groups = array(object(object(doc.command).data).groups);
    const windows: QuotaWindow[] = [];
    for (const item of groups) {
      const g = object(item);
      const group = g.name === "Gemini Models" ? "Gemini" : g.name === "Claude and GPT models" ? "Claude / GPT" : null;
      if (!group) continue;
      const buckets = array(g.buckets).map(object);
      for (const window of ["5h", "weekly"] as const) {
        const matches = buckets.filter((b) => b.window === window);
        if (matches.length !== 1 || windows.some((w) => w.group === group && w.window === window)) throw new QuotaFailure();
        const bucket = matches[0];
        windows.push({ group, window, remaining: range(bucket.remaining_fraction, 1) * 100,
          ...reset(typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN) });
      }
    }
    if (!windows.length) throw new QuotaFailure();
    return { windows };
  }
  if (source === "deepseekApi") {
    const info = cny(array(doc.balance_infos));
    return { unit: "CNY", balance: decimal(info.total_balance) };
  }
  if (doc.code === 40003 || doc.code === 401 || doc.code === 403) throw new QuotaFailure("unauthorized");
  const data = object(doc.data);
  if (data.biz_code === 40003 || data.biz_code === 401 || data.biz_code === 403) {
    throw new QuotaFailure("unauthorized");
  }
  if (doc.code !== 0) throw new QuotaFailure();
  if (source === "tencent") return { unit: "积分", balance: decimal(data.TotalCredits) };
  if (data.biz_code !== 0) throw new QuotaFailure();
  const wallets = object(data.biz_data);
  const bonus = array(wallets.bonus_wallets ?? []);
  return { unit: "CNY", balance: decimal(cny(array(wallets.normal_wallets)).balance),
    ...(bonus.length ? { bonus: decimal(cny(bonus).balance) } : {}) };
}

// Only CLI stdout is parsed. Ignore diagnostics instead of propagating subprocess errors.
function codexUsage(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server", "--stdio"], {
      cwd: homedir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    let buffer = "";
    let done = false;
    let id = 1;
    const timer = setTimeout(() => finish(), timeout);
    function finish(result?: unknown, error = new QuotaFailure()) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      if (result === undefined) reject(error);
      else resolve(result);
    }
    function send(frame: unknown) { child.stdin.write(JSON.stringify(frame) + "\n"); }
    child.once("error", () => finish(undefined, new QuotaFailure("unconfigured")));
    child.stdin.on("error", () => finish());
    child.once("close", () => finish());
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > maxBytes) return finish();
      while (!done && buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const frame = JSON.parse(line);
          if (frame.id !== id) continue;
          if (frame.error) {
            const auth = /login|sign in|unauthorized|not authenticated/i.test(String(frame.error.message));
            return finish(undefined, new QuotaFailure(auth ? "unauthorized" : "error"));
          }
          if (id === 2) return finish(frame.result);
          id = 2;
          send({ method: "initialized" });
          send({ id, method: "account/rateLimits/read", params: {} });
        } catch { return finish(); }
      }
    });
    send({ id, method: "initialize", params: { clientInfo: { name: "orbit", version: "1.0.0" } } });
  });
}

function agyUsage(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(resolveAgy(), ["usage", "--json"], {
      cwd: homedir(), timeout, maxBuffer: maxBytes, windowsHide: true,
      env: { ...process.env, ...agyProxyEnv(process.env) },
    }, (error, stdout, stderr) => {
      if (error) {
        const status = /sign in|not logged in|authentication required/i.test(stderr)
          ? "unauthorized" : error.code === "ENOENT" ? "unconfigured" : "error";
        reject(new QuotaFailure(status));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new QuotaFailure()); }
    });
    child.stdin?.end();
  });
}

// Fixed origins and no redirects. Local DSH references are used only for the
// corresponding billing request, never refreshed, logged or put in the cache.
async function billing(url: string, headers: Record<string, string>, post = false): Promise<unknown> {
  const res = await fetch(url, {
    redirect: "error", signal: AbortSignal.timeout(timeout), headers,
    ...(post ? { method: "POST", body: "{}" } : {}),
  });
  if (res.status === 401 || res.status === 403) throw new QuotaFailure("unauthorized");
  if (!res.ok) throw new QuotaFailure();
  return res.json();
}
function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new QuotaFailure("unconfigured");
  return value;
}
async function dshUsage(source: "tencent" | "deepseekApi" | "deepseekAccount"): Promise<unknown> {
  try {
    const file = await readFile(join(homedir(), ".dsh", ".credentials.yaml"), "utf8");
    const store = object(parse(file, { logLevel: "silent", maxAliasCount: 0 }));
    if (source === "deepseekAccount") {
      const record = object(object(store.records)["deepseek-account-platform/default"]);
      const auth = object(record.payload);
      if (new URL(required(auth.issuer)).origin !== "https://platform.deepseek.com") throw new QuotaFailure("unconfigured");
      return billing("https://platform.deepseek.com/api/v0/users/get_user_summary", {
        "x-dsh-auth-token": required(auth.token), "x-client-platform": "web",
        Origin: "https://platform.deepseek.com", Referer: "https://platform.deepseek.com/",
      });
    }
    const refs = object(store.refs);
    if (source === "deepseekApi") {
      return billing("https://api.deepseek.com/user/balance", {
        Authorization: "Bearer " + required(refs.DEEPSEEK_API_KEY),
      });
    }
    const session = object(JSON.parse(required(refs.WORKBUDDY_LOGIN_SESSION)));
    return billing("https://copilot.tencent.com/billing/meter/get-user-resource-summary", {
      Authorization: "Bearer " + required(object(session.auth).accessToken),
      "X-User-ID": required(object(session.account).userId), "Content-Type": "application/json",
    }, true);
  } catch {
    throw new QuotaFailure("unconfigured");
  }
}
export async function collectQuota(source: QuotaSource): Promise<QuotaValue> {
  try {
    const raw = await (source === "codex" ? codexUsage() : source === "antigravity" ? agyUsage() : dshUsage(source));
    return projectQuota(source, raw);
  } catch (error) {
    throw error instanceof QuotaFailure ? error : new QuotaFailure();
  }
}
