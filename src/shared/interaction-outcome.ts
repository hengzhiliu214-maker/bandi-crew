import type { ElicitationContent, PendingElicitation } from "./types.ts";

export const interactionAborts = {
  input_unanswered: "任务已中止：运行时已结束，尚未收到输入。",
  input_cancelled: "任务已中止：输入已取消。",
  input_declined: "任务已中止：已谢绝输入。",
  input_expired: "任务已中止：输入请求已过期。",
  approval_unanswered: "任务已中止：运行时已结束，审批未决。",
  approval_expired: "任务已中止：审批请求已过期。",
};

export type InteractionAbortReason = keyof typeof interactionAborts;

export function isInteractionAbort(reason?: string): reason is InteractionAbortReason {
  return !!reason && Object.hasOwn(interactionAborts, reason);
}

// URL confirmations have no form payload. A form with fields needs a real
// answer, even when the adapter omitted "required" (Codex single choice).
export function hasFormAnswer(request: PendingElicitation, content?: ElicitationContent): boolean {
  if (request.mode !== "form") return request.mode === "url";
  const schema = request.requestedSchema;
  const properties = schema?.properties ?? {};
  const required = schema?.required ?? [];
  const fields = Object.keys(properties);
  if (!fields.length) return false;
  if (!content || required.some(key => !Object.hasOwn(properties, key) || !Object.hasOwn(content, key))) return false;
  let answered = false;
  for (const key of fields) {
    if (!Object.hasOwn(content, key)) continue;
    const value = content[key];
    const field = properties[key]!;
    if (typeof value === "string") {
      if (field.type !== "string" || !value.trim()) return false;
      if (field.enum && !field.enum.includes(value)) return false;
      if (field.oneOf && !field.oneOf.some(option => option.const === value)) return false;
    } else if (Array.isArray(value)) {
      if (field.type !== "array" || !value.length || value.some(item => !item.trim())) return false;
      const choices = field.items?.enum ?? field.items?.anyOf?.map(item => item.const);
      if (choices && value.some(item => !choices.includes(item))) return false;
    } else if (field.type === "integer") {
      if (!Number.isInteger(value)) return false;
    } else if (typeof value !== field.type) return false;
    answered = true;
  }
  return answered;
}
