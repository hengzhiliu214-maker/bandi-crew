import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist");
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const system = process.platform === "darwin" ? "macos" : process.platform;
const name = "orbit-" + version + "-" + system + "-" + process.arch + "-portable.tgz";
const dest = path.resolve(process.argv[2] ?? path.join(root, "output"), name);
for (const file of ["bin/orbit", "ui/index.html", "runtime/node_modules/.bin/codex-acp", "runtime/node_modules/.bin/claude-agent-acp"]) {
  fs.accessSync(path.join(dist, file));
}
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(path.join(root, "LICENSE"), path.join(dist, "LICENSE"));
execFileSync("tar", ["-czf", dest, "bin", "ui", "runtime", "LICENSE"], {
  cwd: dist, env: { ...process.env, COPYFILE_DISABLE: "1" },
});
console.log(dest);
