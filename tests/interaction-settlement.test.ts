import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";

import type { ElicitationContent } from "../src/shared/types.ts";
import type { AgentRuntimeRunOptions } from "../src/core/agent-runtime.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { CODEX_ACP } from "../src/core/codex-acp-runtime.ts";
import { EventBus } from "../src/core/event-bus.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { RunManager } from "../src/core/run-manager.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { SessionStore } from "../src/core/session-store.ts";

const question = "你选甲还是乙？";
const form = {
  mode: "form", message: question,
  requestedSchema: { properties: { question_0: { type: "string", oneOf: [
    { const: "甲", title: "甲" }, { const: "乙", title: "乙" },
  ] }, question_0_note: { type: "string", _meta: { codex: { role: "user_note", questionId: "question_0" } } } } },
};
const answer = { action: "accept" as const, content: { question_0: "乙" } };

function setup(t: TestContext, interactionTimeoutMs?: number, sessionId = Promise.resolve("s")) {
  const cwd = mkdtempSync(join(tmpdir(), "orbit-interaction-"));
  const path = join(cwd, "messages.json");
  const messages = new MessageStore(path);
  const eventBus = new EventBus();
  const observer = new RunObserver();
  const events: string[] = [];
  let followups = 0;
  eventBus.subscribe((event) => {
    observer.observe(event);
    events.push(event.type);
  });
  const conversationId = "input";
  let options!: AgentRuntimeRunOptions;
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
  const result = { resolve, reject, promise };
  const session = new AgentSession({
    id: "probe", label: "Probe", conversationId, cwd, interactionTimeoutMs,
    sessionStore: new SessionStore(cwd), eventBus,
    runtime: { kind: "codex", run(o) {
      options = o;
      return {
        process: { pid: 1, interrupt() {}, kill() {} },
        result: result.promise, sessionId, sendPhase: "response",
      };
    } },
  });
  session.start();
  const manager = new RunManager({
    conversationId, messages, eventBus, agents: { get: () => session },
    buildPrompt: (_, p) => p, onRunCompleted: () => followups++,
  });
  t.after(() => { session.stop(); manager.dispose(); rmSync(cwd, { recursive: true, force: true }); });
  const run = manager.enqueue("probe", question, {
    id: "src", kind: "user", content: question, status: "sent", createdAt: new Date().toISOString(),
  });
  const input = () => options.requestElicitation!(CODEX_ACP.normalizeElicitation?.(form) ?? form);
  const permission = () => options.requestPermission!({ id: "p", title: "审批测试" });
  const check = async (reason: string, expected = "run.failed") => {
    await tick();
    const m = new MessageStore(path).get(run.resultMessageId)!;
    assert.deepEqual([m.runStatus, m.runOutcome, m.status], expected === "run.completed"
      ? ["completed", "ok", "done"] : expected === "run.cancelled"
        ? ["cancelled", "aborted", "cancelled"] : ["failed", "aborted", "error"]);
    assert.deepEqual(events.filter(e => /^run\.(completed|cancelled|failed)$/.test(e)), [expected]);
    assert.equal(followups, Number(expected === "run.completed"));
    assert.equal(session.pendingElicitations().length + session.pendingPermissions().length, 0);
    const now = observer.snapshot();
    assert.equal(now.running.length, 0);
    if (expected === "run.failed") {
      assert.equal(m.runOutcomeDetail?.reason, reason);
      assert.equal(now.recentAbnormal[0]?.reasonCode, reason);
      assert.match(m.content, /中止/);
      if (reason.startsWith("input_")) assert.ok(m.content.includes(question));
    }
    return m;
  };
  return { result, input, permission, session, observer, events, check, cancel: () => manager.cancel(run.id) };
}

test("48: end_turn before a form reply cancels the form, not a successful delivery", async t => {
  const h = setup(t);
  const response = h.input();
  const id = h.session.pendingElicitations()[0]!.id;
  h.result.resolve(question + "\n- 甲\n- 乙");
  assert.deepEqual(await response, { action: "cancel" });
  assert.equal(h.session.resolveElicitation(id, answer), false);
  await h.check("input_unanswered");
  assert.equal(h.events.filter(e => e === "elicitation.resolved").length, 1);
});

test("two samples remain actionable; empty, unrelated and duplicate replies cannot settle", async t => {
  const h = setup(t);
  const response = h.input();
  const id = h.session.pendingElicitations()[0]!.id;
  const invalid: (ElicitationContent | undefined)[] = [undefined, {}, { question_0: " " }, { question_0: "丙" }, { x: "乙" }, { question_0_note: "乙" }];
  for (const content of invalid) {
    assert.equal(h.session.resolveElicitation(id, { action: "accept", content }), false);
  }
  for (let i = 0; i < 2; i++) {
    await tick();
    const row = h.observer.snapshot().running[0]!;
    assert.equal(row.phase, "waiting_input");
    assert.deepEqual(row.pendingInputs, [id]);
  }
  assert.equal(h.session.resolveElicitation(id, answer), true);
  assert.equal(h.session.resolveElicitation(id, answer), false);
  assert.deepEqual(await response, answer);
  h.result.resolve("乙");
  assert.equal((await h.check("", "run.completed")).content, "乙");
});

for (const action of ["cancel", "decline", "expiry"] as const) {
  test("input " + action + " survives a later normal return", async t => {
    const h = setup(t, action === "expiry" ? 10 : undefined);
    const response = h.input();
    const id = h.session.pendingElicitations()[0]!.id;
    if (action !== "expiry") assert.ok(h.session.resolveElicitation(id, { action }));
    assert.deepEqual(await response, { action: action === "expiry" ? "cancel" : action });
    assert.equal(h.session.resolveElicitation(id, answer), false);
    h.result.resolve("已完成");
    await h.check(({ cancel: "input_cancelled", decline: "input_declined", expiry: "input_expired" })[action]);
  });
}

for (const expiry of [false, true]) {
  test("approval " + (expiry ? "expired" : "still pending") + " blocks completion", async t => {
    const h = setup(t, expiry ? 10 : undefined);
    const response = h.permission();
    if (expiry) await response;
    h.result.resolve("已完成");
    assert.equal(await response, "reject");
    await h.check(expiry ? "approval_expired" : "approval_unanswered");
    assert.equal(h.events.filter(e => e === "permission.resolved").length, 1);
  });
}

test("one accepted form does not discharge a second pending request", async t => {
  const h = setup(t);
  const first = h.input(), second = h.input();
  h.session.resolveElicitation(h.session.pendingElicitations()[0]!.id, answer);
  assert.deepEqual(await first, answer);
  h.result.resolve("乙");
  assert.deepEqual(await second, { action: "cancel" });
  await h.check("input_unanswered");
});

test("runtime exits without text while input is outstanding", async t => {
  const h = setup(t);
  const response = h.input();
  h.result.reject(new Error("no final answer"));
  assert.deepEqual(await response, { action: "cancel" });
  await h.check("input_unanswered");
});

test("task cancellation wins over pending form and approval cleanup", async t => {
  const h = setup(t);
  const formReply = h.input(), decision = h.permission();
  assert.ok(h.cancel().ok);
  assert.deepEqual(await formReply, { action: "cancel" });
  assert.equal(await decision, "reject");
  h.result.resolve("已完成");
  await h.check("cancelled", "run.cancelled");
});


test("late reply cannot win while session persistence is waiting", async t => {
  let release!: (id: string) => void;
  const h = setup(t, undefined, new Promise<string>(resolve => { release = resolve; }));
  const response = h.input();
  const id = h.session.pendingElicitations()[0]!.id;
  h.result.resolve(question);
  await tick();
  assert.equal(h.session.resolveElicitation(id, answer), false);
  release("s");
  assert.deepEqual(await response, { action: "cancel" });
  await h.check("input_unanswered");
});

test("expiry deadline wins even before the timer callback runs", async t => {
  const h = setup(t);
  const response = h.input();
  const pending = h.session.pendingElicitations()[0]!;
  const clock = t.mock.method(Date, "now", () => Date.parse(pending.expiresAt));
  assert.equal(h.session.resolveElicitation(pending.id, answer), false);
  clock.mock.restore();
  assert.deepEqual(await response, { action: "cancel" });
  h.result.resolve("ok");
  await h.check("input_expired");
});

test("live approval is accepted once and permits completion", async t => {
  const h = setup(t);
  const decision = h.permission();
  const id = h.session.pendingPermissions()[0]!.id;
  assert.equal(h.session.resolvePermission(id, "allow"), true);
  assert.equal(h.session.resolvePermission(id, "allow"), false);
  assert.equal(await decision, "allow");
  h.result.resolve("ok");
  await h.check("", "run.completed");
});
