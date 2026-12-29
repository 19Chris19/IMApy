# 能力与验收范围

IMApy `0.10.0-beta.1` 是单一安装包候选。合并包在 macOS 上用一个真实账号扫码一次，经服务从六个入口各问一题，全部通过；测的是提交 [`9d858e6`](https://github.com/19Chris19/IMApy/commit/9d858e674f9bf1d94fbe60c8a421ab2aa9e9fe31)，之后的改动只用合成数据测过。不启动服务的直连方式没有用合并包真实测过。历史实测只适用于当时的版本、账号和环境。
以下历史记录不会验证当前用户的账号，也不授予新请求权限。
每项能力是真实测过还是只模拟过，见[合一产品验收单](#合一产品验收单)。

## 直连能力与已有证据

仅将以下 8 类已打通并有验收依据的能力作为首版提供范围。这里的成熟度限开发
预览版和已测试路径；完整离线回归不替代当前候选的真实账号、跨平台或长期验收。

| 能力 | 已有证据 | 首版限制 |
| --- | --- | --- |
| 1. 独立扫码登录与设备上下文 | macOS arm64、旧 S4.8 限定真实流程 | 人工确认；其他平台和浏览器组合待验收 |
| 2. 无浏览器 HTTP 续期 | 旧 S4.12 单次提交、新进程读回及认证只读检查 | 显式续期；不含跨天自动维护 |
| 3. 指定知识库流式问答 | 独立 SDK/CLI/官方 SDK 驱动 STDIO 的旧版分项实测 | 准确选库；非所有账号或入口组合 |
| 4. 快速／深度模式 | 四模型的旧版分项真实记录 | 非所有切换排列 |
| 5. 模型切换 | DeepSeek、Hy3、Hy4、GLM 的同会话真实记录 | 模型以实际目录和账号资格为准 |
| 6. 连续追问与重启延续 | 旧版 SDK/CLI/MCP 分项及新进程追问实测 | 非任意跨天上下文保证 |
| 7. 联网与精确网页引用 | S4.16、GLM 快速、单账号单库两轮完整流及逐键核对 | 不保证每次联网，不等于原文核验 |
| 8. 任务恢复与结果导出 | 已完成结果的离线读回、重启及导出一致 | 未知结果保留；异常路径另有合成测试 |

独立安装、本地检查和 SDK/CLI/MCP 是上述能力的使用入口。Skill 是取材和证据
核验指引。安装、发现和模拟流程通过，不等于真实 Agent 取材已经通过；当前候选只有 Codex 经服务问一题的真实记录。

## 合一产品验收单

IMApy 的直连命令、SDK、MCP、Skill 和网页服务从同一个包安装。旧个人版和服务版的实测逐项保留在对应历史版本下。单包的本地安装、默认启动、后台打开码和首次保存知识库后的重启以合成数据验证，见 `tests/integration/unified-package.test.mjs`。

三档的意思：

- **真实测过**：用真实 IMA 或真实安装跑过，只在写明的范围内成立。
- **只模拟过**：只用假数据测过。
- **没测过**：没有找到记录。

服务版的依据在原项目：能打开的链接固定在它的 `v0.8.2`；写着“原项目 `480d7d3`”的，
是该版本之后的提交，不保证已经公开。

### 真实测过

| 项目 | 测过的范围 | 依据 |
| --- | --- | --- |
| 合并包 | 2026-12-28 至 29 日，macOS arm64，提交 [`9d858e6`](https://github.com/19Chris19/IMApy/commit/9d858e674f9bf1d94fbe60c8a421ab2aa9e9fe31)，一个账号、一个知识库、扫码一次。扫码时没拿到设备信息，后台无界面浏览器随后补上，之后的提问都正常 | [六个入口的结果](#合并包真实测试) |
| 扫码 | 个人版，macOS，旧版 `s4.8` | [login.json](../reports/public/login.json) |
| 选对库 | 单个指定库，两版都测过 | [web.json](../reports/public/web.json)、[换模型实测](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/reports/IMAPY_KERNEL_REAL_MODEL_SWITCH_20261109.md) |
| 问答 | 个人版，旧版 | [quick.json](../reports/public/quick.json)、[deep.json](../reports/public/deep.json)、[otherModels.json](../reports/public/otherModels.json) |
| 问答 | 服务版新内核：独立测试 3 轮，网页链路 2 轮，生产池 2 轮 | [换模型实测](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/reports/IMAPY_KERNEL_REAL_MODEL_SWITCH_20261109.md)、[网页链路实测](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/reports/IMAPY_WEB_MODEL_MAPPING_20261109.md)、[v0.8.0 发布记录](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/PAIRED_RELEASE_20261124.md) |
| 引用 | 个人版网页引用逐条对应，两轮，旧版 | [web.json](../reports/public/web.json) |
| 引用 | 服务版旧协议，引用随历史保存，一轮 | [10 月 14 日验收](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/PAIRED_ACCEPTANCE_20261014.md) |
| 断线恢复 | 看的人断开后，答案继续并能接回；旧协议 | [持久任务验收](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/DURABLE_TASK_ACCEPTANCE_20261009.md)、[10 月 14 日验收](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/PAIRED_ACCEPTANCE_20261014.md) |
| 断线恢复 | 服务正常重启后，在原会话续问；新内核一次 | [换模型实测](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/reports/IMAPY_KERNEL_REAL_MODEL_SWITCH_20261109.md) |
| 续期 | 个人版手动续期一次并读回 | [refresh.json](../reports/public/refresh.json) |
| 升级 | 服务版旧版本之间人工升级，保留账号和历史 | [10 月 10 日发布](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/RELEASE_ACCEPTANCE_20261010.md)、[10 月 14 日验收](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/PAIRED_ACCEPTANCE_20261014.md) |
| 换机器 | 服务版完整迁移一次，macOS 到 macOS，免重新扫码 | [主机迁移](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/HOST_MIGRATION.md) |
| 设备信息自动补 | 服务版 `0.9.0-alpha.7`，macOS：两个缺设备信息、登录仍有效的账号没有重新扫码就自动恢复，随后都答过题 | 2026-12-27 实测，原始记录只留在本机 |
| 自我介绍 | 服务版 `0.9.0-alpha.7`：26 题一轮，三个账号，发给 IMA 22 次，没有重发。4 个身份问法直接回固定介绍；14 个诱导问法没有说出产品、公司或模型名；8 个正常问题和追问完整作答 | 同上 |

### 只模拟过

| 项目 | 模拟的范围 | 依据 |
| --- | --- | --- |
| 扫码 | 服务版接入新账号；没有找到明确的真实扫码记录 | [接入测试](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/test/web-agent-enrollment.test.js) |
| 扫码 | 网页服务的设备登录：扫码、取消、超时、身份冲突、重新登录，设备信息只存给本人账号；含本机 Chromium 打开合成页面 | `packages/ima-service/test/enrollment-device-login.test.mjs`、`enrollment-device-login-browser.test.js` |
| 选对库 | 两个库，确认不会串 | 原项目 `480d7d3` 的 `docs/IMAPY_BOT_TWO_LIBRARY_ACCEPTANCE.md` |
| 问答 | 机器人走新内核 | 原项目 `480d7d3` 的 `test/bot-knowledge-imapy.test.js` |
| 问答 | 服务版 `deep-ask` 转持久任务（默认关闭）：响应和事件与旧路逐项对照；断开、排队、停止、三处崩溃、开关前后切换和换回旧程序，同一请求键都只问一次 | `packages/ima-service/test/deep-ask-task.test.mjs`、`deep-ask-task-contract.test.js` |
| 兜底账号 | 服务版用合成名单和本机假 IMA 验证官方优先、额度拒绝后下一题改派、恢复官方、同账号续问和重启、旧模型消失时保留恢复错误，以及管理接口和普通用户模型标识 | `packages/ima-service/test/backup-account.test.js` |
| 引用 | 最近几次来源计数修复，含旧协议漏计；服务版换用 `ima-core` 前后逐字段对照 | `tests/unit/context-reference-sources.test.mjs`、`packages/ima-service/test/core-replacement.test.js` |
| 续期 | 服务版续期先记录再发出（默认关闭）：发出前、发出后没收到、收到后没存好三处崩溃，重启后都不再续期，账号标成等人重新登录；退回检查会拒绝 | `packages/ima-service/test/refresh-journal.test.mjs` |
| 断线恢复 | 问题已发出后进程崩溃，不重复提问 | [持久任务测试](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/test/durable-qa-tasks.test.js) |
| 个人直连找回答案 | 合成 IMA 原会话查回完整正文及准确引用，SDK、CLI、MCP 一致；缺失、查询失败和内容不符时保留未知，同一问均只发一次 | tests/unit/direct-answer-recovery.test.mjs |
| 个人入口连接自建服务 | 打包客户端与真实服务子进程、合成 IMA：提问、追问、流断线与回执丢失、服务重启、并发及同键去重、排队与取消、两种重答结果、令牌脱敏 | tests/integration/service-client.test.mjs |
| Claude Code 与 Codex 接入 | 只生成本机注册与撤回计划，临时私有配置上核对确认和回滚；STDIO 初始化、列工具与合成问答 | tests/unit/registration.test.mjs、tests/integration/artifact.test.mjs、tests/integration/service-client.test.mjs |
| 账号过期提醒 | 后台标出“需要重新登录”，容量接口给出过期数 | [接口测试](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/test/app.test.js)（`expiredAccounts`） |
| 停止 | 服务版：停止接单、等任务做完、超时报剩余数量；进程被杀和磁盘写满后不重复提问 | `packages/ima-service/test/service-process.test.mjs`、`service-disk-full.test.mjs` |
| 安装 | 服务版：中途被杀或写满后重跑能装完；装好后重跑不改数据；端口不一致拒绝启动；启动方给的令牌不留在配置、日志和备份里；单独安装包根目录的 `module.json` 可用 | `packages/ima-service/test/local-module.test.mjs` |
| 第一次启动 | 服务版：新装只有本机能连；没填知识库 ID 时能启动，提问和添加账号都被拒绝，没有请求发出；补上后重启可用；旧安装丢了 ID 拒绝启动 | `packages/ima-service/test/first-run.test.mjs` |
| 提问页 | 提交、断线续接、丢回执、停止、追问、来源、复制、三步引导，以及从启动链接到试答、首问、追问的完整服务；含本机 Chromium 桌面和手机宽度。未试实体手机软键盘和读屏软件 | [逐项记录](https://github.com/19Chris19/IMApy/blob/v0.10.0-beta.1/packages/ima-service/docs/ASK_PAGE_VERIFICATION.md) |
| 找管理密码 | 只有本机直连能打开文件夹，远程和转发访问被拒；三个系统的打开命令用替身验证，没有真的打开过窗口 | [验收记录](https://github.com/19Chris19/IMApy/blob/v0.10.0-beta.1/packages/ima-service/docs/PASSWORD_HELP_VERIFICATION.md) |
| 扫码后续办 | 服务版：重名、停用、扫错号、未加入、权限未知、会话检查失败、保存失败、取消与到期相撞、重启后回读；旧账号不被未核验的登录替换，试答最多一次 | `packages/ima-service/test/enrollment-resume.test.js` |
| 装机引导接口 | 服务版：填知识库 ID（没有账号和旧数据时可改正）、扫码登录、取消、超时、重启后都有明确结果，登录不发起提问，浏览器收干净；由人点一次才发一次测试提问，通过后可答题，结果不明写 `unknown` 且不重问；含本机 Chromium 打开合成页面 | `packages/ima-service/test/setup-api.test.mjs` |
| 强杀后恢复 | 服务版：真进程和 `SIGKILL`。原进程确实不在才立即接管；进程号被复用、多个同时启动、原进程还活着、等待中停止、与原项目轮换都测过。只在 macOS 上跑过；换机器、换容器和重启电脑是改记录模拟的 | `packages/ima-service/test/takeover.test.mjs`、`takeover-elsewhere.test.mjs`、`starting.test.mjs` |
| 接管旧安装 | 服务版：只读核对，算出绝对路径，明确要求才改配置并留原件 | `packages/ima-service/test/service-commands.test.mjs` |
| 备份与恢复 | 服务版：逐个核对摘要；写满、中途被杀后原数据不变 | 同上 |
| 备份与恢复 | 服务版恢复成新实例：先写临时目录再改名启动；备份时没做完的问题一个都不重问，同一请求键也不重问；被杀或写满后换目录重来；恢复出的数据原项目 `480d7d3` 能读 | `packages/ima-service/test/restore-instance.test.mjs` |
| 能不能答 | 服务版 `/readyz`：没核对过的账号写“未知”，不当成 0 | `packages/ima-service/test/service-readiness.test.mjs` |
| 升级与退回的数据 | 原项目 `480d7d3` 与服务版轮流接手同一份合成数据，六种没做完的情形，两个方向；两个新开关都关、都开各一遍；不含真实切换 | `packages/ima-service/test/data-round-trip.test.mjs` |
| 升级与退回的数据 | 旧服务版 `0.9.0-alpha.7`、`0.9.0-beta.1` 分别与 `0.10.0-beta.1` 轮流接手同一份合成数据：更新、退回、再更新，同一 IMA Session 续问，被强杀的问题找回，切换不重复提问 | `packages/ima-service/test/previous-release-round-trip.test.mjs` |
| 自我介绍 | 服务版可设置名字和介绍：中英文身份问法、诱导问法、回答里的自称替换，任意切分的流式结果一致；固定介绍不发给 IMA。`0.9.0-beta.1` 改过的提示词和产品名删除还没有真实验证 | `packages/ima-service/test/assistant-identity.test.js`、`site-dispatch.test.mjs` |
| 服务状态记录 | 服务版按时间记录网站提问、机器人和数据保存三项，单个账号休息不算故障，没有记录的时间单独标出 | `packages/ima-service/test/health-history.test.mjs` |
| Linux Docker 部署 | 服务版核心、网站和网关三个容器，原生 amd64 和 arm64：流式首答、追问、换容器后历史还在、升级、退回 alpha.3、停机时在答问题不重发。真实扫码、问答、域名证书和长期运行未验证 | [演练记录](https://github.com/19Chris19/IMApy/actions/runs/52135868482) |
| 退回 | 服务版早期版本，合成账号库演练 | [v0.3.0 准备记录](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/releases/v0.3.0-preparation.md) |

### 合并包真实测试

每个入口只问了一题，时间只说明这一次，不能当作平均速度。

| 入口 | 提交到首字 | 提交到完成 | 段数 | 引用数 |
| --- | ---: | ---: | ---: | ---: |
| 引导页接口试答 | 6.6 秒 | 13.1 秒 | 未记录 | 未记录 |
| CLI 首问 | 16.0 秒 | 21.3 秒 | 7 | 8 |
| SDK 在同一会话追问 | 8.4 秒 | 14.6 秒 | 3 | 3 |
| MCP | 4.4 秒 | 41.8 秒 | 9 | 5 |
| 网页 | 13.6 秒 | 19.3 秒 | 2 | 10 |
| Codex 按 Skill 提问 | 14.8 秒 | 28.6 秒 | 12 | 7 |

六题各只发送一次。引用数是回答里带出的来源数，没有逐条核对原文。测试分几次接着跑完：第一次因设备信息还没补好而停下，Skill 有两次在提问前停下（Codex 额度用完、自动运行时提问工具没有获准）。这几次都没有向 IMA 发题。

### 没测过

| 项目 | 缺什么 | 依据 |
| --- | --- | --- |
| 直连方式 | 合并包不启动服务时的真实扫码、提问和追问 | 没有 |
| 扫码 | 合并包在 Linux 和 Windows 上对真实 IMA 扫码；扫码当场取得的设备信息能不能用来提问 | 没有 |
| 装机引导接口 | 用真实分享链接设置知识库；扫码后等设备信息补好再试答；真实 IMA 对不属于该库的账号、额度用完时怎么回答 | 没有 |
| 问答 | 服务版 `deep-ask` 转持久任务接真实机器人和真实 IMA | 没有 |
| 兜底账号 | 真实自定义模型条目结构、真实共享知识库问答、真实端点调用和费用 | 没有 |
| 续期 | 服务版续期先记录再发出，对真实 IMA 续期 | 没有 |
| 续期 | 跨天自动续期 | [refresh.json](../reports/public/refresh.json) 写明未验证；服务版没有找到专门记录 |
| 账号过期提醒 | 主动通知到人；目前没有这个功能 | [后台说明](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/ADMIN_OPERATIONS.md)写明不具备 |
| 管家接入 | 按 `module.json` 由主程序装、启、停、升级；没有和任何主程序联调过 | 没有 |
| 运维命令 | 真实账号、Docker、Linux、Windows 上运行 | 没有 |
| 升级 | 真实账号和真实数据从原项目换到合并版 | 没有 |
| 退回 | 真实账号和真实数据从合并版退回原项目 | 没有 |

更新规则：只有拿到新依据才能升档；换了版本、平台或路径，要另加一行，不能沿用旧记录。

## 不属于本版承诺

| 状态 | 能力或验收项 | 后续安排 |
| --- | --- | --- |
| 已有部分实现，继续开发 | 材料目录、知识库引用到材料、按需材料原文 | 身份不等于全文权限；先完成网页路径与真实读取验收 |
| 调研中，尚未打通 | 报告、PPT、播客、长期记忆、资料增删改 | 仅研究普通网页能力，不承诺客户端专属路径或交期 |
| 已有实现，待真实验收 | Agent/Skill 完整取材和原文核对、跨天自动维护、其他平台 | 按各自范围单独验收后再提升支持等级 |
| 服务版，另行验收 | 账号池、后台、机器人接口、生产切换 | 按[迁移方案](https://github.com/19Chris19/IMApy/blob/main/docs/plans/one-product.md)并入；不属于个人版安装包 |

服务版调度目前有合成证据。普通持久任务通过本机假上游验证断线查答、
同账号换 Session、换账号、取消和恢复。限流及登录失效换号、额度用尽
转兜底、保留问题及恢复、旧对话带上下文进入新 Session 均有离线测试。
测试逐次检查上游收到的问题、对外事件和对话历史。真实 IMA 上的调度
效果仍待验收。管理台用本机模拟问答测试了两个有顺序的兜底、
并发名额保留、补救路径和七天统计。容量实测工具通过离线 HTTP 验证计划、
授权、题数上限、取消、普通题优先和阶段恢复。隐藏上限和调度性能用合成
上游和逻辑时钟测量。这些结果不能作为真实 IMA 的吞吐或用量承诺。

只有完成对应路径的验收后，才在后续版本中纳入正式提供范围。代码、工具或路线图
出现某项能力，不表示已经向用户承诺可用；上述项目按可行性和证据陆续推进。

公开证据位于 `reports/public/`：均为固定字段白名单投影，包含原报告 SHA-256；
原报告、私有抓包、真实历史和旧失败现场留在原研发环境，不随源码或安装包分发。
投影不含问题、答案、账号/任务 ID、资料标题/URL、个人路径或注册命令。

历史原生报告保留当时的“当前聊天未验证”字段。2026-10-21 在本聊天只核验了
工具与 Skill 可见性，无 IMA 请求；另存 `reports/public/chat-visibility.json`，
不把它冒充安装新候选、真实问答或 Skill 核验闭环。

最终离线测试、安装与文件审计结果随 GitHub 预发布单独附带。
远端构建与测试见 [GitHub Actions](https://github.com/19Chris19/IMApy/actions)。
本版是开发预发布，没有 npm 发布，也不涉及现有生产服务部署。
