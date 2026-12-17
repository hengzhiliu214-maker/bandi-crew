import { useState } from "react";
import type { AgentRuntimeKind, ReplyCheck } from "../shared/types.ts";

const login: Record<AgentRuntimeKind, string> = {
  codex: "运行 codex login（源码用 ./node_modules/.bin/codex，成品用 ./runtime/node_modules/.bin/codex）",
  "claude-code": "打开 Claude Code 并执行 /login",
  codebuddy: "打开 codebuddy 并按提示登录",
  workbuddy: "打开 WorkBuddy 桌面应用并登录",
  dsh: "在 dsh 中配置账号或 API 密钥，确认支持 ACP",
  antigravity: "运行 agy acp --login 并授权",
};

export function RuntimeReplyCheck({ runtime }: { runtime: AgentRuntimeKind }) {
  const [status, setStatus] = useState<ReplyCheck | "pending" | "busy" | null>(null);
  async function check() {
    setStatus("pending");
    try {
      const response = await fetch("/api/runtimes/reply-check?runtime=" + runtime, {
        method: "POST", headers: { "x-orbit-panel": "reply-check" }, signal: AbortSignal.timeout(55000),
      });
      if (response.status === 409) return setStatus("busy");
      if (!response.ok) throw Error();
      setStatus((await response.json()).status);
    } catch {
      setStatus("unavailable");
    }
  }
  const message = status === null ? "已找到命令，尚未验证登录和回复。"
    : status === "pending" ? "等待默认模型回复…"
    : status === "busy" ? "另一个检测正在进行，请稍后重试。"
    : status === "verified" ? "✓ 本次默认模型已正确回复。"
    : status === "unauthenticated" ? "未认证。请" + login[runtime] + "，再验证。"
    : (status === "timeout" ? "回复超时。" : "未取得有效回复。") + "请" + login[runtime] + "，检查网络、模型权限及额度后再验证。";
  return <div className="runtimeInstallHint">
    <span role="status">{message}</span>
    <button type="button" className="runtimeRefreshBtn" onClick={check} disabled={status === "pending"}>
      验证回复（发送一次短消息，消耗额度）
    </button>
  </div>;
}
