# UI 细节打磨审计（feature/ui-polish-20261217）

- 基线：生产 `687d6ae`；审计对象：`src/ui/styles.css`、`src/ui/App.tsx`、`src/ui/NowPanel.tsx`、`src/ui/QuotaPanel.tsx`、`src/ui/seat-tone.ts`。
- 方向（不可改）：石墨暖补色——深墨黑侧栏、纯白正文区、亮橙红主动作、席位识别色、状态色；不回灰纸底、不收成纯黑白。本次改动全部为 CSS（外加 0 处 JSX），未改逻辑、文案、版式结构，未加依赖。
- **行号一律指修复前基线的行号**（修复后文件有 ±数行位移）。
- 发现合计 **31**：高 6 / 中 13 / 低 12。
- 标注「已修」的共 16 条，其中 M11 / M12 与 M3 是同一批改动的重复计数，**去重后为 14 条独立改动**；这 14 条里 **11 条有可见效果**、3 条无可见效果（逐条见文末「复核更正」）。
- 未修：高 1（H6）+ 中 2（M1、M2）；低 12 条仅记录不动（含 2 条未核实）。

## 高

| # | 位置 | 问题 | 严重度 | 状态 |
|---|------|------|--------|------|
| H1 | styles.css:5651, 5830, 5907 | `--text-tertiary` 从未定义 → 声明在计算期失效。`.attachmentPreviewRemove` 背景失效后变成「白底白字」，附件预览条上的 × 删除按钮实际不可见；`.messageAttachmentFileSize`、`.attachmentFileChipMeta` 文字色退化为继承色。 | 高 | **已修**：三处改为 `var(--text-muted)` |
| H2 | styles.css:439, 547, 552, 4779 | `--subtext` 从未定义 → `.statusDot.runtimeMissing` 背景失效、`.agentStatusPill.runtimeMissing` / `.pillUnknown` 文字色退化为继承色（员工管理弹窗里可见）。 | 高 | **已修**：四处改为 `var(--text-muted)` |
| H3 | styles.css:3664 | `--text` 从未定义 → `.sidebarUtilityBtn:hover` / `.sidebarSettingsBtn:hover` 的 `color` 失效，hover 只有背景变化、文字色不受控。 | 高 | **已修**：改为 `var(--text-primary)` |
| H4 | styles.css:546 | `--shadow-border` 从未定义 → `.agentStatusPill.runtimeMissing` 的 `border-color` 失效（退化为 currentColor）。 | 高 | **已修**：改为 `var(--border)` |
| H5 | styles.css:8778-8779 | 深墨侧栏只给 `.connection.live` 写了覆盖规则；`.connection.offline`（296-300 的 error 配色）被 `.sidebar .connection`（同特异性、靠后）整体覆盖 → **「离线」与「连接中」在侧栏同色不可区分**，状态色丢失。 | 高 | **已修**：新增 `.sidebar .connection.offline`，用 `color-mix(in srgb, var(--error) 55%, white)` 提亮（沿用 8818 行既有写法，保证深底可读） |
| H6 | styles.css:1917, 2024, 5818, 5901, 7445, 8081, 8963 | 席位识别色被当语义色复用：`.markdown code` 与「工具执行中」状态用 `--seat-dsh`；本地路径链接、附件图标/文件名用 `--seat-antigravity`。席位色调色会连带改动代码块/工具/文件语义色，且 DSH 紫会出现在与 DSH 无关的内容上。 | 高 | **未修**：修它必须新增独立语义色 token（`--tone-tool` / `--tone-file` 之类）并定色，属配色决策，超出「只改 CSS、不硬编码新颜色」的窄修范围 |

## 中

| # | 位置 | 问题 | 严重度 | 状态 |
|---|------|------|--------|------|
| M1 | styles.css:427, 520-531, 2690-2693, 4130-4133, 4212-4214 **vs** 8077, 7393, 3177, 8891 | 「运行中」状态色两套：状态点/状态胶囊/@提及菜单/任务标签/时间轴用 `--warning`（琥珀），现在看板点/指令链点/会话运行点/消息状态胶囊用 `--running`（蓝）。同一状态两色，且琥珀与「取消中/等待审批」撞色。 | 中 | **未修**：统一到蓝还是琥珀是产品语义决策，改动会同时改变 5+ 处可见状态色 |
| M2 | styles.css:128-131, 404, 951, 1328, 2401, 2579, 3756, 4489, 4753, 4905, 4915, 5196, 5479 | disabled 透明度 7 档并存（0.45 / 0.5 / 0.55 / 0.6 / 0.65 / 0.7 / 0.75），且混着 `cursor: wait`（加载中）与 `not-allowed`（不可用）两类语义。 | 中 | **未修**：需先确认「加载中禁用」与「不可用禁用」是否分两档，统一值会同时影响两类语义 |
| M3 | styles.css:2946, 2955, 3086, 3094, 3221, 3332, 3337, 3632, 3606-3607, 5184-5192, 5602, 6691, 6754 | 活跃规则里的硬编码颜色绕过变量：行图标按钮 `#6f7882`/`#e7ebef`、工作区名 `#4d5660`/`#e9edf1`、行菜单 hover `#eef2f5`、重命名表单 `#fff`/`#cdd6df`、侧栏滚动条 `#cfd6dd`、删除规则按钮 hover `#fee2e2`/`#dc2626`、危险按钮 `#b42318`/`#912018`、附件预览条 `rgba(255,255,255,.35)`、列表 hover/选中 `#eef1f5`（与 `--bg-hover` 同值但绕过变量）。 | 中 | **已修**：全部换成既有 token（`--text-muted` / `--text-secondary` / `--bg-hover` / `--bg-surface` / `--border` / `--error` / `--error-subtle` / `--text-inverse`），危险按钮 hover 用 `color-mix(in srgb, var(--error) 80%, black)`；滚动条 thumb 改 token 并补 `:hover`（与消息区滚动条一致） |
| M4 | styles.css:6793 | `@media(min-width:900px) .sidebarBottom { margin: 0 12px !important }` 压过 8770 的 `margin: 0` → 底部「可观测/设置」比侧栏其它区块多缩进 12px，栅格左边缘不齐。 | 中 | **已修**：删掉该 `!important` 边距，统一由 8770 的 `margin: 0` 生效 |
| M5 | styles.css:397-401 **vs** 8805-8809 | `.agentRunning` 的 `background: rgba(18,23,33,.06)` 落在深墨底上不可见，`border-left: 3px solid var(--accent)` 又被 `.sidebar .compactAgents .agentButton { border: 0 }` 覆盖 → 运行中的员工行在侧栏没有任何底色（App.tsx:3326 运行中还不加 `selected`）。 | 中 | **已修**：新增 `.sidebar .compactAgents .agentButton.agentRunning { background: var(--nav-hover) }` |
| M6 | styles.css:8838 | 侧栏错误态状态点 `outline: 2px solid var(--error)`（#b52032）压在 #13161b 深底上，对比度约 2.8:1，错误态几乎看不出。 | 中 | **已修**：描边改 `color-mix(in srgb, var(--error) 55%, white)` |
| M7 | styles.css:7929, 8366, 7191, 8842 | 右侧面板三个页签的头部节奏不一致：`nowPanelMeta` 8px/14px + 有分隔线、`quotaHeader` 10px/14px + 无分隔线、`graphPanelMeta` 8px/16px，而内容区统一 16px → 同一面板内文字左边缘差 2px，额度页签头顶少一条分隔线。 | 中 | **已修**：`nowPanelMeta` 与 `quotaHeader/quotaEmpty` 统一 `8px 16px`，`.quotaHeader` 补 `border-bottom: 1px solid var(--border-light)`。`rightPanelHeader` 的 20px 未动（与 `conversationHeader` 共用一条规则，改动会波及正文头） |
| M8 | styles.css:7569-7587 | `.graphTabBtn` 只有基础态与 `.active`，缺 `:hover`；同排的 `.rightPanelTabBtn`（7894）、`.graphToggleBtn`（7112）都有。 | 中 | **已修**：补 `.graphTabBtn:hover`，与 `.rightPanelTabBtn:hover` 同写法 |
| M9 | styles.css:8367 | `.quotaHeader button`（刷新）无 hover 反馈，只有 `:disabled` 变色。 | 中 | **已修**：补 `:hover:not(:disabled) { text-decoration: underline }`（与 `.agentInstallLink:hover` 同一文本按钮写法，不引入新颜色） |
| M10 | styles.css:4087 | `.agentStack > span`（可观测页 25px 头像）用 `var(--radius-full)`（=4px）呈圆角方块，与其它圆形头像（TDesign Avatar）不一致。 | 中 | **已修**：改 `border-radius: 50%` |
| M11 | styles.css:5184-5192 | `.modalFooter button.dangerButton` 硬编码 `#b42318`/`#912018`，与 `--error`（#b52032）不是同一套红。 | 中 | **已修**（与 M3 同一批改动，不另计）：改 `var(--error)` + `color-mix` 加深 hover，文字改 `var(--text-inverse)` |
| M12 | styles.css:3605-3608 | `.rulesRemoveBtn:hover` 硬编码 `#fee2e2`/`#dc2626`，与同类删除按钮 `.removeBtn:hover`（4623-4626，走 `--error-subtle`/`--error`）写法与观感不一致。 | 中 | **已修**（与 M3 同一批改动，不另计）：对齐 `.removeBtn:hover` 的 token 写法。**已知代价**：`--error-subtle` 实为 `var(--bg-surface)`（白），hover 由「浅红底 + 红字」变为「白底 + 红字」，反馈强度减弱；仓库内没有浅红 token（`--warning-subtle` 是琥珀），按不新增颜色原则保持现状 |
| M13 | styles.css:3347, 3772-3775, 5871 | 三处焦点环不可见：`.rowRenameForm input:focus` 用 `--accent-border`（= `--border`，与常态边框几乎同色）；`.analysisRange select:focus` 的 `outline: 3px solid var(--accent-subtle)`（= `--bg-hover` 极浅）；`.attachmentControlTrigger:focus-visible` 用 `--accent-border`。键盘焦点基本看不出。 | 中 | **已修**：三处焦点色改 `var(--accent)` |

## 低

| # | 位置 | 问题 | 严重度 | 状态 |
|---|------|------|--------|------|
| L1 | styles.css:1000 / 5684；2594 / 5762 | `@keyframes fadeIn`、`toastFadeIn` 各定义两次，后者覆盖前者（`.emptyState`、`.interruptToast` 实际跑的是后一份定义）。 | 低 | 未修：重命名 key 属清理，且会改变现有动画表现 |
| L2 | styles.css:8312-8355 / 8508-8548 | `.nowPendingCard`、`.nowPendingHead`、`.nowPendingReasons` 重复定义两遍，前一份基本是死规则。 | 低 | 未修：删重复规则属重构，不改观感 |
| L3 | styles.css:2863, 2958, 3005, 3224, 3275；161, 263-271, 6637-6638, 6784-6787, 6962-6971, 6994, 7035 | 无引用类（`primaryNavButton`/`workspaceCard`/`workspaceGlyph`/`nestedConversations`/`navRow`，TSX 中 0 命中）与被后段 Graphite 层覆盖的死规则（含 TDesign 蓝焦点环 `rgba(0,82,217,.12)`、`#d54941` 等）。 | 低 | 未修：删除死规则不影响观感，但属清理范围，不在本次窄修内 |
| L4 | styles.css:23（引用处 548, 5971） | `--bg-sidebar: #fff` 与实际深墨侧栏语义不符，仍被 `.presetBadge`、`.agentStatusPill.runtimeMissing` 引用。 | 低 | 未修：改 token 会波及引用处观感，需一并确认 |
| L5 | styles.css:651-665, 4432-4445, 7170-7179 | 关闭按钮尺寸三套：预览面板 28px、弹窗 34px、指令链面板无固定尺寸（靠 `font-size:20px` + padding）。 | 低 | 未修：统一尺寸会改版式 |
| L6 | styles.css:8389-8391 | `.quotaCards [data-stale="true"] strong` 字号 18px→15px，陈旧态切换时数字行高跳动。 | 低 | 未修：属信息层级设计 |
| L7 | styles.css:628, 7161, 8380, 8846, 8990 | 面板标题字号 14 / 15 / 18 / 19 / 20px 并存（预览 14、指令链 15、额度 19、会话 18、弹窗/可观测 20）。 | 低 | 未修：统一标题阶梯属版式调整 |
| L8 | QuotaPanel.tsx:81 | DeepSeek 卡 `<section className="quotaCard" data-seat="dsh">` 缺 `data-stale`，其余三张卡都有 → 该卡在离线/陈旧时不置灰。 | 低 | 未修：补属性需要决定取值（`offline \|\| api.stale \|\| account.stale` 属逻辑判断），超出「只改 className」 |
| L9 | styles.css:5506-5516 | `.contextItemDelete` 仅在 `.contextItem:hover` 显现，无 `:focus-within`（同类 `.conversationMenuButton` 有）。 | 低 | **未核实**：未确认该类在 TSX 中是否仍被使用 |
| L10 | styles.css:69 | `--radius-full` 命名为 full 但值为 4px，被当「胶囊/圆点」半径使用（`.nowStatusDot`、`.taskStatus` 等靠尺寸夹紧才成圆）。 | 低 | 未修：改 token 值会全局改圆角 |
| L11 | styles.css:8837-8838 | 侧栏状态点 running 用 `outline:1px/offset 2px`，error 用 `outline:2px/offset 1px` 且 `border-radius:2px`，两态描边规格不一致。 | 低 | 未修：error 更粗更方疑似刻意强调 |
| L12 | — | 窄宽溢出：已抽查 `.messages`（`clamp` + 容器查询）、`.composer`、`.mentionMenu`/`.slashCommandMenu`/`.approvalModeMenu`（`min(x, 100%)`）、`.modalPanel`（`max-width: calc(100vw - 24px)`）、`.nowMetricItem dd`（省略号）、`.taskRowMain`（1040/700 两档断点）、`.permissionApprovalContent code`（`min(720px,55vw)` + 省略），未发现高置信溢出。 | 低 | **未核实**：未做真机/截图核验，也未逐条覆盖全部面板 |

## 附：席位色链路核对（无问题）

- `seat-tone.ts` 返回值（`codex` / `antigravity` / `claude-code` / `workbuddy` / `dsh` / `codebuddy`）与 `styles.css:8733-8738` 的 `[data-seat=…]` 映射、与 `--seat-*` 六个变量一一对应，无缺项。
- `QuotaPanel.tsx` 的 `data-seat` 取值（`codex` / `antigravity` / 硬编码 `workbuddy` / `dsh`）均能命中映射；`.quotaCard h3::before` 与 `--meter` 的 `var(--seat)` 不会落空。
- 未知 runtime 走 hash 兜底，落到 `tones` 五个值（不含 `codebuddy`），属既有设计，未改。

## 验证

- `npm run build`：**未能执行**。工作区没有 `node_modules`，`tsc` / `vite` 均不在 PATH（`sh: tsc: command not found`）。未执行 `npm install`（会拉依赖并跑 `postinstall`，超出本次范围）。
- 替代检查（已执行）：
  - `node` 脚本扫描 `src/ui/styles.css`：花括号配平为 0、无负深度；无被截断的声明（4 处多行声明为误报）。
  - 未定义变量复查：本次涉及的 `--subtext` / `--shadow-border` / `--text` / `--text-tertiary` 已全部消除；剩余未定义项 `--border-weak` / `--surface-subtle` / `--preview-width` / `--sidebar-resize-left` 均带 fallback 或由 App 内联写入，不受影响。
  - `git diff --check`：**上一轮是在改动中途跑的**（当时后续编辑与本审计文件都还没落盘），不能代表最终状态；本轮复核已在最终 diff 上重跑，结果见「复核更正」。
- 未做截图核验（未启动服务、未用隔离 Chrome），因此 H5 / M5 / M6 / M7 等观感类改动仅经 CSS 层叠推演，未经渲染确认。

## 复核更正（第二轮）

### 计数口径

- 原写「已修 16」是**条目计数**，不是可见效果数：M11、M12 与 M3 是同一批改动（危险按钮、删除规则按钮），属重复计数；去重后 **14 条独立改动**。
- 14 条里 **11 条有可见效果**，3 条无可见效果：

| 改动 | 可见效果 |
|------|----------|
| H1 `--text-tertiary` ×3 | 有：附件 × 按钮恢复灰底（此前白底白字不可见）、附件大小/元信息恢复 muted |
| H2 `--subtext` ×4 | 部分：仅 `.pillUnknown`（员工管理弹窗）可见；`.statusDot.runtimeMissing` 被侧栏 `--seat` 覆盖、`.agentStatusPill` 在侧栏 `display:none`，无可见效果 |
| H3 `--text` | 无：失效时退化为继承色（= 侧栏 `--nav-text`），改后显式 `--text-primary`（在 `.sidebarBottom` 作用域同样映射为 `--nav-text`），观感一致 |
| H4 `--shadow-border` | 无：`.agentStatusPill.runtimeMissing` 在侧栏与 compact 模式均隐藏 |
| H5 `.sidebar .connection.offline` | 有：离线恢复状态色 |
| M3 硬编码换 token（13 处） | 部分：行图标按钮色/hover、工作区名 hover、侧栏滚动条 thumb + 新增 hover、危险按钮、删除规则按钮可见；工作区名 `color`（被 `color: inherit` 覆盖）、重命名表单底色（#fff = `--bg-surface`）、附件预览条底色（白底上 `rgba(255,255,255,.35)` ≡ transparent）、`#eef1f5` 选中态（被深色侧栏规则覆盖）无可见效果；行菜单 hover 与重命名输入框边框仅 1–2 个色阶差异 |
| M4 `.sidebarBottom` 去 `!important` 边距 | 有 |
| M5 `.agentRunning` 侧栏底色 | 有 |
| M6 错误态状态点描边提亮 | 有 |
| M7 右栏头部内边距/分隔线 | 有 |
| M8 `.graphTabBtn:hover` | 有 |
| M9 `.quotaHeader button:hover` | 有 |
| M10 `.agentStack` 头像 50% | 有 |
| M13 焦点环 ×3 | 有 |

### 本轮复核小修（4 处，均在 `src/ui/styles.css`）

1. **额度页双横线**：上一轮给 `.quotaHeader` 加的 `border-bottom` 与首张 `.quotaCard` 的 `border-top` 紧贴成两条线。新增 `.quotaCards > .quotaCard:first-child { border-top: 0 }`，分隔线只留 `.quotaHeader` 那一条。
2. **M7 中宽区间（900–1180px）**：该断点里 `.nowPanelMeta { padding-inline: 10px }` 与额度/指令链页签的 16px 不齐，统一为 16px。**同时**把同断点的 `.nowPanelScroll { padding: 10px }` 改为 `10px 16px 18px`——理由：只改 meta 会让「现在看板」页签内部 meta(16) 与内容(10) 重新错位，等于回退上一轮修的内部对齐；保留纵向 10px 的压缩意图，只把横向统一到 16px。
3. **`black` 字面量**：上一轮新增的 `color-mix(in srgb, var(--error) 80%, black)` 引入硬编码颜色，改为 `color-mix(in srgb, var(--error) 80%, var(--text-primary))`（#121721，效果等价且不新增颜色）。
4. **`.rulesRemoveBtn:hover`**：`--error-subtle` 实为 `var(--bg-surface)`（白），hover 由浅红底退化为白底红字。仓库内**没有**浅红 token（`--warning-subtle` 是琥珀 `#fff5df`），按「不新增颜色」保持现状，已在 M12 行注明代价。

### `git diff --check` 陈述更正

- 上一轮在审计文件里写「`git diff --check`：无空白错误」，实际那次是在改动中途、且本文件尚未纳入版本控制时跑的，**不构成对最终状态的验证**；本轮已在最终 diff（含本文件）上重跑。
