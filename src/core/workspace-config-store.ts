import { readState, dataError } from "./data-safety.ts";
import { resolveOrbitDataRoot } from "./orbit-data-root.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WorkspaceConfig, WorkspaceRuntimeConfig } from "../shared/types.ts";
import { DEFAULT_WORKSPACE_CONFIG } from "../shared/types.ts";

export type { WorkspaceConfig };
export { DEFAULT_WORKSPACE_CONFIG };

export function resolveWorkspaceConfig(raw?: WorkspaceConfig | null): WorkspaceRuntimeConfig {
  const resolved: WorkspaceRuntimeConfig = {
    systemPrompt: raw?.systemPrompt?.trim() ? raw.systemPrompt.trim() : DEFAULT_WORKSPACE_CONFIG.systemPrompt,
    rules: raw?.rules && Array.isArray(raw.rules)
      ? raw.rules.filter((r) => typeof r === "string" && r.trim()).map((r) => r.trim())
      : DEFAULT_WORKSPACE_CONFIG.rules,
  };
  return resolved;
}

function validate(config: WorkspaceConfig, file: string): void {
  if (!config || typeof config !== "object" || Array.isArray(config)
    || (config.systemPrompt === undefined && config.rules === undefined)
    || (config.systemPrompt !== undefined && typeof config.systemPrompt !== "string")
    || (config.rules !== undefined && (!Array.isArray(config.rules) || !config.rules.every(rule => typeof rule === "string")))) throw dataError(file);
}

export class WorkspaceConfigStore {
  private readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? resolveOrbitDataRoot();
  }

  load(workspaceId: string): WorkspaceRuntimeConfig {
    const filePath = this.configPath(workspaceId);
    return readState(filePath, (value) => {
      validate(value as WorkspaceConfig, filePath);
      return resolveWorkspaceConfig(value as WorkspaceConfig);
    }) ?? structuredClone(DEFAULT_WORKSPACE_CONFIG);
  }

  save(workspaceId: string, config: WorkspaceConfig): void {
    const filePath = this.configPath(workspaceId);
    this.load(workspaceId);
    validate(config, filePath);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = filePath + ".tmp";
    fs.writeFileSync(tmpFile, JSON.stringify(config, null, 2) + os.EOL);
    fs.renameSync(tmpFile, filePath);
  }

  private configPath(workspaceId: string): string {
    return path.join(this.baseDir, "workspaces", workspaceId, "config.json");
  }
}
