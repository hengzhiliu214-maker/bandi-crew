import type {
  AgentId,
  AgentProfile,
  ChatMessage,
  InteractionMode,
  MessageRouteState,
  SeatDeliveryReceipt,
  SeatDeliveryState,
} from "../shared/types.ts";
import { findBareMentions, routeMention, type MentionSeat } from "./mention-router.ts";

export type MessageRouterOptions = {
  availableAgents: readonly AgentProfile[];
  maxRouteDepth: number;
  /** 当前会话的 interaction mode（只影响新消息；进行中的链使用消息自身的模式快照）。 */
  getInteractionMode: () => InteractionMode;
  /** 普通对话模式下最近一位直接对话员工（无）。 */
  getLastDirectAgentId?: () => AgentId | undefined;
  /** 普通对话路由成功后记录目标员工。 */
  setLastDirectAgentId?: (agentId: AgentId) => void;
  createSystemMessage: (content: string, parentMessageId?: string) => ChatMessage;
  /**
   * 为该席位创建运行并返回运行 id；送不进去（例如会话不可用）时抛错，
   * 由路由层把它记成 not_delivered 回执，而不是整套派活静默失败。
   */
  startAgentRun: (agentId: AgentId, prompt: string, sourceMessage: ChatMessage) => string | void;
  markMessageRouted: (messageId: string, routeState: MessageRouteState) => void;
  /** 写入逐席位派送回执（与 routeState 一起落盘）。 */
  recordSeatReceipts?: (messageId: string, receipts: SeatDeliveryReceipt[]) => void;
  /**
   * 该席位当前是否能接收任务（已注册且会话未停止）。缺失时按「能」处理，
   * 保持既有调用方语义不变。
   */
  canAcceptRun?: (agentId: AgentId) => boolean;
  /**
   * 是否为保留标记（例如 `@user:` 收尾信号）。保留标记不是员工：
   * 既不派发，也不记「无此席位」，更不能把消息整体判成 blocked——
   * 否则监督收尾会被当成路由阻塞再次触发监督运行。
   */
  isReservedMarker?: (name: string) => boolean;
};

const DIRECT_MULTI_ASSIGNMENT_HINT = "普通对话一次只能指派一位数字员工。请只保留一位 @数字员工名:，或切换到简单协作/复杂协作模式。";
const DIRECT_NO_TARGET_HINT = "请先 @一位数字员工开始对话。";
const COLLABORATIVE_UNASSIGNED_HINT = "请先 @一位数字员工发起协作。";

/** 收尾信号（监工对用户说 @user:）。保留标记，不是席位，不产生回执。 */
export const RESERVED_MARKER_NAMES: ReadonlySet<string> = new Set(["user"]);

export class MessageRouter {
  private processedIds = new Set<string>();

  constructor(private options: MessageRouterOptions) {}

  setMaxRouteDepth(value: number): void {
    this.options = { ...this.options, maxRouteDepth: value };
  }

  get maxRouteDepth(): number {
    return this.options.maxRouteDepth;
  }

  process(message: ChatMessage): void {
    if (this.processedIds.has(message.id)) {
      return;
    }
    this.processedIds.add(message.id);

    if (message.routeState !== undefined && message.routeState !== "unprocessed") {
      return;
    }

    // 模式取值：用户消息使用发送时的模式快照（缺失时回退当前模式）；
    // 员工回复继承其源链的模式快照，执行中切换全局模式不影响原链。
    const mode: InteractionMode = message.interactionMode ?? this.options.getInteractionMode();

    // 普通对话：员工回复中的指派标记只作为普通文本展示，绝不触发后续路由。
    if (mode === "direct" && message.kind === "agent") {
      this.options.markMessageRouted(message.id, "ignored");
      return;
    }

    const senderAgentId = message.kind === "agent" ? message.agentId : undefined;
    // 不带冒号的点名（`@Codex @Muse @DeepSeek-Harness: 干活`）不是指派标记，
    // 但用户明显点到了人。把这类席位和正式指派一起纳入逐席位回执，
    // 未派发时给出原因，不再静默丢掉前面的名字。
    const bareMentions = message.kind === "agent"
      ? []
      : findBareMentions(message.content, this.options.availableAgents, senderAgentId);
    // 保留标记判定：调用方可以追加自己的保留名，但 `@user:` 这类既定标记
    // 永远成立（它是收尾信号，不是「名字写错的员工」）。
    const isReserved = (name: string) =>
      RESERVED_MARKER_NAMES.has(name.toLowerCase()) || (this.options.isReservedMarker?.(name) ?? false);
    const result = routeMention(message.content, this.options.availableAgents, senderAgentId, {
      // A selected employee marker may be the only text in an image/file-only
      // message. The attachment itself is the task input.
      allowEmptyAssignment: message.kind === "user" && (message.attachments?.length ?? 0) > 0,
      isReservedMarker: isReserved,
    });

    switch (result.kind) {
      case "none": {
        // 保留标记（@user:）不产生回执：它是收尾信号，不是「没解析到人」。
        const pending = seatReceiptsForUnassigned(result.seats, bareMentions, undefined, isReserved);

        if (message.kind === "user") {
          if (mode === "direct") {
            // 普通对话：无 @ 的用户消息继续路由给上一位直接对话员工。
            // 但显式 @ 了一个不存在的名字时不能悄悄派给别人——用户明明点了名。
            const explicitUnknown = result.seats.some(
              (seat) => seat.resolution === "unknown" && !isReserved(seat.name),
            );
            // 用户显式写了名字（哪怕是错的），就不能再按「上一位员工」猜：
            // 那会把任务派给一个没被点到的人，回执还显示「未送达 + 已送达」。
            const lastAgentId = explicitUnknown ? undefined : this.options.getLastDirectAgentId?.();
            const lastProfile = lastAgentId
              ? this.options.availableAgents.find((profile) => profile.id === lastAgentId)
              : undefined;
            if (lastProfile) {
              this.routeAssignments(message, [lastProfile.id], mode, pending, isReserved);
              return;
            }
            const hint = pending.length > 0
              ? `${DIRECT_NO_TARGET_HINT}${describeUnroutedSeats(pending, this.options.availableAgents)}`
              : DIRECT_NO_TARGET_HINT;
            this.options.createSystemMessage(hint, message.id);
            this.resolveRoutedState(message.id, pending, [], "blocked");
            return;
          }
          if (mode === "collaborative") {
            const hint = pending.length > 0
              ? `${COLLABORATIVE_UNASSIGNED_HINT}${describeUnroutedSeats(pending, this.options.availableAgents)}`
              : COLLABORATIVE_UNASSIGNED_HINT;
            this.options.createSystemMessage(hint, message.id);
          }
          // 复杂协作：无 @ 的用户消息由 ChannelWatchService 触发监工处理，这里不再提示。
        }
        this.resolveRoutedState(message.id, pending, []);
        break;
      }

      case "self":
      case "empty_assignment": {
        this.options.createSystemMessage(result.message, message.id);
        // 空任务：解析阶段「本来能派」的席位也必须回执（它们是被内容校验拦下的）。
        const pending = seatReceiptsForUnassigned(
          result.seats,
          bareMentions,
          result.kind === "empty_assignment" ? "本条消息在这些席位后没有任务内容，未派发。" : undefined,
          isReserved,
        );
        // 这是明确的「已拦住」，不是「没人可派」：即使 @all 这类无效标记不产生
        // 任何回执，整体也必须记 blocked，否则监督收尾会把 hint 当成没路由过。
        this.resolveRoutedState(message.id, pending, [], "blocked");
        break;
      }

      case "assignments": {
        // 普通对话：一条消息只能指定一位员工
        if (mode === "direct" && message.kind === "user" && result.agentIds.length > 1) {
          this.options.createSystemMessage(DIRECT_MULTI_ASSIGNMENT_HINT, message.id);
          const pending = seatReceiptsForUnassigned(
            result.seats,
            bareMentions,
            "普通对话一次只能指派一位数字员工。",
            isReserved,
          );
          this.resolveRoutedState(message.id, pending, [], "blocked");
          return;
        }

        const nextDepth = (message.routeDepth ?? 0) + 1;
        if (nextDepth > this.options.maxRouteDepth) {
          this.options.createSystemMessage(
            `This collaboration chain has reached the maximum routing depth (${nextDepth}/${this.options.maxRouteDepth}). Please decide the next step manually.`,
            message.id,
          );
          const pending = seatReceiptsForUnassigned(
            result.seats,
            bareMentions,
            `已达到路由深度上限（${nextDepth}/${this.options.maxRouteDepth}）。`,
            isReserved,
          );
          this.resolveRoutedState(message.id, pending, [], "blocked");
          break;
        }

        const pending = seatReceiptsForUnassigned(result.seats, bareMentions, undefined, isReserved);
        this.routeAssignments(message, result.agentIds, mode, pending, isReserved);
        break;
      }
    }
  }

  /**
   * 逐席位派发：每个席位单独创建运行、单独记回执。
   *
   * 关键点：单个席位失败不得让其它席位静默——抛错被就地捕获成
   * not_delivered 回执，其它席位照常启动；整条消息的 routeState 仍为
   * routed（至少一个席位送到了），具体谁没送到看 receipts。
   */
  private routeAssignments(
    message: ChatMessage,
    agentIds: readonly AgentId[],
    mode: InteractionMode,
    partialReceipts: SeatDeliveryReceipt[] = [],
    isReserved: (name: string) => boolean = (name) => RESERVED_MARKER_NAMES.has(name.toLowerCase()),
  ): void {
    const dispatched: SeatDeliveryReceipt[] = [];
    for (const agentId of agentIds) {
      const profile = this.options.availableAgents.find((candidate) => candidate.id === agentId);
      const seatName = profile?.name ?? agentId;
      if (isReserved(seatName)) continue;

      if (this.options.canAcceptRun && !this.options.canAcceptRun(agentId)) {
        dispatched.push({
          name: seatName,
          agentId,
          state: "not_delivered",
          reason: `${seatName} 的会话当前不可用（未注册或已停止），本条没有送达。`,
        });
        continue;
      }

      let runId: string | undefined;
      try {
        runId = this.options.startAgentRun(agentId, message.content.trim(), message) ?? undefined;
      } catch (error: unknown) {
        dispatched.push({
          name: seatName,
          agentId,
          state: "not_delivered",
          reason: `${seatName} 启动失败：${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      if (mode === "direct" && message.kind === "user") {
        this.options.setLastDirectAgentId?.(agentId);
      }
      dispatched.push({ name: seatName, agentId, state: "dispatched", ...(runId ? { runId } : {}) });
    }

    const merged = this.resolveRoutedState(message.id, partialReceipts, dispatched);

    // 提示必须由**最终合并回执**生成：同一席位在合并后已经变成「已送达」时，
    // 不能再对它说「本条没有派给这些席位」（真实回归：沿用上一位员工且正文
    // 提到该员工时，回执显示已送达，提示却还说没派出去）。
    // 「没写冒号」和「送不进去」是两件事，各提示一次；前者不进「没收到」清单，
    // 免得同一批席位被两条消息重复描述成互相矛盾的原因。
    const missedBare = merged.filter(
      (receipt) => receipt.state === "not_delivered" && receipt.reason?.includes("没有跟冒号"),
    );
    const missed = merged.filter(
      (receipt) => receipt.state === "not_delivered" && !missedBare.includes(receipt),
    );
    if (missedBare.length > 0) {
      this.options.createSystemMessage(describeBareMentions(missedBare), message.id);
    }
    if (missed.length > 0) {
      this.options.createSystemMessage(
        `以下席位没有收到本条任务：${missed.map((receipt) => `${receipt.name}（${receipt.reason}）`).join("；")}`,
        message.id,
      );
    }
  }

  /**
   * 按席位合并最终回执再落盘：同一席位只能有一个最终状态。
   *
   * 合并优先级 dispatched > not_delivered > blocked > unresolved > self：
   * 例如「沿用上一位员工」场景里，同一个席位先被记成「未派发（也没点名）」、
   * 随后又被真正派发，最终只能显示已送达，不能两个结论并存。
   */
  private resolveRoutedState(
    messageId: string,
    pending: readonly SeatDeliveryReceipt[],
    dispatched: readonly SeatDeliveryReceipt[],
    forcedState?: MessageRouteState,
  ): SeatDeliveryReceipt[] {
    const merged = mergeSeatReceipts([...pending, ...dispatched]);
    const sent = merged.some((receipt) => receipt.state === "dispatched");
    const state: MessageRouteState = forcedState ?? (sent
      ? "routed"
      : merged.some((receipt) => receipt.state !== "self")
        ? "blocked"
        : "ignored");
    this.options.markMessageRouted(messageId, state);
    if (merged.length > 0) {
      this.options.recordSeatReceipts?.(messageId, merged);
    }
    return merged;
  }
}

const RECEIPT_STATE_PRIORITY: Record<SeatDeliveryState, number> = {
  dispatched: 5,
  not_delivered: 4,
  blocked: 3,
  unresolved: 2,
  self: 1,
};

/** 按席位（agentId 或名字）合并，保留优先级最高的那个最终状态。 */
export function mergeSeatReceipts(receipts: readonly SeatDeliveryReceipt[]): SeatDeliveryReceipt[] {
  const bySeat = new Map<string, SeatDeliveryReceipt>();
  for (const receipt of receipts) {
    const key = receipt.agentId ?? `name:${receipt.name.toLowerCase()}`;
    const existing = bySeat.get(key);
    if (!existing || RECEIPT_STATE_PRIORITY[receipt.state] > RECEIPT_STATE_PRIORITY[existing.state]) {
      bySeat.set(key, receipt);
    }
  }
  return [...bySeat.values()];
}

/**
 * 解析阶段就先落定的未派发席位：解析不到员工（unknown）、点到发送者本人（self），
 * 以及不带冒号点名的席位。它们不参与派发，但必须有回执。
 * 保留标记（@user:）既不派发也不记回执。
 */
function seatReceiptsForUnassigned(
  seats: readonly MentionSeat[],
  bareMentions: readonly { name: string; agentId?: AgentId }[],
  blockReason: string | undefined,
  isReserved: (name: string) => boolean,
): SeatDeliveryReceipt[] {
  const receipts: SeatDeliveryReceipt[] = [];
  for (const seat of seats) {
    if (isReserved(seat.name)) continue;
    if (seat.resolution === "assigned" && !blockReason) continue;
    receipts.push({
      name: seat.name,
      ...(seat.agentId ? { agentId: seat.agentId } : {}),
      state: seat.resolution === "unknown" ? "unresolved" : seat.resolution === "self" ? "self" : "blocked",
      reason: seat.resolution === "unknown"
        ? `没有叫「${seat.name}」的数字员工。`
        : seat.resolution === "self"
          ? `${seat.name} 是发送者本人，已跳过。`
          : blockReason ?? "本条消息未派发到该席位。",
    });
  }
  for (const mention of bareMentions) {
    if (isReserved(mention.name)) continue;
    receipts.push({
      name: mention.name,
      ...(mention.agentId ? { agentId: mention.agentId } : {}),
      state: "not_delivered",
      reason: `@${mention.name} 没有跟冒号，不是指派标记；本条只派发了带 @名字: 的席位。`,
    });
  }
  return receipts;
}

function describeBareMentions(receipts: readonly SeatDeliveryReceipt[]): string {
  const names = receipts.map((receipt) => `@${receipt.name}`).join("、");
  return `${names} 没有跟冒号，不算指派标记，本条没有派给这些席位；请改写成 @名字: 任务内容 后再发送。`;
}

function describeUnroutedSeats(
  receipts: readonly SeatDeliveryReceipt[],
  agents: readonly AgentProfile[],
): string {
  const unresolved = receipts.filter((receipt) => receipt.state === "unresolved").map((receipt) => receipt.name);
  const bare = receipts.filter((receipt) => receipt.state === "not_delivered").map((receipt) => receipt.name);
  const parts: string[] = [];
  if (unresolved.length > 0) {
    parts.push(`没有叫 ${unresolved.map((name) => `@${name}`).join("、")} 的数字员工`);
  }
  if (bare.length > 0) {
    const available = agents.map((agent) => `@${agent.name}:`).join(" 或 ");
    parts.push(`${bare.map((name) => `@${name}`).join("、")} 没有写冒号，不算指派标记；请改用 ${available}`);
  }
  return parts.length > 0 ? ` ${parts.join("；")}。` : "";
}
