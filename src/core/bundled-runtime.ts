import fs from "node:fs";
import path from "node:path";
import { adapterRoot } from "#package-paths";

/** Resolve an Orbit-bundled executable before falling back to a user override or PATH. */
export function resolveBundledCommand(
  executableName: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const roots = [
    adapterRoot,
    env.ORBIT_PACKAGE_ROOT?.trim(),
  ].filter((root): root is string => Boolean(root));
  const suffix = process.platform === "win32" ? ".cmd" : "";

  for (const root of [...new Set(roots)]) {
    const candidate = path.join(root, "node_modules", ".bin", `${executableName}${suffix}`);
    if (fs.existsSync(candidate)) return candidate;
  }

  return executableName;
}
