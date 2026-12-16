import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ANTIGRAVITY_ACP as agy, agyProxyEnv } from "../src/core/antigravity-acp-runtime.ts";
import { defaultAcpRunnerRegistry } from "../src/core/acp-runner-registry.ts";
import { disposeAcpConnectionPool, probeAcpModelState, runAcp, toModelSnapshot } from "../src/core/acp-runtime.ts";
import { AgentConfigStore, DEFAULT_AGENT_CONFIGS, validateAgentConfigs } from "../src/core/agent-config-store.ts";
import { AgentModelStateStore } from "../src/core/agent-model-state-store.ts";
import { configsToProfiles, createSupervisorProfile, parseAgentRuntimeOverrides } from "../src/core/agent-profiles.ts";
import { findStaleSnapshotPreferenceOverwrite } from "../src/core/agent-model-guard.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { runPreflight } from "../src/core/brain-preflight.ts";
import { runtimeMeta, runtimeKindToCliKey } from "../src/core/runtime-meta.ts";
import { normalizeNowSnapshot, resolveSeatLabel } from "../src/ui/now-panel-model.ts";
import { AGENT_RUNTIME_KINDS, isAgentRuntimeKind, type AgentModelStateSnapshot } from "../src/shared/types.ts";
import { selectableModels } from "../src/shared/model-policy.ts";

const kind = "antigravity";
const model = "gemini-4-neon";
const agentId = "google";
const preference = { runtimeKind: kind, preferredModelId: model, preferredMode: "plan", preferredReasoningValue: "high" } as const;
const config = { id: agentId, name: "Antigravity", runtime: kind, enabled: true, systemPrompt: "test", model: preference } as const;
const peer = fileURLToPath(new URL("./fixtures/antigravity-stdio.mjs", import.meta.url));
const fixture = { ...agy, buildCommand: () => ({ file: process.execPath, args: [peer] }) };

function setup(t: TestContext) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-agy-"));
  t.after(() => {
    disposeAcpConnectionPool();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, agentId, prompt: "test", env: { ORBIT_AGY_PROXY: "direct" } };
}

test("Antigravity uses one runtime key, one CLI and the official ACP command", () => {
  const runner = defaultAcpRunnerRegistry.get(kind)!;
  assert.equal(runner.availabilityKey, runtimeKindToCliKey(kind));
  assert.equal(runner.availabilityKey, "agy");
  assert.deepEqual(runner.probeHelp?.args, ["acp", "--help"]);
  assert.equal(runner.probeHelp?.expected.test("Usage: agy acp [flags]"), true);
  assert.equal(runner.probeHelp?.expected.test("Usage: agy [command]"), false);
  assert.equal(runner.runtime.protocolVersion, 1);
  assert.deepEqual(AGENT_RUNTIME_KINDS, defaultAcpRunnerRegistry.list().map((item) => item.kind));
  assert.equal(runtimeMeta(kind).label, "Antigravity");
  assert.ok(isAgentRuntimeKind(kind));
  assert.ok(!isAgentRuntimeKind("agy"));
  const env = { ORBIT_AGY_PATH: "/custom path/agy" };
  assert.deepEqual(agy.buildCommand(env), { file: runner.resolveProbeCommand(env), args: ["acp"] });
  assert.equal(agy.buildCommand(env).file, env.ORBIT_AGY_PATH);
});

test("proxy is scoped to agy; explicit override, inherited env, macOS loopback and direct", () => {
  const read = () => "  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7911";
  const inherited = { https_proxy: "http://example.test:80" };
  assert.equal(agyProxyEnv({}, read).HTTPS_PROXY, "http://127.0.0.1:7911");
  assert.equal(agyProxyEnv(inherited, read).HTTPS_PROXY, inherited.https_proxy);
  assert.equal(agyProxyEnv({ ...inherited, ORBIT_AGY_PROXY: "direct" }, read).https_proxy, "");
  assert.equal(agyProxyEnv({ ...inherited, ORBIT_AGY_PROXY: "http://localhost:9999" }, read).HTTPS_PROXY, "http://localhost:9999");
  assert.deepEqual(agyProxyEnv({}, () => read().replace("127.0.0.1", "other")), {});
  assert.deepEqual(Object.keys(inherited), ["https_proxy"]);
});

test("settings, runtime override, supervisor and old seats remain isolated", (t) => {
  const { cwd } = setup(t);
  const configs = [...DEFAULT_AGENT_CONFIGS, config];
  assert.deepEqual(validateAgentConfigs(configs), []);
  assert.equal(parseAgentRuntimeOverrides("google=antigravity").google, kind);
  new AgentConfigStore(cwd).save("ws", configs);
  assert.deepEqual(new AgentConfigStore(cwd).load("ws"), configs);
  assert.equal(configsToProfiles([config], cwd)[0].preferredMode, "plan");
  assert.equal(createSupervisorProfile(cwd, config).preferredReasoningValue, "high");
  assert.equal(createSupervisorProfile(cwd, { ...config, runtime: "codex" }).preferredMode, undefined);
  assert.equal(configsToProfiles([{ ...config, runtime: "codex" }], cwd)[0].preferredModelId, undefined);
});

test("probe and persistent state use only advertised current choices, never default observations", async (t) => {
  const options = setup(t);
  const state = await probeAcpModelState(fixture, options);
  assert.ok(state);
  assert.deepEqual(state.choices.map((item) => item.value), ["gemini-4-carbon", model]);
  assert.equal(state.mode?.configId, "mode");
  assert.equal(state.reasoning?.configId, "thought_level");
  assert.equal(state.currentValue, undefined);
  assert.equal(state.mode?.currentValue, undefined);
  assert.equal(state.reasoning?.currentValue, undefined);
  new AgentModelStateStore(options.cwd).update("ws", state);
  assert.deepEqual(new AgentModelStateStore(options.cwd).get("ws", agentId), JSON.parse(JSON.stringify(state)));
  assert.deepEqual(selectableModels(kind, []), []);
  assert.deepEqual(selectableModels(kind, ["claude-sonnet-5-5-high", "claude-sonnet-5-5", model, "gemini-3.1-pro", "gemini-pro-orchestrator"]
    .map((value) => ({ value, name: value }))).map(({ value }) => value), [model, "gemini-pro-orchestrator", "claude-sonnet-5-5"]);
});

test("authentication error gives manual action without session prompt", async (t) => {
  const options = setup(t);
  await assert.rejects(probeAcpModelState(fixture, { ...options, env: { ...options.env, TEST_AUTH: "missing" } }), /agy acp --login/);
  assert.doesNotMatch(fs.readFileSync(path.join(options.cwd, "trace"), "utf8"), /session\/prompt/);
});

test("stdio tool, permission, model, mode, effort and cold session resume", { timeout: 15000 }, async (t) => {
  const opts = setup(t);
  const states: AgentModelStateSnapshot[] = [];
  const events: string[] = [];
  const run = (resumeSessionId?: string) => runAcp({
    ...opts, ...preference, resumeSessionId, approvalMode: "ask",
    requestPermission: async (request) => { events.push(request.id); return "allow"; },
    onActivity: (event) => events.push(event.type),
    onSessionConfig: (snapshot) => states.push(snapshot),
  }, fixture);
  const first = run();
  assert.equal(await first.result, "fixture-ok");
  const sessionId = await first.sessionId;
  assert.ok(sessionId);
  assert.ok(events.includes("read") && events.includes("tool.completed"));
  assert.equal(states.at(-1)?.currentValue, model);
  assert.equal(states.at(-1)?.reasoning?.currentValue, "high");
  assert.equal(states.at(-1)?.mode?.currentValue, "plan");
  const pooled = run(sessionId);
  assert.equal(pooled.process.pid, first.process.pid);
  assert.equal(await pooled.result, "fixture-ok");
  assert.equal(states.at(-1)?.mode?.currentValue, "plan");
  assert.equal(fs.readFileSync(path.join(opts.cwd, "trace"), "utf8").match(/session\/set_config_option/g)?.length, 3);
  new SessionStore(opts.cwd).save(kind, "chat", agentId, {
    runtime: kind, agentId, sessionId, lastRunAt: new Date().toISOString(), runCount: 1, transport: "acp", protocolVersion: 1,
  });
  disposeAcpConnectionPool();
  const store = new SessionStore(opts.cwd);
  assert.equal(store.load("codex", "chat", agentId), null);
  const second = run(store.load(kind, "chat", agentId)!.sessionId);
  assert.notEqual(second.process.pid, first.process.pid);
  assert.equal(await second.result, "fixture-ok");
  assert.match(fs.readFileSync(path.join(opts.cwd, "trace"), "utf8"), /session\/resume/);
});

test("denial and live cancellation settle separately via ACP", { timeout: 15000 }, async (t) => {
  const opts = setup(t);
  const denied = runAcp({ ...opts, requestPermission: async () => "reject" }, fixture);
  await assert.rejects(denied.result, { name: "AgentRunCancelledError" });
  const running = runAcp({ ...opts, env: { ...opts.env, TEST_WAIT: "1" }, onActivity(event) {
    if (event.type === "tool.started") running.process.interrupt();
  } }, fixture);
  await assert.rejects(running.result, { name: "AgentRunCancelledError" });
  const trace = fs.readFileSync(path.join(opts.cwd, "trace"), "utf8");
  assert.match(trace, /deny/);
  assert.match(trace, /session\/cancel/);
});

test("ask rejects auto, inactive models and unadvertised preferences do not start prompts", async (t) => {
  const opts = setup(t);
  for (const preference of [{ preferredMode: "auto" }, { preferredModelId: "gemini-3.1-pro" }, { preferredModelId: "gemini-4-hydrogen" }]) {
    await assert.rejects(runAcp({ ...opts, ...preference }, fixture).result, /审批|模型/);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(opts.cwd, "trace"), "utf8"), /session\/prompt/);
});

test("brain door exact model and Now label from scoped employee", (t) => {
  const { cwd } = setup(t);
  const check = (choices: string[]) => runPreflight({
    seat: { agentId, enabled: true }, runtime: { kind, available: true },
    model: { preferredModelId: model, choices }, requiredFiles: [], workspacePath: cwd, versions: {},
  });
  assert.equal(check([model]).ok, true);
  assert.equal(check([model + "[high]"]).ok, false);
  assert.equal(check([]).ok, false);
  const row = normalizeNowSnapshot({ running: [{ runId: "r", agentId, workspaceId: "ws", model }], recentAbnormal: [] })!.running[0];
  assert.equal(row.model, model);
  assert.equal(resolveSeatLabel(row, {
    workspacesById: {}, conversationsByWorkspace: {}, agentsByWorkspace: { ws: { [agentId]: config.name } }, taskSummaryByRunId: {},
  }), "Antigravity");
});

test("documented IDs handle absent category but not conflicting category, stale mode, or unsafe restoration", (t) => {
  const options = setup(t);
  const mode = { type: "select" as const, id: "mode", name: "Mode", currentValue: "default",
    options: [{ value: "default", name: "Default" }] };
  const snapshot = toModelSnapshot([mode], options, agy)!;
  assert.equal(snapshot.mode?.currentValue, "default");
  assert.equal(snapshot.reasoning, undefined);
  assert.equal(toModelSnapshot([{ ...mode, category: "model" }], options, agy)?.mode, undefined);
  assert.equal(agy.sessionOptions!.selectMode(options, "auto"), "default");
  assert.equal(agy.sessionOptions!.selectMode(options, "plan"), undefined);
  const incoming = { ...config, model: { ...config.model, preferredMode: "default" } };
  assert.equal(findStaleSnapshotPreferenceOverwrite([config], [incoming], { [agentId]: snapshot })?.field, "mode");
});
