import test from "node:test";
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
