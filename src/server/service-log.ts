import fs from "node:fs";
import { join } from "node:path";

// Never forward console arguments, exceptions, identifiers or request data.
const codes = ["starting", "ready", "stopping", "port_busy", "probe_failed", "observer_failed",
  "sample_failed", "snapshot_failed", "events_failed", "reminder_failed", "monitor_recovered"] as const;
type Code = typeof codes[number];

export class ServiceLog {
  private readonly dir: string;
  private readonly file: string;
  private lastWriteAt?: string;
  private failures = 0;
  private writable = false;

  constructor(root: string, private readonly maxBytes = 1024 * 1024) {
    this.dir = join(root, "service-logs");
    this.file = join(this.dir, "orbit.ndjson");
  }

  health() {
    return { writable: this.writable, failures: this.failures, lastWriteAt: this.lastWriteAt ?? null,
      maxBytes: this.maxBytes, maxFiles: 3 };
  }

  write(code: Code): void {
    try {
      if (!codes.includes(code)) return;
      const at = new Date().toISOString();
      const line = JSON.stringify({ at, code, pid: process.pid }) + "\n";
      const bytes = Buffer.byteLength(line);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(this.dir).isDirectory() || bytes > this.maxBytes) throw Error();
      const [active, prior] = ["", ".1", ".2"].map(suffix => {
        const stat = fs.lstatSync(this.file + suffix, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error();
        return stat;
      });
      if (active && active.size + bytes > this.maxBytes) {
        if (prior) fs.renameSync(this.file + ".1", this.file + ".2");
        fs.renameSync(this.file, this.file + ".1");
      }
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      this.writable = true;
      this.lastWriteAt = at;
    } catch {
      this.failures++;
      this.writable = false;
    }
  }
}
