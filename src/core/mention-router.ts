import type { AgentId, AgentProfile } from "../shared/types.ts";

export type MentionRouteResult =
  | { kind: "assignments"; agentIds: AgentId[]; prompt: string; seats: MentionSeat[] }
  | { kind: "empty_assignment"; agentId: AgentId; message: string; seats: MentionSeat[] }
  | { kind: "none"; message: string; seats: MentionSeat[] }
  | { kind: "self"; message: string; seats: MentionSeat[] };

type AssignmentMarker = { name: string; start: number; end: number; agentId?: AgentId };

/** 一个被 @ 到的席位（按原文出现顺序，同一席位重复出现只算一次）。 */
export type MentionSeat = {
  name: string;
  agentId?: AgentId;
  /**
   * 解析阶段的结果：能派 / 解析不到员工 / 就是发送者本人 / 保留标记（如 `@user:`）。
   * 保留标记不是员工，不参与派发，也不能被当成「名字打错了」。
   */
  resolution: "assigned" | "unknown" | "self" | "reserved";
};

// 全角冒号与半角冒号同为指派分隔符，名称字符类必须同时排除两者：否则名称
// 会吞掉第一个全角冒号，正文里再出现任一冒号时整段被当成未知名称而不路由。
const assignmentMarkerSource = "@([^\\s@:：]+)\\s*(?::|：)";

export const assignmentPattern = new RegExp(assignmentMarkerSource, "gu");

/** 消息开头的指派标记：与 assignmentPattern 同一套标记语义，含标记后的空格/制表符。 */
const assignmentPrefixPattern = new RegExp(`^${assignmentMarkerSource}[ \\t]*`, "u");

/**
 * 未带冒号的 @ 提及：`@名字` + 空白、标点、另一个 @ 或文本结束。
 *
 * 为什么需要它：指派标记只认 `@名字:`，所以一条消息里「@Codex @Muse @DeepSeek-Harness:」
 * 这种省略冒号的连写，只有最后一个名字成了标记，前面的名字被当成正文静默丢掉，
 * 席位永远收不到活也没有任何提示。这里把这种「明确点名但没写冒号」的提及识别
 * 出来，交给路由层显式回执（未派发 + 原因），而不是静默。
 */
const bareMentionSource = "@([^\\s@:：,，、;；]+)(?=[\\s,，、;；]|$)";

const bareMentionPattern = new RegExp(bareMentionSource, "gu");

export type BareMention = { name: string; start: number; end: number; agentId?: AgentId };

/**
 * 解析消息开头的 `@名称:` 指派前缀（issue #160 收尾）：半角/全角冒号等价、
 * 名称匹配由调用方 toLocaleLowerCase，输入框的斜杠命令目标解析与正式指派
 * 路由共用本语义。没有前缀时返回 null。
 */
export function matchAssignmentPrefix(content: string): { name: string; end: number } | null {
  const match = assignmentPrefixPattern.exec(content);
  if (!match) return null;
  return { name: match[1] ?? "", end: match[0].length };
}

/**
 * 找出消息里「不带冒号」但确实点名了已知员工的 @ 提及（可按发送者排除自身）。
 * 返回结果已剔除与指派标记重叠的位置，避免把 `@名字:` 重复算成两次。
 */
export function findBareMentions(
  content: string,
  availableAgents: readonly AgentProfile[],
  senderAgentId?: AgentId,
): BareMention[] {
  const byName = new Map(availableAgents.map((agent) => [agent.name.toLocaleLowerCase(), agent]));
  const markerRanges = Array.from(content.matchAll(assignmentPattern), (match) => {
    const start = match.index ?? 0;
    return { start, end: start + match[0].length };
  });

  const mentions: BareMention[] = [];
  for (const match of content.matchAll(bareMentionPattern)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (markerRanges.some((range) => start < range.end && end > range.start)) continue;
    const name = match[1] ?? "";
    const agent = byName.get(name.toLocaleLowerCase());
    if (!agent || agent.id === senderAgentId) continue;
    mentions.push({ name, start, end, agentId: agent.id });
  }
  return mentions;
}

export function routeMention(
  content: string,
  availableAgents: readonly AgentProfile[],
  senderAgentId?: AgentId,
  options?: {
    allowEmptyAssignment?: boolean;
    /** 保留标记判定（默认「user」）：`@user:` 是既定收尾信号，不是员工。 */
    isReservedMarker?: (name: string) => boolean;
  },
): MentionRouteResult {
  const rawAssignments = Array.from(content.matchAll(assignmentPattern), (match): AssignmentMarker => {
    const start = match.index ?? 0;
    return { name: match[1] ?? "", start, end: start + match[0].length };
  });

  // 逐席位结果（按原文顺序去重）：unknown / self 也保留，让上层如实回执。
  const byName = new Map(availableAgents.map((agent) => [agent.name.toLocaleLowerCase(), agent]));
  const seats: MentionSeat[] = [];
  const seenSeats = new Set<string>();
  const known: Array<AssignmentMarker & { agentId: AgentId }> = [];

  const isReservedMarker = options?.isReservedMarker ?? ((name: string) => name.toLowerCase() === "user");
  for (const assignment of rawAssignments) {
    const key = assignment.name.toLocaleLowerCase();
    const agent = byName.get(key);
    const resolution: MentionSeat["resolution"] = isReservedMarker(assignment.name) && !agent
      ? "reserved"
      : !agent
        ? "unknown"
        : agent.id === senderAgentId
          ? "self"
          : "assigned";
    if (!seenSeats.has(key)) {
      seenSeats.add(key);
      seats.push({
        name: assignment.name,
        ...(agent ? { agentId: agent.id } : {}),
        resolution,
      });
    }
    if (agent && agent.id !== senderAgentId) {
      known.push({ ...assignment, agentId: agent.id });
    }
  }

  if (rawAssignments.length === 0) {
    return { kind: "none", message: `Use ${formatAssignmentList(availableAgents)} to assign work to an employee.`, seats };
  }

  // @all 已移除：不再展开，也没有对应的员工，因此 @all: 会被当作未知名称忽略。
  if (known.length === 0) {
    return { kind: "none", message: `Use ${formatAssignmentList(availableAgents)} to assign work to an employee.`, seats };
  }

  for (const assignment of known) {
    // 空任务判定的切片里，前一个标记自己的「文本」就是后一个标记本身
    // （`@Codex:@Muse:` 中 Codex 的 end 正好等于 Muse 的 start），必须显式
    // 排除这段标记文本，否则前半席位的空任务会被后一个标记文本掩盖。
    // 注意用独立实例：assignmentPattern 带 g 标志，共享实例会被 lastIndex 污染。
    // 切片起点直接本席位标记之后；若有紧跟的标记（start === end），
    // 说明本席位后面没有任何正文，切片必须为空。
    const following = known
      .filter((candidate) => candidate.start > assignment.start)
      .sort((a, b) => a.start - b.start);
    const nextStart = following.length > 0 ? following[0]!.start : Infinity;
    const segment = content
      .slice(assignment.end, nextStart)
      .replace(new RegExp(assignmentPattern.source, "gu"), " ")
      .trim();
    if (!segment && !options?.allowEmptyAssignment) {
      // 空任务时整体不派发，但每个「本来能派」的席位都要留下回执：
      // 只报第一个席位会让其余席位静默丢失（「@A:@B:」两个都要可见）。
      return { kind: "empty_assignment", agentId: assignment.agentId, message: `Add task content after @${assignment.name}:.`, seats };
    }
  }

  const uniqueSeats = new Set<AgentId>();
  const agentIds = known
    .filter((assignment) => !uniqueSeats.has(assignment.agentId) && uniqueSeats.add(assignment.agentId))
    .map((assignment) => assignment.agentId);
  return { kind: "assignments", agentIds, prompt: content.trim(), seats };
}

/**
 * 下一个标记（不含紧贴自己的那一个）的起点。
 * 相邻标记 `@@` 首尾相接时，后一个标记的 start 恰好等于前一个的 end，
 * 必须用 `>` 而不是 `>=` 比较——但先要看是否真的「紧贴」，贴在一起时
 * 本席位后面就没有任何正文，切片应为空。
 */
function findNextMarkerEnd(afterEnd: number, assignments: Array<{ start: number }>): number {
  return assignments.find((assignment) => assignment.start > afterEnd)?.start ?? Infinity;
}

function formatAssignmentList(agents: readonly AgentProfile[]): string {
  return agents.map((agent) => `@${agent.name}:`).join(" or ");
}
