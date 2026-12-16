import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("offline snapshot restores bytes to a fresh root and rejects partial or overwritten targets", (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "orbit-restore-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "scripts/data-snapshot.ts", ...args], { encoding: "utf8" });
  const data = join(dir, "source");
  const copy = join(dir, "copy");
  const restored = join(dir, "restore");
  const item = "conversations/w/c/attachments/check.bin";
  fs.mkdirSync(join(data, "conversations/w/c/attachments"), { recursive: true });
  fs.writeFileSync(join(data, item), Buffer.from([0, 1, 254]));
  fs.writeFileSync(join(data, "excluded"), "not Orbit state");
  const snapshot = run("create", data, copy);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.equal(run("restore", copy, restored).status, 0);
  assert.deepEqual(fs.readFileSync(join(restored, item)), fs.readFileSync(join(data, item)));
  assert.equal(fs.existsSync(join(restored, "excluded")), false);
  assert.notEqual(run("restore", copy, data).status, 0);
  fs.unlinkSync(join(copy, "data", item));
  const broken = join(dir, "partial");
  assert.notEqual(run("restore", copy, broken).status, 0);
  assert.equal(fs.existsSync(broken), false);
});
