import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceLog } from "../src/server/service-log.ts";
import { GateCardStore, GateService, gateCardsPath } from "../src/core/gate-card.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { BrainEventLog } from "../src/core/brain-event-log.ts";
import { createBrainDoor } from "../src/server/brain-door.ts";

test("42 service log rotates, rejects payloads and isolates IO faults", t => {
  const base = fs.mkdtempSync(join(tmpdir(), "log-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "service-logs");
  fs.writeFileSync(dir, "blocked");
  const log = new ServiceLog(base, 180);
  assert.doesNotThrow(() => log.write("starting"));
  assert.equal(log.health().writable, false);
  fs.unlinkSync(dir);
  for (let i = 0; i < 30; i++) {
    log.write("SYNTH_PAYLOAD_42" as never);
    log.write("ready");
  }
  assert.equal(log.health().writable, true);
  assert.equal(log.health().failures, 1);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 3);
  for (const name of files) {
    const file = join(dir, name);
    assert.ok(fs.statSync(file).size <= 180);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    for (const line of lines) {
      assert.equal(JSON.parse(line).code, "ready");
      assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["at", "code", "pid"]);
    }
  }
});

test("42 only unacknowledged overdue decisions get one reminder across restart", t => {
  const baseDir = fs.mkdtempSync(join(tmpdir(), "remind-"));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const file = gateCardsPath(baseDir);
  const service = new GateService(new GateCardStore(file), () => new Date(Date.now() - 901_000));
  for (const stage of ["open", "ack"]) {
    assert.ok(service.create({ stage, baseline: "b", items: [{ id: "A", statement: "x", evidence: "e" }], roundLimit: 1 }).ok);
    assert.ok(service.recordRound(stage, { closed: [], stillFailing: ["A"], candidate: "c" }).ok);
  }
  assert.ok(service.acknowledge("ack", "fixture").ok);
  const before = fs.readFileSync(file, "utf8");
  for (let i = 0; i < 2; i++) {
    const eventLog = new BrainEventLog(join(baseDir, "events"));
    const door = createBrainDoor({ baseDir, eventLog, observer: new RunObserver() } as Parameters<typeof createBrainDoor>[0]);
    try {
      door.sample(); door.sample();
      assert.deepEqual(eventLog.read().events.map(e => [e.runId, e.reasonCode, e.decisionIndex]), [["open", "remind", 1]]);
    } finally { door.stop(); }
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

function monitorFixture(t: TestContext, prepare?: (root: string) => void) {
  const baseDir = fs.mkdtempSync(join(tmpdir(), "monitor-"));
  prepare?.(baseDir);
  const file = join(baseDir, "events");
  const dir = join(baseDir, "service-logs");
  let time = Date.now();
  const eventLog = new BrainEventLog(file);
  const serviceLog = new ServiceLog(baseDir);
  const observer = new RunObserver(null, () => time);
  const door = createBrainDoor({ baseDir, eventLog, observer, serviceLog } as Parameters<typeof createBrainDoor>[0]);
  t.after(() => {
    door.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
  const health = async () => {
    let result!: { monitor: { degraded: boolean; failures: number; lastSuccessAt: string }; log: { writable: boolean } };
    await door.handle({ method: "GET" } as never, new URL("http://localhost/api/brain/health"), {} as never,
      (_, status, body) => { assert.equal(status, 200); result = body as typeof result; });
    return result;
  };
  const codes = () => fs.readFileSync(join(dir, "orbit.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line).code);
  return { baseDir, dir, file, door, eventLog, observer, serviceLog, health, codes,
    now: () => new Date(time).toISOString(), advance: (seconds: number) => { time += seconds * 1000; } };
}

const start = { kind: "run.started", source: "runtime", occurredAt: "t",
  workspaceId: "w", conversationId: "c", agentId: "a", runId: "r" } as const;

test("44 reload a replaced ledger before FIFO drain; ambiguous replacement stays blocked", t => {
  const { file, eventLog } = monitorFixture(t);
  fs.mkdirSync(file);
  assert.equal(eventLog.record(start), true);
  assert.equal(eventLog.health().pending, 1);
  fs.rmdirSync(file);
  fs.writeFileSync(file, '{"sequence":7,"sequence":8}\n');
  eventLog.flush();
  assert.equal(eventLog.health().blocked, true);
  assert.equal(fs.readFileSync(file, "utf8"), '{"sequence":7,"sequence":8}\n');
  fs.writeFileSync(file, '{"sequence":9}');
  eventLog.flush();
  eventLog.flush();
  assert.deepEqual(eventLog.read().events.map(e => e.sequence), [9, 10]);
  assert.equal(eventLog.health().pending, 0);
});

test("44 recover stalled, recovered, long tool and reminder once in admission order", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { door, eventLog, file, advance, now, health } = monitorFixture(t, root => {
    const store = new GateCardStore(gateCardsPath(root));
    for (const stage of ["seed", "next"]) {
      const gates = new GateService(store, () => new Date(Date.now() - (stage === "seed" ? 901_000 : 0)));
      assert.ok(gates.create({ stage, baseline: "b", items: [{ id: "A", statement: "x", evidence: "e" }], roundLimit: 1 }).ok);
      assert.ok(gates.recordRound(stage, { closed: [], stillFailing: ["A"], candidate: "c" }).ok);
    }
  });
  door.sample(); // restore reminder keys while the ledger is readable
  fs.renameSync(file, file + ".saved");
  fs.mkdirSync(file);
  door.observeEvent({ ...start, type: "message.created", message: { ...start, runStatus: "running", startedAt: now() } });
  advance(310);
  door.sample();
  door.observeEvent({ ...start, type: "run.activity", activity: { type: "tool.started", name: "read", timestamp: now() } });
  door.sample();
  advance(610);
  t.mock.timers.tick(920_000);
  door.sample();
  door.sample();
  assert.equal(eventLog.health().pending, 4);
  assert.ok((await health()).monitor.degraded);
  fs.rmdirSync(file);
  fs.copyFileSync(file + ".saved", file);
  door.sample();
  door.sample();
  assert.equal(eventLog.health().pending, 0);
  assert.equal((await health()).monitor.degraded, false);
  assert.deepEqual(new BrainEventLog(file).read().events.map(e => [e.sequence, e.runId, e.reasonCode === "remind" ? "remind" : e.kind]),
    [[1, "seed", "remind"], [2, "r", "run.stalled"], [3, "r", "run.recovered"], [4, "r", "run.long_tool"], [5, "next", "remind"]]);
});

test("44 overflow counts rejected admissions, keeps the accepted prefix and never resets on drain", t => {
  const { file, eventLog } = monitorFixture(t);
  fs.mkdirSync(file);
  for (let i = 0; i < 4098; i++) assert.equal(eventLog.record({ ...start, runId: String(i) }), i < 4096);
  assert.equal(eventLog.health().pending, 4096);
  assert.equal(eventLog.health().overflow, 2);
  fs.rmdirSync(file);
  fs.writeFileSync(file, "");
  eventLog.flush();
  assert.equal(eventLog.health().pending, 0);
  assert.equal(eventLog.health().overflow, 2);
  const rows = eventLog.read().events;
  assert.equal(rows.length, 4096);
  assert.ok(rows.every((row, i) => row.runId === String(i) && row.sequence === i + 1));
});

test("44 log alone blocks success; retry ready failure and recover once without other faults", async t => {
  const { dir, door, health, serviceLog, codes } = monitorFixture(t);
  fs.writeFileSync(dir, "blocked");
  serviceLog.write("ready");
  door.sample();
  door.sample();
  const h = await health();
  assert.equal(h.log.writable, false);
  assert.equal(h.monitor.degraded, true);
  assert.ok(h.monitor.failures > 0);
  assert.equal(h.monitor.lastSuccessAt, "");
  fs.unlinkSync(dir);
  door.sample();
  door.sample();
  assert.equal((await health()).monitor.degraded, false);
  assert.ok((await health()).monitor.lastSuccessAt);
  assert.deepEqual(codes(), ["monitor_recovered"]);
});

test("44 previously writable log becomes inaccessible on quiet ticks; failed recovery is retried", async t => {
  const { dir, door, health, serviceLog, codes } = monitorFixture(t);
  serviceLog.write("ready");
  door.sample();
  const last = (await health()).monitor.lastSuccessAt;
  fs.renameSync(dir, dir + ".saved");
  fs.writeFileSync(dir, "blocked");
  door.sample();
  assert.ok((await health()).monitor.degraded);
  door.sample();
  assert.equal((await health()).monitor.lastSuccessAt, last);
  fs.unlinkSync(dir);
  fs.renameSync(dir + ".saved", dir);
  door.sample();
  door.sample();
  assert.equal((await health()).monitor.degraded, false);
  assert.deepEqual(codes(), ["ready", "monitor_recovered"]);
});

test("44 log recovery does not hide another fault or acknowledge a failed recovery write", async t => {
  const { dir, door, health, observer, codes } = monitorFixture(t);
  const persist = observer.persist.bind(observer);
  observer.persist = () => { throw Error("snapshot"); };
  fs.writeFileSync(dir, "blocked");
  door.sample();
  fs.unlinkSync(dir);
  door.sample();
  assert.ok((await health()).monitor.degraded);
  assert.deepEqual(codes(), ["snapshot_failed"]);
  observer.persist = persist;
  fs.mkdirSync(join(dir, "orbit.ndjson.1"));
  door.sample();
  assert.equal((await health()).monitor.degraded, true);
  assert.equal((await health()).monitor.lastSuccessAt, "");
  fs.rmdirSync(join(dir, "orbit.ndjson.1"));
  door.sample();
  door.sample();
  assert.deepEqual(codes(), ["snapshot_failed", "monitor_recovered"]);
  assert.equal((await health()).monitor.degraded, false);
});

test("44 tighten existing service directory and rotations, never chmod link targets", { skip: process.platform === "win32" }, t => {
  const { baseDir, dir, serviceLog } = monitorFixture(t);
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
  const files = ["", ".1", ".2"].map(s => join(dir, "orbit.ndjson" + s));
  for (const file of files) {
    fs.writeFileSync(file, "");
    fs.chmodSync(file, 0o644);
  }
  serviceLog.write("ready");
  assert.equal(serviceLog.health().writable, true);
  const mode = (file: string) => fs.statSync(file).mode & 0o777;
  assert.equal(mode(dir), 0o700);
  for (const file of files) assert.equal(mode(file), 0o600);
  const target = join(baseDir, "target");
  fs.writeFileSync(target, "");
  fs.chmodSync(target, 0o644);
  fs.unlinkSync(files[0]!);
  fs.symlinkSync(target, files[0]!);
  serviceLog.write("ready");
  assert.equal(serviceLog.health().writable, false);
  assert.equal(mode(target), 0o644);
  assert.equal(fs.statSync(target).size, 0);
});

test("44 a later successful diagnostic cannot erase a between-tick failure", async t => {
  const { dir, serviceLog, door, health, codes } = monitorFixture(t);
  fs.writeFileSync(dir, "blocked");
  serviceLog.write("ready");
  assert.equal((await health()).monitor.degraded, true);
  fs.unlinkSync(dir);
  serviceLog.write("observer_failed");
  assert.ok((await health()).monitor.degraded);
  door.sample();
  door.sample();
  assert.equal((await health()).monitor.degraded, false);
  assert.deepEqual(codes(), ["observer_failed", "monitor_recovered"]);
});
