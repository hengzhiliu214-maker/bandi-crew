import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntimeKind, ReplyCheck } from "../shared/types.ts";
import type { AgentRuntime } from "./agent-runtime.ts";
import { runAcp, spawnAcpConnection } from "./acp-runtime.ts";
import { defaultAcpRunnerRegistry } from "./acp-runner-registry.ts";

function freshRun(kind: AgentRuntimeKind): AgentRuntime["run"] {
  const { definition } = defaultAcpRunnerRegistry.get(kind)!;
  // Never borrow or return a user's pooled connection.
  return options => runAcp(options, definition, (opts, update) => spawnAcpConnection(definition, opts, update));
}

/** One opt-in fixed prompt. Never expose provider errors or output. */
export async function checkRuntimeReply(
  kind: AgentRuntimeKind, run = freshRun(kind), timeoutMs = 45000,
): Promise<ReplyCheck> {
  const cwd = mkdtempSync(join(tmpdir(), "bandi-reply-"));
  const expected = "READY-" + randomBytes(6).toString("hex");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requestedInput = false;
  try {
    const handle = run({
      agentId: "runtime-check", cwd, approvalMode: "ask",
      prompt: "Do not use any tools. Reply with exactly " + expected,
      requestPermission: async () => { requestedInput = true; return "reject"; },
      requestElicitation: async () => { requestedInput = true; return { action: "cancel" }; },
    });
    const outcome = Promise.all([handle.result, handle.terminalFailure, handle.sessionId]).then(
      ([answer, failure, session]): ReplyCheck =>
        session && !failure && !requestedInput && answer.trim() === expected ? "verified" : "unavailable",
    );
    return await Promise.race([outcome, new Promise<ReplyCheck>(resolve => {
      timer = setTimeout(() => {
        resolve("timeout");
        handle.process.kill();
      }, timeoutMs);
    })]);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : "";
    return code === -32000 || code === 401 || /\b(?:unauthorized|unauthenticated|authentication required|not logged in|sign in|log[ -]?in required|401)\b|需要本人登录/i.test(message)
      ? "unauthenticated" : "unavailable";
  } finally {
    clearTimeout(timer);
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
