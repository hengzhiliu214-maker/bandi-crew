import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runAcp, spawnAcpConnection } from "../src/core/acp-runtime.ts";
import { ANTIGRAVITY_ACP } from "../src/core/antigravity-acp-runtime.ts";
import test from "node:test";
import { checkRuntimeReply } from "../src/core/runtime-reply.ts";
import type { AgentRuntime } from "../src/core/agent-runtime.ts";

test("only an exact challenge response in a successful new session verifies a runtime", async () => {
  for (const variant of ["ok", "wrong", "auth", "failed", "blocked", "interactive", "timeout", "no-session"]) {
    let dir = "";
    let killed = false;
    const run: AgentRuntime["run"] = opts => {
      dir = opts.cwd;
      assert.deepEqual(readdirSync(dir), []);
      assert.equal(opts.approvalMode, "ask");
      assert.equal(opts.resumeSessionId, undefined);
      const reply = opts.prompt.split(" ").at(-1)!;
      assert.match(reply, /^READY-[a-f0-9]{12}$/);
      if (variant === "interactive") void opts.requestPermission!({ id: "1", title: "write" });
      return {
        process: { kill() { killed = true; }, interrupt() {}, pid: 0 },
        result: variant === "auth" ? Promise.reject(new Error("authentication required"))
          : variant === "timeout" ? new Promise<string>(() => {})
          : variant === "failed" ? Promise.reject(new Error("unreachable"))
          : Promise.resolve(variant === "wrong" ? "READY" : reply),
        sessionId: Promise.resolve(variant === "no-session" ? null : "s"),
        terminalFailure: Promise.resolve(variant === "blocked" ? { reason: "blocked", message: "failed" } : null),
      };
    };
    const status = await checkRuntimeReply("codex", run, 30);
    assert.equal(status, variant === "ok" ? "verified" : variant === "auth" ? "unauthenticated"
      : variant === "timeout" ? "timeout" : "unavailable", variant);
    assert.equal(killed, variant === "timeout");
    assert.ok(dir && !existsSync(dir));
  }
});

test("an isolated ACP stdio peer must complete the challenge; login and permission stops never verify", async () => {
  const peer = join(import.meta.dirname, "fixtures", "antigravity-stdio.mjs");
  const definition = { ...ANTIGRAVITY_ACP, buildCommand: () => ({ file: process.execPath, args: [peer] }) };
  for (const mode of ["ok", "login", "permission"]) {
    const run: AgentRuntime["run"] = opts => runAcp({
      ...opts, env: { ORBIT_AGY_PROXY: "direct", TEST_AUTH: mode === "login" ? "missing" : "",
        TEST_CHALLENGE: mode === "permission" ? "" : "1" },
    }, definition, (options, update) => spawnAcpConnection(definition, options, update));
    const result = await checkRuntimeReply("antigravity", run);
    assert.equal(result, mode === "ok" ? "verified" : mode === "login" ? "unauthenticated" : "unavailable");
  }
});
