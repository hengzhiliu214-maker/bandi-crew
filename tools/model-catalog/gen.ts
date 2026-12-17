import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isDeepStrictEqual as equal } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { banner, Conflict, hash, patch, project, requirePolicy } from "./catalog.ts";

type FilePlan = { file: string; before: string | null; after: string; mode: number };
const root = fileURLToPath(new URL("../../", import.meta.url));
const source = path.join(root, "config/model-catalog.json");
const generated = path.join(root, "src/shared/model-registry.generated.ts");
const backups = path.join(os.homedir(), "bandi-crew-20261217/model-adapter/backups");

function read(file: string, optional = false) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error("unsafe parent");
  if (optional && !stat) return { before: null, mode: 0o644 };
  if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("unsafe target " + path.basename(file));
  const bytes = fs.readFileSync(file);
  const before = bytes.toString();
  if (!Buffer.from(before).equals(bytes)) throw new Error("invalid UTF-8");
  return { before, mode: stat.mode & 0o777 };
}

// Do not evaluate the old TypeScript or print arbitrary file contents.
function orbitDiff(before: string | null, after: string) {
  function unpack(text: string): Record<string, unknown> {
    const match = /^export const policy = (\{[\s\S]*\}) as const;$/m.exec(text);
    if (!match) throw new Conflict("unexpected generated policy format");
    try { return JSON.parse(match[1]); } catch { throw new Conflict("invalid generated policy"); }
  }
  const prev = before ? unpack(before) : {};
  const next = unpack(after);
  for (const key of Object.keys(next)) {
    if (!equal(prev[key], next[key])) console.log("Orbit", key, "=>", JSON.stringify(next[key]));
  }
}

function plan(orbitOnly: boolean, applying: boolean, print: boolean, diff = false) {
  const raw = read(source).before!;
  const catalog = project(raw, applying);
  const orbit = read(generated, true);
  requirePolicy(orbit.before === null || orbit.before.startsWith("// " + banner), "unexpected Orbit target");
  if (diff && orbit.before !== catalog.ts) orbitDiff(orbit.before, catalog.ts);
  const files: FilePlan[] = [{ file: generated, ...orbit, after: catalog.ts }];
  for (const profile of orbitOnly ? [] : ["desktop", "acp"]) {
    const file = path.join(os.homedir(), ".dsh/profiles", profile, "cordis.patch.yml");
    const current = read(file);
    const { next, changes, warnings } = patch(current.before!, profile, catalog);
    if (print) {
      for (const message of warnings) console.log("CONFLICT (audit only):", message);
      for (const change of changes) console.log(profile, change);
    }
    files.push({ file, ...current, after: next });
  }
  const manifest = files.map(({ file, before, after, mode }) =>
    ({ file, mode, before: before === null ? null : hash(before), after: hash(after) }));
  const id = hash(JSON.stringify({ source: hash(raw), manifest }));
  const changed = files.filter(f => f.before !== f.after);
  if (print) {
    for (const item of manifest) if (item.before !== item.after) console.log(item.file, item.before, "->", item.after);
    console.log(changed.length ? "planId=" + id : "synchronized");
  }
  return { id, changed, manifest };
}

function sync(file: string) {
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function verify(f: FilePlan, expected: string | null) {
  const state = read(f.file, true);
  if (state.before !== expected || state.mode !== f.mode) throw new Error("concurrent change: " + f.file);
}

function replace(f: FilePlan, expected: string | null, value: string | null, onWrite: () => void) {
  const temp = f.file + "." + randomUUID();
  try {
    if (value !== null) {
      if (expected !== null) fs.copyFileSync(f.file, temp, fs.constants.COPYFILE_EXCL);
      fs.writeFileSync(temp, value, { flag: expected === null ? "wx" : "w", mode: f.mode, flush: true });
      fs.chmodSync(temp, f.mode);
      if (read(temp).before !== value) throw new Error("staging failed");
    }
    verify(f, expected);
    if (value === null) fs.unlinkSync(f.file);
    else fs.renameSync(temp, f.file);
    onWrite();
    sync(path.dirname(f.file));
    verify(f, value);
  } finally { fs.rmSync(temp, { force: true }); }
}

export function commit(files: FilePlan[], dir: string, manifest: unknown, recheck: () => void) {
  const written: FilePlan[] = [];
  const saved = (f: FilePlan) => path.join(dir, path.basename(path.dirname(f.file)) + "-" + path.basename(f.file));
  for (const f of files) {
    verify(f, f.before);
    if (f.before !== null) {
      const file = saved(f);
      fs.copyFileSync(f.file, file, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(file, 0o600);
      sync(file);
      if (read(file).before !== f.before) throw new Error("backup mismatch");
    }
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600, flush: true });
  sync(dir);
  try {
    for (const f of files) replace(f, f.before, f.after, () => written.push(f));
    recheck();
  } catch (error) {
    let incomplete = false;
    for (const f of written.reverse()) {
      try {
        const old = f.before === null ? null : read(saved(f)).before;
        if (old !== f.before) throw new Error("backup mismatch");
        replace(f, f.after, old, () => {});
      } catch { incomplete = true; }
    }
    if (incomplete) throw new RecoveryError("manual recovery required: " + dir);
    throw error;
  }
}

class RecoveryError extends Error {}
function main(args: string[]) {
  const only = args.at(-1) === "--orbit-only";
  if (only) args.pop();
  const [mode, flag, id] = args;
  const apply = mode === "--apply";
  requirePolicy(apply ? args.length === 3 && flag === "--plan" && /^[0-9a-f]{64}$/.test(id)
    : args.length === 1 && ["--check", "--diff"].includes(mode),
    "usage: --check | --diff | --apply --plan <id> [--orbit-only]");
  const result = plan(only, apply, true, mode === "--diff");
  if (!apply) return result.changed.length ? 1 : 0;
  requirePolicy(id === result.id, "stale plan");
  if (!result.changed.length) return 0;
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  const st = fs.statSync(backups);
  if (fs.realpathSync(backups) !== backups || st.uid !== process.getuid?.() || st.mode & 0o077) throw new Error("unsafe backup directory");
  const lock = path.join(backups, ".apply-lock");
  fs.mkdirSync(lock);
  try {
    const current = plan(only, true, false);
    requirePolicy(current.id === id, "concurrent change");
    const dir = fs.mkdtempSync(path.join(backups, id.slice(0,12) + "-"));
    console.log("backup=" + dir);
    commit(current.changed, dir, current.manifest, () => {
      if (plan(only, true, false).changed.length) throw new Error("post-check failed");
    });
    console.log("synchronized");
    return 0;
  } finally { fs.rmdirSync(lock); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) {
    console.error(e instanceof Error ? e.message : "generation failed");
    process.exitCode = e instanceof RecoveryError ? 4 : e instanceof Conflict ? 2 : 3;
  }
}
