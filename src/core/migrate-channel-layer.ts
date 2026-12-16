import { resolveOrbitDataRoot } from "./orbit-data-root.ts";
import fs from "node:fs";
import path from "node:path";

type Move = { from: string; to: string; result: string };

/** A failed move keeps its original path. Never move the parent over unresolved children. */
export function migrateChannelLayer(): Move[] {
  const root = resolveOrbitDataRoot();
  const moves: Move[] = [];
  function move(from: string, to: string): void {
    let result = "moved";
    if (fs.lstatSync(to, { throwIfNoEntry: false })) {
      result = "conflict";
    } else {
      try {
        fs.renameSync(from, to);
      } catch (error) {
        result = (error as NodeJS.ErrnoException).code ?? "failed";
      }
    }
    const entry = { from: path.relative(root, from), to: path.relative(root, to), result };
    moves.push(entry);
    if (result !== "moved") console.warn("[orbit] migration retained source", entry);
    else console.info("[orbit] migration", entry);
  }

  function flatten(dir: string): void {
    const source = path.join(dir, "default");
    if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return;
    const start = moves.length;
    for (const name of fs.readdirSync(source)) {
      move(path.join(source, name), path.join(dir, name));
    }
    if (moves.slice(start).every((m) => m.result === "moved")) fs.rmdirSync(source);
  }

  for (const tree of ["sessions", "transcripts", "channels"]) {
    const parent = path.join(root, tree);
    if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) continue;
    const start = moves.length;
    for (const ws of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!ws.isDirectory()) continue;
      const dir = path.join(parent, ws.name);
      for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
        if (child.isDirectory() && child.name !== "default") flatten(path.join(dir, child.name));
      }
      flatten(dir);
    }
    if (tree === "channels" && moves.slice(start).every((m) => m.result === "moved")) {
      move(parent, path.join(root, "conversations"));
    }
  }
  return moves;
}
