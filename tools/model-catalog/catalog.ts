import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { type YAMLMap, isAlias, isMap, isScalar, isSeq, parseDocument, stringify, visit } from "yaml";
import { modelKey } from "../../src/shared/model-key.ts";
import { quotaSources } from "../../src/shared/quotas.ts";
import type source from "../../config/model-catalog.json";

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const banner = "GENERATED FROM model-catalog.json — DO NOT EDIT MANUALLY";
export class Conflict extends Error {}
export function requirePolicy(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Conflict(reason);
}

function fields(obj: unknown, keys: string, at: string) {
  requirePolicy(obj && typeof obj === "object" && !Array.isArray(obj) &&
    equal(Object.keys(obj).sort(), keys.split(" ").filter(Boolean).sort()), at + ": unexpected/missing fields");
}
function label(s: unknown, at: string) {
  requirePolicy(typeof s === "string" && s.trim() && !/[\x00-\x1f]|:\/\/|~\/|\$\{|sk-[a-z0-9]{16}/i.test(s), at);
}
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-z0-9][a-z0-9._-]*(?:\[[a-z0-9_-]+\])?$/.test(id);
function ids(list: string[], at: string, raw = false) {
  requirePolicy(Array.isArray(list) && list.length && new Set(list).size === list.length &&
    list.every(id => validId(id) && (raw || modelKey(id) === id)), at + ": duplicate or invalid ID");
}

// These are collector contracts, not a second set of UI labels.
const collectors = {
  codex: ["codexCliLogin", ["codex"], { groups: ["Codex"], windows: ["weekly"] }, "title"],
  antigravity: ["agyCliLogin", ["antigravity"], { groups: ["Gemini", "Claude / GPT"], windows: ["5h", "weekly"] }, "title"],
  tencent: ["dshWorkBuddySession", ["workbuddy", "codebuddy", "dsh/workbuddy-cn"], { unit: "积分" }, "title subtitle"],
  deepseekApi: ["dshDeepSeekApi", ["dsh/deepseek-official"], { card: "deepseek", unit: "CNY" }, "label"],
  deepseekAccount: ["dshDeepSeekAccount", ["dsh/deepseek-account"], { card: "deepseek", unit: "CNY" }, "label bonusLabel"],
} as const;

export function project(raw: string, applying = false) {
  try {
    return validateAndProject(raw, applying);
  } catch (error) {
    if (error instanceof Conflict) throw error;
    throw new Conflict("invalid model-catalog/v1 structure");
  }
}

function validateAndProject(raw: string, applying: boolean) {
  let c: typeof source;
  try { c = JSON.parse(raw); } catch { throw new Conflict("invalid JSON"); }
  requirePolicy(!parseDocument(raw, { prettyErrors: false }).errors.length, "duplicate JSON key");
  fields(c, "schemaVersion stage conflicts workbuddyCnAuth models retiredPolicy antigravity exceptions dshDefault quotaPools quotaCopy", "catalog");
  requirePolicy(c.schemaVersion === "model-catalog/v1" &&
    (c.stage === "reviewed" || (!applying && c.stage === "observed")) &&
    equal(c.conflicts, []), "unsupported schema, unreviewed apply or unresolved conflicts");
  const { retiredPolicy, antigravity, exceptions, dshDefault, quotaPools, quotaCopy } = c;
  for (const [name, rule] of Object.entries({ retiredPolicy, antigravity })) {
    fields(rule, "ids message", name);
    ids(rule.ids, name);
    label(rule.message, name);
  }
  const retired = new Set(retiredPolicy.ids);
  for (const id of antigravity.ids) requirePolicy(!retired.has(modelKey(id)), "retired allowlist ID: " + id);
  fields(exceptions, "codebuddy claude-code", "exceptions");
  for (const [seat, rule] of Object.entries(exceptions)) {
    fields(rule, "deny message", seat);
    ids(rule.deny, seat, seat === "claude-code");
    label(rule.message, seat);
  }
  requirePolicy(equal(Object.keys(quotaPools), quotaSources), "quotaSources order/keys");
  for (const key of quotaSources) {
    const [requires, coveredBy, fixed, labels] = collectors[key];
    const pool: Record<string, unknown> = quotaPools[key];
    fields(pool, ["requires", "coveredBy", ...Object.keys(fixed), labels].join(" "), key);
    requirePolicy(pool.requires === requires && equal(pool.coveredBy, coveredBy) &&
      Object.entries(fixed).every(([k,v]) => equal(pool[k], v)), key + ": collector contract");
    for (const k of labels.split(" ")) label(pool[k], key);
  }
  fields(quotaCopy, "deepseek windows status offline stalePrefix", "quotaCopy");
  fields(quotaCopy.deepseek, "title subtitle aggregate", "deepseek");
  fields(quotaCopy.status, "ok unauthorized unconfigured error", "status");
  fields(quotaCopy.windows, "5h weekly", "windows");
  requirePolicy(quotaCopy.deepseek.aggregate === false && quotaCopy.status.ok === "", "wallet/status");
  for (const s of [quotaCopy.offline, quotaCopy.stalePrefix, quotaCopy.deepseek.title, quotaCopy.deepseek.subtitle,
    ...Object.values(quotaCopy.windows), quotaCopy.status.error, quotaCopy.status.unauthorized, quotaCopy.status.unconfigured]) label(s, "quotaCopy");

  const seen = new Set<string>();
  requirePolicy(Array.isArray(c.models), "models");
  const rows = c.models.flatMap((m, i) => {
    const at = "models[" + i + "]";
    requirePolicy(m && ["openai-codex", "workbuddy-cn"].includes(m.channel), at + ": channel");
    const codex = m.channel === "openai-codex";
    fields(m, "channel id retired quotaPool" + (codex ? " quotaNote" : m.retired ? "" : " displayName capabilities"), at);
    requirePolicy(validId(m.id) && modelKey(m.id) === m.id, at + ": non-canonical ID");
    const pair = m.channel + "/" + m.id;
    requirePolicy(!seen.has(pair) && retired.has(modelKey(m.id)) === m.retired, at + ": duplicate/retirement conflict " + pair);
    seen.add(pair);
    if (codex) {
      requirePolicy(m.retired && m.quotaPool === null, at + ": desktop Codex is audit-only");
      label(m.quotaNote, at);
      return [];
    }
    requirePolicy(m.quotaPool === "tencent", at + ": channel/pool");
    if (m.retired) return [];
    label(m.displayName, at);
    requirePolicy(!m.displayName!.includes("#"), at + ": unsupported YAML comment delimiter");
    const cap = m.capabilities!;
    fields(cap, "contextWindow maxTokens input compat" + (cap.reasoningEfforts ? " reasoningEfforts" : ""), at);
    requirePolicy([cap.contextWindow, cap.maxTokens].every(n => Number.isSafeInteger(n) && n > 0) &&
      cap.maxTokens <= cap.contextWindow && (equal(cap.input, ["text"]) || equal(cap.input, ["text","image"])) &&
      equal(cap.compat, { chatTemplateKwargs: {}, chatTemplateArgs: {} }), at + ": capabilities");
    if (cap.reasoningEfforts) {
      fields(cap.reasoningEfforts, "high", at);
      requirePolicy(cap.reasoningEfforts.high === "high", at + ": reasoning");
    }
    return [{ id: m.id, name: m.displayName!, ...cap }];
  });
  requirePolicy(rows.some(m => equal(dshDefault, ["workbuddy-cn", m.id])), "default outside active acp subset");
  const policy = { retiredPolicy, antigravity, exceptions, dshDefault, quotaPools, quotaCopy };
  const { workbuddyCnAuth, ...modelSource } = c;
  requirePolicy(workbuddyCnAuth === "token", "workbuddy-cn requires token auth");
  // Provider auth lives outside the v1 YAML model block. Keep its digest stable.
  const tag = banner + " v1 sha256:";
  const header = tag + hash(JSON.stringify(modelSource, null, 2) + "\n");
  const ts = "// " + tag + hash(raw) + "\nexport const policy = " + JSON.stringify(policy, null, 2) + " as const;\n";
  return { ts, header, rows, retired, seen, workbuddyCnAuth };
}

export function patch(text: string, profile: string, catalog: ReturnType<typeof project>) {
  const doc = parseDocument(text, { prettyErrors: false });
  const stop = profile + ": ambiguous or unsafe models block";
  requirePolicy(!doc.errors.length && isSeq(doc.contents), stop);
  const entries = doc.contents.items.filter((x): x is YAMLMap.Parsed => isMap(x));
  const plugins = entries.filter(x => x.getIn(["id"]) === "llm-workbuddy");
  const path = ["config", "providers", "workbuddy-cn", "models"];
  requirePolicy(plugins.length === 1 && entries.filter(x => x.hasIn(path)).length === 1, stop);
  const seq = plugins[0].getIn(path);
  requirePolicy(isSeq(seq) && !seq.flow && seq.range && seq.items.length, stop);
  visit(seq, (_, node) => {
    requirePolicy(!isAlias(node) && !(node && typeof node === "object" && ("anchor" in node && node.anchor || "tag" in node && node.tag)), stop);
  });
  const [start, end] = seq.range;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  // Never reserialize the document: it can contain other plugins and custom tags.
  const prefix = text.slice(0, start);
  const boundary = /(?:^|\n)        models: *\r?\n((?: +#.*\r?\n)*)( {10})$/.exec(prefix);
  requirePolicy(boundary, stop);
  const [, comments, indent] = boundary;
  const begin = indent + "# model-catalog:begin";
  const finish = indent + "# model-catalog:end";
  const count = text.match(/# model-catalog:/g)?.length ?? 0;
  const marked = comments !== "";
  const after = text.slice(end);
  const headerPrefix = begin + nl + indent + "# " + banner + " v1 sha256:";
  requirePolicy(!text.slice(start, end).includes("#") &&
    (marked ? count === 2 && comments.startsWith(headerPrefix) &&
      /^[a-f0-9]{64}\r?\n$/.test(comments.slice(headerPrefix.length)) && after.startsWith(finish + nl) : count === 0), stop);
  const old = seq.toJSON() as Record<string, unknown>[];
  const changes: string[] = [];
  const keys = new Set<string>();
  for (const row of old) {
    requirePolicy(row && validId(row.id) && !keys.has(row.id) && catalog.seen.has("workbuddy-cn/" + row.id) &&
      Object.keys(row).every(k => ["id","name","contextWindow","maxTokens","input","reasoningEfforts","compat"].includes(k)), stop);
    keys.add(row.id);
    requirePolicy((!("compat" in row) || equal(row.compat, { chatTemplateKwargs: {}, chatTemplateArgs: {} })) &&
      (!("reasoningEfforts" in row) || equal(row.reasoningEfforts, { high: "high" })) &&
      (!("input" in row) || Array.isArray(row.input) && row.input.every(v => v === "text" || v === "image")) &&
      (!("name" in row) || typeof row.name === "string") &&
      ["maxTokens","contextWindow"].every(k => !(k in row) || Number.isSafeInteger(row[k])), stop);
    const next = catalog.rows.find(m => m.id === row.id);
    if (!next) changes.push("- retired " + row.id);
    else if (!equal(row, next)) {
      const target: Record<string, unknown> = next;
      for (const key of new Set([...Object.keys(row), ...Object.keys(target)])) {
        if (equal(row[key], target[key])) continue;
        const from = key === "name" ? "changed" : JSON.stringify(row[key]) ?? "missing";
        changes.push("~ " + row.id + " " + key + ": " + from + " -> " + (JSON.stringify(target[key]) ?? "missing"));
      }
    }
  }
  for (const row of catalog.rows) if (!keys.has(row.id)) changes.push("+ " + row.id);
  const warnings: string[] = [];
  if (profile === "desktop") {
    const codexPath = ["config","providers","openai-codex","models"];
    for (const entry of entries.filter(e => e.hasIn(codexPath))) {
      const models = entry.getIn(codexPath);
      requirePolicy(isSeq(models), "invalid desktop openai-codex");
      for (const [i,m] of models.items.entries()) {
        const id = isMap(m) ? m.get("id") : undefined;
        requirePolicy(validId(id), "invalid desktop Codex ID");
        if (catalog.retired.has(modelKey(id))) warnings.push("desktop/openai-codex[" + i + "] retired " + id + " — unmanaged, retained");
      }
    }
  }
  const body = stringify(catalog.rows, { lineWidth: 0 }).trimEnd().split("\n").map(line => indent + line);
  const block = [begin, indent + "# " + catalog.header, ...body, finish, ""].join(nl);
  const before = text.slice(0, start - comments.length - indent.length);
  const tail = after.slice(marked ? finish.length + nl.length : 0);
  let next = before + block + tail;
  const check = parseDocument(next, { prettyErrors: false });
  requirePolicy(!check.errors.length && equal((check.getIn([doc.contents.items.indexOf(plugins[0]), ...path]) as typeof seq).toJSON(), catalog.rows), stop);
  if (next !== text) changes.push("=> " + catalog.rows.map(x => x.id).join(", ") + " + generated header");
  const authPath = [doc.contents.items.indexOf(plugins[0]), "config", "providers", "workbuddy-cn", "apiKeyEnv"];
  if (catalog.workbuddyCnAuth === "token" && check.hasIn(authPath)) {
    const ref = check.getIn(authPath, true);
    const conflict = profile + ": unexpected workbuddy-cn apiKeyEnv; review before switching to token";
    requirePolicy(isScalar(ref) && ref.range && ref.value === "WORKBUDDY_API_KEY", conflict);
    const start = next.lastIndexOf("\n", ref.range[0]) + 1;
    const end = next.indexOf("\n", ref.range[1]);
    const line = next.slice(start, end < 0 ? next.length : end + 1);
    requirePolicy(/^        apiKeyEnv: WORKBUDDY_API_KEY(?:\r?\n)?$/.test(line), conflict);
    next = next.slice(0, start) + next.slice(start + line.length);
    changes.push("- workbuddy-cn.apiKeyEnv (token auth)");
  }
  return { next, changes, warnings };
}
