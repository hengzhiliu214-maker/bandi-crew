import { join } from "node:path";
import { fileVersion } from "./data-safety.ts";
import { readManifest, assertComplete } from "./message-manifest.ts";
import type { DispatchReceipt } from "./brain-dispatch.ts";
import type { ChatMessage } from "../shared/types.ts";

/** No MessageStore opener here: reconciliation may not migrate or rebuild history. */
export function reconcileDispatch(intent: DispatchReceipt, conversations: { id: string; dir: string }[]) {
  const runId = intent.reservedRunId;
  if (!runId || intent.status !== "unknown") return;
  const matches: { conversationId: string; row: ChatMessage }[] = [];
  for (const { id, dir } of conversations) {
    const shards = join(dir, "messages");
    const index = readManifest(shards);
    if (!index) {
      if (fileVersion(shards) || fileVersion(join(dir, "messages.json"))) return;
      continue;
    }
    assertComplete(shards, index, row => {
      if (row.operationId === intent.operationId || row.runId === runId) matches.push({ conversationId: id, row });
    });
  }
  if (matches.length !== 2 || matches.some(m => m.row.operationId !== intent.operationId)) return;
  const source = matches.find(m => m.row.kind === "user");
  const task = matches.find(m => m.row.kind === "agent");
  if (!source || !task || task.conversationId !== source.conversationId
    || (intent.conversationId && source.conversationId !== intent.conversationId)
    || task.row.parentMessageId !== source.row.id || task.row.agentId !== intent.agentId || task.row.runId !== runId) return;
  const seats = source.row.seatReceipts;
  if (!Array.isArray(seats) || seats.length !== 1 || seats[0]?.state !== "dispatched"
    || seats[0].runId !== runId || seats[0].agentId !== intent.agentId) return;
  return { runId, conversationId: source.conversationId };
}
