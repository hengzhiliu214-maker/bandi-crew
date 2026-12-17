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

<a id="english"></a>

# Bandi Crew

**Your own AI crew. You assign, they deliver with proof.**

**English** · [中文](#bandi-crew--班底队)

> Early-version note: v0.1.0, repository https://github.com/hengzhiliu214-maker/bandi-crew ; no npm package or installer yet, run from source. Anything unconfirmed is explicitly marked "unconfirmed".

## The 30-second version

- **What is it?** An AI crew workbench you open in the browser on your own computer. You give a few AI helpers ("seats") their roles and hand out the work, then watch who is working, who is stuck and who is waiting on you; at the end you accept the result by what was actually left behind — files and records — not by an AI saying "done".
- **Who is it for?** Non-programmer creators, small merchants and one-person companies who want several AIs helping out without handing the final say to a black box.
- **What can you finish on day one?** Open the workbench on your computer, create a workspace, assign one small task to an AI seat and have another seat review it; you read the new files and records left in the workspace, then decide to wrap up or go one more round. (A few manual steps are still needed today — see below.)
- **Relationship to Orbit.** A derivative of [Orbit](https://github.com/kevinforge/orbit) by Kevin Forge (MIT, © 2026 Kevin Forge). Original copyright remains with Kevin Forge and the Orbit contributors; our changes and additions are also released under MIT, the original license text is kept, and upstream acknowledgement is in `NOTICE`. Not an official Orbit release and not endorsed by Kevin Forge.
- **AI participation.** Xiao Zhi (小志) is the initiator, product designer and maintainer, retaining final decisions, merge and release responsibility. AI seats have made substantive contributions to implementation, review, testing and documentation (Muse and DeepSeek-Harness appear as commit authors; Codex, CodeBuddy and others are recorded in commit messages). AI seats are contributors, not maintainers or accountable parties; see "Attribution and AI participation" at the end.

## Before you start: this is an early version

It is meant for non-programmers, but today's build is **not plug-and-play yet**: starting it means typing commands in a terminal, and you need at least one installed, logged-in AI tool (called a "local tool" below). If the command line is unfamiliar, ask a tech-savvy friend to set it up once using the folded install notes below; after that, everyday use is all in the browser.

**What you need today:**

- A computer with **Node.js 22.12 or newer** (22.0–22.11 is not enough; the build fails).
- **Today's source**: clone this repository, `git clone https://github.com/hengzhiliu214-maker/bandi-crew.git`, and have a tech-savvy friend start it with the folded notes at the end; there is no npm package or installer yet (normal development start does not need Bun; running the full build command `npm run build` requires Bun separately installed, otherwise it exits with an error).
- Don't install via the upstream command: `npm install -g @kevinforge/orbit` and `orbit` are upstream Orbit's old install route and **do not include Bandi Crew's changes** — don't treat them as this version's install guide.
- **At least one** locally installed and logged-in AI tool (the "local tool" column below); you don't need all six seats. On day one, start with OpenAI Codex, which has real test evidence.

**A seat = your AI helper; a local tool = the engine that actually does the work behind it.** Each seat uses your own account; Bandi Crew never logs in for you or stores extra passwords. The Quota tab borrows existing local login state to query balances online; anything missing is marked "needs login / not configured", never treated as zero. Tencent credit balance can only be read if the local machine has dsh credentials configured.

| Seat | Link status | Prepare before you start | Quota / account |
| --- | --- | --- | --- |
| OpenAI Codex | Day-one recommendation (tested) | Install and log in to Codex; adapter is built in | Your OpenAI/Codex account; the Quota tab shows its weekly window |
| Claude Code | Native link unconfirmed (past tests stopped at login) | Install and log in to Claude Code; adapter is built in | Your Claude account and quota |
| CodeBuddy | Unconfirmed | Install and log in to the CodeBuddy CLI separately (command in folded notes) | Your Tencent/CodeBuddy account; Tencent credits need local dsh credentials |
| DeepSeek Harness (dsh) | Unconfirmed | Install and log in to an ACP-capable dsh (version requirement in folded notes) | Your DeepSeek account or key; API balance and account balance are shown separately, never summed |
| WorkBuddy | Native link unconfirmed | Install the WorkBuddy desktop app (a separate seat from CodeBuddy) | Your WorkBuddy account; Tencent credits as above, needs local dsh credentials |
| Antigravity | Native link unconfirmed | Install and log in to Antigravity (`agy`, details in folded notes) | Your Google / Antigravity account; the Quota tab shows Gemini and Claude/GPT windows |

## Day-one script (5 steps, plain words)

**Before your first task:** on a new browser the approval mode defaults to **"Full access"** — the AI can act without asking you first. Manually switch it to **"Ask me"** before assigning anything.

1. **Open.** Start it with the folded notes at the end and visit `http://localhost:4317`.
2. **Make a home.** Pick a local folder as your workspace; name your AI helpers (seats) and choose which logged-in local tool each uses (one seat is fine; several can split the work).
3. **Assign.** In the conversation write `@SeatName: what you want done` — e.g. `@Writer: draft a 100-word opening for each of these three topics and cite sources`.
4. **Watch.** Look at the Now panel on the right: who is running, queued, stuck, or waiting for your approval or input. (Today the panel is read-only.)
5. **Check and decide.** Open the new or changed files in the workspace yourself and compare them with the output records to decide whether to wrap up or ask for more; you can also have another seat review. That is the full loop available in the browser today — assign, watch the Now panel, check the local files produced and decide whether to go another round.

**What the browser cannot do yet:** pending decision cards cannot be created, acknowledged or decided in the browser — they only work through local endpoints called by a tech-savvy friend; the Now panel only displays cards it receives. **Bottom line:** acknowledging only means "I saw it", not "it passed". Without a decision the stage will not dispatch its next round, but running tasks are not interrupted.

## Known limitations (one honest sentence)

- This is an early version: it starts from the command line (Node.js 22.12+ plus your own logged-in local tool), and the full build also needs Bun.
- A new browser defaults to "Full access"; switch it to "Ask me" before assigning tasks.
- There is no npm package or installer yet; run from this repository's source. The data directory is still `~/.orbit` (see below).
- Acknowledgement and decisions have no UI buttons and only work through local endpoints; the Now panel is read-only; some panel hints still show the development codename "Muse" as decision maker — the actual decision maker is you.
- Carrying context into a new conversation (checkpoints) is manual; the local service binds to loopback only with no account auth on its API — keep it off public networks.
- The Quota tab only borrows existing local login state to query balances online; it never logs in for you or stores extra passwords; Tencent credit queries depend on local dsh credentials.
- The native links for Claude Code, WorkBuddy and Antigravity are not verified yet; on day one start from the tested OpenAI Codex.

---

<details>
<summary><strong>For the friend helping with setup: install commands, version requirements and API notes</strong> (non-programmers can skip)</summary>

- **Node.js ≥ 22.12.0** (required by the Vite 8.1.3 build chain; 22.0–22.11 fails).
- **Start (frontend build only, no Bun needed)**: in the source root run `npm ci`, `npx vite build`, `npm run dev`, then open `http://localhost:4317`.
- **Full build `npm run build` needs Bun separately**: it runs `tsc --noEmit && vite build && node scripts/build-standalone.mjs`; without `bun` installed the script prints an error and calls `process.exit(1)`. Normal development start doesn't need it.
- **Do not use** upstream `npm install -g @kevinforge/orbit` / `orbit`: that is upstream Orbit (`b6ec17d` / v1.4.0) and does not include this version's 92 derivative commits.
- **Seats and local tools**: for non-programmers, a "seat" is an AI helper; each seat binds one logged-in local tool (runtime). Install notes:
  - Claude Code: install and log in to Claude Code; adapter built in.
  - OpenAI Codex: install and log in to Codex; adapter built in; real short-task tests exist, recommended on day one.
  - CodeBuddy: `npm install -g @tencent-ai/codebuddy-code` and log in; a separate seat from WorkBuddy.
  - DeepSeek Harness (dsh): needs an ACP-capable dsh (code comment requires `0.2.1-rc.3` or newer); quota reads the DeepSeek API Key / login account in local `~/.dsh/.credentials.yaml`.
  - WorkBuddy: install the WorkBuddy desktop app, which drives its bundled CLI.
  - Antigravity: install `agy` (on macOS, `~/.local/bin/agy` by default) and run `agy acp --login` in a terminal for your personal Google account.
- **Quota sources**: the Quota tab reads existing local login credentials and queries vendor APIs online; Tencent credits (CodeBuddy / WorkBuddy) are queried through dsh using `~/.dsh/.credentials.yaml`; without those credentials they cannot be read.
- **Decision cards and endpoints**: browser chat `@SeatName:` goes through `POST /api/messages` and does not create cards or stop the line; the Now panel only polls `GET /api/brain/now` read-only. Pending decision cards are currently created and advanced only via local endpoints: `POST /api/brain/gate/cards`, `POST /api/brain/gate/cards/:stage/ack`, `POST /api/brain/gate/cards/:stage/decisions`. The local API has no account auth and binds loopback only — never expose it publicly.
- **Hardcoded UI names**: some hints in `NowPanel.tsx` still read "pending Muse decision / owner: Muse (brain)"; Muse is a development codename — the actual decision maker is you.
- **Not yet renamed**: data still lives in `~/.orbit` and internal binaries and some UI copy still carry the Orbit name; the repository and product name are Bandi Crew.

</details>

## Attribution and AI participation

- Fact baseline: the v0.1.0 release commit on top of `687d6ae`, upstream base `b6ec17d` (Orbit v1.4.0); 92 derivative commits after `b6ec17d`, history preserved as-is.
- The existing 92 derivative commits have no uniform AI attribution trailers; AI participation appears mainly in commit author names and commit messages. Trailers are used from the v0.1.0 release commit onward. See [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md) and [AUTHORS](AUTHORS).
- `LICENSE` keeps the upstream text; upstream acknowledgement is in [NOTICE](NOTICE).

---

## 文档 / Docs

- [CONTRIBUTING.md](CONTRIBUTING.md) · [SUPPORT.md](SUPPORT.md) · [SECURITY.md](SECURITY.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [docs/RELEASE_NOTES_v0.1.0.md](docs/RELEASE_NOTES_v0.1.0.md) · [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md)
- [docs/DATA_DIRECTORY.md](docs/DATA_DIRECTORY.md) · [docs/TERMINOLOGY_AND_ROUTING.md](docs/TERMINOLOGY_AND_ROUTING.md)
- [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md) · [AUTHORS](AUTHORS) · [NOTICE](NOTICE) · [LICENSE](LICENSE)
