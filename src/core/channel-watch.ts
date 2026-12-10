import { hasActiveChannelWatchTriggers, type AgentId, type AgentProfile, type ChatMessage, type ChannelWatchTriggers, type InteractionMode, type SupervisionAvailability } from "../shared/types.ts";
import { assignmentPattern } from "./mention-router.ts";
import type { EventBus } from "./event-bus.ts";
import type { AgentRegistry } from "./agent-registry.ts";
import type { RunManager } from "./run-manager.ts";
import type { MessageStore } from "./message-store.ts";

const MAX_TRIGGERS_PER_CONVERSATION = 5;
const DEBOUNCE_MS = 2_000;

type TriggerContext = {
  agentId: AgentId;
  triggers: ChannelWatchTriggers;
  triggerCount: number;
  lastEnqueueTime: number;
  maxTriggers: number;
  debounceMs: number;
};

export class ChannelWatchService {
  private readonly triggerContexts: Map<AgentId, TriggerContext> = new Map();
  private readonly knownNames: Set<string>;
  private readonly unsubscribe: () => void;
  private disposed = false;
  /**
   * 会话级监督可用性：监督启动不了（未配置、未注册、已停止、本次额度用尽）
   * 必须能查到，不能静默返回。可用时也记录最近一次判定，便于「为什么没触发」。
   */
  private availability: SupervisionAvailability | null = null;
  /**
   * 每个监督席位累计的失败次数。用于识别「本次 enqueue 期间是否已经失败」：
   * 失败计数一旦增长，本次调用就不能再把状态覆盖成 ready。
   */
  private readonly failureCount = new Map<AgentId, number>();
  /** 各监督席位当前这一轮的 runId：失败时用它精确中断。 */
  private readonly activeSupervisorRuns = new Map<AgentId, string>();

  constructor(
    private readonly conversationId: string,
    private readonly agentRegistry: AgentRegistry,
    private readonly runManager: RunManager,
    private readonly messages: MessageStore,
    eventBus: EventBus,
    profiles: readonly AgentProfile[],
    private readonly workspaceId?: string,
    /**
     * 监督可用性变化回调：由会话上下文接到事件总线上，前端据此实时显示/撤下
     * 「监督不可用」横幅（不靠轮询）。
     */
    private readonly onAvailabilityChange?: (availability: SupervisionAvailability) => void,
  ) {
    this.knownNames = new Set(profiles.map((p) => p.name.toLocaleLowerCase()));
    this.knownNames.add("user"); // @user: is the task-closure signal

    for (const profile of profiles) {
      if (profile.triggers && hasActiveChannelWatchTriggers(profile.triggers)) {
        this.triggerContexts.set(profile.id, {
          agentId: profile.id,
          triggers: profile.triggers,
          triggerCount: 0,
          lastEnqueueTime: 0,
          maxTriggers: profile.triggers.maxTriggersPerConversation ?? MAX_TRIGGERS_PER_CONVERSATION,
          debounceMs: profile.triggers.debounceMs ?? DEBOUNCE_MS,
        });
      }
    }

    if (this.triggerContexts.size === 0) {
      this.unsubscribe = () => {};
      return;
    }

    this.unsubscribe = eventBus.subscribe((event) => {
      if (this.disposed) return;
      if (this.workspaceId && "workspaceId" in event && event.workspaceId !== undefined && event.workspaceId !== this.workspaceId) return;
      if ("conversationId" in event && event.conversationId !== this.conversationId) return;

      if (event.type === "message.created") {
        this.onMessageCreated(event.message);
      } else if (event.type === "message.updated") {
        this.onMessageUpdated(event.message);
      } else if (event.type === "run.completed" && "agentId" in event) {
        const completedEvent = event as { agentId: AgentId; resultMessageId: string; suppressFollowupRouting?: boolean };
        // 监督自己成功跑完一轮 = 监督确实可用；这是「可用」的唯一可靠证据。
        if (this.triggerContexts.has(completedEvent.agentId)) {
          this.markAvailable(completedEvent.agentId);
          this.notifyAvailability();
        }
        if (!completedEvent.suppressFollowupRouting) {
          this.onAgentCompleted(completedEvent.agentId, completedEvent.resultMessageId);
        }
      } else if (event.type === "run.failed" && "agentId" in event) {
        // 监督自身跑失败（模型不可用、被拦截）说明监督不可用：必须按监督自己的
        // 失败事件更新状态，而不是只靠外层 enqueue 抛错捕获——运行是同步启动、
        // 异步失败的，外层 catch 根本看不到。
        const failedEvent = event as { agentId: AgentId; runId: string; error?: string; interactionMode?: InteractionMode; runOutcome?: string };
        if (this.triggerContexts.has(failedEvent.agentId)) {
          this.failureCount.set(failedEvent.agentId, (this.failureCount.get(failedEvent.agentId) ?? 0) + 1);
          // 异步失败同样要复位会话状态：运行已结束，会话不能继续停在 running。
          this.resetSupervisorSession(failedEvent.agentId);
          this.markUnavailable(
            failedEvent.agentId,
            "start_failed",
            `监督运行失败（${failedEvent.runOutcome ?? "failed"}）：${failedEvent.error ?? "未知原因"}。监督检查没有完成。`,
          );
          this.notifyAvailability();
        }
        // Issue #82: Trigger supervisor when an agent run fails
        this.onAgentFailed(failedEvent.agentId, failedEvent.runId, failedEvent.error, failedEvent.interactionMode);
      } else if (event.type === "run.cancelled" && "agentId" in event) {
        // 取消不是「监督不可用」，只把状态从 running 回落到可用判断。
        const cancelledEvent = event as { agentId: AgentId };
        if (this.triggerContexts.has(cancelledEvent.agentId)) {
          this.markAvailable(cancelledEvent.agentId);
          this.notifyAvailability();
        }
      }
    });
  }

  // Design note: this method lives on ChannelWatchService rather than RunManager
  // because it needs AgentRegistry to query per-agent run status — moving it to
  // RunManager would require expanding AgentRunner's interface with status query
  // methods, which would bloat that abstraction unnecessarily. The query is
  // read-only and does not introduce circular dependencies.
  /**
   * 把卡在运行态的监督会话复位到 stopped。
   *
   * 背景：监督启动失败时（同步抛错或异步 run.failed），AgentSession 可能已经
   * 置成 running/starting 而没人再收尾；不复位的话下一次触发会被「非空闲」
   * 挡掉，界面也看不出真实原因。这里只处理监督席位，且只在它并非 idle 时动作。
   */
  private resetSupervisorSession(agentId: AgentId): void {
    if (!this.agentRegistry.has(agentId)) return;
    const session = this.agentRegistry.get(agentId);
    const status = session.getStatus();
    if (status === "idle" || status === "stopped") return;
    // 只中断本轮的底层运行，**不把会话置成 stopped**：stop() 会让监督席位永久
    // 不可再触发（下一轮 tryTrigger 直接 return），用户下一条消息就再也拉不起
    // 监督。这里用 interrupt/中断式收口，会话回到可再次接受任务的状态。
    // AgentSession.interrupt() 需要 runId，且启动阶段的同步失败可能还没有
    // activeRun（interrupt 返回 false、状态仍停在 running）。这里直接走会话的
    // 收口入口：有 runId 先尝试优雅中断，状态确实没回到可接受任务时再强制收口。
    const run = this.activeSupervisorRuns.get(agentId);
    const interruptible = session as unknown as { interrupt?: (runId: string) => boolean };
    let settled = false;
    if (run && typeof interruptible.interrupt === "function") {
      try {
        settled = interruptible.interrupt(run);
      } catch {
        settled = false;
      }
    }
    this.activeSupervisorRuns.delete(agentId);
    const current = session.getStatus();
    if (!settled && (current === "running" || current === "starting")) {
      // 兜底：终止底层进程并把状态落回可再次接受任务的空闲态。
      (session as unknown as { stop?: () => void; start?: () => void }).stop?.();
      (session as unknown as { start?: () => void }).start?.();
    }
  }

  /**
   * 当前监督可用性（会话级）。  /**
   * 当前监督可用性（会话级）。从未触发过监督时返回 null：没有监督配置，
   * 也就谈不上「不可用」，不能凭空报错。
   */
  supervisionAvailability(): SupervisionAvailability | null {
    return this.availability;
  }

  /** 记录一次监督启动不了的事实（同一状态内累计次数，状态变化时重置）。 */
  private markUnavailable(
    agentId: AgentId,
    state: SupervisionAvailability["state"],
    message: string,
  ): void {
    const previous = this.availability;
    const sameState = previous && !previous.available && previous.state === state;
    const skipped = sameState ? previous.skippedCount + 1 : 1;
    this.availability = {
      available: false,
      state,
      message,
      agentId,
      updatedAt: new Date().toISOString(),
      skippedCount: skipped,
    };
  }

  /** 状态有变化时广播，让前端不必轮询就能显示/撤下横幅。 */
  private notifyAvailability(): void {
    if (!this.onAvailabilityChange || !this.availability) return;
    this.onAvailabilityChange(this.availability);
  }

  private markAvailable(agentId: AgentId): void {
    if (this.availability?.available && this.availability.agentId === agentId) return;
    this.availability = {
      available: true,
      state: "ready",
      message: "监督可用。",
      agentId,
      updatedAt: new Date().toISOString(),
      skippedCount: 0,
    };
  }

  isChannelTrulyIdle(supervisorId: AgentId): boolean {
    for (const agentId of this.agentRegistry.ids()) {
      if (agentId === supervisorId) continue;
      const session = this.agentRegistry.get(agentId);
      if (session.getStatus() !== "idle") return false;
    }
    return !this.runManager.hasQueuedRuns();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.triggerContexts.clear();
  }

  private onMessageCreated(message: ChatMessage): void {
    if (message.kind === "user") {
      const hasAssignment = hasAssignmentMarker(message.content, this.knownNames);
      for (const ctx of this.triggerContexts.values()) {
        // 每条用户消息重置限流计数（无论模式），但只有复杂协作链的消息才触发监工。
        ctx.triggerCount = 0;
        if (!hasAssignment && ctx.triggers.onUnassignedMessage && isSupervisedSnapshot(message.interactionMode)) {
          // 通道非空闲（其他数字员工正在工作）时不触发监工：当前任务完成后
          // onAgentCompleted 会自动触发监工，监工通过 buildHistoryForAgent 看到
          // 用户消息并评估。通道空闲时仍传 relaxIdleCheck: true，以保留用户消息
          // 恢复 error 状态监工的语义（issue #82）。
          if (!this.isChannelTrulyIdle(ctx.agentId)) continue;
          this.tryTrigger(ctx, message, { relaxIdleCheck: true });
        }
      }
    }
  }

  private onMessageUpdated(message: ChatMessage): void {
    // Listen for routeState transitions to "blocked" (published via message.updated)
    if (message.routeState === "blocked") {
      // 只有复杂协作链的阻塞才需要监工介入；普通/简单协作的阻塞是面向用户的提示。
      if (!isSupervisedSnapshot(message.interactionMode)) return;
      for (const ctx of this.triggerContexts.values()) {
        if (ctx.triggers.onAgentBlocked) {
          this.tryTrigger(ctx, message);
        }
      }
    }
  }

  private onAgentCompleted(agentId: AgentId, resultMessageId: string): void {
    const message = this.messages.get(resultMessageId);
    if (!message) return;

    // 只有复杂协作链的完成才触发监工检查；链的模式快照不随全局模式切换改变。
    if (!isSupervisedSnapshot(message.interactionMode)) return;

    // Check for assignment markers, but exclude @user: for non-supervisor agents.
    // @user: is only a closure signal when the SUPERVISOR says it, not when other agents do.
    // Other agents might mention @user: in their responses (e.g., "I'll let @user: know"),
    // which should NOT suppress supervisor triggers.
    // The internal supervisor is identified by its reserved runtime ID.
    const hasAssignment = hasAssignmentMarkerExcludingUserForNonSupervisor(
      message.content,
      this.knownNames,
      agentId === "supervisor",
    );
    if (hasAssignment) return;

    for (const ctx of this.triggerContexts.values()) {
      if (ctx.agentId === agentId) continue;
      if (ctx.triggers.onUnassignedMessage) {
        this.tryTrigger(ctx, message);
      }
    }
  }

  /**
   * Issue #82: Handle agent run failure.
   * When an agent run fails, trigger supervisor if configured with onRunFailed.
   * 只有复杂协作链的失败才会触发监工做恢复。
   */
  private onAgentFailed(agentId: AgentId, runId: string, error?: string, interactionMode?: InteractionMode): void {
    // Find supervisors that have onRunFailed trigger configured
    for (const ctx of this.triggerContexts.values()) {
      if (ctx.agentId === agentId) continue; // Don't trigger the failed agent itself
      if (!ctx.triggers.onRunFailed) continue; // Only trigger if onRunFailed is configured

      const failedMessage = this.messages.list().find(
        (message) => message.kind === "agent" && message.agentId === agentId && message.runId === runId,
      );
      // 链模式快照优先取失败消息记录；事件负载作为兜底。
      const chainMode = failedMessage?.interactionMode ?? interactionMode;
      if (!isSupervisedSnapshot(chainMode)) continue;

      const triggerMessage: ChatMessage = failedMessage ?? {
        id: `failure_${agentId}_${runId}_${Date.now()}`,
        kind: "system",
        content: `[Agent ${agentId} failed]\nRun ${runId} encountered an error: ${error ?? "Unknown error"}`,
        createdAt: new Date().toISOString(),
        status: "error",
        interactionMode: "supervised",
      };

      // Trigger supervisor with relaxIdleCheck=true so it can run even when other agents are busy
      // (the failed agent might still be in error state)
      this.tryTrigger(ctx, triggerMessage, { relaxIdleCheck: true });
    }
  }

  private tryTrigger(ctx: TriggerContext, sourceMessage: ChatMessage, options?: { relaxIdleCheck?: boolean }): void {
    // Note: the completing message's route depth is deliberately NOT used to
    // gate this trigger. A supervisor run resets to a low route depth on enqueue
    // (see RunManager.enqueue) and is rate-limited by maxTriggers + debounce, so
    // gating on the source depth would only block the wrap-up check exactly when
    // a deepest-level delegation finishes and most needs concluding.

    if (!options?.relaxIdleCheck) {
      if (!this.isChannelTrulyIdle(ctx.agentId)) return;
    }

    // 以下每个提前返回都必须留下「监督为什么没启动」的记录：静默返回会让
    // 用户以为监督检查过了、其实根本没运行（真实事故：监工模型不可用，
    // 51 次检查全部没跑，界面没有任何提示）。
    if (!this.agentRegistry.has(ctx.agentId)) {
      this.markUnavailable(
        ctx.agentId,
        "not_registered",
        `会话登记了监督（${ctx.agentId}），但该监督席位未注册，本轮监督检查没有运行。`,
      );
      return;
    }
    const supervisorSession = this.agentRegistry.get(ctx.agentId);

    if (options?.relaxIdleCheck) {
      // User-originated: allow queuing even when busy or recovering from a
      // previous runtime error. AgentSession.send() can move an error-state
      // session back to running as long as no process is active.
      const status = supervisorSession.getStatus();
      if (status === "stopped") {
        this.markUnavailable(
          ctx.agentId,
          "stopped",
          "监督席位已停止，本轮监督检查没有运行；请重新启用监督席位后再让它接管协作。",
        );
        return;
      }
    } else {
      // Agent-completion triggered: supervisor must be idle. 非空闲是正常的
      // 时序（上一轮监督还在跑），不算「不可用」，不覆盖可用性记录。
      if (supervisorSession.getStatus() !== "idle") {
        if (supervisorSession.getStatus() === "stopped") {
          this.markUnavailable(
            ctx.agentId,
            "stopped",
            "监督席位已停止，本轮监督检查没有运行；请重新启用监督席位后再让它接管协作。",
          );
        }
        return;
      }
    }

    // 注意：这里不能提前标 ready。真正「监督可用」的证据是运行创建成功，
    // 提前标会让启动失败（会话 throw）后仍留下 available=true / ready。
    const now = Date.now();
    if (now - ctx.lastEnqueueTime < ctx.debounceMs) return;

    if (ctx.triggerCount >= ctx.maxTriggers) {
      // 额度用尽是配置层面的限制，必须显式说明，而不是让人以为监督还在看着。
      this.markUnavailable(
        ctx.agentId,
        "over_budget",
        `监督在本会话已达到触发上限（${ctx.maxTriggers} 次），后续变动不再自动检查。`,
      );
      this.notifyAvailability();
      return;
    }

    const isLast = ctx.triggerCount + 1 >= ctx.maxTriggers;
    const prompt = buildSupervisorPrompt(ctx.agentId, ctx.triggerCount + 1, isLast, ctx.maxTriggers);

    // 失败计数基线：enqueue 期间（同步事件 / 微任务里）收到的 run.failed
    // 会让这个计数变大，说明本次启动其实失败了。
    const failuresBefore = this.failureCount.get(ctx.agentId) ?? 0;
    try {
      const run = this.runManager.enqueue(ctx.agentId, prompt, sourceMessage, "supervisor");
      if (run && typeof (run as { id?: unknown }).id === "string") {
        this.activeSupervisorRuns.set(ctx.agentId, (run as { id: string }).id);
      }
    } catch (error: unknown) {
      // 同步启动失败：底层会话可能已把自己置成 running/starting，必须复位，
      // 否则监督席位表面「不可用」、内里一直卡在运行中，下一轮永远进不来。
      this.resetSupervisorSession(ctx.agentId);
      // 启动失败（会话不可用、运行时抛错）必须留下不可用状态，且不消耗额度：
      // 否则界面会一直显示「监督可用」，实际一次都没跑起来。
      this.markUnavailable(
        ctx.agentId,
        "start_failed",
        `监督启动失败：${error instanceof Error ? error.message : String(error)}。本轮监督检查没有运行。`,
      );
      this.notifyAvailability();
      return;
    }

    ctx.triggerCount += 1;
    ctx.lastEnqueueTime = now;
    // enqueue 正常返回不代表监督能跑：RunManager 可能在同步/微任务里就发出
    // run.failed（启动阶段失败），此时它已经把状态标成不可用。不能无条件再
    // 覆盖成 ready——这是「失败后又 ready」重复三轮的根因。
    // 只有「本次调用期间没有出现失败」才把状态拉回可用。
    const failed = (this.failureCount.get(ctx.agentId) ?? 0) !== failuresBefore;
    if (!failed) {
      this.markAvailable(ctx.agentId);
      this.notifyAvailability();
    }
  }

  /**
   * 监督配置存在但一个可触发的监督上下文都没有时，也要能查出「不可用」。
   * 由会话上下文在配置监督席位后主动调用一次。
   */
  reportUnconfigured(agentId: AgentId, reason: string): void {
    this.markUnavailable(agentId, "unconfigured", reason);
  }
}

/** 只有模式快照为 supervised 的链才触发监工；其他模式（含缺失快照）一律不触发。 */
function isSupervisedSnapshot(mode: InteractionMode | undefined): boolean {
  return mode === "supervised";
}

function hasAssignmentMarker(content: string, knownNames: ReadonlySet<string>): boolean {
  const pattern = new RegExp(assignmentPattern.source, "g");
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(content)) !== null) {
    if (knownNames.has(m[1].toLocaleLowerCase())) return true;
  }
  return false;
}

/**
 * Check for assignment markers, but exclude @user: for non-supervisor agents.
 *
 * When a regular digital employee includes @user: in its response, that is not
 * a closure signal and must not suppress the supervisor follow-up.
 *
 * @param content - Message content to check
 * @param knownNames - Set of known employee names
 * @param fromSupervisor - Whether the sender is the internal supervisor
 * @returns true if there's an assignment marker that should suppress triggers
 */
function hasAssignmentMarkerExcludingUserForNonSupervisor(
  content: string,
  knownNames: ReadonlySet<string>,
  fromSupervisor: boolean,
): boolean {
  const pattern = new RegExp(assignmentPattern.source, "g");
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(content)) !== null) {
    const mentionedName = m[1];
    if (mentionedName.toLocaleLowerCase() === "user" && !fromSupervisor) {
      continue;
    }
    if (knownNames.has(mentionedName.toLocaleLowerCase())) return true;
  }
  return false;
}

function buildSupervisorPrompt(agentId: AgentId, count: number, isLast: boolean, maxTriggers: number): string {
  if (isLast) {
    return (
      `[Supervisor Check #${count}/${maxTriggers} — FINAL]\n\n` +
      `This is your last automatic check for this conversation. ` +
      `If work was already assigned and is in progress, acknowledge it. ` +
      `If the overall task is done, conclude with @user: and a final summary. ` +
      `Do NOT assign new work — this is the final check.`
    );
  }

  return (
    `[Supervisor Check #${count}/${maxTriggers}]\n\n` +
    `Evaluate the current state of the conversation. ` +
    `If the overall task needs more work, assign tasks using an exact name from the available employees, such as @employee-name: . ` +
    `If all work is complete, conclude with @user: and a final summary.`
  );
}

export { MAX_TRIGGERS_PER_CONVERSATION, DEBOUNCE_MS };
