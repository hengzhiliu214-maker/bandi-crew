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

  // Exercise the same append path on quiet ticks without emitting heartbeats
  // or advancing the time of the last real diagnostic.
  probe(): void {
    this.access();
  }

  write(code: Code): void {
    if (codes.includes(code)) this.access(code);
  }

  private access(code?: Code): void {
    try {
      const at = new Date().toISOString();
      const line = code ? JSON.stringify({ at, code, pid: process.pid }) + "\n" : "";
      const bytes = Buffer.byteLength(line);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const dir = fs.lstatSync(this.dir);
      if (!dir.isDirectory() || bytes > this.maxBytes) throw Error();
      if ((dir.mode & 0o7777) !== 0o700) fs.chmodSync(this.dir, 0o700);
      const [active, prior] = ["", ".1", ".2"].map(suffix => {
        const path = this.file + suffix;
        const stat = fs.lstatSync(path, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error();
        if (stat && (stat.mode & 0o7777) !== 0o600) fs.chmodSync(path, 0o600);
        return stat;
      });
      if (line && active && active.size + bytes > this.maxBytes) {
        if (prior) fs.renameSync(this.file + ".1", this.file + ".2");
        fs.renameSync(this.file, this.file + ".1");
      }
      const { O_CREAT, O_APPEND, O_WRONLY, O_NOFOLLOW } = fs.constants;
      const fd = fs.openSync(this.file, O_CREAT | O_APPEND | O_WRONLY | (O_NOFOLLOW ?? 0), 0o600);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) throw Error();
        if ((stat.mode & 0o7777) !== 0o600) fs.fchmodSync(fd, 0o600);
        if (line) fs.appendFileSync(fd, line);
      } finally {
        fs.closeSync(fd);
      }
      this.writable = true;
      if (line) this.lastWriteAt = at;
    } catch {
      this.failures++;
      this.writable = false;
    }
  }
}
