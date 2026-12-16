import { readState, dataError } from "./data-safety.ts";
import { resolveOrbitDataRoot } from "./orbit-data-root.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { GlobalConfig, GlobalRuntimeConfig } from "../shared/types.ts";
import { DEFAULT_GLOBAL_CONFIG } from "../shared/types.ts";

export type { GlobalConfig };
export { DEFAULT_GLOBAL_CONFIG };

export function resolveGlobalConfig(raw?: GlobalConfig | null): GlobalRuntimeConfig {
  const resolved: GlobalRuntimeConfig = {
    enableRunLogs: raw?.enableRunLogs !== undefined
      ? Boolean(raw.enableRunLogs)
      : DEFAULT_GLOBAL_CONFIG.enableRunLogs,
  };
  return resolved;
}

function validate(config: GlobalConfig, file: string): void {
  if (!config || typeof config !== "object" || Array.isArray(config)
    || typeof config.enableRunLogs !== "boolean") throw dataError(file);
}

export class GlobalConfigStore {
  private readonly baseDir: string;
  private readonly configPath: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? resolveOrbitDataRoot();
    this.configPath = path.join(this.baseDir, "global-config.json");
  }

  load(): GlobalRuntimeConfig {
    return readState(this.configPath, (value) => {
      validate(value as GlobalConfig, this.configPath);
      return resolveGlobalConfig(value as GlobalConfig);
    }) ?? structuredClone(DEFAULT_GLOBAL_CONFIG);
  }

  save(config: GlobalConfig): void {
    this.load();
    validate(config, this.configPath);
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = this.configPath + ".tmp";
    fs.writeFileSync(tmpFile, JSON.stringify(config, null, 2) + os.EOL);
    fs.renameSync(tmpFile, this.configPath);
  }
}