#!/usr/bin/env node
// Register only an Orbit binary in the calling user's Aqua session.
// start = until logout; install = also load at future logins.
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [action, profile, portText, dataRoot] = process.argv.slice(2);
if (process.platform !== "darwin" || !["candidate", "service"].includes(profile)
    || !["start", "install", "stop", "uninstall", "status"].includes(action)) {
  throw new Error("macos-launch-agent.mjs start|install|stop|uninstall|status candidate|service [port absolute-data-root]");
}
const home = os.homedir();
const domain = "gui/" + process.getuid();
const label = "local.orbit.acp." + profile;
const target = domain + "/" + label;
const file = path.join(home, "Library", "LaunchAgents", label + ".plist");
const binary = path.join(root, "dist", "bin", "orbit");
function launch(...args) {
  return execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}
function loaded() {
  try { return launch("print", target); } catch { return ""; }
}
function ownFile() {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.uid !== process.getuid()) throw new Error("Unexpected agent file owner or type");
  const data = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], {encoding:"utf8"}));
  if (data.Label !== label || data.ProgramArguments?.[0] !== binary) throw new Error("Different LaunchAgent owns this profile");
  return true;
}
function stop() {
  const info = loaded();
  if (!info) return;
  if (!info.split("\n").some((line) => line.trim() === "program = " + binary)) throw new Error("Different binary");
  launch("bootout", target);
}
if (action === "status") {
  console.log(/state = running/.test(loaded()) ? "running" : "stopped");
} else if (action === "stop" || action === "uninstall") {
  stop();
  if (action === "uninstall" && ownFile()) fs.unlinkSync(file);
  console.log("stopped");
} else {
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !path.isAbsolute(dataRoot || "")) {
    throw new Error("Require port and absolute data root");
  }
  fs.accessSync(binary, fs.constants.X_OK);
  if (loaded() || ownFile()) throw new Error("Profile exists; stop or uninstall it first");
  const prod = path.join(home, ".orbit");
  const actual = fs.existsSync(prod) ? fs.realpathSync(prod) : prod;
  function checkRoot(dir) {
    if (dir !== dir.trim()) throw new Error("Unexpected whitespace in data root");
    if (profile !== "candidate") return;
    if (port === 4317 || [prod, actual].some((root) => dir === root || dir.startsWith(root + "/"))) {
      throw new Error("Candidate requires isolated port and data");
    }
  }
  const requested = path.resolve(dataRoot);
  checkRoot(requested);
  // Check the nearest existing parent before creating any directories through a symlink.
  let parent = requested;
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  checkRoot(path.join(fs.realpathSync(parent), path.relative(parent, requested)));
  fs.mkdirSync(requested, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(requested);
  checkRoot(real);
  await new Promise((resolve, reject) => {
    const check = net.createServer().once("error", reject);
    check.listen(port, "127.0.0.1", () => check.close(resolve));
  });
  const plist = {
    Label: label, ProgramArguments: [binary], WorkingDirectory: root, RunAtLoad: true,
    LimitLoadToSessionType: "Aqua", ProcessType: "Interactive",
    EnvironmentVariables: {
      // The server owns rotation and emits fixed codes only. Never tee raw console output.
      ORBIT_SERVICE_LOG: "1", ORBIT_DATA_ROOT: real, ORBIT_PORT: String(port), ORBIT_STRICT_PORT: "1",
      PATH: [home + "/.local/bin", home + "/bridge-shims", "/opt/homebrew/bin", "/usr/local/bin",
        "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    },
  };
  const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(plist) });
  const persistent = action === "install";
  const dir = persistent ? path.dirname(file) : fs.mkdtempSync(path.join(os.tmpdir(), "orbit-"));
  if (persistent) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const destination = path.join(dir, label + ".plist");
  fs.writeFileSync(destination, xml, { flag: "wx", mode: 0o600 });
  let registered = false;
  let ready = false;
  try {
    launch("bootstrap", domain, destination);
    registered = true;
    for (let i = 0; i < 100; i++) {
      await wait(200);
      if (!/state = running/.test(loaded())) continue;
      try {
        const response = await fetch("http://127.0.0.1:" + port + "/api/state", {signal: AbortSignal.timeout(800)});
        if (response.ok && Array.isArray((await response.json()).runtimeAvailability)) { ready = true; break; }
      } catch { /* starting */ }
    }
    if (!ready) throw new Error("Orbit startup failed");
    console.log("Aqua ready port=" + port);
  } finally {
    if (!ready && registered) stop();
    if (!persistent || !ready) fs.unlinkSync(destination);
    if (!persistent) fs.rmdirSync(dir);
  }
}
