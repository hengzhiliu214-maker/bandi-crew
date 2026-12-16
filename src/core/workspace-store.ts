import { readState, dataError, isTimestamp } from "./data-safety.ts";
import { resolveOrbitDataRoot } from "./orbit-data-root.ts";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

import type { Workspace } from "../shared/types.ts";

export type WorkspaceInfo = {
  id: string;
  name: string;
  path: string;
};

type WorkspaceMetadata = WorkspaceInfo & {
  createdAt: string;
  lastOpenedAt: string;
};

function validateMetadata(row: WorkspaceMetadata, id: string, file: string): void {
  if (row?.id !== id || typeof row.path !== "string" || !row.path.trim()
    || typeof row.name !== "string" || !row.name.trim()
    || !isTimestamp(row.createdAt) || !isTimestamp(row.lastOpenedAt)) throw dataError(file);
}

export class WorkspaceStore {
  private readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? resolveOrbitDataRoot();
  }

  static deriveId(cwd: string): string {
    const resolved = path.resolve(cwd);
    const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 6);
    const sanitized = normalized
      .replace(/[^a-zA-Z0-9]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+/, "")
      .replace(/-+$/, "");
    return `${sanitized}_${hash}`;
  }

  resolve(cwd: string): WorkspaceInfo {
    const id = WorkspaceStore.deriveId(cwd);
    const metadata = this.get(id);
    if (metadata) {
      this.writeMetadata(id, { ...metadata, lastOpenedAt: new Date().toISOString() });
      return { id: metadata.id, name: metadata.name, path: metadata.path };
    }
    return this.create(path.basename(cwd), cwd);
  }

  list(): Workspace[] {
    const workspacesDir = path.join(this.baseDir, "workspaces");
    try {
      const entries = fs.readdirSync(workspacesDir);
      const workspaces: Workspace[] = [];
      for (const entry of entries) {
        try {
          const row = this.get(entry);
          if (row) workspaces.push(row);
        } catch {
          console.warn("[ORBIT_DATA] invalid workspace metadata", this.metadataPath(entry));
        }
      }
      workspaces.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return workspaces;
    } catch {
      return [];
    }
  }

  get(id: string): Workspace | null {
    const file = this.metadataPath(id);
    return readState(file, (value) => {
      const row = value as WorkspaceMetadata;
      validateMetadata(row, id, file);
      return row;
    }) ?? null;
  }

  create(name: string, dirPath: string): Workspace {
    const id = WorkspaceStore.deriveId(dirPath);
    const existing = this.get(id);
    if (existing) {
      throw new Error(`Workspace already exists for path "${dirPath}": ${existing.name} (${existing.id})`);
    }
    const now = new Date().toISOString();
    const resolvedPath = path.resolve(dirPath);
    const workspaceName = name.trim() || path.basename(resolvedPath) || resolvedPath;
    const metadata: WorkspaceMetadata = { id, name: workspaceName, path: resolvedPath, createdAt: now, lastOpenedAt: now };
    this.writeMetadata(id, metadata);
    return metadata;
  }

  update(id: string, patch: { name?: string }): Workspace {
    const existing = this.get(id);
    if (!existing) {
      throw new Error(`Workspace not found: ${id}`);
    }
    const updated: WorkspaceMetadata = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
    };
    this.writeMetadata(id, updated);
    return updated;
  }

  delete(id: string): void {
    const existing = this.get(id);
    if (!existing) {
      throw new Error(`Workspace not found: ${id}`);
    }
    const dirs = [
      path.join(this.baseDir, "workspaces", id),
      path.join(this.baseDir, "sessions", id),
      path.join(this.baseDir, "conversations", id),
      path.join(this.baseDir, "transcripts", id),
    ];
    for (const dir of dirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }

  touchLastOpened(id: string): void {
    const existing = this.get(id);
    if (!existing) return;
    const updated: WorkspaceMetadata = { ...existing, lastOpenedAt: new Date().toISOString() };
    this.writeMetadata(id, updated);
  }

  sessionsDir(workspaceId: string): string {
    return path.join(this.baseDir, "sessions", workspaceId);
  }

  dataDir(workspaceId: string): string {
    return path.join(this.baseDir, "data", workspaceId);
  }

  channelsDir(workspaceId: string, conversationId: string): string {
    return path.join(this.baseDir, "conversations", workspaceId, conversationId);
  }

  transcriptsDir(workspaceId: string, conversationId: string): string {
    return path.join(this.baseDir, "transcripts", workspaceId, conversationId);
  }

  private metadataPath(id: string): string {
    return path.join(this.baseDir, "workspaces", id, "workspace.json");
  }

  private writeMetadata(id: string, metadata: WorkspaceMetadata): void {
    const filePath = this.metadataPath(id);
    validateMetadata(metadata, id, filePath);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = filePath + ".tmp";
    fs.writeFileSync(tmpFile, JSON.stringify(metadata, null, 2) + os.EOL);
    fs.renameSync(tmpFile, filePath);
  }
}
