import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentConfigStore } from "../src/core/agent-config-store.ts";
import { ConversationStore } from "../src/core/conversation-store.ts";
import { WorkspaceStore } from "../src/core/workspace-store.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { GateCardStore, GateService } from "../src/core/gate-card.ts";
import { DispatchRegistry } from "../src/core/brain-dispatch.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { BrainEventLog } from "../src/core/brain-event-log.ts";
import { cleanupHistory } from "../src/core/history-retention.ts";

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "orbit-safety-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(file: string, text: string) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("migration preserves conflicts and rename failures across both layouts", async (t) => {
  const root = sandbox(t);
  const old = process.env.ORBIT_DATA_ROOT;
  process.env.ORBIT_DATA_ROOT = root;
  t.after(() => {
    if (old === undefined) delete process.env.ORBIT_DATA_ROOT;
    else process.env.ORBIT_DATA_ROOT = old;
  });
  const { migrateChannelLayer } = await import("../src/core/migrate-channel-layer.ts");
  const trees = ["sessions/w", "sessions/w/runtime", "transcripts/w", "channels/w"];
  for (const dir of trees) {
    write(join(root, dir, "default/conflict"), "original");
    write(join(root, dir, "conflict"), "prior");
    write(join(root, dir, "default/failed"), "retry");
    write(join(root, dir, "default/good"), "moved");
  }
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src: fs.PathLike, dest: fs.PathLike) => {
    if (String(src).endsWith("failed")) throw Object.assign(new Error("fault"), { code: "EXDEV" });
    rename(src, dest);
  });
  const warnings = t.mock.method(console, "warn", () => {});
  migrateChannelLayer();
  for (const dir of trees) {
    const read = (name: string) => fs.readFileSync(join(root, dir, name), "utf8");
    assert.equal(read("default/conflict"), "original");
    assert.equal(read("conflict"), "prior");
    assert.equal(read("default/failed"), "retry");
    assert.equal(read("good"), "moved");
  }
  assert.match(JSON.stringify(warnings.mock.calls), /EXDEV/);
});

for (const raw of ["{", "{}"]) {
  for (const [file, run] of [
    ["conversations/w/conversations.json", (root) => new ConversationStore(root).create("w", "x")],
    ["workspaces/w/agents.json", (root) => new AgentConfigStore(root).reset("w")],
    ["gate-cards.json", (_, path) => new GateCardStore(path)],
    ["dispatch-registry.json", (_, path) => new DispatchRegistry(path)],
    ["run-observations.json", (_, path) => new RunObserver(path).persist()],
    ["messages.json", (_, path) => new MessageStore(path)],
  ] as [string, (root: string, path: string) => unknown][]) {
    test("reject damaged " + file + " " + raw, (t) => {
      const root = sandbox(t);
      const path = join(root, file);
      write(path, raw);
      assert.throws(() => run(root, path), /ORBIT_DATA/);
      assert.equal(fs.readFileSync(path, "utf8"), raw);
    });
  }
}

test("damaged workspace metadata cannot be replaced by resolve", (t) => {
  const root = sandbox(t);
  const file = join(root, "workspaces", WorkspaceStore.deriveId(root), "workspace.json");
  write(file, "{");
  assert.throws(() => new WorkspaceStore(root).resolve(root), /ORBIT_DATA/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

const message = { kind: "user", content: "test" } as const;
function fixture(t: TestContext) {
  const dir = join(sandbox(t), "conversations/w/c");
  const file = join(dir, "messages.json");
  const store = new MessageStore(file, { now: () => new Date("2026-01-01") });
  const { id } = store.append(message);
  return { dir, file, store, id, shard: join(dir, "messages/2026-01-01.ndjson"), index: join(dir, "messages/manifest.json") };
}

for (const fault of ["syntax", "shape", "missing shard", "unlisted", "duplicate", "live corruption", "stale legacy"]) {
  test("no append on uncertain message history: " + fault, (t) => {
    const { file, shard, index, store } = fixture(t);
    if (fault === "syntax" || fault === "live corruption") write(index, "{");
    if (fault === "shape") write(index, "{}");
    if (fault === "missing shard") fs.unlinkSync(shard);
    if (fault === "unlisted") write(index, JSON.stringify({ version: 1, nextId: 1, shards: [] }));
    if (fault === "duplicate") fs.appendFileSync(shard, fs.readFileSync(shard));
    if (fault === "stale legacy") {
      fs.unlinkSync(index);
      write(file, JSON.stringify({ messages: [], nextId: 1 }));
    }
    const snapshot = () => [index, shard, file].map((p) => fs.existsSync(p) ? fs.readFileSync(p) : null);
    const before = snapshot();
    assert.throws(() => (fault === "live corruption" ? store : new MessageStore(file)).append(message), /ORBIT_DATA/);
    assert.deepEqual(snapshot(), before);
  });
}

test("rewrite keeps raw invalid bytes and blocks allocation across a gap", (t) => {
  const { file, shard, id, store } = fixture(t);
  const bad = Buffer.from([123, 255, 10, 123, 34]);
  fs.appendFileSync(shard, bad);
  const bytes = fs.readFileSync(shard);
  assert.throws(() => store.update(id, { content: "changed" }), /ORBIT_DATA/);
  assert.deepEqual(fs.readFileSync(shard), bytes);
  assert.ok(fs.readFileSync(shard).includes(bad));
  const opened = new MessageStore(file);
  assert.equal(opened.get(id)?.content, message.content);
  assert.throws(() => opened.append(message), /ORBIT_DATA/);
});

test("retention does not destroy evidence under a damaged manifest", (t) => {
  const { dir, index, shard } = fixture(t);
  write(index, "{}");
  for (const day of ["02", "03"]) write(join(dirname(index), "2026-01-" + day + ".ndjson"), "{}\n");
  cleanupHistory({ baseDir: join(dir, "../../.."), now: new Date("2026-12-01") });
  assert.ok(fs.existsSync(shard));
  assert.equal(fs.readFileSync(index, "utf8"), "{}");
});

test("event tail is separated and its sequence reserved across restarts", (t) => {
  const file = join(sandbox(t), "log");
  const event = { kind: "run.started", occurredAt: "now", agentId: "a", conversationId: "c", workspaceId: "w", runId: "r", source: "runtime" } as const;
  new BrainEventLog(file).append(event);
  fs.appendFileSync(file, '{"sequence":7,');
  const record = new BrainEventLog(file).append(event);
  const log = new BrainEventLog(file);
  assert.equal(record.sequence, 8);
  assert.equal(log.read().badLines, 1);
  assert.deepEqual(log.read().events.map((row) => row.sequence), [1, 8]);
  assert.equal(log.append(event).sequence, 9);
});

test("a lost manifest rebuilt from intact shards advances past the maximum", (t) => {
  const { file, index } = fixture(t);
  fs.unlinkSync(index);
  assert.equal(new MessageStore(file).append(message).id, "msg_000002");
});

test("recovery preserves bad lines alongside interrupted runs", (t) => {
  const { file, shard, store } = fixture(t);
  const running = store.append({ kind: "agent", agentId: "a", content: "running", runStatus: "running" });
  fs.appendFileSync(shard, "{broken\r\n");
  const reopened = new MessageStore(file);
  const before = fs.readFileSync(shard);
  assert.throws(() => reopened.markAbandonedActiveRuns(), /ORBIT_DATA/);
  assert.deepEqual(fs.readFileSync(shard), before);
  assert.ok(fs.readFileSync(shard).includes("{broken\r\n"));
  assert.equal(new MessageStore(file).get(running.id)?.runStatus, "running");
});

test("failed gate replacement leaves memory and disk at the pending decision", (t) => {
  const file = join(sandbox(t), "cards.json");
  const cards = new GateCardStore(file);
  const service = new GateService(cards);
  cards.create({ stage: "s", baseline: "b", items: [], roundLimit: 1 });
  service.recordRound("s", { candidate: "v", closed: [], stillFailing: [] });
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("injected"); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => service.decide("s", { kind: "approve-increment", extraRounds: 1 }), /injected/);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(cards.get("s")?.status, "decision_required");
  assert.equal(new GateCardStore(file).get("s")?.status, "decision_required");
});

test("a changed card file blocks an already open writer", (t) => {
  const file = join(sandbox(t), "cards.json");
  const cards = new GateCardStore(file);
  write(file, "{");
  assert.throws(() => cards.create({ stage: "s", baseline: "b", items: [] }), /ORBIT_DATA/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

test("valid record without newline cannot fuse with the next message", (t) => {
  const { file, shard } = fixture(t);
  fs.writeFileSync(shard, fs.readFileSync(shard, "utf8").trimEnd());
  new MessageStore(file, { now: () => new Date("2026-01-01") }).append(message);
  assert.equal(new MessageStore(file).list().length, 2);
});

test("malformed settings and session records survive a direct save", async (t) => {
  const { WorkspaceConfigStore } = await import("../src/core/workspace-config-store.ts");
  const { GlobalConfigStore } = await import("../src/core/global-config-store.ts");
  const { SessionStore } = await import("../src/core/session-store.ts");
  const root = sandbox(t);
  for (const [path, save] of [
    ["workspaces/w/config.json", () => new WorkspaceConfigStore(root).save("w", {})],
    ["global-config.json", () => new GlobalConfigStore(root).save({})],
    ["codex/c/a.json", () => new SessionStore(root).save("codex", "c", "a", {
      agentId: "a", runtime: "codex", sessionId: "s", lastRunAt: "now", runCount: 1,
    })],
  ] as const) {
    const file = join(root, path);
    write(file, "{");
    assert.throws(save, /ORBIT_DATA/);
    assert.equal(fs.readFileSync(file, "utf8"), "{");
  }
});

test("typed JSON without a valid sequence still consumes a log slot", (t) => {
  const file = join(sandbox(t), "log");
  write(file, "{}\n");
  const log = new BrainEventLog(file);
  assert.equal(log.read().badLines, 1);
  const event = log.append({ kind: "run.started", occurredAt: "now", agentId: "a", conversationId: "c", workspaceId: "w", runId: "r", source: "runtime" });
  assert.equal(event.sequence, 2);
});

test("retention leaves unresolved legacy transcript trees alone", (t) => {
  const root = sandbox(t);
  const dir = join(root, "transcripts/w/default/a");
  const old = join(dir, "2025-01-01-0001.log");
  write(old, "unmigrated");
  write(join(dir, "2025-01-02-0001.log"), "last");
  cleanupHistory({ baseDir: root, now: new Date("2026-12-01") });
  assert.equal(fs.readFileSync(old, "utf8"), "unmigrated");
});

test("a missing shard is not silently pruned before reopen", (t) => {
  const { dir, index, shard } = fixture(t);
  const contents = fs.readFileSync(index);
  fs.unlinkSync(shard);
  cleanupHistory({ baseDir: join(dir, "../../..") });
  assert.deepEqual(fs.readFileSync(index), contents);
});

test("a partial card entry is not a valid empty gate", (t) => {
  const file = join(sandbox(t), "gate-cards.json");
  write(file, JSON.stringify({ schemaVersion: 1, cards: [{ status: "decision_required" }] }));
  assert.throws(() => new GateCardStore(file), /ORBIT_DATA/);
});

test("a stale writer must not reuse an ID assigned by another store", (t) => {
  const { file, store } = fixture(t);
  const stale = new MessageStore(file);
  store.append(message);
  assert.throws(() => stale.append(message), /ORBIT_DATA/);
  assert.equal(new MessageStore(file).append(message).id, "msg_000003");
});
