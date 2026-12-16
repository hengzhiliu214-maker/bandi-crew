import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAcpRuntime, type AcpRuntimeDefinition } from "./acp-runtime.ts";

// The GUI may not inherit the login shell's PATH. Prefer the standalone CLI over any IDE shim.
export function resolveAgy(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ORBIT_AGY_PATH?.trim();
  if (override) return override;
  const installed = process.platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe")
    : path.join(env.HOME || os.homedir(), ".local", "bin", "agy");
  return fs.existsSync(installed) ? installed : "agy";
}

function macProxySettings(): string {
  if (process.platform !== "darwin") return "";
  try {
    return execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 1000 });
  } catch {
    return "";
  }
}

// Only adopt an enabled local macOS proxy. Explicit settings win, including
// an empty override for direct access. Never modify the server's environment.
export function agyProxyEnv(env: NodeJS.ProcessEnv, read = macProxySettings): NodeJS.ProcessEnv {
  const override = env.ORBIT_AGY_PROXY?.trim();
  if (override === "" || override === "direct") {
    return { HTTP_PROXY: "", HTTPS_PROXY: "", http_proxy: "", https_proxy: "", ALL_PROXY: "", all_proxy: "" };
  }
  const fallback = env.ALL_PROXY || env.all_proxy;
  const https = override || env.HTTPS_PROXY || env.https_proxy;
  const http = override || env.HTTP_PROXY || env.http_proxy;
  const settings = https || http || fallback ? "" : read();
  function local(protocol: "HTTP" | "HTTPS") {
    const setting = (key: string) => settings.match(new RegExp("^\\s*" + protocol + key + "\\s*:\\s*(\\S+)", "m"))?.[1];
    const port = Number(setting("Port"));
    if (setting("Enable") === "1" && setting("Proxy") === "127.0.0.1" && Number.isInteger(port) && port > 0 && port <= 65535) {
      return "http://127.0.0.1:" + port;
    }
  }
  const httpProxy = http || https || fallback || local("HTTP");
  const httpsProxy = https || http || fallback || local("HTTPS") || httpProxy;
  return {
    ...(httpProxy ? { HTTP_PROXY: httpProxy, http_proxy: httpProxy } : {}),
    ...(httpsProxy ? { HTTPS_PROXY: httpsProxy, https_proxy: httpsProxy } : {}),
  };
}

export const ANTIGRAVITY_ACP: AcpRuntimeDefinition = {
  kind: "antigravity",
  displayName: "Antigravity",
  buildCommand: (env) => ({ file: resolveAgy(env), args: ["acp"] }),
  envForRun: ({ env }) => agyProxyEnv(env ?? process.env),
  sessionOptions: {
    model: "model",
    reasoning: "thought_level",
    mode: "mode",
    selectMode(options, current) {
      const preferred = options.preferredMode?.trim();
      if (options.approvalMode === "full-access") return preferred;
      // Restoring an auto-edit session must not bypass Orbit's ask mode.
      if (preferred && preferred !== "default" && preferred !== "plan") {
        throw new Error("当前审批设置下请选择 Default 或 Plan 模式。");
      }
      return preferred || (current && current !== "plan" ? "default" : undefined);
    },
  },
  loginHint: "Antigravity 需要本人登录。请在本机终端执行 agy acp --login（macOS 默认路径 ~/.local/bin/agy），完成授权后刷新模型列表。",
};

export const antigravityRuntime = createAcpRuntime(ANTIGRAVITY_ACP);
