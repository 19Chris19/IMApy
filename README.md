# IMApy

<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="IMApy：把 IMA 接进你的工作流。自己扫码登录，然后用代码提问、追问、拿到引用；提供 SDK、CLI、MCP 与 Skill。">
</p>

<p align="center">
  <a href="#选哪个版本">两个版本</a> ·
  <a href="docs/USAGE.md">使用指南</a> ·
  <a href="docs/ACCEPTANCE.md">哪些真实测过</a> ·
  <a href="CHANGELOG.md">更新记录</a>
</p>

**用代码和 Agent 使用你自己的 IMA 知识库。** 可扫码直连个人账号，也可连接自己部署的 IMApy 服务，
提问、连续追问、切换模型，并拿到逐条对应的引用。

> **一个仓库，两个版本，各有各的版本号。** 都还是测试阶段，没有稳定版。本项目不是腾讯官方 SDK。
> IMA 网页变化、账号权限和登录过期都可能影响使用。

## 选哪个版本

<p align="center">
  <img src="assets/readme/editions.svg" width="100%" alt="个人版和服务版共用 ima-core 与 ima-login。个人版提供 SDK、CLI、MCP、Skill；服务版提供问答页、后台、接口和备份。">
</p>

| | 个人版 | 服务版 |
| --- | --- | --- |
| 当前版本 | [`0.1.0-alpha.3`](https://github.com/19Chris19/IMApy/releases/tag/v0.1.0-alpha.3) | [`0.9.0-beta.1`](https://github.com/19Chris19/IMApy/releases/tag/service-v0.9.0-beta.1) |
| 发布标签 | `v…`，下一版起改为 `personal-v…` | `service-v…` |
| 适合 | 自己用，或给自己的 Agent 用 | 给网站、团队或其他程序提供问答 |
| 账号 | 一个 | 多个，自动分配，出错换路 |
| 怎么拿 | [安装包](https://github.com/19Chris19/IMApy/releases/tag/v0.1.0-alpha.3)，按下面三步安装 | [安装包](https://github.com/19Chris19/IMApy/releases/tag/service-v0.9.0-beta.1)，按[服务版说明](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-beta.1/packages/ima-service/README.md)安装 |
| 现在的状态 | **已发布的包扫码会失败**，修好的 `0.1.0-beta.1` 正在验收 | 上一版 `0.9.0-alpha.7` 在一台 macOS 主机上用三个真实账号测过提问和追问，本版改动只用合成数据测过；多账号并发上限、Linux 真实账号和长期运行还没测，**正式使用前先自己验收** |
| 更新记录 | [CHANGELOG](CHANGELOG.md) | [服务版 CHANGELOG](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-beta.1/packages/ima-service/CHANGELOG.md) |

两个连接模式共用 SDK、CLI、MCP 和 Skill。下面是直连的安装步骤，自建服务的令牌配置见[使用指南](docs/USAGE.md#连接自己的-imapy-服务)。

## 个人版：三步跑起来

> 已发布的 `v0.1.0-alpha.3` 目前扫码会失败：IMA 官网改了页面。仓库代码已修好，`0.1.0-beta.1` 真实验收通过后发布。

需要 **Node.js 22**。扫码只在 macOS（Apple 芯片）加 Chrome、Edge 或 Chromium 上真实测过；
Windows 见[安装与限制](docs/WINDOWS.md)。

**1. 安装。** 从[发布页](https://github.com/19Chris19/IMApy/releases/tag/v0.1.0-alpha.3)下载全部附件，放在同一个目录：

```sh
shasum -a 256 -c SHA256SUMS
npm install --offline --ignore-scripts --omit=dev --no-audit --no-fund \
  --update-notifier=false --prefix "$HOME/.local/opt/imapy-alpha" \
  ./ima-local-standalone-0.1.0-alpha.3.tgz
export PATH="$HOME/.local/opt/imapy-alpha/node_modules/.bin:$PATH"
ima-local doctor --local --json
```

**2. 扫码。** 会打开 IMA 官方登录页，由你本人扫码并在手机上确认：

```sh
ima-local init --profile personal --json
ima-local login --profile personal
```

**3. 提问。** 先列出模型和知识库，再把问题写进一个只有自己能读的 JSON 文件：

```sh
ima-local models --profile personal --json
ima-local libraries --profile personal --json
ima-local ask --profile personal --input /absolute/private/request.json --stream
```

JSON 怎么写，以及 SDK、MCP 和 Skill 怎么接，见[使用指南](docs/USAGE.md)。
安装不会自动登录、提问、下载浏览器或改动你的 Agent 配置。

## 个人版能做什么

| 能力 | 说明 |
| --- | --- |
| 独立扫码登录 | 本人扫码，登录信息加密存在本机 |
| 无浏览器 HTTP 续期 | 手动续期；还没验证跨天自动续期 |
| 指定知识库流式问答 | 按准确的知识库 ID 提问，边生成边返回 |
| 快速／深度模式 | 从账号实际可用的模型里选 |
| 模型切换 | 真实测过四个模型，以当前目录为准 |
| 连续追问与重启延续 | 重启后仍在原来的会话里追问 |
| 联网与精确网页引用 | 按引用编号对应网页，不猜 |
| 任务恢复与结果导出 | 断线后读回原任务，并可导出 |

这些能力的真实记录来自旧版本和限定的账号、平台，本版没有重新做真实测试。
当前候选的**真实 Agent／Skill 取材闭环仍待验收**。逐项依据见[能力与验收范围](docs/ACCEPTANCE.md)。

## 断线了，也不重复提问

<p align="center">
  <img src="assets/readme/recovery.svg" width="100%" alt="先记下请求键，再发出问题；断线后用同一个请求键接回原任务，问题只发出一次。">
</p>

*三张图都是示意动画，非真实问答录像。系统开启“减少动态效果”时会静止显示。*

- **断线后，用原来的请求键读回同一个任务**，不要换键重发。
- **结果不明时用原键恢复。** 直连可到原会话查找已生成的答案，服务模式可接回原任务。找不到时保留原键和保护文件。
- **不要把 Cookie、token、二维码或 profile 文件**发给 Agent，或贴进 Issue。

## 还不能做什么

材料全文读取、报告／PPT／播客、长期记忆和资料增删改都还没开放。文件上传只有本地规划，
[真实上传仍关闭](docs/UPLOADS.md)。其他限制见[已知限制](docs/KNOWN_LIMITATIONS.md)。

## 参与开发

**欢迎提交 Issue 和 Pull Request。** 安装反馈、可复现的问题、更清楚的说明都很有用，
先看[贡献指南](CONTRIBUTING.md)。用 Node 22 跑检查：

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check:acceptance
npm run build
npm run pack:local
npm test
npm run check:release
```

测试只用合成数据，并阻断真实 IMA，不需要登录。

## 来源与许可

MIT。协议代码源于 [IMA QA Web Agent](https://github.com/19Chris19/ima-qa-web-agent)，
原始提交和文件摘要保留在 `docs/source-provenance.json`；依赖许可见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
