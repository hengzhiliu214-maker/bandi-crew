import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  console.error("请安装 Node.js ≥22.12.0，重开终端确认 node -v，再运行 npm start。");
  process.exit(1);
}
process.chdir(join(import.meta.dirname, ".."));
function run(args, hint) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.status !== 0) {
    console.error(hint);
    process.exit(result.status ?? 1);
  }
}
run([process.env.npm_execpath, "ci", "--include=dev", "--include=optional", "--prefer-offline", "--no-audit", "--no-fund"],
  "依赖安装失败：检查 npm config get registry、网络及可用磁盘空间，保留锁文件后重试 npm start。");
run(["node_modules/@openai/codex/bin/codex.js", "--version"], "请检查平台架构及 npm 可选依赖后重试。");
run(["node_modules/vite/bin/vite.js", "build"], "网页构建失败：检查 Node 版本与上方第一条错误。");
if (!existsSync("dist/ui/index.html")) throw Error("缺少 dist/ui/index.html，请重跑 npm start。");
console.log("按启动日志中的本机地址打开；端口冲突时换用 ORBIT_PORT=14318 npm start。Ctrl+C 退出。");
await import("tsx/esm");
await import("../src/server/index.ts");
