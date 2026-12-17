# 班底队｜安装、十分钟验收与自救

## 启动（二选一）

用维护者交付的本版归档和 SHA-256 核对，不能用同名上游 npm 包代替。macOS 用 `shasum -a 256 文件名`、`uname -m`。需要 Node.js ≥22.12.0（用 `node -v` 核对）与 npm；只编译独立程序时需要 Bun，实测 1.4.5，不推断最低版。

- 源码：在含 package-lock.json 的目录执行 **`npm start`**。它按锁重装本目录依赖、构建网页并前台运行。后续代码与依赖未变时可用 `npm run dev`。
- 同系统、同架构的 `*-portable.tgz`：解压到新目录，在里面执行 **`./bin/orbit`**。保留 bin、ui、runtime，含两套适配器与平台依赖。无需源码、全局 ACP、Bun 或 ORBIT_PACKAGE_ROOT。不能把便携包当作 npm 安装包。

只打开当前日志的回环地址，Ctrl+C 退出。默认数据在 ~/.orbit；试用请用新根。另开终端执行 `./node_modules/.bin/codex login`，便携版改用 `./runtime/node_modules/.bin/codex login`。本人授权后再验证。Claude Code、CodeBuddy、dsh、WorkBuddy 和 agy 分别按员工设置提示登录，不要求全部装齐。

## 空环境自动验收（macOS/Linux）

源码根执行 `npm run smoke:clean -- --source`，无需事先 npm ci。它复制源码到临时路径，用空 HOME、独立临时目录、独立数据根、空 npm 缓存和严格随机端口实跑 npm start。只借用本机 Node/npm，不传入厂商凭据、代理或全局适配器。原生构建后执行：

```sh
npm run package:portable
npm run smoke:clean -- output/*-portable.tgz
```

只传一个本次生成的归档。省略参数则直接搬迁 dist 三个子目录。校验网页脚本、空工作区、两套适配器真实路径、Codex CLI 版本、拒绝缺请求头的探活和无认证实跑。应显示 unauthenticated 而非绿色；退出时回收进程组、删除临时目录、重绑端口并报告耗时。全程不启浏览器。此项不是本人账号推理验收。

## 十分钟首单（另计本人实测）

1. 00–03 分：下载、核版、安装都计时；没有公开下载时标记“源码辅助”，不记公开安装通过。为不混入日常数据，在新的临时系统用户内执行 `export ORBIT_DATA_ROOT="$HOME/BandiTrialData" ORBIT_PORT=14317 ORBIT_STRICT_PORT=1`，再按上面任一路线启动。
2. 03–06 分：建空目录并选空白工作区。新建“验算员”选 Codex，启用并保存。本人登录，展开该员工点「验证回复」（会用一次额度）。只有默认模型准确回答本次随机短码才算通过。再刷新模型并确认所需型号。若用 Chrome 验收，使用独立临时配置目录和 `--use-mock-keychain`。
3. 06–08 分：新建普通会话，确认「向我审批」，选验算员。发送“只在当前工作区根目录新建 FIRST.txt，内容为 37×19+8 的十进制结果和一个换行。不要改其他文件。回复文件名和结果。”核对接收人与派送回执。审批出现时检查路径后只允许一次；未触发则记人工审批未测。向我审批仍保留已审定的 CodeBuddy 一次性策略；记录见现在面板。
4. 08–10 分：刷新后核对回复和工作区。在工作区终端执行 `node -e 'const f=require("node:fs"); require("node:assert/strict").deepEqual(f.readdirSync("."),["FIRST.txt"]); if(!f.readFileSync("FIRST.txt").equals(Buffer.from("711\n"))) process.exit(1); console.log("PASS")'`。未见 PASS、仅已送达或超时分开记录。退出服务与浏览器，注销试用账号，移除本次临时系统用户及其数据。

## 失败自救

- Node 过旧：安装符合版本的 LTS，重开终端。依赖失败：查 `npm config get registry`、网络和 `node -p process.arch`，保留锁文件，重跑 npm start。缺 Bun 只影响完整构建。
- 白页或适配器缺失：核对 ui/index.html、runtime/node_modules/.bin 及平台，排除旧的 ORBIT_DIST_UI、ORBIT_UI_DIR、CODEX_ACP_PATH、CLAUDE_ACP_PATH 环境覆盖，重新解压完整包。
- 端口占用：用 `ORBIT_PORT=14318 npm start` 换端口。数据根锁冲突先核持有进程，改用全新数据目录；不删锁或原数据。
- 只找到命令：不是登录成功。未认证按席位提示登录；超时或不可用时检查同一用户的 CLI、网络、模型权限和额度，然后重新检测并再次验证回复。默认模型通过不等于特定员工首选模型已通过。
