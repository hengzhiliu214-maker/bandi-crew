import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { parse } from "yaml";
import { project, patch, Conflict } from "../tools/model-catalog/catalog.ts";
import { commit } from "../tools/model-catalog/gen.ts";
import { modelRejection } from "../src/shared/model-policy.ts";
import { DEFAULT_AGENT_CONFIGS } from "../src/core/agent-config-store.ts";

const raw = fs.readFileSync(new URL("../config/model-catalog.json", import.meta.url), "utf8");
const catalog = project(raw, true);
const prefix = `- id: llm-workbuddy
  config:
    providers:
      workbuddy-cn:
        models:
`;
const suffix = `        timeoutMs: 99
- id: llm-pi-ai
  config:
    providers:
      openai-codex:
        models:
          - id: gpt-5.5
          - id: gpt-5.3-codex-spark
`;
const old = prefix + "          - id: glm-5.3-flash\n" + suffix;

test("checked-in projection is deterministic; factory preference survives both filters", () => {
  assert.equal(catalog.ts, fs.readFileSync(new URL("../src/shared/model-registry.generated.ts", import.meta.url), "utf8"));
  const preferred = DEFAULT_AGENT_CONFIGS.find(x => x.runtime === "dsh")!.model!.preferredModelId!;
  assert.equal(preferred, JSON.stringify(JSON.parse(raw).dshDefault));
  assert.equal(modelRejection("dsh", preferred), undefined);
  for (const m of catalog.rows) assert.equal(modelRejection("dsh", JSON.stringify(["workbuddy-cn",m.id])), undefined);
  assert.ok(modelRejection("dsh", '["workbuddy-cn","GLM-5.3-FLASH"]'));
  assert.ok(modelRejection("codex", "custom-local:GPT-5.5[high]"));
  assert.equal(modelRejection("codex", "gpt-5.3-codex-spark"), undefined);
  assert.equal(modelRejection("dsh", "glm-5.3-flashx"), undefined);
  assert.ok(modelRejection("codebuddy", "kimi-k3.1-pro"));
  assert.equal(modelRejection("dsh", "kimi-k3.1-pro"), undefined);
});

test("reject duplicate JSON keys, unreviewed writes and invalid or conflicting policies", () => {
  assert.throws(() => project('{"stage":"observed",' + raw.slice(1)), Conflict);
  const observed = raw.replace('"reviewed"', '"observed"');
  assert.doesNotThrow(() => project(observed));
  assert.throws(() => project(observed, true), Conflict);
  for (const edit of [
    (c: any) => delete c.workbuddyCnAuth,
    (c: any) => c.workbuddyCnAuth = "api-key",
    (c: any) => c.conflicts.push("pending"),
    (c: any) => c.models.push(c.models[0]),
    (c: any) => c.models[0].token = "test",
    (c: any) => c.models[0].capabilities.compat.extra = {},
    (c: any) => c.retiredPolicy.ids.push(c.models[0].id),
    (c: any) => c.antigravity.ids.push("glm-5.3-flash"),
    (c: any) => c.dshDefault[1] = "glm-5.3-flash",
    (c: any) => c.quotaPools.tencent.coveredBy.push("unverified"),
    (c: any) => c.quotaPools.deepseekAccount.requires = "",
    (c: any) => c.quotaCopy.deepseek.aggregate = true,
  ]) {
    const copy = JSON.parse(raw);
    edit(copy);
    assert.throws(() => project(JSON.stringify(copy)), Conflict);
  }
});

test("managed segment is idempotent including CRLF; desktop Codex is reported, never altered", () => {
  for (const nl of ["\n", "\r\n"]) {
    const { next, warnings } = patch(old.replaceAll("\n", nl), "desktop", catalog);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /gpt-5\.5/);
    assert.ok(next.startsWith(prefix.replaceAll("\n", nl)) && next.endsWith(suffix.replaceAll("\n", nl)));
    assert.deepEqual(parse(next)[0].config.providers["workbuddy-cn"].models, catalog.rows);
    assert.ok(!next.includes("glm-5.3-flash"));
    assert.equal(patch(next,"desktop",catalog).next, next);
  }
});

test("token projection removes only the legacy WorkBuddy CN reference and stays synchronized", () => {
  const line = "        apiKeyEnv: WORKBUDDY_API_KEY\n";
  for (const profile of ["acp", "desktop"]) {
    for (const nl of ["\n", "\r\n"]) {
      const input = old.replace("      openai-codex:\n", "      openai-codex:\n" + line);
      const clean = patch(input.replaceAll("\n", nl), profile, catalog).next;
      for (const key of ["        models:", "        timeoutMs:"]) {
        const drift = clean.replace(key, line.replace("\n", nl) + key);
        const result = patch(drift, profile, catalog);
        assert.equal(result.next, clean);
        assert.deepEqual(result.changes, ["- workbuddy-cn.apiKeyEnv (token auth)"]);
        assert.deepEqual(patch(result.next, profile, catalog).changes, []);
        for (const custom of ["CUSTOM_KEY", "WORKBUDDY_API_KEY # custom", "&alias WORKBUDDY_API_KEY"]) {
          assert.throws(() => patch(drift.replace("WORKBUDDY_API_KEY", custom), profile, catalog), Conflict);
        }
      }
    }
  }
});

test("ambiguous, unowned, referenced and damaged blocks fail closed", () => {
  const managed = patch(old, "acp", catalog).next;
  for (const bad of [old + old, old.replace("glm-5.3-flash","unknown"), old.replace("- id: glm", "- &ref id: glm"),
    old.replace("glm-5.3-flash","glm-5.3-flash\n            url: private"),
    managed.replace("model-catalog:end", "missing"), managed.replace("model-catalog:begin", "missing")]) {
    assert.throws(() => patch(bad, "acp", catalog), Conflict);
  }
});

test("backup precedes writes; failed verification restores bytes/modes and removes new target", t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"catalog-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir,"profile.yml");
  const created = path.join(dir,"generated.ts");
  fs.writeFileSync(file, old, { mode: 0o600 });
  const files = [{file, before: old, after: "updated", mode: 0o600},
    {file: created, before: null, after: "generated", mode: 0o644}];
  assert.throws(() => commit(files,dir,[],() => {
    assert.equal(fs.readFileSync(file,"utf8"),"updated");
    assert.equal(fs.readFileSync(created,"utf8"),"generated");
    assert.equal(fs.readFileSync(path.join(dir,path.basename(dir)+"-profile.yml"),"utf8"),old);
    throw new Error("post-check");
  }), /post-check/);
  assert.equal(fs.readFileSync(file,"utf8"),old);
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.ok(!fs.existsSync(created));
  fs.writeFileSync(file,"concurrent");
  assert.throws(() => commit(files,dir,[],() => {}), /concurrent/);
  assert.equal(fs.readFileSync(file,"utf8"),"concurrent");
});

test("CLI rejects stale plans, preserves unrelated edits, backs up and converges", t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"catalog-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profiles = ["desktop", "acp"].map(p => {
    const dir = path.join(home,".dsh/profiles",p);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir,"cordis.patch.yml");
    fs.writeFileSync(file, old);
    return file;
  });
  for (const name of ["tools/model-catalog", "config/model-catalog.json", "src/shared/model-key.ts",
    "src/shared/quotas.ts", "src/shared/model-registry.generated.ts"]) {
    fs.cpSync(name, path.join(home, name), { recursive: true });
  }
  fs.writeFileSync(path.join(home,"package.json"), '{"type":"module"}');
  fs.symlinkSync(path.resolve("node_modules"),path.join(home,"node_modules"),"junction");
  const run = (...args: string[]) => spawnSync(process.execPath,
    ["--import","tsx","tools/model-catalog/gen.ts",...args],
    { cwd: home, encoding:"utf8", env:{ ...process.env, HOME:home, USERPROFILE:home } });
  const diff = () => {
    const out = run("--diff");
    assert.equal(out.status,1,out.stderr);
    return /planId=([a-f0-9]{64})/.exec(out.stdout)![1];
  };
  const stale = diff();
  fs.appendFileSync(profiles[0],"# outside\n");
  assert.equal(run("--apply","--plan",stale).status,2);
  assert.equal(fs.readFileSync(profiles[1],"utf8"),old);
  const out = run("--apply","--plan",diff());
  assert.equal(out.status,0,out.stderr);
  const dir = /backup=(.*)/.exec(out.stdout)![1];
  assert.equal(fs.readFileSync(path.join(dir,"acp-cordis.patch.yml"),"utf8"),old);
  assert.ok(fs.readFileSync(profiles[0],"utf8").endsWith("# outside\n"));
  assert.equal(run("--check").status,0);
  assert.equal(run("--diff").status,0);
  const clean = fs.readFileSync(profiles[1], "utf8");
  const drift = clean.replace("        models:", "        apiKeyEnv: WORKBUDDY_API_KEY\n        models:");
  fs.writeFileSync(profiles[1], drift);
  assert.equal(run("--check").status, 1);
  assert.equal(fs.readFileSync(profiles[1], "utf8"), drift);
  assert.equal(run("--apply", "--plan", diff()).status, 0);
  assert.equal(fs.readFileSync(profiles[1], "utf8"), clean);
  assert.equal(run("--check").status, 0);
});
