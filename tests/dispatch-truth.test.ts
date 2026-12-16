import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchRegistry, performDispatch, type DispatchOutcome } from "../src/core/brain-dispatch.ts";
import { canContinue, GateCardStore, GateService } from "../src/core/gate-card.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { EventBus } from "../src/core/event-bus.ts";
import { runAcp, type AcpConnector } from "../src/core/acp-runtime.ts";
import { AGENT_RUNTIME_KINDS } from "../src/shared/types.ts";
import { createBrainDoor } from "../src/server/brain-door.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { BrainEventLog } from "../src/core/brain-event-log.ts";

function barrierPair() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function root(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), "truth-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const request = { workspaceId: "w", agentId: "a", content: "work", idempotencyKey: "k" };
const facts = {
  seat: { agentId: "a", enabled: true }, runtime: { kind: "codex", available: true },
  model: { preferredModelId: "test", choices: ["test"] }, versions: {}, requiredFiles: [], workspacePath: ".",
};
function receipt(r: DispatchOutcome) {
  assert.equal(r.kind, "ok");
  return r.receipt;
}
const answer = { runId: "run1", conversationId: "c" };

test("P1 empty messages directory initializes, reopens and still rejects late orphans", t => {
  const dir = root(t), file = join(dir, "messages.json");
  fs.mkdirSync(join(dir, "messages"));
  const store = new MessageStore(file);
  const row = { kind: "user" as const, content: "hello" };
  assert.equal(store.append(row).id, "msg_000001");
  assert.equal(new MessageStore(file).append(row).id, "msg_000002");
  const other = root(t);
  fs.mkdirSync(join(other, "messages"));
  const stale = new MessageStore(join(other, "messages.json"));
  const orphan = join(other, "messages", "old.ndjson");
  fs.writeFileSync(orphan, "{}");
  assert.throws(() => stale.append(row), /ORBIT_DATA/);
  assert.equal(fs.readFileSync(orphan, "utf8"), "{}");
  assert.deepEqual(fs.readdirSync(join(other, "messages")), ["old.ndjson"]);
});

for (const fault of ["intent", "once", "persistent", "after-rename"]) {
  test("R1 " + fault + " replacement with 20 callers", async t => {
    const file = join(root(t), "registry.json");
    const registry = new DispatchRegistry(file);
    let effects = 0, faults = 0;
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      if (to === file && (fault === "intent" ? !effects : effects > 0) && (!faults || fault === "persistent")) {
        faults++;
        if (fault === "after-rename") rename(from, to);
        throw new Error("injected");
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    const deps = { registry, buildPreflight: async () => facts, dispatch: async () => { effects++; return answer; } };
    try {
      const all = Promise.allSettled(Array.from({ length: 20 }, () => performDispatch(request, deps)));
      const timeout = new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(Error("waiter hung")), 1200);
        t.after(() => clearTimeout(timer));
      });
      const results = (await Promise.race([all, timeout])).map(result => {
        assert.equal(result.status, "fulfilled");
        return receipt(result.value);
      });
      assert.equal(faults, 1);
      assert.equal(effects, fault === "intent" ? 0 : 1);
      for (const r of results) {
        assert.deepEqual(r, results[0]);
        if (!effects) {
          assert.equal(r.status, "unavailable");
          assert.equal(r.runCreated, false);
        } else {
          assert.equal(r.status, "receipt_pending");
          assert.equal(r.runCreated, true);
          assert.equal(r.runId, answer.runId);
          assert.equal(r.seatReceipt?.state, "dispatched");
        }
      }
      if (fault === "persistent") {
        assert.equal(receipt(await performDispatch(request, deps)).status, "receipt_pending");
        assert.equal(faults, 2);
      }
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    const replay = receipt(await performDispatch(request, { ...deps, registry: new DispatchRegistry(file) }));
    assert.equal(effects, 1);
    assert.equal(replay.status, ["intent", "after-rename"].includes(fault) ? "dispatched" : "unknown");
    if (replay.status === "unknown") assert.equal(replay.runCreated, null);
  });
}

test("R1 durable intent survives an ambiguous exception; no slow-owner takeover", async t => {
  const file = join(root(t), "registry.json");
  const registry = new DispatchRegistry(file);
  const barrier = barrierPair(), entered = barrierPair();
  let calls = 0;
  const deps = { registry, buildPreflight: async () => facts, dispatch: async () => {
    calls++;
    entered.resolve();
    await barrier.promise;
    throw Error("lost response");
  } };
  const owner = performDispatch(request, deps);
  await entered.promise;
  const waiter = performDispatch(request, { ...deps, now: () => new Date("2099-01-01") });
  assert.equal((await performDispatch({ ...request, content: "other" }, deps)).kind, "conflict");
  const saved = new DispatchRegistry(file).get("w", "k");
  barrier.resolve();
  assert.deepEqual(await owner, await waiter);
  assert.equal(saved?.status, "unknown");
  assert.ok(saved?.reservedRunId);
  assert.equal(receipt(await performDispatch(request, { ...deps, registry: new DispatchRegistry(file) })).runCreated, null);
  assert.equal(calls, 1);
});

test("R1 transient preflight can recover, refusal stays immutable and retry links to old key", async t => {
  const registry = new DispatchRegistry(join(root(t), "reg"));
  let effects = 0;
  const deps = { registry, buildPreflight: async () => facts, dispatch: async () => { effects++; return answer; } };
  await performDispatch(request, { ...deps, buildPreflight: async () => { throw Error("io"); } });
  const denied = await performDispatch(request, { ...deps, buildPreflight: async () => ({ ...facts, seat: null }) });
  assert.equal(receipt(denied).status, "blocked");
  assert.deepEqual(await performDispatch(request, deps), denied);
  const retry = { ...request, idempotencyKey: "k2", retryOfKey: "k" };
  assert.equal(receipt(await performDispatch(retry, deps)).retryOfKey, "k");
  assert.equal((await performDispatch({ ...retry, retryOfKey: undefined }, deps)).kind, "conflict");
  assert.deepEqual(await performDispatch(request, deps), denied);
  assert.equal(effects, 1);
});

const card = { stage: "s", baseline: "b", items: [{ id: "i", evidence: "e", statement: "s" }], roundLimit: 1 };
const round = { candidate: "v", closed: [], stillFailing: ["i"] };
for (const bad of [{ kind: "approve" }, ...[-1, 1.5, "1", null, Number.MAX_SAFE_INTEGER].map(extraProbes =>
  ({ kind: "approve-increment", extraRounds: 1, extraProbes })),
  { kind: "approve-increment", extraRounds: 1, recheckItems: ["foreign"] }]) {
  test("R2 reject " + JSON.stringify(bad), t => {
    const file = join(root(t), "gate");
    const store = new GateCardStore(file), service = new GateService(store);
    service.create(card);
    service.recordRound("s", round);
    service.acknowledge("s", "owner");
    const bytes = fs.readFileSync(file);
    assert.equal(service.decide("s", bad as never).ok, false);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(store.get("s")?.status, "decision_required");
    assert.deepEqual(new GateCardStore(file).get("s"), store.get("s"));
  });
}

test("R2 pending evidence cannot masquerade as decided", t => {
  const file = join(root(t), "gate");
  const service = new GateService(new GateCardStore(file));
  service.create(card);
  service.recordRound("s", round);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.cards[0].status = "decided";
  data.cards[0].grantedExtraRounds = 2;
  fs.writeFileSync(file, JSON.stringify(data));
  assert.equal(canContinue(data.cards[0]).allowed, false);
  assert.throws(() => new GateCardStore(file), /ORBIT_DATA/);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(data));
});

for (const change of ["pending+ack", "closed", "disabled"]) {
  test("T9 HTTP asynchronous preflight " + change, async t => {
    const baseDir = root(t), entered = barrierPair(), release = barrierPair();
    let enabled = true, conversations = 0, runs = 0;
    const door = createBrainDoor({
      baseDir, getWorkspace: () => ({ id: "w", path: baseDir }), hasConversation: () => true,
      listAgents: () => [{ id: "a", name: "A", enabled, runtime: "codex", systemPrompt: "s" }],
      runtimeAvailable: () => true, modelFacts: () => facts.model,
      versions: async () => { entered.resolve(); await release.promise; return { orbitBuildId: null, adapterVersion: null, cliVersion: null }; },
      createConversation: () => ({ id: "c" + ++conversations }),
      dispatchRun: () => ({ runId: "r" + ++runs }), observer: new RunObserver(null),
      eventLog: new BrainEventLog(join(baseDir, "events")),
    });
    const server = http.createServer((req, res) => {
      void door.handle(req, new URL(req.url!, "http://localhost"), res, (out, code, body) => {
        out.writeHead(code); out.end(JSON.stringify(body));
      }).catch(() => { res.writeHead(500); res.end(); });
    });
    t.after(() => { release.resolve(); door.stop(); server.close(); server.closeAllConnections(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const post = async (path: string, data: unknown) => {
      const resp = await fetch("http://127.0.0.1:" + addr.port + "/api/brain/" + path, { method: "POST", body: JSON.stringify(data) });
      await resp.text();
      return resp.status;
    };
    assert.equal(await post("gate/cards", card), 200);
    const pending = post("dispatch", { ...request, stage: "s" });
    await entered.promise;
    if (change === "disabled") enabled = false;
    else {
      assert.equal(await post("gate/cards/s/rounds", round), 200);
      assert.equal(await post("gate/cards/s/ack", {}), 200);
      if (change === "closed") assert.equal(await post("gate/cards/s/decisions", { kind: "close-stage" }), 200);
    }
    release.resolve();
    const status = await pending;
    assert.deepEqual([status, conversations, runs], [422, 0, 0]);
    enabled = true;
    assert.equal(await post("dispatch", { ...request, idempotencyKey: "other" }), 200);
    assert.deepEqual([conversations, runs], [1, 1]);
  });
}

for (const kind of AGENT_RUNTIME_KINDS) {
  test("A2 ACP to session: prompt rejection after send " + kind, async t => {
    const cwd = root(t), store = new SessionStore(cwd);
    store.save(kind, "c", "a", { agentId: "a", runtime: kind, sessionId: "bound", lastRunAt: new Date().toISOString(), runCount: 1 });
    let sent = 0;
    const connector = (() => ({
      pid: 123,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      loadSession: async () => ({}), newSession: async () => ({ sessionId: "new" }),
      prompt: () => { sent++; throw Error("session expired"); },
      close() {}, destroy() {},
    })) as unknown as AcpConnector;
    const session = new AgentSession({ id: "a", label: "a", conversationId: "c", cwd, eventBus: new EventBus(),
      sessionStore: store, runtime: { kind, run: opts => runAcp(opts, {
        kind, displayName: "Fake", buildCommand: () => ({ file: "fake", args: [] }),
      }, connector) } });
    session.start();
    const error = await session.send("r", "work").catch(error => error);
    assert.deepEqual([sent, error.terminalFailure?.reason, store.load(kind, "c", "a")?.sessionId], [1, "send_unknown", "bound"]);
  });
}

for (const mode of ["tool", "unknown", "setup", "cancel"]) {
  test("A2 no text retry " + mode, async t => {
    const dir = root(t), store = new SessionStore(dir);
    store.save("codex", "c", "a", { agentId: "a", runtime: "codex", sessionId: "bound", lastRunAt: new Date().toISOString(), runCount: 1 });
    let calls = 0, effects = 0;
    const session = new AgentSession({ id: "a", label: "a", conversationId: "c", cwd: dir, eventBus: new EventBus(),
      sessionStore: store, runtime: { kind: "codex", run(options) {
        calls++;
        if (mode === "tool") {
          effects++;
          options.onActivity?.({ type: "tool.completed", name: "fixture", timestamp: new Date().toISOString() });
        }
        return {
          sendPhase: mode === "setup" ? "setup" : mode === "unknown" ? undefined : "stale_before_send",
          process: { pid: 1, kill() {}, interrupt() {} }, sessionId: Promise.resolve(null),
          result: Promise.reject(new Error("session expired")),
        };
      } } });
    session.start();
    const pending = session.send("r", "work");
    if (mode === "cancel") session.interrupt("r");
    const error = await pending.catch(e => e);
    assert.deepEqual([calls, effects], [1, mode === "tool" ? 1 : 0]);
    if (mode === "tool" || mode === "unknown") assert.equal(error.terminalFailure.reason, "send_unknown");
    assert.equal(store.load("codex", "c", "a")?.sessionId, "bound");
  });
}

test("R1 legacy keyless receipt matches stable operation id without another enqueue", async t => {
  const file = join(root(t), "reg");
  let effects = 0;
  const deps = { registry: new DispatchRegistry(), buildPreflight: async () => facts,
    dispatch: async () => { effects++; return answer; } };
  const first = receipt(await performDispatch(request, deps));
  const old = { ...first, schemaVersion: 1, reservedRunId: undefined };
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, receipts: [old] }));
  const replay = receipt(await performDispatch(request, { ...deps, registry: new DispatchRegistry(file) }));
  assert.equal(replay.runId, first.runId);
  assert.equal(effects, 1);
});

test("R2 invalid creation budget and finding level never enter the card", t => {
  const store = new GateCardStore(join(root(t), "cards")), service = new GateService(store);
  assert.equal(service.create({ ...card, roundLimit: -1 }).ok, false);
  assert.equal(service.create({ ...card, adjacencyProbeLimit: 0.5 }).ok, false);
  assert.equal(store.get("s"), undefined);
  service.create(card);
  assert.equal(service.recordFinding("s", { id: "f", impact: "", evidence: "", suggestedLevel: "other" as never }).ok, false);
  assert.deepEqual(store.get("s")!.findings, []);
});
