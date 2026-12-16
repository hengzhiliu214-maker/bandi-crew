import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AgentConfig, AgentState, Conversation, Workspace } from "../shared/types.ts";
import {
  computeLiveSeconds,
  findMissingLookupTargets,
  formatClockTime,
  formatIdleDuration,
  formatNowDuration,
  formatStuckThreshold,
  normalizeNowSnapshot,
  resolveOutcomeBadge,
  resolvePhaseBadge,
  resolveSeatLabel,
  resolveTaskSummary,
  resolveWorkspaceLabel,
  type NowContextLookup,
  type NowRow,
  type NowSnapshot,
} from "./now-panel-model.ts";
import { NOW_POLL_INTERVAL_MS, NowFetchGeneration, NowPoller } from "./now-panel-poller.ts";

export type NowPanelProps = {
  workspaces: readonly Workspace[];
  conversationsByWorkspace: Readonly<Record<string, readonly Conversation[]>>;
  currentWorkspaceId: string;
  currentWorkspaceAgents: readonly AgentState[];
  currentTaskSummaries: Readonly<Record<string, string>>;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
};

type CachedMetadata = {
  workspacesById: Record<string, string>;
  conversationsByWorkspace: Record<string, Record<string, string>>;
  agentsByWorkspace: Record<string, Record<string, string>>;
};

export type NowPanelContentProps = {
  snapshot: NowSnapshot | null;
  receivedAtMs: number;
  nowMs: number;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refreshError: string | null;
  lookup: NowContextLookup;
  onManualRefresh: () => void;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
};

/** 纯展示视图，便于在单元测试与 SSR 环境直接验证渲染语义。 */
export function NowPanelContent(props: NowPanelContentProps) {
  const { snapshot, receivedAtMs, nowMs, loading, refreshing, error, refreshError, lookup } = props;
  const running = snapshot?.running ?? [];
  const recentAbnormal = snapshot?.recentAbnormal ?? [];
  const stuckCount = running.filter((row) => row.stuck).length;
  const stuckThresholdText = formatStuckThreshold(snapshot?.stuckAfterMs ?? 300_000);

  return (
    <div className="nowPanel" aria-label="现在看板">
      <div className="nowPanelMeta">
        <span>在跑 {running.length}</span>
        <span>近 1 小时异常 {recentAbnormal.length}</span>
        {stuckCount > 0 ? <span className="nowMetaStuck">卡住 {stuckCount}</span> : null}
        {(snapshot?.pendingCards ?? []).length > 0 ? (
          <span className="nowMetaPending">待裁定 {(snapshot?.pendingCards ?? []).length}</span>
        ) : null}
        <span className="nowMetaTime">
          {snapshot ? `更新于 ${formatClockTime(snapshot.generatedAt)} · 每 5 秒轮询` : "每 5 秒轮询"}
        </span>
        {refreshing ? <span className="graphRefreshing">刷新中…</span> : null}
        <button
          type="button"
          className="graphRefreshBtn"
          onClick={props.onManualRefresh}
          title="立即拉取最新实时状态"
        >
          刷新
        </button>
      </div>

      {refreshError ? <div className="graphRefreshError">{refreshError}</div> : null}

      <div className="nowPanelScroll">
        {loading && !snapshot ? (
          <div className="nowStateBox">正在读取实时任务…</div>
        ) : error && !snapshot ? (
          <div className="nowStateBox error">
            <strong>{error}</strong>
            <span>每 5 秒会自动重试，也可以点击右上角「刷新」。</span>
          </div>
        ) : (
          <>
            {(snapshot?.pendingCards ?? []).length > 0 ? (
              <section className="nowSection" aria-label="待裁定阶段">
                <div className="nowSectionHead">
                  <strong>待裁定（{(snapshot?.pendingCards ?? []).length}）</strong>
                  <span className="nowSectionHint">需 Muse 裁定后才能续派</span>
                </div>
                <div className="nowRowList">
                  {(snapshot?.pendingCards ?? []).map((card) => (
                    <div className="nowPendingCard" key={card.stage} role="status">
                      <div className="nowPendingHead">
                        <strong>{card.stage}</strong>
                        <span className="nowPendingBadge">{card.acknowledgedAt ? "已签收·待裁定" : "待裁定"}</span>
                      </div>
                      {card.reasons.length > 0 ? (
                        <div className="nowPendingReasons">
                          {card.reasons.map((reason, index) => (
                            <span className="nowPendingReason" key={index}>{reason}</span>
                          ))}
                        </div>
                      ) : null}
                      <div className="nowPendingMeta">
                        <span>轮次 {card.rounds.used}/{card.rounds.limit}</span>
                        <span>探针 {card.probes.used}/{card.probes.limit}</span>
                        {card.triggeredAt ? <span>待决于 {formatClockTime(card.triggeredAt)}</span> : null}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="nowSection" aria-label="在跑任务">
              <div className="nowSectionHead">
                <strong>在跑任务（{running.length}）</strong>
                <span className="nowSectionHint">跨工作区实时汇总</span>
              </div>
              {running.length === 0 ? (
                <div className="nowEmptyCard" role="status">
                  <strong>现在没有在跑的任务</strong>
                  <span>
                    {recentAbnormal.length === 0
                      ? "近 1 小时也无异常记录，看板每 5 秒自动刷新。"
                      : "下方仅保留近 1 小时内的异常结束记录。"}
                  </span>
                </div>
              ) : (
                <div className="nowRowList">
                  {running.map((row) => (
                    <NowRunningRowCard
                      key={`${row.workspaceId}:${row.conversationId}:${row.runId}`}
                      row={row}
                      receivedAtMs={receivedAtMs}
                      nowMs={nowMs}
                      stuckThresholdText={stuckThresholdText}
                      lookup={lookup}
                      onOpenConversation={props.onOpenConversation}
                    />
                  ))}
                </div>
              )}
            </section>

            {recentAbnormal.length > 0 ? (
              <section className="nowSection" aria-label="近 1 小时异常">
                <div className="nowSectionHead">
                  <strong>近 1 小时异常（{recentAbnormal.length}）</strong>
                  <span className="nowSectionHint">仅含失败与取消</span>
                </div>
                <div className="nowRowList">
                  {recentAbnormal.map((row) => (
                    <NowAbnormalRowCard
                      key={`${row.workspaceId}:${row.conversationId}:${row.runId}`}
                      row={row}
                      lookup={lookup}
                      onOpenConversation={props.onOpenConversation}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function NowRunningRowCard(props: {
  row: NowRow;
  receivedAtMs: number;
  nowMs: number;
  stuckThresholdText: string;
  lookup: NowContextLookup;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  const { row, receivedAtMs, nowMs, stuckThresholdText, lookup } = props;
  const seatLabel = resolveSeatLabel(row, lookup);
  const workspaceLabel = resolveWorkspaceLabel(row, lookup);
  const summary = resolveTaskSummary(row, lookup);
  const phaseBadge = resolvePhaseBadge(row);
  // A pending tool stays open while the user decides or cancellation settles.
  const executingTool = row.toolRunning && phaseBadge.tone === "tool";
  const liveElapsed = computeLiveSeconds(row.elapsedSeconds, receivedAtMs, nowMs, true);
  const liveIdle = computeLiveSeconds(row.idleSeconds, receivedAtMs, nowMs, true);
  const canNavigate = Boolean(row.workspaceId && row.conversationId);

  return (
    <article className={`nowCard${row.stuck ? " stuck" : ""}${executingTool ? " toolRunning" : ""}`}>
      <div className="nowCardHead">
        <span
          className={`nowStatusDot${row.stuck ? " stuck" : executingTool ? " tool" : ` tone-${phaseBadge.tone}`}`}
          aria-hidden="true"
        />
        <strong className="nowSeatName" title={seatLabel}>{seatLabel}</strong>
        <span className="nowWorkspaceTag" title={`工作区：${workspaceLabel}`}>{workspaceLabel}</span>
        <div className="nowBadgeGroup">
          {row.stuck ? (
            <span
              className="nowStuckBadge"
              title={`已超过 ${stuckThresholdText} 无真实进展且无工具执行`}
            >
              卡住
            </span>
          ) : null}
          {executingTool ? (
            <span className="nowToolBadge active" title="当前有工具正在执行，长工具不计为卡住">
              工具进行中
            </span>
          ) : (
            <span className={`nowPhaseBadge tone-${phaseBadge.tone}`}>
              {phaseBadge.label}
            </span>
          )}
        </div>
      </div>

      <div className="nowSummary" title={summary}>{summary}</div>

      <dl className="nowMetrics">
        <div className="nowMetricItem">
          <dt>模型</dt>
          <dd className="nowMetricMono" title={row.model ?? "尚未上报模型"}>{row.model ?? "未知"}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>已跑时长</dt>
          <dd className="nowMetricNum">{formatNowDuration(liveElapsed)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>距最后活动</dt>
          <dd className={`nowMetricNum${row.stuck ? " stuck" : ""}`}>{formatIdleDuration(liveIdle)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>工具状态</dt>
          <dd className={executingTool ? "nowMetricToolActive" : "nowMetricMuted"}>
            {executingTool ? "进行中" : row.toolRunning ? phaseBadge.label : "空闲"}
          </dd>
        </div>
      </dl>

      {canNavigate ? (
        <div className="nowCardFoot">
          <button
            type="button"
            className="nowLocateBtn"
            onClick={() => props.onOpenConversation(row.workspaceId, row.conversationId)}
          >
            定位会话
          </button>
        </div>
      ) : null}
    </article>
  );
}

function NowAbnormalRowCard(props: {
  row: NowRow;
  lookup: NowContextLookup;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  const { row, lookup } = props;
  const seatLabel = resolveSeatLabel(row, lookup);
  const workspaceLabel = resolveWorkspaceLabel(row, lookup);
  const summary = resolveTaskSummary(row, lookup);
  const outcomeBadge = resolveOutcomeBadge(row.outcome);
  const canNavigate = Boolean(row.workspaceId && row.conversationId);

  return (
    <article className={`nowCard abnormal tone-${outcomeBadge.tone}`}>
      <div className="nowCardHead">
        <span className={`nowStatusDot abnormal-${outcomeBadge.tone}`} aria-hidden="true" />
        <strong className="nowSeatName" title={seatLabel}>{seatLabel}</strong>
        <span className="nowWorkspaceTag" title={`工作区：${workspaceLabel}`}>{workspaceLabel}</span>
        <div className="nowBadgeGroup">
          <span className={`nowOutcomeBadge tone-${outcomeBadge.tone}`}>{outcomeBadge.label}</span>
        </div>
      </div>

      <div className="nowSummary" title={summary}>{summary}</div>
      {row.reason ? <div className="nowReason" title={row.reason}>{row.reason}</div> : null}

      <dl className="nowMetrics">
        <div className="nowMetricItem">
          <dt>模型</dt>
          <dd className="nowMetricMono" title={row.model ?? "尚未上报模型"}>{row.model ?? "未知"}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>已跑时长</dt>
          <dd className="nowMetricNum">{formatNowDuration(row.elapsedSeconds)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>距最后活动</dt>
          <dd className="nowMetricNum">{formatIdleDuration(row.idleSeconds)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>工具状态</dt>
          <dd className="nowMetricMuted">{row.toolRunning ? "进行中" : "已结束"}</dd>
        </div>
      </dl>

      {canNavigate ? (
        <div className="nowCardFoot">
          <button
            type="button"
            className="nowLocateBtn"
            onClick={() => props.onOpenConversation(row.workspaceId, row.conversationId)}
          >
            查看会话
          </button>
        </div>
      ) : null}
    </article>
  );
}

function NowPanelView(props: NowPanelProps) {
  const [snapshot, setSnapshot] = useState<NowSnapshot | null>(null);
  const [receivedAtMs, setReceivedAtMs] = useState<number>(() => Date.now());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [extraMeta, setExtraMeta] = useState<CachedMetadata>({
    workspacesById: {},
    conversationsByWorkspace: {},
    agentsByWorkspace: {},
  });

  const snapshotRef = useRef<NowSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const generationRef = useRef(new NowFetchGeneration());
  const controllerRef = useRef<AbortController | null>(null);
  const pollerRef = useRef<NowPoller | null>(null);
  const attemptedMetaRef = useRef({
    workspaceIds: new Set<string>(),
    agentKeys: new Set<string>(),
    conversationKeys: new Set<string>(),
  });

  const fetchSnapshot = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = generationRef.current.next();
    const token = pollerRef.current?.onFetchStarted() ?? 0;
    setRefreshing(true);
    try {
      const response = await fetch("/api/brain/now", { signal: controller.signal });
      if (!response.ok) throw new Error(`实时看板请求失败（${response.status}）`);
      const parsed = normalizeNowSnapshot(await response.json());
      if (!parsed) throw new Error("实时看板返回格式异常");
      if (controller.signal.aborted || !generationRef.current.isCurrent(generation)) return;
      const now = Date.now();
      setSnapshot(parsed);
      setReceivedAtMs(now);
      setNowMs(now);
      setError(null);
      setRefreshError(null);
    } catch (fetchError: unknown) {
      if ((fetchError as { name?: string }).name === "AbortError") return;
      if (!generationRef.current.isCurrent(generation)) return;
      if (!snapshotRef.current) setError("现在看板暂时无法加载");
      else setRefreshError("最近一次轮询失败，已保留上一份状态。");
    } finally {
      pollerRef.current?.onFetchSettled(token);
      if (generationRef.current.isCurrent(generation)) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // 独立 5 秒轮询，不依赖聊天消息或会话切换。
  useEffect(() => {
    const poller = new NowPoller(() => {
      void fetchSnapshot();
    }, NOW_POLL_INTERVAL_MS);
    pollerRef.current = poller;
    poller.start();
    return () => {
      poller.dispose();
      pollerRef.current = null;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [fetchSnapshot]);

  // 有在跑任务时每秒推进本地显示时钟，使员工沉默期间数字也持续走动，每 5 秒由轮询校准。
  const hasRunning = (snapshot?.running.length ?? 0) > 0;
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const lookup = useMemo<NowContextLookup>(() => {
    const workspacesById: Record<string, string> = { ...extraMeta.workspacesById };
    for (const workspace of props.workspaces) {
      if (workspace.id && workspace.name) workspacesById[workspace.id] = workspace.name;
    }

    const conversationsByWorkspace: Record<string, Record<string, string>> = {};
    for (const [workspaceId, convMap] of Object.entries(extraMeta.conversationsByWorkspace)) {
      conversationsByWorkspace[workspaceId] = { ...convMap };
    }
    for (const [workspaceId, conversations] of Object.entries(props.conversationsByWorkspace)) {
      const target = conversationsByWorkspace[workspaceId] ?? {};
      for (const conversation of conversations) {
        if (conversation.id && conversation.name) target[conversation.id] = conversation.name;
      }
      conversationsByWorkspace[workspaceId] = target;
    }

    const agentsByWorkspace: Record<string, Record<string, string>> = {};
    for (const [workspaceId, agentMap] of Object.entries(extraMeta.agentsByWorkspace)) {
      agentsByWorkspace[workspaceId] = { ...agentMap };
    }
    if (props.currentWorkspaceId) {
      const currentMap = agentsByWorkspace[props.currentWorkspaceId] ?? {};
      for (const agent of props.currentWorkspaceAgents) {
        if (agent.id && agent.label) currentMap[agent.id] = agent.label;
      }
      agentsByWorkspace[props.currentWorkspaceId] = currentMap;
    }

    return {
      workspacesById,
      conversationsByWorkspace,
      agentsByWorkspace,
      taskSummaryByRunId: { ...props.currentTaskSummaries },
    };
  }, [
    extraMeta,
    props.workspaces,
    props.conversationsByWorkspace,
    props.currentWorkspaceId,
    props.currentWorkspaceAgents,
    props.currentTaskSummaries,
  ]);

  // 跨工作区或新派活会话出现未知 ID 时，按需补拉一次工作区/席位/会话名称。
  useEffect(() => {
    if (!snapshot) return;
    const allRows = [...snapshot.running, ...snapshot.recentAbnormal];
    if (allRows.length === 0) return;
    const missing = findMissingLookupTargets(allRows, lookup, attemptedMetaRef.current);
    if (
      missing.missingWorkspaceIds.length === 0
      && missing.agentWorkspaceIds.length === 0
      && missing.conversationWorkspaceIds.length === 0
    ) {
      return;
    }
    let cancelled = false;
    if (missing.missingWorkspaceIds.length > 0) {
      for (const workspaceId of missing.missingWorkspaceIds) {
        attemptedMetaRef.current.workspaceIds.add(workspaceId);
      }
      fetch("/api/workspaces")
        .then((response) => (response.ok ? response.json() as Promise<Workspace[]> : []))
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return;
          setExtraMeta((previous) => {
            const nextWorkspaces = { ...previous.workspacesById };
            for (const workspace of list) {
              if (workspace?.id && workspace?.name) nextWorkspaces[workspace.id] = workspace.name;
            }
            return { ...previous, workspacesById: nextWorkspaces };
          });
        })
        .catch(() => {});
    }
    for (const agentKey of missing.agentKeys) {
      attemptedMetaRef.current.agentKeys.add(agentKey);
    }
    for (const workspaceId of missing.agentWorkspaceIds) {
      fetch(`/api/agents?workspaceId=${encodeURIComponent(workspaceId)}`)
        .then((response) => (response.ok ? response.json() as Promise<AgentConfig[]> : []))
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return;
          setExtraMeta((previous) => {
            const nextMap = { ...(previous.agentsByWorkspace[workspaceId] ?? {}) };
            for (const agent of list) {
              if (agent?.id && agent?.name) nextMap[agent.id] = agent.name;
            }
            return {
              ...previous,
              agentsByWorkspace: { ...previous.agentsByWorkspace, [workspaceId]: nextMap },
            };
          });
        })
        .catch(() => {});
    }
    for (const convKey of missing.conversationKeys) {
      attemptedMetaRef.current.conversationKeys.add(convKey);
    }
    for (const workspaceId of missing.conversationWorkspaceIds) {
      fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/conversations`)
        .then((response) => (response.ok ? response.json() as Promise<Conversation[]> : []))
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return;
          setExtraMeta((previous) => {
            const nextMap = { ...(previous.conversationsByWorkspace[workspaceId] ?? {}) };
            for (const conversation of list) {
              if (conversation?.id && conversation?.name) nextMap[conversation.id] = conversation.name;
            }
            return {
              ...previous,
              conversationsByWorkspace: { ...previous.conversationsByWorkspace, [workspaceId]: nextMap },
            };
          });
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [snapshot, lookup]);

  const handleManualRefresh = useCallback(() => {
    pollerRef.current?.refreshNow();
  }, []);

  return (
    <NowPanelContent
      snapshot={snapshot}
      receivedAtMs={receivedAtMs}
      nowMs={nowMs}
      loading={loading}
      refreshing={refreshing}
      error={error}
      refreshError={refreshError}
      lookup={lookup}
      onManualRefresh={handleManualRefresh}
      onOpenConversation={props.onOpenConversation}
    />
  );
}

export const NowPanel = memo(NowPanelView);
