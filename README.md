# IMApy

<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="IMApy：把 IMA 接进你的工作流。扫码登录，在网页里问，也能交给代码和 Agent 问；提供网页、后台、CLI、SDK、MCP 与 Skill。">
</p>

<p align="center">
  <a href="#三步跑起来">三步跑起来</a> ·
  <a href="docs/USAGE.md">使用指南</a> ·
  <a href="docs/ACCEPTANCE.md">哪些真实测过</a> ·
  <a href="CHANGELOG.md">更新记录</a>
</p>

**用网页、代码和 Agent 使用你自己的 IMA 知识库。** 扫码登录后就能提问、连续追问、切换模型，
并拿到逐条对应的引用。

> 当前是测试版 `0.10.0-beta.1`，还没有稳定版。本项目不是腾讯官方产品，
> IMA 网页变化、账号权限和登录过期都可能影响使用。

## 装一次，两种用法

<p align="center">
  <img src="assets/readme/overview.svg" width="100%" alt="本人扫码登录 IMA 网页端。同一个安装包既有问答页、后台、接口和备份，也有 CLI、SDK、MCP 和 Skill。">
</p>

以前的个人版和服务版已经合并，只有一个版本号、一个安装包和一个命令 `imapy`。

<p align="center">
  <img src="packages/ima-service/assets/readme/screenshots/ask.png" width="100%" alt="问答页：问题、带编号的回答和右侧来源，内容为合成数据">
</p>
<p align="center">
  <img src="packages/ima-service/assets/readme/screenshots/console.png" width="100%" alt="后台：服务状态、调度路线、账号和提问记录，内容为合成数据">
</p>

*两张截图里的问答、账号和数字都是合成数据。*

## 三步跑起来

需要 **Node.js 22**，macOS 或 Linux。Windows 见[安装与限制](docs/WINDOWS.md)。

**1. 安装。** 从[发布页](https://github.com/19Chris19/IMApy/releases/tag/v0.10.0-beta.1)下载全部附件，放在同一个目录：

```sh
shasum -a 256 -c SHA256SUMS
npm install --offline --ignore-scripts --omit=dev --no-audit --no-fund \
  --update-notifier=false --prefix "$HOME/.local/opt/imapy" \
  ./imapy-service-0.10.0-beta.1.tgz
export PATH="$HOME/.local/opt/imapy/node_modules/.bin:$PATH"
```

**2. 启动。** 终端会给出网页和后台的链接，默认只有本机能打开：

```sh
imapy start
```

**3. 跟着页面走。** 粘贴知识库链接，用微信扫码，试答一题，然后就可以提问。

安装不会自动登录、提问、下载浏览器或改动你的 Agent 配置。
已经在用旧版本的，登录和历史都留在原位置，见[从旧版本迁移](docs/USAGE.md#从旧版本迁移)。

## 交给代码和 Agent

命令行、SDK 和 MCP 可以不启动服务直接连接（直连方式尚未用真实 IMA 验证）：

```sh
imapy init --profile personal --json
imapy login --profile personal
imapy models --profile personal --json
imapy libraries --profile personal --json
imapy ask --profile personal --input /absolute/private/request.json --stream
```

提问的 JSON 怎么写，SDK、MCP 和 Skill 怎么接，都在[使用指南](docs/USAGE.md)。
接到自己的网站或机器人，见[网页、后台和 HTTP API](packages/ima-service/README.md)。

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 扫码登录和续期 | 本人扫码，登录信息加密存在本机；还没验证跨天自动续期 |
| 指定知识库问答 | 边生成边显示，可选账号实际可用的模型和快速／深度模式 |
| 连续追问 | 留在原来的 IMA 会话里，重启后也能接着问；原账号实在用不了才换 |
| 引用 | 按编号对应知识库资料和网页来源，不猜 |
| 多账号 | 一个就能用；多加几个会自动分配，出问题的先换下来 |
| 后台 | 一页看完服务状态、每个账号的情况和每个问题的去向 |
| 断线恢复和导出 | 先找回原任务，回答可以导出 |

**合并后的安装包已在 macOS 上用一个真实账号测过：** 扫码一次，网页、CLI、SDK 追问、MCP 和 Codex Skill 各问一题，都答完了。
真实 Agent／Skill 取材闭环仍待验收（只问过一题，没有核对原文）。
不启动服务的直连方式、多账号并发上限、Linux 真实账号和长期运行还没测。
逐项依据见[能力与验收范围](docs/ACCEPTANCE.md)，**正式使用前先自己验收**。

## 断线了，先把答案找回来

<p align="center">
  <img src="assets/readme/recovery.svg" width="100%" alt="先把问题存盘，再发给 IMA；断线后先找原来的答案，找到就用，没有才再问一次，总共最多发两次。">
</p>

*三张动图都是示意动画，非真实问答录像。系统开启“减少动态效果”时会静止显示。*

- **网页和接口**：断线后先回原来的会话找答案。确实没有，规则允许时才再问一次，一个问题总共最多发两次。
- **命令行和 SDK 直连**：不会自动重问。用原来的请求键读回同一个任务，不要换键重发。
- **不要把 Cookie、token、二维码或 profile 文件**发给 Agent，或贴进 Issue。

## 还不能做什么

材料全文读取、报告／PPT／播客、长期记忆和资料增删改都还没开放。文件上传只有本地规划，
[真实上传仍关闭](docs/UPLOADS.md)。其他限制见[已知限制](docs/KNOWN_LIMITATIONS.md)。

## 参与开发

**欢迎提交 Issue 和 Pull Request。** 安装反馈、可复现的问题、更清楚的说明都很有用，
先看[贡献指南](CONTRIBUTING.md)。使用 Node 22，先在仓库根目录执行：

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check:acceptance
npm run build
npm run pack:local
npm test
npm run check:release
```

再从仓库根目录执行服务目录的检查：

```sh
(cd packages/ima-service && npm ci --ignore-scripts --no-audit --no-fund && npm test)
```

依赖安装完成后，两组测试都只用合成数据，阻断真实 IMA，无需登录。

## 来源与许可

MIT。协议代码源于 [IMA QA Web Agent](https://github.com/19Chris19/ima-qa-web-agent)，
原始提交和文件摘要保留在 `docs/source-provenance.json`；依赖许可见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
