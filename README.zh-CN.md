# Bandi Crew · 班底队

**普通人自己的 AI 班底：派活、盯活、验活，你说了算。**
**Your own AI crew. You assign, they deliver with proof.**

**中文**（本页） · [English](#english)

> 早期版本说明：v0.1.0，仓库 https://github.com/hengzhiliu214-maker/bandi-crew ；尚无 npm 包与安装包，从源码启动。凡未确认处均明确标「未确认」。

---

## 30 秒看懂

- **是什么？** 一个在你电脑浏览器里打开的 AI 班底工作台。你给几个 AI 助手（这里叫「席位」）分好角色、把活派出去，然后看谁在干活、谁卡住了、谁在等你点头；最后凭「留下了哪些文件、留下了什么记录」验收，而不是只听一句「做完了」。
- **为谁？** 不会写代码的创作者、小商家、一人公司：想同时用几个 AI 帮忙，又不想把拍板权交给黑盒。
- **第一天能完成什么？** 在自己电脑上打开工作台、建一个工作区、给一个 AI 席位派一件小事，再让另一个席位复核；你直接看工作区里新留下的文件和记录，决定收工还是再来一轮。（今天还差几步手动操作，见下。）
- **和 Orbit 什么关系？** 基于 Kevin Forge 的 [Orbit](https://github.com/kevinforge/orbit)（MIT，© 2026 Kevin Forge）衍生开发。原版权归 Kevin Forge 与 Orbit 贡献者所有；我们的修改与新增同样按 MIT 发布，原有许可文本保留，上游致谢已写入 `NOTICE`。不是 Orbit 官方版本，也不代表 Kevin Forge 背书。
- **AI 参与了多少？** 小志是发起人、产品设计者和维护者，保留最终决定、合并与发布责任；实现、复核、测试、文档都有 AI 席位实质参与（提交记录里可见 Muse、DeepSeek-Harness，提交说明里记录了 Codex、CodeBuddy 等）。AI 席位是贡献者，不是维护者或责任方；详见文末「署名与 AI 参与」。

## 开始前先说实话：这是早期版本

定位是给非程序员的，但今天这一版**还没做到开箱即用**：启动要自己在终端敲命令，还要自备一个能登录使用的 AI 工具（下面叫「本地工具」）。如果你不熟命令行，最好请身边懂行的朋友照下方折叠的安装说明装一次；装好之后，日常使用都在浏览器里。

**现在你需要的基础：**

- 一台电脑，装有 **Node.js 22.12 或更高版本**（22.0–22.11 不够，构建会失败）。
- **今天的源码**：克隆本仓库 `git clone https://github.com/hengzhiliu214-maker/bandi-crew.git`，由懂行的朋友按文末折叠说明启动；尚无 npm 包与安装包（日常开发启动不需要 Bun；若执行完整构建命令 `npm run build`，必须另装 Bun，否则会直接报错退出）。
- 别用上游命令安装：`npm install -g @kevinforge/orbit` 与 `orbit` 是上游原版 Orbit 的旧安装方式，**不包含班底队的改动**，不要把它当成本版的安装说明。
- **至少一个**已安装并登录的本机 AI 工具（下面表格里的「本地工具」）；六个席位不用全装，首日推荐先试已有实测的 OpenAI Codex。

**席位 = 你的 AI 助手；本地工具 = 它在后台实际干活的引擎。** 每个席位用你自己的账号；Bandi Crew 不替你登录、不额外保存密码。额度页会借用本机已有的登录状态联网查询余额，查不到会标「需登录 / 未配置」，不当作 0。腾讯积分额度需要本机配置过 dsh 凭据才能查到。

| 席位 | 链路状态 | 开工前要准备什么 | 额度 / 账号 |
| --- | --- | --- | --- |
| OpenAI Codex | 首日推荐（已有实测） | 安装并登录 Codex；适配器已内置 | 你的 OpenAI/Codex 账号；额度页显示每周窗口余量 |
| Claude Code | 原生链路未确认（历史实测停在登录环节） | 安装并登录 Claude Code；适配器已内置 | 你的 Claude 账号与额度 |
| CodeBuddy | 未确认 | 另装并登录 CodeBuddy 命令行工具（安装命令见折叠说明） | 你的腾讯/CodeBuddy 账号；腾讯积分需本机有 dsh 凭据才能查到 |
| DeepSeek Harness（dsh） | 未确认 | 安装并登录支持本工作台的 dsh（版本要求见折叠说明） | 你的 DeepSeek 账号或密钥；API 余额与账号余额分开显示，不合计 |
| WorkBuddy | 原生链路未确认 | 安装 WorkBuddy 桌面应用（与 CodeBuddy 是两个独立席位） | 你的 WorkBuddy 账号；腾讯积分同上，需本机 dsh 凭据 |
| Antigravity | 原生链路未确认 | 安装并登录 Antigravity（`agy`，细节见折叠说明） | 你的 Google / Antigravity 账号；额度页显示 Gemini 与 Claude/GPT 窗口余量 |

## 第一天剧本（5 步，大白话）

**发第一条任务前先做这一步：** 新浏览器首次打开时，审批模式默认是「**完全批准**」——AI 可以不先问你直接动手。请先在界面上手动切到「**向我审批**」。

1. **打开。** 按文末折叠说明启动，浏览器访问 `http://localhost:4317`。
2. **安家。** 选一个本机文件夹当工作区；给 AI 助手（席位）起名字，挑它用哪个已登录的本地工具（只建一个也行，多个可以分工）。
3. **派活。** 在会话里写 `@席位名: 要它做的事`，比如 `@写作助手: 把这三个选题各写一段 100 字开头，标出出处`。
4. **盯活。** 看右边的「现在」面板：谁在跑、谁在排队、谁卡住了、谁在等你审批或补充信息。（该面板今天只读展示。）
5. **验活、拍板。** 直接打开工作区里新生成或改动的文件，对照产出记录决定收工还是再追问；也可以让另一个席位复核。今天在浏览器里能走完的就是这一闭环——派活、看「现在」面板、核对产出的本地文件并决定是否再派一轮。

**今天浏览器里还做不到的：**「待裁定卡」的建卡、签收与裁定目前没有浏览器按钮，只有懂行的朋友通过本机接口才能操作；「现在」面板只负责展示收到的卡。**底线：** 签收只表示「我看到了」，不等于放行；不裁定，这个阶段不会自动续派下一轮，但不会打断正在跑的任务。

## 已知限制（诚实一句）

- 这是早期版本：要从命令行起步（Node.js 22.12+ 加自备已登录的本地工具），完整构建另需 Bun。
- 新浏览器默认「完全批准」，发任务前必须手动切到「向我审批」。
- 还没有 npm 包与安装包；从本仓库源码启动。数据目录仍为 `~/.orbit`（见下）。
- 签收与裁定没有界面按钮，只支持本机接口；「现在」面板只读；面板里部分裁定提示仍写着开发代号「Muse」，实际拍板人是你自己。
- 换会话带上下文（检查点）要手动生成；本地服务只绑本机且接口没有账号鉴权，别暴露到公网。
- 额度页只借用本机已有登录状态联网查余额，不替你登录，也不额外保存密码；腾讯积分查询依赖本机已配置 dsh 凭据。
- Claude Code、WorkBuddy、Antigravity 的原生链路尚未验证通过；首日建议从已有实测的 OpenAI Codex 起步。

---

<details>
<summary><strong>给帮你装机的朋友看：安装命令、版本要求与接口说明</strong>（非程序员可跳过）</summary>

- **Node.js 要求 ≥ 22.12.0**（构建链 Vite 8.1.3 要求；22.0–22.11 会失败）。
- **启动（仅需前端构建，不需要 Bun）**：在源码根目录依次执行 `npm ci`、`npx vite build`、`npm run dev`，然后打开 `http://localhost:4317`。
- **完整构建 `npm run build` 另需 Bun**：该命令会执行 `tsc --noEmit && vite build && node scripts/build-standalone.mjs`；未安装 `bun` 时脚本会打印错误并 `process.exit(1)`。日常开发启动可不用它。
- **不要使用**上游 `npm install -g @kevinforge/orbit` / `orbit` 命令：那是上游原版 Orbit（`b6ec17d` / v1.4.0），不含本版 92 个衍生提交的改动。
- **席位与本地工具**：供非程序员阅读的「席位」指 AI 助手；一个席位绑定一个已登录的本地工具（运行时）。具体安装要点：
  - Claude Code：安装并登录 Claude Code，适配器已内置。
  - OpenAI Codex：安装并登录 Codex，适配器已内置；已有真实短单实测，首日推荐。
  - CodeBuddy：`npm install -g @tencent-ai/codebuddy-code` 并登录；与 WorkBuddy 是两个独立席位。
  - DeepSeek Harness（dsh）：需支持 ACP 的 dsh（代码注释要求 `0.2.1-rc.3` 及以上）；额度读取本机 `~/.dsh/.credentials.yaml` 里的 DeepSeek API Key / 登录账号。
  - WorkBuddy：安装 WorkBuddy 桌面应用，驱动其自带 CLI。
  - Antigravity：安装 `agy`（macOS 默认在 `~/.local/bin/agy`），在终端执行 `agy acp --login` 登录个人 Google 账号。
- **额度来源**：额度页读取本机已有登录凭据，向厂商接口联网查询余额；腾讯积分（CodeBuddy / WorkBuddy）通过 `~/.dsh/.credentials.yaml` 经 dsh 查询，未配置该凭据则查不到。
- **待裁定卡与接口**：浏览器聊天发 `@席位名:` 走 `POST /api/messages`，不会建卡也不会触发停线；「现在」面板只读轮询 `GET /api/brain/now`。待裁定卡目前仅支持本机接口创建与推进：`POST /api/brain/gate/cards`、`POST /api/brain/gate/cards/:stage/ack`、`POST /api/brain/gate/cards/:stage/decisions`。本机接口无账号鉴权，只绑本机，切勿暴露到公网。
- **界面写死的名称**：`NowPanel.tsx` 中部分提示写死「待 Muse 裁定 / 责任人：Muse（大脑）」，Muse 是开发代号，实际拍板人是你自己。
- **尚未改名**：数据目录仍为 `~/.orbit`，内部二进制与部分界面文案仍带 Orbit 名称；仓库与产品名为 Bandi Crew · 班底队。

</details>

## 署名与 AI 参与

- 事实基线：v0.1.0 基线 `687d6ae` 之上的发布提交，上游基线 `b6ec17d`（Orbit v1.4.0）；`b6ec17d` 之后共 92 个衍生提交，历史原样保留。
- 现有 92 个衍生提交未见统一的 AI 署名 trailer，AI 参与主要见于提交作者名与提交说明；自 v0.1.0 发布提交起启用 trailer。详见 [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md) 与 [AUTHORS](AUTHORS)。
- `LICENSE` 保留上游原文；上游致谢见 [NOTICE](NOTICE)。

---

## 文档

- [CONTRIBUTING.md](CONTRIBUTING.md) · [SUPPORT.md](SUPPORT.md) · [docs/RELEASE_NOTES_v0.1.0.md](docs/RELEASE_NOTES_v0.1.0.md) · [docs/DATA_DIRECTORY.md](docs/DATA_DIRECTORY.md) · [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md) · [AUTHORS](AUTHORS) · [NOTICE](NOTICE) · [LICENSE](LICENSE)
