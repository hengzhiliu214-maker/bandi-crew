import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { defaultAcpRunnerRegistry, type AcpRunnerRegistration } from "./acp-runner-registry.ts";

// Re-export from shared browser-safe module
export { runtimeKindToCliKey, runtimeMeta, type RuntimeMeta } from "./runtime-meta.ts";

const execFileAsync = promisify(execFile);

export type RuntimeProbeResult = import("../shared/types.ts").RuntimeAvailability;

const TIMEOUT_MS = 5000;

async function resolveCommand(command: string): Promise<{ available: boolean; path: string | null }> {
  try {
    // On Windows, use `where`; on Unix, use `which`
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("where", [command], { timeout: TIMEOUT_MS, windowsHide: true });
      const firstLine = stdout.split("\r\n")[0]?.trim() ?? "";
      if (firstLine) {
        return { available: true, path: firstLine };
      }
    } else {
      const { stdout } = await execFileAsync("which", [command], { timeout: TIMEOUT_MS });
      const resolved = stdout.trim();
      if (resolved) {
        return { available: true, path: resolved };
      }
    }
    return { available: false, path: null };
  } catch {
    return { available: false, path: null };
  }
}

export async function probeRuntime(command: string): Promise<RuntimeProbeResult> {
  const checkedAt = new Date().toISOString();
  if (!command || !command.trim()) {
    return { runtime: command, available: false, path: null, error: "Empty command name", checkedAt };
  }
  try {
    const result = await resolveCommand(command);
    if (result.available) {
      return { runtime: command, available: true, path: result.path, checkedAt };
    }
    return { runtime: command, available: false, path: null, error: `Command not found: ${command}`, checkedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { runtime: command, available: false, path: null, error: message, checkedAt };
  }
}

export type RuntimeAvailabilityMap = Record<string, RuntimeProbeResult>;

export async function probeAllRuntimes(): Promise<RuntimeProbeResult[]> {
  return Promise.all(defaultAcpRunnerRegistry.list().map(async registration => {
    const result = await probeAcpRunner(registration);
    return { ...result, readiness: result.available ? "unverified" : "missing" };
  }));
}

async function probeAcpRunner(registration: AcpRunnerRegistration): Promise<RuntimeProbeResult> {
  const checkedAt = new Date().toISOString();
  const resolved = registration.resolveProbeCommand();
  if (registration.probeHelp) {
    const runtime = registration.availabilityKey;
    const file = path.isAbsolute(resolved) ? resolved : (await resolveCommand(resolved)).path;
    if (!file) return { runtime, available: false, path: null, error: "CLI not found", checkedAt };
    try {
      const { stdout, stderr } = await execFileAsync(file, registration.probeHelp.args, { timeout: TIMEOUT_MS, windowsHide: true });
      if (!registration.probeHelp.expected.test(stdout + stderr)) {
        return { runtime, available: false, path: null, error: "CLI has no ACP command", checkedAt };
      }
      return { runtime, available: true, path: file, checkedAt };
    } catch {
      return { runtime, available: false, path: null, error: "ACP CLI check failed", checkedAt };
    }
  }
  if (path.isAbsolute(resolved)) {
    try {
      fs.accessSync(resolved, fs.constants.X_OK);
      if (fs.statSync(resolved).isFile()) return { runtime: registration.availabilityKey, available: true, path: resolved, checkedAt };
    } catch { /* absent or non-executable */ }
    return { runtime: registration.availabilityKey, available: false, path: null, error: "CLI not executable", checkedAt };
  }
  const result = await probeRuntime(resolved);
  return { ...result, runtime: registration.availabilityKey };
}
