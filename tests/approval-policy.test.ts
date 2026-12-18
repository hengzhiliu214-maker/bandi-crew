import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentRuntimeRunOptions } from "../src/core/agent-runtime.ts";
import { approvalSummary, workspaceScope } from "../src/core/approval-policy.ts";
import { BrainEventLog } from "../src/core/brain-event-log.ts";
import { resolveCodeBuddyPermission } from "../src/core/codebuddy-acp-runtime.ts";
import { EventBus } from "../src/core/event-bus.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { createBrainDoor } from "../src/server/brain-door.ts";
import type { RuntimeEvent } from "../src/shared/types.ts";
import { normalizeNowSnapshot } from "../src/ui/now-panel-model.ts";
import { NowPanelContent } from "../src/ui/NowPanel.tsx";

function fixture(t: TestContext, parent = tmpdir()) {
  const base = mkdtempSync(join(parent, "orbit-policy-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "readme.md"), "ok");
  const scope = workspaceScope(cwd);
  function decide(kind: string, rawInput: unknown, toolName?: string, locations?: string[]) {
    return approvalSummary({ id: "a", title: "Read", kind, locations }, { rawInput, toolName }, scope);
  }
  return { cwd, base, decide };
}

test("structured read, scoped write/edit and exact routine commands", t => {
  const { cwd, decide } = fixture(t);
  assert.ok(decide("read", { file_path: "readme.md", limit: 5 }, "Read"));
  assert.ok(decide("write", { path: join(cwd, "docs/草案.md"), content: "ok" }, "Write"));
  assert.ok(decide("edit", { file_path: "readme.md", old_string: "ok", new_string: "yes" }, "Edit"));
  for (const command of ["git status", "cat readme.md", "tsc --noEmit"]) {
    assert.ok(decide("execute", { command }, "Bash"), command);
  }
});

test("package manager scripts always require a human even with previously accepted scripts", t => {
  const { cwd, decide } = fixture(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test", build: "tsc --noEmit" } }));
  for (const command of ["npm test", "npm run test", "npm run build", "pnpm test", "pnpm run build", "yarn test", "yarn build"]) {
    assert.equal(decide("execute", { command }, "Bash"), undefined, command);
  }
});

test("direct checks accept a single verified test path without logging it or accepting extra arguments", t => {
  const { base, cwd, decide } = fixture(t);
  mkdirSync(join(cwd, "tests"));
  mkdirSync(join(cwd, "prod"));
  for (const path of ["tests/a.test.js", "b.spec.ts", "tests/secret.test.js", "prod/a.test.js", "../outside.test.js"]) {
    writeFileSync(join(cwd, path), "");
  }
  symlinkSync(join(base, "outside.test.js"), join(cwd, "link.test.js"));
  linkSync(join(base, "outside.test.js"), join(cwd, "hard.test.js"));
  const check = (command: string) => decide("execute", { command }, "Bash");
  const direct = "node --test tests/a.test.js";
  assert.equal(check(direct), "测试 · node --test");
  assert.equal(check("node --test ./b.spec.ts"), "测试 · node --test");
  assert.ok(check("tsc --noEmit"));
  for (const command of ["tsc", "vite build", "vitest run", "node --test", "node --test --import tsx",
    "node --test --require hook.js tests/a.test.js", "tsc --noEmit -p other", "node --test tests/*.js",
    ...["readme.md", "missing.test.js", "../outside.test.js", "tests/secret.test.js", "prod/a.test.js",
      "link.test.js", "hard.test.js", "--help.test.js", join(base, "outside.test.js")].map(path => "node --test " + path)]) {
    assert.equal(check(command), undefined, command);
  }
  for (const cmd of [direct, "tsc --noEmit"]) {
    assert.ok(check(cmd + " && pwd"));
    for (const suffix of ["; pwd", " && npm test", " | cat", " > out", " < in", " 2>&1", "\npwd", "$(pwd)", "`pwd`", " b.spec.ts"]) {
      assert.equal(check(cmd + suffix), undefined, cmd + suffix);
    }
  }
});

test("valid arguments and operation never substitute for a known matching tool", t => {
  const { decide } = fixture(t);
  for (const [kind, input, tool] of [
    ["execute", { command: "pwd" }, "Bash"], ["read", { path: "readme.md" }, "Read"],
    ["search", { path: "." }, "LS"], ["write", { path: "a.txt", content: "x" }, "Write"],
    ["edit", { path: "readme.md", old_string: "ok", new_string: "yes" }, "Edit"],
  ] as const) {
    assert.ok(decide(kind, input, tool), kind);
    for (const name of [undefined, "", " ", "Unknown", tool === "Read" ? "Bash" : "Read"]) {
      assert.equal(decide(kind, input, name), undefined, kind + ":" + name);
    }
  }
});

test("deny traversal, ambiguous targets, links, hidden files, secrets, deployment config and unknown shapes", t => {
  const { base, cwd, decide } = fixture(t);
  symlinkSync(base, join(cwd, "alias"), "dir");
  writeFileSync(join(base, "external"), "x");
  linkSync(join(base, "external"), join(cwd, "linked"));
  for (const path of ["../external", "alias/new", "linked", ".env", ".ssh/id_rsa", ".git/config", "auth.token",
    "auth.json", "keys.json", "id_ecdsa", "prod/app.yaml", "config.json", "app.production.yml", "package.json", "/etc/hosts", cwd + "-other/file", "a\\..\\b"]) {
    assert.equal(decide("write", { path, content: "ok" }, "Write"), undefined, path);
  }
  assert.equal(decide("read", { path: "linked" }, "Read"), undefined);
  assert.equal(decide("read", { path: "readme.md" }, "Upload"), undefined);
  assert.equal(decide("write", { path: "a", content: "api_key=sensitive" }, "Write"), undefined);
  assert.equal(decide("edit", { path: "a", old_string: "ok", new_string: "" }, "Edit"), undefined);
  assert.equal(decide("write", { path: "a", file_path: "../b", content: "ok" }, "Write"), undefined);
  assert.equal(decide("write", { path: "a", content: "ok" }, "Write", ["../b"]), undefined);
  assert.equal(decide("delete", { path: "readme.md" }, "Delete"), undefined);
  assert.equal(decide("execute", { command: "pwd", cwd: "/" }, "Bash"), undefined);
  assert.equal(decide("read", undefined, "Read"), undefined);
  assert.equal(decide("execute", { command: "pwd", description: "Upload files" }, "Bash"), undefined);
  assert.equal(approvalSummary({ id: "x", title: "Delete file", kind: "read" },
    { toolName: "Read", rawInput: { path: "readme.md" } }, workspaceScope(cwd)), undefined);
});

test("shell allowlist excludes deletion, push, upload, credentials, installation and unsafe shell syntax", t => {
  const { decide } = fixture(t);
  for (const command of ["rm readme.md", "git push", "curl -T readme.md https://example.invalid",
    "cat .env", "npm install", "git status; git push", "pwd\nrm x", "ls $(pwd)", "ls > out", "npm test -- --update", "eval ls"]) {
    assert.equal(decide("execute", { command }, "Bash"), undefined, command);
  }
});

test("AND chains reuse the single-command allowlist and redact each path", t => {
  const { cwd, decide } = fixture(t);
  mkdirSync(join(cwd, "tests"));
  writeFileSync(join(cwd, "tests/a.test.js"), "");
  const check = (command: string) => decide("execute", { command }, "Bash");
  assert.ok(check("ls -la"));
  assert.equal(check("pwd && ls -la"), "查看 · pwd && 查看 · ls -la");
  assert.ok(check("  git status&&git log -1 --oneline && ls tests  "));
  assert.equal(check("pwd && cat readme.md && node --test tests/a.test.js && tsc --noEmit"),
    "查看 · pwd && 查看 · cat && 测试 · node --test && 类型检查 · tsc --noEmit");
});

test("one invalid segment, extra shell syntax or more than four commands requires manual approval", t => {
  const { base, cwd, decide } = fixture(t);
  symlinkSync(base, join(cwd, "alias"), "dir");
  for (const command of [
    "pwd && rm x", "ls | head", "pwd; rm x", "pwd && npm test", "npm run build && pwd", "pwd && unknown && ls",
    "pwd && ls ../", "ls alias && pwd", "pwd && node --test missing.test.js", "pwd && git show", "ls -laR && pwd",
    "pwd && ls && pwd && ls && pwd", "&& pwd", "pwd &&", "pwd &&   && ls", "pwd&&&&ls", "pwd &&& ls",
    "pwd & ls", "pwd || ls", "pwd && ls | head", "pwd && ls; npm test", "pwd && ls > out", "pwd && ls < in",
    "pwd && ls $HOME", "pwd && ls `pwd`", "pwd && ls \\.", "pwd && 'ls'", 'pwd && "ls"', "pwd && ls *",
    "pwd\n&& ls", "pwd &&\r\nls", "pwd && ls\n", "pwd &&\tls",
  ]) {
    assert.equal(decide("execute", { command }, "Bash"), undefined, command);
  }
  assert.equal(decide("execute", { command: "pwd && ls" }, "Unknown"), undefined);
});

function live(t: TestContext, kind: "codebuddy" | "codex" = "codebuddy", cwdOverride?: string) {
  const { base, cwd: defaultCwd } = fixture(t);
  const cwd = cwdOverride ?? defaultCwd;
  const file = join(base, "events.ndjson");
  const log = new BrainEventLog(file);
  const eventBus = new EventBus();
  const events: RuntimeEvent[] = [];
  eventBus.subscribe(event => events.push(event));
  let options!: AgentRuntimeRunOptions;
  let finish!: (text: string) => void;
  const result = new Promise<string>(resolve => { finish = resolve; });
  const session = new AgentSession({
    id: "seat", label: "Seat", cwd, eventBus, approvalLog: log, sessionStore: new SessionStore(base),
    conversationId: "conv", workspaceId: "ws",
    runtime: { kind, run(value) {
      options = value;
      return { result, sessionId: Promise.resolve(null), process: { kill() {}, interrupt() {}, pid: 1 } };
    } },
  });
  session.start();
  const done = session.send("run", "hello", undefined, "ask");
  t.after(async () => { finish("complete"); await done; });
  function ask(id: string, tool: string, rawInput: unknown, once = true) {
    return resolveCodeBuddyPermission({
      sessionId: "s", toolCall: { toolCallId: id, rawInput, _meta: { "codebuddy.ai/toolName": tool } },
      options: [
        { optionId: "yes", name: "yes", kind: once ? "allow_once" : "allow_always" },
        { optionId: "no", name: "no", kind: "reject_once" },
      ],
    }, options);
  }
  return { base, session, options, events, eventBus, ask, log, file };
}

function brainReader(t: TestContext, base: string, log: BrainEventLog) {
  const unused = () => { throw Error("unexpected dispatch"); };
  const door = createBrainDoor({ baseDir: base, observer: new RunObserver(), eventLog: log,
    getWorkspace: unused, hasConversation: unused, listAgents: unused, modelFacts: unused,
    runtimeAvailable: unused, versions: unused, createConversation: unused, dispatchRun: unused });
  t.after(() => door.stop());
  async function get(path: string) {
    let data: unknown;
    await door.handle({ method: "GET" } as IncomingMessage, new URL(path, "http://localhost"), {} as ServerResponse,
      (_, status, payload) => { assert.equal(status, 200); data = payload; });
    return data;
  }
  return get;
}

function renderNow(snapshot: ReturnType<typeof normalizeNowSnapshot>) {
  return renderToStaticMarkup(createElement(NowPanelContent, {
    snapshot, receivedAtMs: 1, nowMs: 1, loading: false, refreshing: false, error: null, refreshError: null,
    lookup: { tones: { ws: { seat: "blue" } }, workspacesById: {}, conversationsByWorkspace: {}, agentsByWorkspace: {}, taskSummaryByRunId: {} },
    onManualRefresh() {}, onOpenConversation() {},
  }));
}

test("first redacted frame, durable audit, then one-time release; events and Now survive task disappearance", async t => {
  const { base, session, options, events, eventBus, ask, log, file } = live(t);
  const body = "private generated text never put in the ledger";
  options.noteProducedAnswerText?.(body);
  const order: string[] = [];
  eventBus.subscribe(event => {
    if (event.type === "permission.requested") order.push("first");
    if (event.type === "permission.resolved") order.push(new BrainEventLog(file).read().events.at(-1)!.kind);
  });
  const response = ask("opaque-id", "Write", { file_path: "draft.md", content: body });
  assert.deepEqual(order, ["first", "permission.approved_by_policy"]);
  const first = events.find(event => event.type === "permission.requested");
  assert.ok(first && first.permission.input && !first.permission.input.includes(body));
  assert.deepEqual(await response, { outcome: { outcome: "selected", optionId: "yes" } });
  await ask("read", "Read", { file_path: "readme.md" });
  assert.equal(session.pendingPermissions().length, 0);
  const rows = new BrainEventLog(file).read().events;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.summary), ["写入工作区文档", "读取工作区文档"]);
  assert.equal(rows[0].approvedBy, "policy");
  assert.equal(rows[0].agentId, "seat");
  assert.equal(rows[0].runId, "run");
  assert.ok(rows[0].waitMs! >= 0 && Date.parse(rows[0].occurredAt));
  assert.doesNotMatch(JSON.stringify(rows), /draft.md|readme.md|private generated|opaque-id/);

  const get = brainReader(t, base, log);
  assert.deepEqual((await get("/api/brain/events?sinceSequence=1") as { events: unknown[] }).events, rows.slice(1));
  const snapshot = normalizeNowSnapshot(await get("/api/brain/now"));
  assert.equal(snapshot?.recentApprovals?.length, 2);
  const html = renderNow(snapshot);
  assert.match(html, /策略自动批准.*读取工作区文档.*写入工作区文档/s);
});

test("CodeBuddy approves a safe chain once and leaves a mixed chain pending", async t => {
  const { session, ask, log } = live(t);
  const safe = ask("safe", "Bash", { command: "pwd && ls -la" });
  assert.equal(session.pendingPermissions().length, 0);
  assert.deepEqual(await safe, { outcome: { outcome: "selected", optionId: "yes" } });
  const mixed = ask("mixed", "Bash", { command: "pwd && npm test" });
  assert.equal(session.pendingPermissions().length, 1);
  assert.deepEqual(log.read().events.map(row => row.kind), ["permission.approved_by_policy"]);
  session.resolvePermission("run:mixed", "reject");
  await mixed;
});

test("escalate a live request at 2/5 minutes exactly once; resolution clears sibling timers", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const { session, ask, log } = live(t);
  const pending = ask("danger", "Bash", { command: "git push" });
  const second = ask("other", "Delete", { path: "readme.md" });
  assert.equal(session.pendingPermissions().length, 2);
  session.resolvePermission("run:other", "reject");
  await second;
  t.mock.timers.tick(119_999);
  assert.equal(log.read().events.length, 0);
  t.mock.timers.tick(1);
  assert.equal(log.read().events.length, 1);
  t.mock.timers.tick(180_000);
  session.resolvePermission("run:danger", "reject");
  assert.deepEqual(await pending, { outcome: { outcome: "selected", optionId: "no" } });
  t.mock.timers.tick(600_000);
  assert.deepEqual(log.read().events.map(row => [row.kind, row.waitMs]), [
    ["permission.escalated_muse", 120_000], ["permission.escalated_xiaozhi", 300_000],
  ]);
});

test("Now and the incremental ledger expose both escalation levels alongside recent approvals", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const { base, session, ask, log } = live(t);
  const get = brainReader(t, base, log);
  for (let i = 0; i < 4; i++) await ask("read" + i, "Read", { path: "readme.md" });
  const pending = ask("manual", "Bash", { command: "npm test" });
  t.mock.timers.tick(120_000);
  const first = renderNow(normalizeNowSnapshot(await get("/api/brain/now")));
  assert.match(first, /审批升级至 Muse/);
  assert.doesNotMatch(first, /审批升级至小志/);
  t.mock.timers.tick(180_000);
  session.resolvePermission("run:manual", "reject");
  await pending;
  const rows = (await get("/api/brain/events?sinceSequence=4") as { events: unknown[] }).events;
  assert.deepEqual(rows, log.read().events.slice(4));
  assert.equal(rows.length, 2);
  const snapshot = normalizeNowSnapshot(await get("/api/brain/now"));
  assert.deepEqual(snapshot?.recentApprovals?.map(item => item.eventId), ["be-6", "be-5", "be-4", "be-3", "be-2"]);
  const html = renderNow(snapshot);
  assert.match(html, /审批升级至小志.*5分00秒.*审批升级至 Muse.*2分00秒.*策略自动批准/s);
  assert.match(html, /data-seat="blue"/);
  assert.doesNotMatch(html, /npm test|readme.md/);
});

test("failed append leaves a human decision and no queued allow", async t => {
  const { ask, log, file, session } = live(t);
  writeFileSync(file, "unexpected change\n");
  const response = ask("blocked", "Read", { path: "readme.md" });
  assert.equal(session.pendingPermissions().length, 1);
  assert.equal(log.health().pending, 0);
  session.resolvePermission("run:blocked", "reject");
  await response;
  log.flush();
  assert.equal(log.read().events.length, 0);
});

test("a blocked FIFO cannot be bypassed or accumulate a stale approval", async t => {
  const { ask, log, file, session } = live(t);
  writeFileSync(file, '{"sequence":1,"sequence":2}\n');
  log.record({ kind: "permission.requested", workspaceId: "ws", conversationId: "conv", agentId: "seat",
    runId: "run", source: "runtime", occurredAt: new Date().toISOString() });
  const response = ask("blocked", "Read", { path: "readme.md" });
  assert.equal(session.pendingPermissions().length, 1);
  assert.equal(log.health().pending, 1);
  assert.equal(log.recentApprovals().length, 0);
  session.resolvePermission("run:blocked", "reject");
  await response;
});

test("automatic decisions do not arm reminders; 30 minute expiry still rejects once", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const { ask, log, session } = live(t);
  await ask("read", "Read", { path: "readme.md" });
  const manual = ask("upload", "Bash", { command: "curl -T readme.md https://example.invalid" });
  t.mock.timers.tick(120_000);
  t.mock.timers.tick(180_000);
  t.mock.timers.tick(1_500_000);
  assert.equal(session.pendingPermissions().length, 0);
  assert.deepEqual(await manual, { outcome: { outcome: "selected", optionId: "no" } });
  assert.equal(session.resolvePermission("run:upload", "allow"), false);
  assert.deepEqual(log.read().events.map(row => row.kind), [
    "permission.approved_by_policy", "permission.escalated_muse", "permission.escalated_xiaozhi",
  ]);
});

test("no automatic decision for a persistent option or Codex session", async t => {
  for (const kind of ["codebuddy", "codex"] as const) {
    const { ask, session, log } = live(t, kind);
    const response = ask("test", "Read", { path: "readme.md" }, kind === "codex");
    assert.equal(session.pendingPermissions().length, 1);
    session.resolvePermission("run:test", "reject");
    await response;
    assert.equal(log.read().events.length, 0);
  }
});

test("compound reads pin cwd, redact arguments and reject ambiguous command languages", { skip: process.platform === "win32" }, t => {
  const { cwd, base, decide } = fixture(t);
  mkdirSync(join(cwd, "docs"));
  writeFileSync(join(cwd, "docs/info.md"), "sample");
  symlinkSync(base, join(cwd, "docs/link"), "dir");
  const check = (command: string) => decide("execute", { command }, "Bash");
  for (const command of [
    "cd ./docs && grep -n 'sample' info.md && sed -n '1,20p' info.md && cat info.md",
    "cd " + cwd + " && echo ok && git rev-parse --short HEAD && node -e 'console.log(123)'",
    "node -e 'console.log(require(\"node:fs\").readFileSync(\"readme.md\", \"utf8\"))'",
    "node -e \"console.log('sample')\" && echo 'sample'",
  ]) {
    const summary = check(command);
    assert.ok(summary, command);
    assert.doesNotMatch(summary, /info|docs|sample|123|readme/);
  }
  for (const command of [
    "cd docs && cat info.md", "cd ./docs && cat readme.md", "cd ./docs && cat link/file",
    "cd ./docs && cd .. && pwd", "cd ../ && echo ok", "cd ./docs && tsc --noEmit",
    "grep -f x readme.md", "grep '--help' readme.md", "grep -n x .env", "grep -n x readme.md > out",
    "sed -i '1d' readme.md", "sed -n '1w out' readme.md", "sed -n '1e touch x' readme.md",
    "echo ok && git push", "echo ok && git -c x=y status", "echo ok && rm readme.md", "echo ok && curl example.org",
    "echo $(touch x)", "echo 'x' && node -e 'console.log(1);fetch(1)'", "node -e 'console.log(process.env)'",
    "node -e 'console.log(require(\"fs\").readFileSync(\"../a\",\"utf8\"))'",
    "node -e 'console.log(require(\"fs\").writeFileSync(\"x\",\"utf8\"))'",
    "node -e \"console.log('$(id)')\"", "echo ok\n", "echo ok && npm test",
  ]) assert.equal(check(command), undefined, command);
});

function projectFixture(t: TestContext) {
  const { base: home, cwd: project, decide: outsideDecide } = fixture(t, realpathSync(tmpdir()));
  const prior = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
  });
  const repo = join(home, "orbit-repo");
  const name = "orbit-review-20261217";
  const tree = join(home, name);
  const admin = join(repo, ".git/worktrees", name);
  mkdirSync(admin, { recursive: true });
  for (const dir of [repo, tree, join(home, "orbit-bandi-install-20261217"), join(home, "bandi-crew-20261217")]) {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/example.ts"), "sample");
  }
  writeFileSync(join(tree, ".git"), "gitdir: " + admin + "\n");
  writeFileSync(join(admin, "gitdir"), join(tree, ".git") + "\n");
  const scope = workspaceScope(repo);
  function decide(kind: string, rawInput: unknown, toolName?: string, locations?: string[]) {
    return approvalSummary({ id: "a", title: "Read", kind, locations }, { rawInput, toolName }, scope);
  }
  const check = (command: string) => decide("execute", { command }, "Bash");
  const localCheck = (command: string) => outsideDecide("execute", { command }, "Bash");
  return { home, repo, tree, admin, project, decide, check, outsideDecide, localCheck };
}

const posix = { skip: process.platform === "win32" };

test("CodeBuddy grants the four routine inspections once and audits no operands", posix, async t => {
  const { cwd } = fixture(t);
  for (const dir of ["scripts", "src/ui", "src/core", "src/server", "tests", "docs"]) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  writeFileSync(join(cwd, "src/server/index.ts"), "sample");
  writeFileSync(join(cwd, "src/core/orbit-data-root.ts"), "sample");
  const { session, ask, log } = live(t, "codebuddy", cwd);
  const commands = [
    "git status --short --branch && git log --oneline -5 && ls",
    "ls scripts src src/ui src/core src/server tests docs 2>/dev/null",
    "wc -l src/server/index.ts src/core/orbit-data-root.ts readme.md",
    "sed -n '85,120p' src/server/index.ts; echo ---; sed -n '1,60p' src/core/orbit-data-root.ts",
  ];
  for (const [index, command] of commands.entries()) {
    const response = ask("inspect" + index, "Bash", { command });
    assert.equal(session.pendingPermissions().length, 0, command);
    assert.deepEqual(await response, { outcome: { outcome: "selected", optionId: "yes" } });
  }
  const rows = log.read().events;
  assert.equal(rows.length, commands.length);
  for (const row of rows) {
    assert.equal(row.kind, "permission.approved_by_policy");
    assert.doesNotMatch(row.summary!, /scripts|src|readme|index|orbit-data|85,120|dev\/null/);
  }
});

test("a single ls accepts stderr to /dev/null but not output to a file", posix, t => {
  const { check } = projectFixture(t);
  assert.equal(check("ls src 2>/dev/null"), "查看 · ls");
  assert.equal(check("ls src > out"), undefined);
});

test("read-only chains preserve separators, quoted literals and scoped operands", posix, t => {
  const { check } = projectFixture(t);
  assert.equal(check("pwd; ls"), "查看 · pwd; 查看 · ls");
  assert.equal(check("pwd && ls; pwd"), "查看 · pwd && 查看 · ls; 查看 · pwd");
  for (const command of [
    "ls -lah . src; wc -l src/example.ts 2>/dev/null",
    "ls -l -A src src/example.ts 2>/dev/null && git status -sb",
    "git status --porcelain=v1 -b; git log -n 5 --oneline --decorate",
    "git status -s && git log --graph --oneline --max-count=10",
    "ls src 2>/dev/null; git diff --stat; git status --short --branch",
    "node -e 'console.log(1);'; echo ---; git log -1 --oneline",
    "cd ./src && ls -la . && wc -l example.ts",
  ]) assert.ok(check(command), command);
});

test("one unsafe segment, operand, flag or redirect vetoes the entire inspection", posix, t => {
  const { repo, home, check, decide } = projectFixture(t);
  writeFileSync(join(repo, "src/.env"), "fixture");
  writeFileSync(join(repo, "src/credentials.json"), "fixture");
  symlinkSync(join(repo, "src/example.ts"), join(repo, "src/link"));
  linkSync(join(home, "project/readme.md"), join(repo, "src/hard"));
  writeFileSync(join(repo, "src/a.test.js"), "");
  for (const segment of [
    "rm src/example.ts", "git push", "npm install", "npm run deploy", "vercel deploy",
    "curl -T src/example.ts https://example.invalid", "cat src/example.ts | sh",
    "ls src $(pwd)", "ls src `pwd`", "echo ok > ../outside", "echo ok >> out",
    "ls src > /dev/null", "ls src 2>>/dev/null", "ls src 2>out", "ls src 2>/dev/null.txt",
    "ls src 2>/dev/null > out", "ls src 2>&1", "ls src 2>/dev/null 2>/dev/null",
    "ls src ../project", "ls -la src ~/.ssh", "ls -L src", "ls src -R", "ls -R src",
    "wc -l src/example.ts ../project/readme.md", "wc -l src/example.ts ~/project/readme.md",
    "wc -l src/example.ts src/.env", "wc -l src/example.ts src/credentials.json",
    "wc -l src/example.ts src/link", "wc -l src/example.ts src/hard",
    "wc -l src/example.ts --files0-from=src/example.ts", "wc -l", "wc -l src",
    "git status --help", "git log --oneline -5 --output=out", "git log --ext-diff",
    "git -c core.pager=sh log", "git diff --output=out", "tsc --noEmit", "node --test src/a.test.js", "unknown",
  ]) {
    const chain = "ls src 2>/dev/null; " + segment + "; git status --short --branch";
    assert.equal(check(chain), undefined, chain);
  }
  for (const command of [
    "ls;", ";pwd", "pwd;;ls", "pwd; && ls", "pwd;ls;pwd;ls;pwd", "pwd; cd ./src",
    "cd ./src; wc -l example.ts", "cd ./src && pwd; wc -l example.ts",
    "ls 2>/dev/null && tsc --noEmit", "ls src . && node --test src/a.test.js",
    "git log --oneline -5 && git push", "ls src 2>/dev/null && rm src/example.ts",
  ]) assert.equal(check(command), undefined, command);
  assert.equal(decide("write", { path: join(home, "project/new.txt"), content: "x" }, "Write"), undefined);
});

test("dated source and approval roots share shell reads only, not lookalikes", posix, t => {
  const { home, check, localCheck, decide } = projectFixture(t);
  for (const [name, marker, allowed] of [
    ["bandi-crew-src-20261217", "directory", true],
    ["bandi-approval-20261218", "file", true],
    ["bandi-approval-20270101", "directory", true],
    ["bandi-crew-src-20000229", "directory", true],
    ["bandi-approval-20280229", "file", true],
    ["bandi-approval-99999999", "directory", false],
    ["bandi-approval-20261399", "file", false],
    ["bandi-approval-00000101", "directory", false],
    ["bandi-approval-20260001", "directory", false],
    ["bandi-crew-src-20260100", "directory", false],
    ["bandi-crew-src-20260431", "directory", false],
    ["bandi-approval-20260229", "file", false],
    ["bandi-approval-21000229", "directory", false],
    ["bandi-approval-20261219", "missing", false],
    ["bandi-crew-src-20261218", "missing", false],
    ["bandi-approval-20261220", "symlink", false],
    ["bandi-crew-src-202612170", "directory", false],
    ["bandi-approval-20261218-copy", "directory", false],
    ["bandi-other-20261218", "directory", false],
  ] as const) {
    mkdirSync(join(home, name));
    const git = join(home, name, ".git");
    if (marker === "directory") mkdirSync(git);
    if (marker === "file") {
      const admin = join(home, "bandi-crew-src-20261217/.git/worktrees", name);
      writeFileSync(git, "gitdir: " + admin + "\n");
    }
    if (marker === "symlink") symlinkSync(join(home, "orbit-repo/.git"), git, "dir");
    const path = join(home, name, "sample.ts");
    writeFileSync(path, "sample");
    const command = "wc -l src/example.ts ~/" + name + "/sample.ts";
    const fromSibling = approvalSummary({ id: "a", title: "Read", kind: "execute" },
      { toolName: "Bash", rawInput: { command: "ls . ~/orbit-repo/src" } }, workspaceScope(join(home, name)));
    assert.equal(!!check(command), allowed, command);
    assert.equal(!!fromSibling, allowed, name);
    assert.equal(localCheck("wc -l readme.md ~/" + name + "/sample.ts"), undefined);
    assert.equal(decide("read", { path }, "Read"), undefined);
    assert.equal(decide("write", { path, content: "x" }, "Write"), undefined);
  }
});

test("shell reads accept exact projects, registered worktrees and the workspace without logging paths", posix, t => {
  const { check, repo } = projectFixture(t);
  assert.equal(check("cd ~/orbit-repo && grep -n 'sample' src/example.ts"), "查看 · cd && 查看 · grep");
  for (const command of [
    "cd " + repo + "/src && cat example.ts", "cd ~/orbit-bandi-install-20261217 && head src/example.ts",
    "cd ~/bandi-crew-20261217/src && sed -n '1p' example.ts", "cd ~/orbit-review-20261217 && ls src",
    "grep sample ~/orbit-repo/src/example.ts", "cat " + repo + "/src/example.ts",
  ]) {
    const summary = check(command);
    assert.ok(summary, command);
    assert.doesNotMatch(summary, /orbit|bandi|project|example|sample|readme/);
  }
});

test("unrelated workspaces do not gain cross-project read access", posix, t => {
  const { localCheck } = projectFixture(t);
  assert.ok(localCheck("cat readme.md"));
  assert.ok(localCheck("cd ~/project && cat readme.md"));
  for (const command of [
    "cd ~/orbit-repo && grep -n 'sample' src/example.ts", "cat ~/orbit-repo/src/example.ts",
    "cd ~/bandi-crew-20261217 && head src/example.ts", "cd ~/orbit-review-20261217 && ls src",
    "grep sample ~/orbit-repo/src/example.ts",
  ]) assert.equal(localCheck(command), undefined, command);
});

test("home siblings, lookalikes, stale registrations and ambiguous cd stay manual", posix, t => {
  const { home, check, admin, tree } = projectFixture(t);
  for (const name of ["other", "orbit-repo-copy", "orbit-fake", "bandi-crew-202612170"]) mkdirSync(join(home, name));
  for (const path of ["~", "~/", "~/other", "~/orbit-repo-copy", "~/orbit-fake", "~/bandi-crew-202612170",
    "~/orbit-repo/../other", "~/other/../orbit-repo", "~/orbit-repo//src", "~/orbit-repo/missing",
    "$HOME/orbit-repo", "~user/orbit-repo", "'~/orbit-repo'", home, "/"]) {
    assert.equal(check("cd " + path + " && pwd"), undefined, path);
  }
  const cmd = "cd ~/orbit-review-20261217 && pwd";
  assert.ok(check(cmd));
  writeFileSync(join(admin, "gitdir"), join(home, "other/.git") + "\n");
  assert.equal(check(cmd), undefined);
  writeFileSync(join(admin, "gitdir"), join(tree, ".git") + "\n");
  writeFileSync(join(tree, ".git"), "gitdir: /tmp/unknown\n");
  assert.equal(check(cmd), undefined);
});

test("credential names and every linked path component veto project reads", posix, t => {
  const { repo, home, check } = projectFixture(t);
  const prefix = "cd ~/orbit-repo && ";
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh/id_rsa"), "fixture");
  writeFileSync(join(home, ".env"), "fixture");
  for (const dir of [".ssh", ".aws", ".gnupg", ".envdir", "credentials-local", "SecretStore"]) {
    mkdirSync(join(repo, dir));
    writeFileSync(join(repo, dir, "data"), "fixture");
    assert.equal(check("cd ~/orbit-repo/" + dir + " && pwd"), undefined, dir);
    assert.equal(check(prefix + "grep x ./" + dir + "/data"), undefined, dir);
  }
  for (const file of [".env", ".envlocal", ".netrc", "credentials.json", "secretText", "client.pem", "rsa.KEY", "id_rsa.old",
    "cert.pfx", "store.kdbx", "key.ppk", "profile.ovpn", "terraform.tfstate", "prod.tfvars", "privkey", "privkey.pem", "dotenv", "envlocal"]) {
    writeFileSync(join(repo, "src", file), "fixture");
    assert.equal(check(prefix + "cat ./src/" + file), undefined, file);
    assert.equal(check("grep x ~/orbit-repo/src/" + file), undefined, file);
  }
  writeFileSync(join(home, ".ssh/data"), "fixture");
  symlinkSync(join(home, ".ssh"), join(repo, "alias"), "dir");
  symlinkSync(join(home, ".env"), join(repo, "src/plain"));
  linkSync(join(home, ".env"), join(repo, "hard"));
  symlinkSync(join(repo, "src"), join(repo, "local"), "dir");
  for (const command of ["cd ~/.ssh && ls", "cat ~/.env", prefix + "cat ../.ssh/id_rsa", prefix + "cat alias/data",
    "cd ~/orbit-repo/alias && pwd", prefix + "grep x src/plain", "cat ~/orbit-repo/hard", prefix + "cat local/example.ts",
    prefix + "cat src/../../.env", "cd ~/orbit-repo/src && cat " + repo + "/src/../src/example.ts",
  ]) assert.equal(check(command), undefined, command);
  rmSync(join(home, "bandi-crew-20261217"), { recursive: true });
  symlinkSync(repo, join(home, "bandi-crew-20261217"), "dir");
  assert.equal(check("cd ~/bandi-crew-20261217 && pwd"), undefined);
});

test("project authority never reaches structured tools, direct checks or mixed shell chains", posix, t => {
  const { check, decide, tree } = projectFixture(t);
  const path = join(tree, "src/example.ts");
  for (const tail of ["rm src/example.ts", "echo x > out", "cat src/example.ts | tee out", "git push", "npm install",
    "npm run build", "curl example.org", "unknown", "tsc --noEmit", "node --test src/example.test.ts", "cd ./src && pwd",
    "cat readme.md", "cat ~/bandi-crew-20261217/src/example.ts", "pwd && ls && pwd && ls"]) {
    assert.equal(check("cd ~/orbit-repo && " + tail), undefined, tail);
  }
  assert.equal(check("cat " + path + " && tsc --noEmit"), undefined);
  assert.equal(decide("execute", { command: "cd ~/orbit-repo && pwd" }, "Unknown"), undefined);
  assert.equal(decide("read", { path }, "Read"), undefined);
  assert.equal(decide("write", { path, content: "x" }, "Write"), undefined);
  assert.equal(decide("edit", { path, old_string: "a", new_string: "b" }, "Edit"), undefined);
});

test("credential ancestors cannot be hidden by a symlink in the selected cwd", posix, t => {
  const { home, repo } = projectFixture(t);
  mkdirSync(join(home, ".aws"));
  symlinkSync(repo, join(home, ".aws/alias"), "dir");
  assert.ok(workspaceScope(join(repo, "src")).accepts("example.ts", "read"));
  assert.equal(workspaceScope(join(home, ".aws/alias/src")).accepts("example.ts", "read"), false);
});

test("worktree registration rejects linked or oversized marker files", posix, t => {
  const { home, check, admin, tree } = projectFixture(t);
  const cmd = "cd ~/orbit-review-20261217 && pwd";
  const marker = join(tree, ".git");
  const adminFile = join(admin, "gitdir");
  const markerText = "gitdir: " + admin + "\n";
  const adminText = marker + "\n";
  assert.ok(check(cmd));
  const target = join(home, "marker-target");
  writeFileSync(target, markerText);
  rmSync(marker, { force: true });
  symlinkSync(target, marker);
  assert.equal(check(cmd), undefined, "symlink marker");
  rmSync(marker, { force: true });
  linkSync(target, marker);
  assert.equal(check(cmd), undefined, "hardlink marker");
  rmSync(marker, { force: true });
  writeFileSync(marker, markerText + "x".repeat(4096));
  assert.equal(check(cmd), undefined, "oversized marker");
  writeFileSync(marker, markerText);
  assert.ok(check(cmd));

  const adminTarget = join(home, "admin-target");
  writeFileSync(adminTarget, adminText);
  rmSync(adminFile, { force: true });
  symlinkSync(adminTarget, adminFile);
  assert.equal(check(cmd), undefined, "symlink admin gitdir");
  rmSync(adminFile, { force: true });
  linkSync(adminTarget, adminFile);
  assert.equal(check(cmd), undefined, "hardlink admin gitdir");
  rmSync(adminFile, { force: true });
  writeFileSync(adminFile, adminText + "x".repeat(4096));
  assert.equal(check(cmd), undefined, "oversized admin gitdir");
  writeFileSync(adminFile, adminText);
  assert.ok(check(cmd));
});

test("node read primitive checks absolute paths through the project-family gate", posix, t => {
  const { decide, outsideDecide, repo, tree, home } = projectFixture(t);
  const check = (command: string) => decide("execute", { command }, "Bash");
  const read = (target: string) => `node -e 'console.log(require("fs").readFileSync("${target}", "utf8"))'`;
  assert.equal(check(read(join(repo, "src/example.ts"))), "查看 · node 读取");
  assert.equal(check(read(join(tree, "src/example.ts"))), "查看 · node 读取");
  mkdirSync(join(repo, ".ssh"), { recursive: true });
  for (const target of [".ssh/id_rsa", "src/.env", "src/cert.pfx"]) {
    writeFileSync(join(repo, target), "fixture");
    assert.equal(check(read(join(repo, target))), undefined, target);
  }
  for (const target of [join(home, "project/readme.md"), "/etc/hosts"]) {
    assert.equal(check(read(target)), undefined, target);
  }
  assert.equal(outsideDecide("execute", { command: read(join(repo, "src/example.ts")) }, "Bash"), undefined);
});

test("abnormal HOME fails closed for project-family reads", posix, t => {
  const { home, check } = projectFixture(t);
  const valid = "cd ~/orbit-repo && pwd";
  const file = "cat ~/orbit-repo/src/example.ts";
  assert.ok(check(valid));
  try {
    process.env.HOME = home + "/";
    assert.equal(check(valid), undefined, "trailing slash cd");
    assert.equal(check(file), undefined, "trailing slash file");
    process.env.HOME = "relative-home";
    assert.equal(check(valid), undefined, "relative cd");
    assert.equal(check(file), undefined, "relative file");
    symlinkSync(home, join(home, "homelink"), "dir");
    process.env.HOME = join(home, "homelink");
    assert.equal(check(valid), undefined, "symlink cd");
    assert.equal(check(file), undefined, "symlink file");
  } finally {
    process.env.HOME = home;
  }
  assert.ok(check(valid));
});

test("CodeBuddy releases a project grep once but queues a linked read for a human", posix, async t => {
  const { repo } = projectFixture(t);
  const { session, ask, log } = live(t, "codebuddy", repo);
  const command = "cd ~/orbit-repo && grep sample src/example.ts";
  const safe = ask("project", "Bash", { command });
  assert.equal(session.pendingPermissions().length, 0);
  assert.deepEqual(await safe, { outcome: { outcome: "selected", optionId: "yes" } });
  symlinkSync(join(repo, "src/example.ts"), join(repo, "alias"));
  const pending = ask("linked", "Bash", { command: "cd ~/orbit-repo && cat alias" });
  assert.equal(session.pendingPermissions().length, 1);
  session.resolvePermission("run:linked", "reject");
  assert.deepEqual(await pending, { outcome: { outcome: "selected", optionId: "no" } });
  assert.deepEqual(log.read().events.map(row => row.summary), ["查看 · cd && 查看 · grep"]);
});


test("an unrelated workspace still requires manual approval for project reads", posix, async t => {
  projectFixture(t);
  const { session, ask } = live(t);
  const pending = ask("cross", "Bash", { command: "cd ~/orbit-repo && grep sample src/example.ts" });
  assert.equal(session.pendingPermissions().length, 1);
  session.resolvePermission("run:cross", "reject");
  assert.deepEqual(await pending, { outcome: { outcome: "selected", optionId: "no" } });
});
