/**
 * 现在看板的定时轮询调度器（与聊天消息 / SSE 完全解耦）。
 *
 * 约定：
 * - 固定每 5 秒轮询 `/api/brain/now`，不依赖聊天流刷新，确保员工沉默时
 *   `已跑时长` 与 `距最后活动` 依然持续更新。
 * - 单次在途：上一轮未返回前不会并发叠发；手动刷新在空闲时立刻执行，
 *   若恰逢在途则登记一次立即补刷。
 * - 卸载时 dispose 清空所有定时器，不泄漏。
 */

export const NOW_POLL_INTERVAL_MS = 5_000;

export type NowPollReason = "poll" | "manual";

export type NowPollerTimers = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const defaultTimers: NowPollerTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class NowPoller {
  private readonly onPoll: (reason: NowPollReason) => void;
  private readonly timers: NowPollerTimers;
  private readonly intervalMs: number;
  private timer: unknown = null;
  private started = false;
  private disposed = false;
  private inFlight = false;
  private activeToken = 0;
  private pendingManual = false;

  constructor(
    onPoll: (reason: NowPollReason) => void,
    intervalMs: number = NOW_POLL_INTERVAL_MS,
    timers: NowPollerTimers = defaultTimers,
  ) {
    this.onPoll = onPoll;
    this.intervalMs = Math.max(100, intervalMs);
    this.timers = timers;
  }

  /** 启动轮询：立即拉取首份快照，之后每 intervalMs 轮询一次。 */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.fire("poll");
  }

  /** 手动刷新：空闲时立即拉取并重置下次 5 秒计时；在途时记录一次补刷。 */
  refreshNow(): void {
    if (this.disposed) return;
    this.started = true;
    if (this.inFlight) {
      this.pendingManual = true;
      return;
    }
    this.clearTimer();
    this.fire("manual");
  }

  /** 由取回回调在发起请求前调用，返回本次请求的令牌。 */
  onFetchStarted(): number {
    this.inFlight = true;
    this.activeToken += 1;
    return this.activeToken;
  }

  /** 由取回回调在请求结束（成功/失败/取消）时调用，安排下一轮 5 秒轮询。 */
  onFetchSettled(token: number): void {
    if (token !== this.activeToken) return;
    this.inFlight = false;
    if (this.disposed) return;
    if (this.pendingManual) {
      this.pendingManual = false;
      this.fire("manual");
      return;
    }
    this.scheduleNext();
  }

  /** 卸载时清理所有定时器。 */
  dispose(): void {
    this.disposed = true;
    this.pendingManual = false;
    this.clearTimer();
  }

  private fire(reason: NowPollReason): void {
    if (this.disposed) return;
    this.onPoll(reason);
    // 防御：若调用方同步返回且未调用 onFetchStarted/Settled，仍继续排下一轮。
    if (!this.inFlight && !this.disposed && this.timer === null) {
      this.scheduleNext();
    }
  }

  private scheduleNext(): void {
    if (this.disposed || this.inFlight) return;
    this.clearTimer();
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.fire("poll");
    }, this.intervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** 响应代次护栏：较旧请求的晚到响应不得覆盖较新快照。 */
export class NowFetchGeneration {
  private current = 0;

  next(): number {
    this.current += 1;
    return this.current;
  }

  isCurrent(generation: number): boolean {
    return generation === this.current;
  }
}
