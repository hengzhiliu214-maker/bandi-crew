// Build a native runtime from the pinned subset, never copy a developer's node_modules.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function stageAdapters(root) {
  const cwd = path.join(root, "dist", "runtime");
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.mkdirSync(cwd, { recursive: true });
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const source = lock.packages[""];
  const manifest = {
    name: source.name, version: source.version, private: true,
    dependencies: Object.fromEntries(["claude-agent-acp", "codex-acp"].map(name => {
      const key = "@agentclientprotocol/" + name;
      return [key, source.dependencies[key]];
    })),
  };
  lock.packages[""] = manifest;
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(cwd, "package-lock.json"), JSON.stringify(lock));
  const args = ["ci", "--include=optional", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"];
  const npm = process.env.npm_execpath;
  const result = npm
    ? spawnSync(process.execPath, [npm, ...args], { cwd, stdio: "inherit" })
    : spawnSync("npm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error("Adapter install failed; check npm registry and optional platform packages.");
  for (const name of ["codex", "codex-acp", "claude-agent-acp"]) {
    const file = path.join(cwd, "node_modules", ".bin", name + (process.platform === "win32" ? ".cmd" : ""));
    fs.accessSync(file, fs.constants.X_OK);
    if (name === "codex" && spawnSync(file, ["--version"], {
      cwd, shell: process.platform === "win32", timeout: 15000,
    }).status !== 0) throw new Error("Codex platform binary missing; check architecture and npm optional dependencies.");
  }
}
