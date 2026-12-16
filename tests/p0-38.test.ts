import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { GlobalConfigStore } from "../src/core/global-config-store.ts";
import { WorkspaceConfigStore } from "../src/core/workspace-config-store.ts";
import { WorkspaceStore } from "../src/core/workspace-store.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { cleanupHistory } from "../src/core/history-retention.ts";

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "orbit-p0-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function tree(dir: string): Record<string, Buffer> {
  const files = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  return Object.fromEntries(files.filter(f => fs.statSync(join(dir, f)).isFile())
    .map(f => [f, fs.readFileSync(join(dir, f))]));
}

function write(file: string, value: unknown) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const when = "2026-01-01T00:00:00.000Z";
const session = { agentId: "a", runtime: "codex", sessionId: "s", lastRunAt: when, runCount: 1 } as const;
const row = { kind: "user", content: "old" } as const;
function cases(root: string) {
  const ws = new WorkspaceStore(root);
  const id = WorkspaceStore.deriveId(root);
  const config = new WorkspaceConfigStore(root);
  const global = new GlobalConfigStore(root);
  const sessions = new SessionStore(join(root, "sessions/w"));
  const meta = { id, path: root, name: "w", createdAt: when };
  return [
    { name: "global", file: "global-config.json", bad: [{ enableRunLogs: "false" }, { enableRunLogs: null }],
      save: () => global.save({ enableRunLogs: true }), load: () => global.load() },
    { name: "workspace", file: "workspaces/w/config.json", bad: [{ rules: [1] }, { systemPrompt: false }, { rules: {} }],
      save: () => config.save("w", { rules: ["keep"] }), load: () => config.load("w") },
    { name: "metadata", file: "workspaces/" + id + "/workspace.json", bad: [meta, { ...meta, lastOpenedAt: 2 }],
      save: () => ws.resolve(root), load: () => ws.get(id) },
    { name: "session", file: "sessions/w/codex/c/a.json",
      bad: [{ agentId: "a", runtime: "codex", sessionId: "s" }, { ...session, runCount: -1 },
        { ...session, runCount: "1" }, { ...session, lastRunAt: false }, { ...session, transport: [] }],
      save: () => sessions.save("codex", "c", "a", session), load: () => sessions.load("codex", "c", "a") },
  ];
}

for (const [i, spec] of cases(tmpdir()).entries()) {
  for (const [j, bad] of [{}, [], ...spec.bad].entries()) {
    test("P0 JSON " + spec.name + " #" + j, t => {
      const root = sandbox(t);
      const c = cases(root)[i];
      write(join(root, c.file), [{}, [], ...c.bad][j]);
      const before = tree(root);
      assert.throws(c.save, /ORBIT_DATA/, JSON.stringify(bad));
      assert.deepEqual(tree(root), before);
      assert.throws(c.load, /ORBIT_DATA/);
    });
  }
}

test("P0 reject invalid replacements of valid records", t => {
  const root = sandbox(t);
  for (const c of cases(root)) c.save();
  const before = tree(root);
  for (const save of [
    () => new GlobalConfigStore(root).save({}),
    () => new WorkspaceConfigStore(root).save("w", { rules: [false as never] }),
    () => new WorkspaceStore(root).update(WorkspaceStore.deriveId(root), { name: 1 as never }),
    () => new SessionStore(join(root, "sessions/w")).save("codex", "c", "a", { ...session, runCount: 1.5 }),
  ]) assert.throws(save, /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
});

function history(root: string) {
  let day = 1;
  const now = () => new Date(Date.UTC(2026, 0, day));
  const file = join(root, "conversations/w/c/messages.json");
  const dir = join(dirname(file), "messages");
  const store = new MessageStore(file, { now });
  const first = store.append(row);
  day++;
  const active = store.append({ kind: "agent", agentId: "a", content: "active", runStatus: "running" });
  day++;
  return { file, dir, store, first, active, now, old: join(dir, "2026-01-01.ndjson"), index: join(dir, "manifest.json") };
}

for (const fault of ["old bad line", "extra valid row", "unlisted", "no index", "failed rebuild", "count mismatch"]) {
  test("P0 pre-append " + fault, t => {
    const root = sandbox(t);
    const { old, index, store, dir, file, now } = history(root);
    if (fault === "unlisted") fs.copyFileSync(old, join(dir, "other.ndjson"));
    else if (fault === "extra valid row") fs.appendFileSync(old, JSON.stringify({ ...row, id: "extra", createdAt: when }) + "\n");
    else if (fault === "count mismatch") {
      const data = JSON.parse(fs.readFileSync(index, "utf8"));
      data.shards[0].count++;
      write(index, data);
    } else {
      fs.appendFileSync(old, "{broken\n");
      if (fault !== "old bad line") fs.unlinkSync(index);
    }
    const before = tree(root);
    const open = () => new MessageStore(file, { now, recentShardCount: 1 });
    if (fault === "failed rebuild") assert.throws(open, /ORBIT_DATA/);
    assert.throws(() => store.append(row), /ORBIT_DATA/);
    assert.deepEqual(tree(root), before);
    assert.throws(() => open().append(row), /ORBIT_DATA/);
    assert.deepEqual(tree(root), before);
  });
}

test("P0 no manifest at open: later damaged shard blocks first append", t => {
  const root = sandbox(t);
  const store = new MessageStore(join(root, "messages.json"), { now: () => new Date("2026-01-02") });
  write(join(root, "messages/2026-01-01.ndjson"), {});
  const before = tree(root);
  assert.throws(() => store.append(row), /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
});

test("P0 all rewrites and retention reject cross-shard damage before mutation", t => {
  const root = sandbox(t);
  const { store, old, active, file } = history(root);
  store.append(row);
  fs.appendFileSync(old, Buffer.from([255, 10]));
  const before = tree(root);
  for (const mutate of [
    () => store.update(active.id, { content: "lost" }),
    () => store.markRouteState(active.id, "routed"),
    () => store.markSeatReceipts(active.id, []),
    () => store.markAbandonedActiveRuns(),
  ]) {
    assert.throws(mutate, /ORBIT_DATA/);
    assert.deepEqual(store.get(active.id), active);
    assert.deepEqual(tree(root), before);
  }
  cleanupHistory({ baseDir: root, now: new Date("2026-07-01"), messageRetentionDays: 1, activeConversations: [] });
  assert.deepEqual(tree(root), before);
  assert.equal(new MessageStore(file).list().length, 3);
});

function snapshot(op: string, source: string, target: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/data-snapshot.ts", op, source, target], { encoding: "utf8" });
}

for (const op of ["create", "restore"]) {
  test("P0 reject structurally damaged " + op + " even with matching hash", t => {
    const root = sandbox(t);
    const src = join(root, "src");
    const dest = join(root, "dest");
    const name = "global-config.json";
    const file = join(src, op === "restore" ? "data" : "", name);
    write(file, {});
    const bytes = fs.readFileSync(file);
    if (op === "restore") write(join(src, "snapshot.json"), { version: 1, files: [
      { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    ] });
    const before = tree(root);
    const result = snapshot(op, src, dest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ORBIT_DATA/);
    assert.deepEqual(tree(root), before);
    assert.equal(fs.existsSync(dest), false);
  });
}

test("P0 preserve old bytes, reopen readable rows, recover independently from verified copy", t => {
  const root = sandbox(t);
  const src = join(root, "source");
  const copy = join(root, "copy");
  const target = join(root, "restored");
  const { file, first, old, store } = history(src);
  for (const c of cases(src)) c.save();
  const clean = tree(src);
  const created = snapshot("create", src, copy);
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(tree(src), clean);
  fs.appendFileSync(old, "{bad\n");
  const damaged = tree(src);
  assert.throws(() => store.append(row), /ORBIT_DATA/);
  assert.equal(new MessageStore(file).get(first.id)?.content, "old");
  assert.match(snapshot("create", src, join(root, "bad")).stderr, /ORBIT_DATA/);
  const restored = snapshot("restore", copy, target);
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(tree(target), clean);
  assert.deepEqual(new GlobalConfigStore(target).load(), { enableRunLogs: true });
  assert.deepEqual(new WorkspaceConfigStore(target).load("w").rules, ["keep"]);
  assert.deepEqual(new SessionStore(join(target, "sessions/w")).load("codex", "c", "a"), session);
  assert.equal(new WorkspaceStore(target).get(WorkspaceStore.deriveId(src))?.path, src);
  const other = new MessageStore(join(target, "conversations/w/c/messages.json"));
  assert.equal(other.get(first.id)?.content, "old");
  assert.equal(other.append(row).id, "msg_000003");
  assert.deepEqual(tree(src), damaged);
  assert.deepEqual(tree(join(copy, "data")), clean);
});

for (const [file, bad] of [
  ["workspaces/w/agent-model-state.json", { states: { a: {} } }],
  ["workspaces/w/config.json", { rules: "x" }],
  ["workspaces/w/workspace.json", { id: "w", name: "n", path: "/x", createdAt: when }],
  ["sessions/w/codex/c/a.json", { ...session, runCount: 0.5 }],
  ["conversations/w/conversations.json", { conversations: [{ id: "c", workspaceId: "w", name: "n", lastOpenedAt: when }] }],
  ["control/v1/gate-cards.json", { schemaVersion: 1, cards: [{}] }],
  ["control/v1/dispatch-registry.json", { schemaVersion: 2, entries: [{ key: "w\0k", receipt: { operationId: {}, workspaceId: "w" } }] }],
  ["control/v1/run-observations.json", { schemaVersion: 1, runs: [{ runId: "r", lifecycle: "typo" }] }],
  ["last-active.json", {}],
] as const) {
  test("P0 snapshot rejects " + file, t => {
    const root = sandbox(t);
    const src = join(root, "source");
    write(join(src, file), bad);
    const before = tree(root);
    assert.match(snapshot("create", src, join(root, "out")).stderr, /ORBIT_DATA/);
    assert.deepEqual(tree(root), before);
  });
}

test("P0 invalid control records cannot be persisted", async t => {
  const root = sandbox(t);
  const { DispatchRegistry } = await import("../src/core/brain-dispatch.ts");
  const { GateCardStore } = await import("../src/core/gate-card.ts");
  const cards = new GateCardStore(join(root, "cards.json"));
  const card = cards.create({ stage: "s", baseline: "b", items: [] });
  const registry = new DispatchRegistry(join(root, "registry.json"));
  const before = tree(root);
  assert.throws(() => cards.put({ ...card, status: "unknown" as never }), /ORBIT_DATA/);
  assert.throws(() => registry.put({ workspaceId: "w", operationId: {} } as never, "k"), /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
});

test("P0 count mismatch blocks edits after reopen", t => {
  const root = sandbox(t);
  const { index, file, active } = history(root);
  const data = JSON.parse(fs.readFileSync(index, "utf8"));
  data.shards[0].count++;
  write(index, data);
  const before = tree(root);
  const store = new MessageStore(file);
  assert.throws(() => store.update(active.id, { content: "changed" }), /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
});

test("P0 reject malformed outgoing messages without consuming IDs", t => {
  const root = sandbox(t);
  const { store, first } = history(root);
  const before = tree(root);
  assert.throws(() => store.append({ kind: "user", content: 42 as never }), /ORBIT_DATA/);
  assert.throws(() => store.update(first.id, { kind: "invalid" as never }), /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
  assert.equal(store.append(row).id, "msg_000003");
});

test("P0 intact retention still removes an expired shard and opens the remaining history", t => {
  const root = sandbox(t);
  const { store, file, old, active } = history(root);
  store.append(row);
  const result = cleanupHistory({ baseDir: root, now: new Date("2026-07-01"), messageRetentionDays: 1 });
  assert.equal(result.deletedMessageShards, 1);
  assert.equal(fs.existsSync(old), false);
  const reopened = new MessageStore(file);
  assert.equal(reopened.get(active.id)?.content, "active");
  assert.equal(reopened.append(row).id, "msg_000004");
});

test("P0 failed rebuild preserves all old bytes; stale empty opener cannot write", t => {
  const root = sandbox(t);
  const file = join(root, "conversations/w/c/messages.json");
  const stale = new MessageStore(file, { now: () => new Date("2026-01-03") });
  const { index, old } = history(root);
  fs.unlinkSync(index);
  fs.appendFileSync(old, "{bad\n");
  const before = tree(root);
  assert.throws(() => new MessageStore(file), /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
  assert.throws(() => stale.append(row), /ORBIT_DATA/);
  assert.deepEqual(tree(root), before);
});
