/** Offline, explicit paths only. Snapshot and restore never switch the running server. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ownDataRoot } from "../src/core/data-safety.ts";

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
    const files = inventory(input, output);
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
    if ([input, output].some((dir) => JSON.stringify(inventory(dir)) !== expected)) throw new Error("Snapshot changed");
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("Target already exists");
    fs.renameSync(stage, target);
    console.log(op, files.length, "files verified", target);
  } finally {
    if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true });
  }
}

main();
