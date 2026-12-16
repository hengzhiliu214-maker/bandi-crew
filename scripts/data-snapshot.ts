/** Offline, explicit paths only. Snapshot and restore never switch the running server. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ownDataRoot, dataError, readLastActive } from "../src/core/data-safety.ts";
import { GlobalConfigStore } from "../src/core/global-config-store.ts";
import { WorkspaceStore } from "../src/core/workspace-store.ts";
import { WorkspaceConfigStore } from "../src/core/workspace-config-store.ts";
import { AgentConfigStore } from "../src/core/agent-config-store.ts";
import { AgentModelStateStore } from "../src/core/agent-model-state-store.ts";
import { ConversationStore } from "../src/core/conversation-store.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { isAgentRuntimeKind } from "../src/shared/types.ts";
import { GateCardStore } from "../src/core/gate-card.ts";
import { DispatchRegistry } from "../src/core/brain-dispatch.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { readLegacyMessages } from "../src/core/message-store.ts";
import { assertComplete, readManifest } from "../src/core/message-manifest.ts";

const included = ["workspaces", "conversations", "channels", "control", "transcripts", "sessions",
  "last-active.json", "global-config.json"];
const excluded = /^(?:\.orbit-writer\.lock|auth|credentials?|tokens?|cookies?|login|\.env)(?:\.|$)|\.tmp$/i;

function inventory(dir: string, copyTo?: string) {
  const files: { name: string; bytes: number; sha256: string }[] = [];
  function visit(relative: string) {
    const file = path.join(dir, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(file).sort()) {
        if (excluded.test(entry) || (!relative && !included.includes(entry))) continue;
        visit(path.join(relative, entry));
      }
      return;
    }
    if (!stat.isFile()) throw new Error("Unsupported snapshot entry: " + relative);
    const sha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    files.push({ name: relative.split(path.sep).join("/"), bytes: stat.size, sha256 });
    if (copyTo) {
      const output = path.join(copyTo, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(file, output, fs.constants.COPYFILE_EXCL);
      // Retention uses mtime to determine attachment age.
      fs.utimesSync(output, stat.atime, stat.mtime);
    }
  }
  visit("");
  return files;
}

// Use read-only decoders, never MessageStore's writable migration/rebuild path.
function validateState(root: string, files: { name: string }[]): void {
  const histories = new Set<string>();
  for (const { name } of files) {
    const file = path.join(root, name);
    const parts = name.split("/");
    const [area, ws, key, conversation, leaf] = parts;
    if (name === "global-config.json") new GlobalConfigStore(root).load();
    if (name === "last-active.json") readLastActive(file);
    if (area === "workspaces" && parts.length === 3) {
      if (key === "workspace.json") new WorkspaceStore(root).get(ws);
      if (key === "config.json") new WorkspaceConfigStore(root).load(ws);
      if (key === "agents.json") new AgentConfigStore(root).load(ws);
      if (key === "agent-model-state.json") new AgentModelStateStore(root).load(ws);
    }
    if (area === "sessions" && parts.length === 5 && leaf.endsWith(".json")) {
      if (!isAgentRuntimeKind(key)) throw dataError(file);
      new SessionStore(path.join(root, area, ws)).load(key, conversation, leaf.slice(0, -5));
    }
    if (area === "conversations" && parts.length === 3 && key === "conversations.json") {
      new ConversationStore(root).list(ws);
    }
    if (area === "conversations" || area === "channels") {
      if (parts.length === 4 && conversation === "messages.json") readLegacyMessages(file);
      if (parts.length === 5 && conversation === "messages") histories.add(path.dirname(file));
    }
    if (name === "control/v1/gate-cards.json") new GateCardStore(file);
    if (name === "control/v1/dispatch-registry.json") new DispatchRegistry(file);
    if (name === "control/v1/run-observations.json") new RunObserver(file);
  }
  for (const dir of histories) {
    const index = readManifest(dir);
    if (!index) throw dataError(dir);
    assertComplete(dir, index);
  }
}

function main() {
  const [op, from, to] = process.argv.slice(2);
  if (!["create", "restore"].includes(op) || !from || !to) {
    throw new Error("Usage: node --import tsx scripts/data-snapshot.ts create|restore SOURCE NEW_TARGET");
  }
  const source = fs.realpathSync(from);
  const parent = fs.realpathSync(path.dirname(path.resolve(to)));
  const target = path.join(parent, path.basename(path.resolve(to)));
  if (fs.lstatSync(target, { throwIfNoEntry: false }) || target.startsWith(source + path.sep)) {
    throw new Error("Target must be new and outside the source");
  }
  const creating = op === "create";
  if (creating) ownDataRoot(source);
  const input = creating ? source : path.join(source, "data");
  const stage = fs.mkdtempSync(path.join(parent, ".orbit-stage-"));
  try {
    const output = creating ? path.join(stage, "data") : stage;
    if (creating) fs.mkdirSync(output, { mode: 0o700 });
    const files = inventory(input);
    validateState(input, files);
    if (!files.length) throw new Error("Empty snapshot");
    const expected = JSON.stringify(files);
    if (creating) {
      const info = { version: 1, createdAt: new Date().toISOString(), included, excluded: excluded.source, files };
      fs.writeFileSync(path.join(stage, "snapshot.json"), JSON.stringify(info, null, 2), { flag: "wx" });
    } else {
      const manifest = path.join(source, "snapshot.json");
      if (!fs.lstatSync(manifest).isFile()) throw new Error("Missing snapshot index");
      const info = JSON.parse(fs.readFileSync(manifest, "utf8"));
      if (info.version !== 1 || JSON.stringify(info.files) !== expected) throw new Error("Snapshot integrity error");
    }
    if (JSON.stringify(inventory(input, output)) !== expected) throw new Error("Snapshot changed");
    if ([input, output].some((dir) => JSON.stringify(inventory(dir)) !== expected)) throw new Error("Snapshot changed");
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("Target already exists");
    fs.renameSync(stage, target);
    console.log(op, files.length, "files verified", target);
  } finally {
    if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true });
  }
}

main();
