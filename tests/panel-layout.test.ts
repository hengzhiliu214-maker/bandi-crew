import test from "node:test";
import assert from "node:assert/strict";

import {
  CHAT_MIN_WIDTH,
  resolvePanelLayout,
} from "../src/ui/panel-layout.ts";

function layout(viewportWidth: number, extra: Partial<Parameters<typeof resolvePanelLayout>[0]> = {}) {
  return resolvePanelLayout({
    viewportWidth,
    sidebarCollapsed: false,
    sidebarWidth: 292,
    graphPanelVisible: true,
    previewOpen: false,
    previewWidth: 480,
    ...extra,
  });
}

test("桌面 900–1180 宽度：统一列宽规则，不再强制 1180，聊天始终保留最小宽度", () => {
  for (const width of [861, 899, 900, 920, 921, 1000, 1040, 1100, 1179, 1180]) {
    const result = layout(width);
    assert.ok(result.chatWidth >= CHAT_MIN_WIDTH, `${width}px 聊天宽度 ${result.chatWidth} 不得低于 ${CHAT_MIN_WIDTH}`);
    assert.equal(result.chatWidth + result.sidebarWidth + (result.graphColumn ? result.graphWidth : 0), width);
  }
  // 900px 仍可三栏：侧栏 220 + 右栏 280 + 正文 400。
  const at900 = layout(900);
  assert.equal(at900.graphColumn, true);
  assert.equal(at900.graphOverlay, false);
  assert.equal(at900.sidebarWidth, 220);
  assert.equal(at900.graphWidth, 280);
  assert.equal(at900.chatWidth, 400);
  assert.deepEqual(at900.columns, ["220px", "minmax(0, 1fr)", "280px"]);
  // 1000px：侧栏 240 + 右栏 300 + 正文 460，不再把正文挤没。
  const narrow = layout(1000);
  assert.equal(narrow.graphColumn, true);
  assert.equal(narrow.graphOverlay, false);
  assert.equal(narrow.chatWidth, 460);
  assert.deepEqual(narrow.columns, ["240px", "minmax(0, 1fr)", "300px"]);
  // 1100px：侧栏 264 + 右栏 330 + 正文 506。
  const wideEnough = layout(1100);
  assert.equal(wideEnough.graphColumn, true);
  assert.equal(wideEnough.graphOverlay, false);
  assert.equal(wideEnough.graphWidth, 330);
  assert.equal(wideEnough.chatWidth, 506);
  assert.deepEqual(wideEnough.columns, ["264px", "minmax(0, 1fr)", "330px"]);
});

test("预览同开：放不下时预览转浮层，不挤没正文", () => {
  const at1100 = layout(1100, { previewOpen: true, previewWidth: 480 });
  assert.equal(at1100.graphColumn, true);
  assert.equal(at1100.previewColumn, false);
  assert.equal(at1100.previewOverlay, true);
  assert.ok(at1100.chatWidth >= CHAT_MIN_WIDTH);

  const collapsed = layout(1100, { sidebarCollapsed: true, previewOpen: true, previewWidth: 480 });
  assert.equal(collapsed.graphColumn, true);
  assert.equal(collapsed.previewColumn, false, "0 + 330 + 480 + 400 = 1210 > 1100，预览仍转浮层");
  assert.equal(collapsed.previewOverlay, true);
  assert.ok(collapsed.chatWidth >= CHAT_MIN_WIDTH);
});

test("收起侧栏后只有放得下才保留双栏，且 900–1180 单栏宽度正确", () => {
  // 1400 - 420 - 480 - 460 = 40 不够；侧栏收起 0 + 420? graph 420 + preview 480 + 420 = 1320 <= 1400
  const collapsed = layout(1400, { sidebarCollapsed: true, previewOpen: true, previewWidth: 480 });
  assert.equal(collapsed.graphColumn, true);
  assert.equal(collapsed.previewColumn, true);
  assert.ok(collapsed.chatWidth >= CHAT_MIN_WIDTH);
  assert.equal(collapsed.sidebarWidth, 0);

  const small = layout(800, { sidebarCollapsed: false, previewOpen: true });
  // ≤860 属于紧凑单列模式，右侧面板/预览转浮层，与 CSS 单列一致
  assert.equal(small.compact, true);
  assert.equal(small.graphOverlay, true);
  assert.equal(small.previewOverlay, true);
  assert.equal(small.chatWidth, 800);
  assert.deepEqual(small.columns, ["minmax(0, 1fr)"]);
});

test("1440 宽屏默认单右栏不挤压正文；双开时预览可让位", () => {
  const normal = layout(1440);
  assert.equal(normal.sidebarWidth, 288);
  assert.equal(normal.graphColumn, true);
  assert.equal(normal.graphWidth, 432);
  assert.equal(normal.chatWidth, 720);
  const both = layout(1440, { previewOpen: true, previewWidth: 480 });
  assert.equal(both.graphColumn, true);
  assert.equal(both.previewColumn, false);
  assert.ok(both.chatWidth >= CHAT_MIN_WIDTH);
});
