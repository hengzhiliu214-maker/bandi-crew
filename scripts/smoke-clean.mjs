// macOS/Linux. Only the Node executable is borrowed; never inherit vendor homes,
// API keys, global adapters or ORBIT_* overrides from the invoking terminal.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const source = process.argv.includes("--source");
const root = path.resolve(import.meta.dirname, "..");
const began = Date.now();
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bandi-clean-")));
const app = path.join(dir, "Bandi Crew");
const home = path.join(dir, "home");
const tools = path.join(dir, "tools");
const tmp = path.join(dir, "tmp");
const codex = path.join(home, ".codex");
let child, port, closed;
let output = "";
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => controller.abort());
async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const number = server.address().port;
  server.close();
  await once(server, "close");
  return number;
}
try {
  for (const item of [app, home, tmp, tools, codex]) fs.mkdirSync(item);
  fs.symlinkSync(process.execPath, path.join(tools, "node"));
  fs.writeFileSync(path.join(codex, "config.toml"), 'cli_auth_credentials_store = "file"\n');
  port = await freePort();
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, CODEX_HOME: codex,
    PATH: tools + ":/usr/bin:/bin", ORBIT_PORT: String(port), ORBIT_STRICT_PORT: "1",
    ORBIT_DATA_ROOT: path.join(dir, "data"), ORBIT_RUNTIME_PROBE_INTERVAL_MS: "600000",
  };
  if (source) {
    for (const item of ["src", "scripts", "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts", "install.cjs"]) {
      fs.cpSync(path.join(root, item), path.join(app, item), { recursive: true });
    }
  } else if (process.argv[2]) {
    execFileSync("tar", ["-xzf", path.resolve(process.argv[2]), "-C", app]);
  } else {
    for (const item of ["bin", "ui", "runtime"]) fs.cpSync(path.join(root, "dist", item), path.join(app, item),
      { recursive: true, verbatimSymlinks: true });
  }
  const bin = path.join(app, "bin", "orbit");
  if (!source) {
    const binary = fs.readFileSync(bin);
    for (const local of [root, os.homedir()]) {
      if (local.length > 1) assert.ok(!binary.includes(Buffer.from(local + "/")), "embedded build path");
    }
  }
  controller.signal.throwIfAborted();
  const options = { cwd: source ? app : home, env, detached: true, stdio: ["ignore", "pipe", "pipe"] };
  child = source ? spawn(process.execPath, [process.env.npm_execpath, "start"], options) : spawn(bin, [], options);
  closed = once(child, "close").catch(() => {});
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-2500); });
  const base = "http://127.0.0.1:" + port;
  const request = (route, init = {}) => fetch(base + route, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(55000)]), ...init,
  });
  let state;
  while (Date.now() - began < 520000 && child.exitCode === null && child.signalCode === null) {
    controller.signal.throwIfAborted();
    try {
      state = await (await request("/api/state")).json();
      break;
    } catch { await wait(250); }
  }
  assert.ok(state, "startup failed: " + output);
  assert.equal(state.workspace.id, "");
  assert.deepEqual(await (await request("/api/workspaces")).json(), []);
  const html = await (await request("/")).text();
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(asset);
  assert.match(await (await request(asset)).text(), /向我审批/);
  const modules = path.join(source ? app : path.join(app, "runtime"), "node_modules");
  for (const key of ["codex-acp", "claude-agent-acp"]) {
    const entry = state.runtimeAvailability.find(item => item.runtime === key);
    assert.equal(entry.readiness, "unverified");
    assert.equal(entry.path, path.join(modules, ".bin", key));
    assert.ok(fs.realpathSync(entry.path).startsWith(modules + path.sep));
  }
  const version = execFileSync(path.join(modules, ".bin", "codex"), ["--version"], { env, cwd: home, encoding: "utf8" });
  const route = "/api/runtimes/reply-check?runtime=codex";
  assert.equal((await request(route, { method: "POST" })).status, 403);
  const response = await request(route, { method: "POST", headers: { "x-orbit-panel": "reply-check" } });
  assert.equal(response.status, 200, output);
  const { status } = await response.json();
  assert.equal(status, "unauthenticated", "expected an authentication challenge, not a broken adapter");
  console.log(source ? "source" : "portable", version.trim(), "UI + empty workspace + local adapters OK; Codex:", status);
} finally {
  if (child?.pid) {
    const stop = signal => {
      try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    stop("SIGTERM");
    await Promise.race([closed, wait(5000, null, { ref: false })]);
    stop("SIGKILL");
    await closed;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  assert.ok(!fs.existsSync(dir));
  if (port) {
    const probe = net.createServer().listen(port, "127.0.0.1");
    await once(probe, "listening");
    probe.close();
  }
}
const seconds = (Date.now() - began) / 1000;
assert.ok(seconds < 600);
console.log("cleanup OK; elapsed", seconds, "s");
