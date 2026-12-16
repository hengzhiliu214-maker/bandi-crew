/**
 * 桌面/窄屏列宽统一规则：始终给聊天正文保留最小可操作宽度。
 * 侧栏 + 右侧面板 + 预览放不下时，优先保留聊天；右侧面板/预览转为浮层，
 * 而不是把正文挤到零或靠 min-width 制造横向滚动。
 */
export const CHAT_MIN_WIDTH = 400;
export const GRAPH_MIN_WIDTH = 280;
export const GRAPH_MAX_WIDTH = 460;
export const PREVIEW_MIN_COLUMN_WIDTH = 300;
export const PREVIEW_MAX_COLUMN_WIDTH = 760;
export const SIDEBAR_MIN_COLUMN_WIDTH = 220;
export const SIDEBAR_MAX_COLUMN_WIDTH = 288;
export const COMPACT_OVERLAY_MAX_WIDTH = 860;

export type PanelLayoutInput = {
  viewportWidth: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  graphPanelVisible: boolean;
  previewOpen: boolean;
  previewWidth: number;
};

export type PanelLayout = {
  compact: boolean;
  sidebarWidth: number;
  graphColumn: boolean;
  previewColumn: boolean;
  graphOverlay: boolean;
  previewOverlay: boolean;
  graphWidth: number;
  previewWidth: number;
  chatWidth: number;
  columns: string[];
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function resolvePanelLayout(input: PanelLayoutInput): PanelLayout {
  const viewportWidth = Number.isFinite(input.viewportWidth) ? Math.max(320, Math.round(input.viewportWidth)) : 1440;
  const compact = viewportWidth <= COMPACT_OVERLAY_MAX_WIDTH;
  const sidebar = input.sidebarCollapsed
    ? 0
    : Math.round(clamp(viewportWidth * 0.24, SIDEBAR_MIN_COLUMN_WIDTH, SIDEBAR_MAX_COLUMN_WIDTH));
  const graphDesired = Math.round(clamp(viewportWidth * 0.30, GRAPH_MIN_WIDTH, GRAPH_MAX_WIDTH));
  const previewDesired = Math.round(clamp(
    Number.isFinite(input.previewWidth) ? input.previewWidth : 420,
    PREVIEW_MIN_COLUMN_WIDTH,
    PREVIEW_MAX_COLUMN_WIDTH,
  ));

  if (compact) {
    // ≤860px 与 CSS 单列布局一致：侧栏在上，会话占满整行。
    return {
      compact: true,
      sidebarWidth: sidebar || input.sidebarWidth,
      graphColumn: false,
      previewColumn: false,
      graphOverlay: input.graphPanelVisible,
      previewOverlay: input.previewOpen,
      graphWidth: graphDesired,
      previewWidth: previewDesired,
      chatWidth: viewportWidth,
      columns: ["minmax(0, 1fr)"],
    };
  }

  let graphColumn = false;
  let graphWidth = 0;
  let graphOverlay = false;
  if (input.graphPanelVisible) {
    if (sidebar + graphDesired + CHAT_MIN_WIDTH <= viewportWidth) {
      graphColumn = true;
      graphWidth = graphDesired;
    } else {
      graphOverlay = true;
    }
  }

  let previewColumn = false;
  let previewWidth = 0;
  let previewOverlay = false;
  if (input.previewOpen) {
    const usedBeforePreview = sidebar + (graphColumn ? graphWidth : 0);
    if (usedBeforePreview + previewDesired + CHAT_MIN_WIDTH <= viewportWidth) {
      previewColumn = true;
      previewWidth = previewDesired;
    } else {
      previewOverlay = true;
    }
  }

  const columns = [input.sidebarCollapsed ? "0px" : `${sidebar}px`, "minmax(0, 1fr)"];
  if (graphColumn) columns.push(`${graphWidth}px`);
  if (previewColumn) columns.push(`${previewWidth}px`);
  const chatWidth = Math.max(0, viewportWidth - sidebar - (graphColumn ? graphWidth : 0) - (previewColumn ? previewWidth : 0));
  return {
    compact: false,
    sidebarWidth: sidebar,
    graphColumn,
    previewColumn,
    graphOverlay,
    previewOverlay,
    graphWidth,
    previewWidth,
    chatWidth,
    columns,
  };
}
