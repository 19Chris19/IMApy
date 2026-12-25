# IMApy 合一方案：个人版 + 服务版

状态：**方案，未实施**。写于 2026-12-25。

依据代码：IMApy `c057cdb` 加本次来源计数小修；Provider A（`ima-qa-web-agent`）`480d7d3`。文中 `PA:` 开头的路径在 Provider A 仓库，其余在本仓库。

## 结论

1. **合成一个仓库、一个版本号、两个安装包。** 个人版保持现状，没有运行时依赖。Provider A 整体搬入，成为服务版。
2. **先原样搬家，再换零件。** 第一次切换不改数据格式、不改接口、不改登录和续期，所以能直接退回旧程序。
3. **旧数据原地接管，不转换、不重新扫码。** 退回时旧程序继续用当前数据，不能拿旧备份覆盖。
4. **机器人现在走不到新路。** 新路只接在任务接口 `/internal/provider-a/tasks` 上；仓库里的机器人示例和文档用的是 `/internal/provider-a/deep-ask`，它始终走旧协议。方案是在服务内部把 `deep-ask` 转到新路，机器人不用改代码。
5. **可靠的部分是单机问答，薄弱的部分是运维。** 问答、换模型、续问、网页引用都有限定范围的真实记录。双库隔离、派发途中崩溃、账号过期提醒、合并后的升级和退回都没有真实记录。
6. **现在能离线做 7 批，另有 6 批要等真实验收或稳定期。** 见[分批顺序](#6-分批顺序)。

### 要维护者拍板的事

| 事项 | 建议 | 不定会卡住什么 |
| --- | --- | --- |
| 机器人旧模式 `auto`、`group_knowledge`、`web`、`mixed` 和双路并行，还要不要 | 不要。只留“查指定库”和“查指定库并联网”。先由机器人方确认没有在用 | 卡住删除旧协议（第 12 批） |
| 旧本地检索和 OpenAPI + MIMO 路线，还要不要 | 不搬，留在封存的旧仓库 | 不卡第一次切换；定下来后第 2 批就不带它 |
| 真实验收的账号、提问次数和维护时段 | 一次批一个窗口，用完即停。首个窗口是双库验收，最多 4 问 | 卡住第 8–11 批 |

其他事项都有默认做法，写在对应章节，不需要逐条确认。

---

## 1. 盘点：每块怎么处理

“搬”是原样移入；“改”是移入后要改；“合并”是两边留一份；“删”是新产品里不再有。

| 能力 | 处理 | 主要文件 | 依赖 | 删除旧件之前要满足 |
| --- | --- | --- | --- | --- |
| 账号池与调度 | 搬 | `PA:src/ima-web-agent-pool.js`、`ask-queue.js`、`elastic-account-scheduler.js`、`application-scheduling.js` | 账号库、旧协议客户端、IMApy 内核 | 不删。但池里每个账号仍挂着旧客户端，删旧协议前要先换掉 |
| 账号库 | 搬 | `PA:src/async-account-directory.js`、`account-persistence-worker.js`、`web-agent-account-directory.js`、`generation-store.js` | 账号密钥、文件锁 | 不删，格式不动 |
| 登录 | 合并 | `PA:src/web-agent-enrollment.js`；`packages/ima-runtime/src/browser-login.mjs` | 浏览器、账号库、入库资格检查 | 新登录真实扫码通过，且设备信息随账号保存 |
| 续期 | 合并 | `PA:src/auth-maintenance.js`、`ima-web-agent-client.js`；`packages/ima-core/src/auth-refresh.js` | 账号库 | 新续期真实成功、重启后仍可用，并跨天跑过 |
| 持久任务与恢复 | 搬 | `PA:src/durable-qa-store.js`、`durable-qa-jsonl.js`、`durable-qa-tasks.js`、`durable-qa-stream-buffer.js` | 会话、队列、账号池 | 不删，格式不动 |
| 会话 | 搬 | `PA:src/conversation-store.js` | 任务日志、内核检查点 | 不删，格式不动 |
| 机器人接口 | 改 | `PA:src/app.js`、`durable-qa-routes.js`、`bot-compat.js`、`bot-recent-context.js`、`internal-ask-idempotency.js` | 应用身份、任务、账号池 | 地址和字段都保留，只换内部走法 |
| 网站接口与问答页 | 搬 | `PA:src/app.js`、`PA:public/`、`PA:examples/web-bff/` | 任务、会话 | 不删 |
| 后台 | 搬 | `PA:src/admin-routes.js`、`PA:public/admin.html`、`admin.js` | 账号库、池、登录 | 不删 |
| 旧后台 | 删 | `PA:public/admin-legacy.html`、`.js`、`.css` | 与新后台共用管理接口 | 逐项比对两边按钮，新后台补齐仍需要的（目前查到新后台没有调用 `/api/admin/web-mode`）；真实维护走通一次 |
| 监控 | 搬 | `PA:src/operations/`、`operations-overview.js`、`PA:scripts/operations/status-server.js` | 只读概览接口 | 不删。仍作为独立进程，不读账号库 |
| 安装与引导 | 改 | `PA:onboard.sh`、`onboard.ps1`、`PA:src/guided-deployment.js`、`Dockerfile`、`compose*.yaml` | Docker、维护机浏览器 | 新命令能覆盖安装、启停、检查 |
| 账号跨机迁移 | 搬 | `PA:src/account-transfer.js`、`offline-transfer-apply.js`、`source-retirement.js` | 两边账号库和密钥 | 不删。它是“往已有服务里追加账号”，不是本次切换用的工具 |
| 旧协议 | 先搬后删 | `PA:src/ima-web-agent-client.js`、`ima-upstream-protocol.js`、`ima-knowledge-agent-contract.js`、`ima-answer-profile.js`、`PA:src/air/ima-web-agent-client.js` | 账号池、续期、资格检查、网站旧客户端 | 见下方“删旧协议的五个前提” |
| 旧本地检索与 OpenAPI 路线 | 删，不搬 | `PA:server.js`、`PA:src/ima-client.js`、`mimo-client.js`、`local-rag-*.js`、`evidence-pack.js`、`PA:eval/run-eval.mjs` | `pdf-parse`、外部模型密钥 | 维护者确认。`PA:eval/questions.jsonl` 要保留，资格检查会读它 |
| 内核副本 | 删 | `PA:vendor/imapy-core/` | 无 | 服务版直接引用本仓库 `packages/ima-core`，对照测试一致 |

### 两边都有的，留哪一份

| 能力 | 留下 | 为什么 | 另一份 |
| --- | --- | --- | --- |
| 协议解析 | `packages/ima-core` | Provider A 的内核副本就是它在 `c057cdb` 的逐字节拷贝；旧协议另有一套不同的解析 | 旧解析随旧协议一起删 |
| 扫码登录 | IMApy 的抓取，加 Provider A 的任务流程 | IMApy 登录会同时抓到设备信息，新内核没有它就不接纳账号（`PA:src/imapy-kernel.js` 的 `device()`）；Provider A 登录不抓，要人工准备设备文件。Provider A 则多了取消、身份去重、入库资格和后台界面 | Provider A 的浏览器抓取部分退役 |
| 续期请求 | `packages/ima-core/src/auth-refresh.js` | 能区分“被拒绝”和“结果不明” | Provider A 的 `_refreshAuthOnce` 退役 |
| 续期保存与定时 | Provider A 的账号库和定时器 | 面向多账号，已处理并发写入、慢盘和保存回执丢失 | 个人版继续用自己的单账号实现 |
| 任务日志 | 各留各的 | 个人版是单人加密日志；服务版要管多应用、排队和事件回放。两者格式和用途不同，硬合并只会增加数据风险 | 两份都不转换 |
| `ima-provider-adapter` | 只取登录抓取和资格检查两件 | Provider A 没有用它，而是用 `PA:src/imapy-kernel.js`；后者有真实问答记录，适配器只有模拟测试 | 其余（会话提交、意图日志、任务工厂）在服务版稳定后删除，不接入第二套任务账本 |

续期合并时要补一个缺口：Provider A 是先向 IMA 换新凭证、再保存。如果进程恰好在中间退出，新凭证会丢。IMApy 个人版会先写“准备”和“已发出”标记（`packages/ima-runtime/src/personal-auth.mjs`），服务版要采用同样的做法。

### 删旧协议的五个前提

1. 机器人不再使用旧模式，且 `deep-ask` 已在内部走新路。
2. 网站的旧客户端也走新路。现在不带 `modelSelection` 的普通提问仍走旧协议。
3. 账号资格检查改用新内核。现在 `PA:src/web-readiness.js` 用旧客户端做检查，而且新内核也依赖这份资格。
4. 续期不再依赖旧客户端。
5. 旧会话全部过期，没有未完成的旧任务。会话默认保存 7 天，以实际配置为准。

---

## 2. 目标结构

```text
IMApy 仓库
├── packages/ima-core      协议内核，不读写账号，不启动服务
├── packages/ima-login     扫码抓取与凭证整理（从 ima-runtime 抽出，两版共用）
├── packages/ima-runtime   个人版：单账号、加密任务日志
├── packages/ima-agent     个人版入口：SDK、CLI、MCP、Skill
└── packages/ima-service   服务版：账号池、任务、接口、后台、监控、安装
    ├── package.json       express 等依赖只写在这里
    └── package-lock.json  独立锁定
```

依赖方向只有这几条：

| 包 | 可以依赖 | 不可以依赖 |
| --- | --- | --- |
| `ima-core` | 无 | 其他所有包 |
| `ima-login` | `ima-core` | 个人版、服务版 |
| `ima-runtime` | `ima-core`、`ima-login` | `ima-service` |
| `ima-agent` | `ima-core`、`ima-runtime` | `ima-service` |
| `ima-service` | `ima-core`、`ima-login` | `ima-runtime`、`ima-agent` |

**怎么保证个人版不装服务版：**

- 根 `package.json` 继续没有运行时依赖。`scripts/check-release.mjs` 已经在检查这一点。
- 服务版不写入根包的 `files` 和依赖，也暂不启用 npm workspaces，避免把服务依赖带进根锁文件。
- 新增一条自动检查：扫描所有引用，违反上表就失败；再检查个人安装包里没有 `ima-service` 的任何文件。
- `release/source-policy.json` 目前会导出整个 `packages`。搬入前要改成逐包列出，否则服务版会进入个人版源码包。

个人版的包名、`ima-local` 命令、MCP 工具名不变。两版共用版本号，但各自出包、各自写验收结论。

---

## 3. 数据不丢

### 要接过去的东西

服务版第一版使用**同样的文件格式和同样的环境变量名**，指向同样的绝对路径。

| 数据 | 配置项或位置 | 要点 |
| --- | --- | --- |
| 账号库 | `IMA_WEB_AGENT_ACCOUNT_STORE_PATH` | 加密。旁边的 `.retirement.json` 如存在必须一起带 |
| 账号密钥 | `IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH` | 必须与账号库成对。它还参与计算账号身份指纹，换密钥等于换身份 |
| 会话 | `IMA_QA_CONVERSATION_STORE_PATH` | 私有明文文件，含问答历史和上游会话绑定 |
| 任务日志 | 默认是“会话路径 + `.tasks`”目录 | 每个任务的 `.json` 与 `.jsonl` 必须成对；包含 `.legacy-v1` |
| 直连请求回执 | “会话路径 + `.internal-idempotency.json`” | 丢了就可能重复提问 |
| 模型策略 | `IMA_IMAPY_MODEL_POLICY_PATH`，默认“会话路径 + `.model-policy.json`” | 丢了新内核不能选默认模型 |
| 设备信息 | `IMA_IMAPY_DEVICE_CONTEXT_PATH` | 丢了新内核不接纳对应账号 |
| 应用身份和服务凭证 | `IMA_QA_APPLICATIONS_JSON`、各访问令牌 | 应用 ID 决定会话归谁，不能改名 |
| 资格与演练报告、监控历史 | 各自配置路径 | 保留。资格报告默认写在程序目录的 `runtime/` 下，换目录时最容易漏 |
| 网页预览缓存 | `IMA_QA_SOURCE_PREVIEW_CACHE_PATH` | 可以不带，能重建 |

配套网站自己的签名、归属和队列不在本服务里，要由网站单独备份。

**最大的坑是默认路径。** `PA:src/config.js` 的默认数据目录是按源码所在层级推算的，源码换个位置就会指向另一个目录。账号库不存在时，旧程序会当成新安装，以空账号池启动。所以新服务必须：明确给出绝对路径；接管模式下缺任何一项都拒绝启动；不自动新建账号库或密钥。

### 接过去的顺序

1. **先演练**：用合成数据验证“旧程序写 → 新程序读写 → 旧程序再读写”。真实数据的副本只做离线检查，**不能拿来启动服务**，因为启动会自动检查并续期，可能让正在用的账号失效。
2. **停止接单**，等排队、执行中和未保存完的任务都归零。
3. **停旧服务**，同时停用它的自动重启。端口不响应不等于已经停止续期。
4. **做冷备份**：上表整组复制，逐个记录摘要，加密保存。
5. **离线检查**：新程序只读核对账号数、密钥能否解密、会话数、任务数和各状态数量。
6. **启动新服务**，先核对数量和状态，再按批准的次数真实提问。

同一账号任何时候只能有一个服务在用，也不要同时放在个人版里续期。

### 没做完的任务怎么办

| 停机时的状态 | 新服务启动后的行为 | 会不会重复提问 |
| --- | --- | --- |
| 排队中，还没发给 IMA | 继续排队，沿用原任务和原受理时间 | 不会，它还没问过 |
| 已发给 IMA，结果没回来 | 标成 `indeterminate`（结果未知） | **不会自动重问** |
| 答案已完整收到，历史没写完 | 用任务日志补写历史 | 不会 |
| 新内核检查点待确认 | 这个会话拒绝新提问，返回 `ima_web_dispatch_uncertain` | 不会。用户可新建会话 |
| 直连请求处理到一半 | 重启后变为 `unknown` | 不会。同一请求键不重发 |

依据：`PA:src/durable-qa-tasks.js` 构造函数、`PA:src/durable-qa-routes.js`、`PA:src/internal-ask-idempotency.js`。

需要补一处：`PA:provider-a-server.js` 的停止流程没有显式等待持久任务，也没有“停止接单”接口。第 4 批补上，切换前不能靠直接停进程来排空。

### 怎么退回

- **退回目标固定为搬迁所用的旧程序版本 `480d7d3`**，不是更早的任意版本。旧到不认识任务日志第 2 版的程序会拒绝启动。
- 步骤是停止接单、排空、停新服务、另存一份当前备份、用旧程序打开**当前数据**。
- 不恢复切换前的备份。凭证可能已续期，旧凭证会失效；切换后的新会话也会丢。
- 只要数据格式没变就能这样退。以后要改格式，必须先发布一个“能读新格式”的版本，再发布“会写新格式”的版本。
- 切换前备份只用于当前数据已损坏的情况，并且要明确接受丢失切换后的数据。

---

## 4. 对大软件的约定

大软件只负责装、启、停、升级和看状态。IMApy 只查 IMA、返回答案和来源，**不决定要不要说、发给谁**。

默认做法是一个独立进程，由大软件托管；容器是同一份代码的另一种装法。程序目录和数据目录分开，程序目录可以整个替换。

下表命令是**要新做的统一入口**，暂名 `imapy-service`。每条命令输出一行 JSON：成功退出码 0，失败非 0，并带固定的 `error` 代码，不输出凭证和问答内容。

| 动作 | 命令或接口 | 成功 | 失败 | 现状 |
| --- | --- | --- | --- | --- |
| 安装 | `imapy-service init --state-dir <绝对路径>` | `{"ok":true,"state":"initialized"}` | 目录已有数据：`existing_installation_protected`，不改任何文件 | 有 Docker 引导 `PA:onboard.sh install`，没有统一命令 |
| 接管旧数据 | `imapy-service adopt --config <文件> --check` | 返回各类数量，`"writes":0` | 缺密钥、日志不成对、版本不认识，分别给出代码 | 没有 |
| 启动 | `imapy-service start --config <文件>`，前台运行 | 就绪后输出版本和端口 | 数据被占用：`account_store_in_use`；配置缺失：`config_invalid`。进程退出，不带病运行 | 有 `node provider-a-server.js`，没有统一错误输出 |
| 停止接单 | `imapy-service drain` | `{"ok":true,"active":0,"queued":0}` | 超时：`drain_timeout`，返回剩余数量，不强停 | 没有 |
| 停止 | `imapy-service stop`，或先 `drain` 再发 `SIGTERM` | 进程退出码 0 | 保存失败时退出码非 0 | 有 `SIGTERM` 处理，但不等持久任务 |
| 活着吗 | `GET /healthz` | HTTP 200，`ok:true` | 连不上 | 有。它**只说明进程活着**，账号全过期也返回 `ok:true` |
| 能答吗 | `GET /readyz` | HTTP 200，`ready:true` 和可用账号数 | HTTP 503 和原因：`no_ready_account`、`storage_unavailable`、`draining` | 没有。可由现有容量和概览数据组成 |
| 版本 | `imapy-service version`；`/healthz` 的 `release` | 版本、提交、数据格式版本 | 提交不明时返回 `null`，不猜 | 接口已有，命令没有 |
| 升级前检查 | `imapy-service upgrade --check --from <旧版本>` | `compatible:true`、`rollbackSafe:true` | `state_format_unsupported`，不改数据 | 没有 |
| 升级 | 大软件执行：`drain` → `stop` → `backup` → 换程序目录 → `start` | `/readyz` 恢复，账号、会话、任务数量一致 | 任一步失败就停下；换程序前失败，旧程序原样启动 | 只有人工步骤 |
| 退回 | `drain` → `stop` → `backup` → 换回旧程序目录 → `start` | 同上，且新增会话仍在 | 旧程序读不了当前格式：拒绝启动，不自动恢复旧备份 | 只有人工步骤 |
| 备份 | `imapy-service backup --out <新目录>`，要求服务已停 | 文件清单、摘要、数量 | 服务在运行：`service_running`；目标已存在：`output_exists` | 只有文字清单 |
| 恢复 | `imapy-service restore --from <备份> --state-dir <空目录>` | 摘要全部一致，不自动启动 | 摘要不符：`backup_corrupt`；目录非空：`target_not_empty` | 只有文字步骤 |

### 机器人接口保持不变

| 接口 | 用途 | 保证 |
| --- | --- | --- |
| `POST /internal/provider-a/deep-ask` | 直接提问，流式返回 | 地址、字段、事件名、`Idempotency-Key` 规则都不变 |
| `/internal/provider-a/tasks`（提交、查询、事件、取消） | 可断线续接的提问 | 同上；事件编号和回放规则不变 |
| `GET /internal/provider-a/capacity` | 还能接多少 | 旧字段保留，新字段只增加 |
| `GET /healthz` | 存活和版本 | 旧字段保留 |

机器人侧要遵守三条，和现在一样：同一问题重试用原请求键；`indeterminate` 不自动重问；取不到答案时如实报失败，不把它当成“没有资料”。

网址中的 `provider-a` 暂不改名。现有环境变量名也保留，新名字以后只能作为别名增加。

---

## 5. 验收单

- **真实测过**：用真实 IMA 或真实安装跑过，只在写明的范围内成立。
- **只模拟过**：只用假数据测过。
- **没测过**：没有找到记录。

合并后的产品还不存在，所以下面都是**两个旧项目的历史记录**，不能直接算作合并版通过。

| 项目 | 范围 | 现状 | 依据 |
| --- | --- | --- | --- |
| 扫码 | 个人版，macOS | **真实测过**，旧版 `s4.8` | `reports/public/login.json` |
| 扫码 | 服务版接入新账号 | **只模拟过**。没有找到明确的真实扫码记录，首页也列为仍需验证 | `PA:test/web-agent-enrollment.test.js`、`PA:README.md` |
| 选对库 | 单个指定库 | **真实测过** | `reports/public/web.json`、`PA:reports/IMAPY_KERNEL_REAL_MODEL_SWITCH_20261109.md` |
| 选对库 | 两个库，确认不会串 | **只模拟过**，脚本已备好 | `PA:docs/IMAPY_BOT_TWO_LIBRARY_ACCEPTANCE.md` |
| 问答 | 个人版 | **真实测过**，旧版 | `reports/public/quick.json`、`deep.json`、`otherModels.json` |
| 问答 | 服务版新内核：换模型、续问 | **真实测过**，3 轮独立测试、2 轮网页链路；另记有生产池 2 轮 | `PA:reports/IMAPY_KERNEL_REAL_MODEL_SWITCH_20261109.md`、`PA:reports/IMAPY_WEB_MODEL_MAPPING_20261109.md`、`PA:docs/PAIRED_RELEASE_20261124.md` |
| 问答 | 机器人走新路 | **只模拟过** | `PA:test/bot-knowledge-imapy.test.js` |
| 引用 | 个人版网页引用逐条对应 | **真实测过**，两轮，旧版 | `reports/public/web.json` |
| 引用 | 服务版旧协议，引用随历史保存 | **真实测过**，一轮 | `PA:docs/PAIRED_ACCEPTANCE_20261014.md` |
| 引用 | 最近两次来源计数修复，含本次同名合并 | **只模拟过** | `tests/unit/context-reference-sources.test.mjs` |
| 断线恢复 | 看的人断开，答案继续并能接回 | **真实测过**，旧协议 | `PA:docs/DURABLE_TASK_ACCEPTANCE_20261009.md`、`PA:docs/PAIRED_ACCEPTANCE_20261014.md` |
| 断线恢复 | 服务正常重启后，在原会话续问 | **真实测过**，新内核一次 | `PA:reports/IMAPY_KERNEL_REAL_MODEL_SWITCH_20261109.md` |
| 断线恢复 | 已发出问题后进程崩溃 | **只模拟过** | `PA:test/durable-qa-tasks.test.js`、`PA:test/bot-knowledge-imapy.test.js` |
| 续期 | 手动续期一次并读回 | **真实测过**，个人版 | `reports/public/refresh.json` |
| 续期 | 跨天自动续期 | **没测过**。个人版报告明确写着未验证；服务版没有找到专门记录 | `reports/public/refresh.json` |
| 账号过期提醒 | 后台标出“需要重新登录”，容量接口给出过期数 | **只模拟过** | `PA:test/app.test.js` 的 `expiredAccounts` 断言 |
| 账号过期提醒 | 主动通知到人 | **没测过**，也没有这个功能。文档说明不具备离机告警 | `PA:docs/ADMIN_OPERATIONS.md` |
| 升级 | Provider A 旧版之间人工升级，保留账号和历史 | **真实测过** | `PA:docs/RELEASE_ACCEPTANCE_20261010.md`、`PA:docs/PAIRED_ACCEPTANCE_20261014.md` |
| 升级 | 从 Provider A 换到合并版 | **没测过**，尚未实现 | 没有 |
| 退回 | Provider A 早期版本，合成账号库演练 | **只模拟过** | `PA:docs/releases/v0.3.0-preparation.md` |
| 退回 | 合并版退回 Provider A | **没测过**，尚未实现 | 没有 |
| 换机器 | 完整迁移，免重新扫码 | **真实测过**，macOS 到 macOS 一次 | `PA:docs/HOST_MIGRATION.md` |

过期提醒的默认分工：IMApy 在 `/readyz` 和容量接口里给出过期账号数与最近到期时间，大软件负责通知。IMA 没给到期时间时返回“未知”，不推算。

---

## 6. 分批顺序

每批一个 PR。“退回”指撤掉这一批后，前面的批次仍能正常工作。

### 现在就能离线做

| 批 | 内容 | 完成标准 | 怎么退回 |
| --- | --- | --- | --- |
| 1 | 立规矩：依赖方向检查、逐包导出、验收单移入 `docs/ACCEPTANCE.md`，更新 `AGENTS.md` 的范围说明 | 个人安装包除说明和构建信息外不变 | 撤 PR |
| 2 | 搬入服务版源码和测试，记录来源提交和逐文件摘要；先带着旧协议和内核副本，不带旧本地检索 | 除明确排除的旧检索用例外，Provider A 原测试在新位置通过；个人版检查不受影响 | 删除 `packages/ima-service` |
| 3 | 去掉内核副本，改用 `ima-core` | 新旧解析对照一致；差异只有已说明的来源计数 | 恢复内核副本 |
| 4 | 补运维命令：绝对路径、`adopt`、`drain`、`readyz`、`backup`、`restore`、统一错误 | 每条命令的成功和失败都有测试；停机等待任务完成 | 撤 PR，旧启动方式仍在 |
| 5 | 数据往返演练：旧写、新读写、旧再读写；覆盖各种未完成任务 | 数量和内容一致，零重复提问，不改格式 | 只有测试和工具，撤 PR |
| 6 | 登录合并：抽出 `ima-login`，接入时保存设备信息；默认仍用旧登录 | 合成扫码、取消、身份冲突、旧账号无设备信息都通过 | 开关保持关闭 |
| 7 | 机器人新路和续期的代码：`deep-ask` 内部转任务；续期先记录再发出。各有独立开关，默认关闭 | 接口逐事件对照一致；崩溃后不重复提问、不重复续期 | 开关保持关闭；撤 PR 前先核对没有待确认的续期 |

第 7 批的续期标记会新增持久数据。标记写入单独文件，不改账号库格式；发现未确认标记时，禁止退回旧续期。

### 必须等真实验收

| 批 | 内容 | 要真实确认什么 | 怎么退回 |
| --- | --- | --- | --- |
| 8 | 双库验收 | 不串库；联网与不联网、首问与续问都正确。最多 4 问 | 不开灰度 |
| 9 | 从 Provider A 切到服务版，功能开关与切换前一致 | 账号、历史、任务数量一致；一问一续问；**实际退回一次再切回来** | 旧程序打开当前数据 |
| 10 | 新登录、新续期逐个账号开启 | 真实扫码一次；续期、重启后仍可用；跨天观察 | 关开关；凭证保持最新，不恢复旧值 |
| 11 | 机器人灰度：先一个应用，再全部；随后网站旧客户端 | 答案、来源、断线续接、过期提示；没有重复提问 | 关开关，新会话走旧路；已在新内核的会话继续由新内核处理，不交给旧协议 |
| 12 | 删旧协议、旧后台、未采用的适配器代码 | 见“删旧协议的五个前提” | 退回上一版本；上一版本必须能读当前数据 |
| 13 | 封存旧仓库：首页写明新地址，设为只读，**不删除** | 稳定期结束，旧镜像和版本仍可下载 | 解除封存 |

第 8 批用 Provider A 现有代码就能做，不必等搬家。它与第 1–7 批互不阻塞，但必须在第 11 批之前通过。

“跑稳”的默认标准：全部机器人流量走新路连续 14 天，没有重复提问、串库或丢失会话，且期间至少成功续期一次、重启一次、升级一次。中途出现一项就从修复后重新计时。

---

## 7. 与现状不符的说明

这里只列清单，本次不改。

### Provider A

| 位置 | 现在写的 | 实际情况 |
| --- | --- | --- |
| `PA:README.md` 末尾两节 | 后台和 IMApy 内核“尚未部署” | 同页开头和 `PA:docs/PAIRED_RELEASE_20261124.md` 已把它们列入 v0.8.x，后者还记录了生产池问答 |
| `PA:docs/IMAPY_KERNEL_INTEGRATION.md` 标题 | “本地候选，未部署” | 同上。只有扩展机器人灰度仍是默认关闭、未真实验收 |
| `PA:docs/operations/README.md` | “本地候选，尚未部署” | v0.8.2 已包含新后台；独立状态页是否在运行，仓库里没有足够依据 |
| `PA:docs/AGENT_DEPLOYMENT.md` | 当前稳定版是 v0.7.0 | 首页和 `PA:package.json` 是 v0.8.2 |
| `PA:docs/PAIRED_RELEASES.md` | 当前配套是 v0.6.4 | 已有 v0.8.2 配套说明 |
| `PA:docs/VERSIONED_IMAGES.md` | 示例镜像 v0.4.1 | `PA:compose.images.yaml` 默认 v0.8.2 |
| `PA:docs/ACCEPTANCE_TESTING.md` | 验证 v0.4.0，Node 18.18 即可 | `PA:package.json` 要求 Node 22 |
| `PA:docs/ACCOUNT_MAINTENANCE.md` | 尚未发布的候选 | 对应接口已在当前代码 `PA:src/admin-routes.js` 中 |
| `PA:docs/ELASTIC_ACCOUNT_SCHEDULING.md` | “本地候选” | `PA:CHANGELOG.md` 记为 v0.7.0 已提供、默认关闭 |
| `PA:README.md` 已有证据表 | 待验版本仍写 v0.6.4 | 当前为 v0.8.2 |
| `PA:CHANGELOG.md` | 有两个“未发布”小节；后一个写扩展机器人继续走旧协议 | 前一个已加入扩展机器人灰度 |
| `PA:docs/plans/provider-a-bot-default-imapy.md` | 开关说明容易理解成机器人已可直接切换 | 开关只影响任务接口，`deep-ask` 不受影响 |

### IMApy

| 位置 | 现在写的 | 实际情况 |
| --- | --- | --- |
| `README.md`、`docs/USAGE.md` | 11 个 MCP 工具 | 当前代码有 17 个，新增 6 个上传工具；真实上传仍关闭。历史报告里的 11 个是当时事实，不改 |
| `README.md`、`docs/PROVIDER_ADAPTER.md`、`AGENTS.md` | Provider 只是外部实验适配 | 合并决定后，服务版会进入本仓库；要到搬入那一批再改 |
| `docs/PROVIDER_ADAPTER.md` | 适配器是服务接入方式 | Provider A 实际没有使用它，用的是自己的 `imapy-kernel.js` |
| `packages/ima-core/README.md` | 指定库加联网仍等真实验收 | `reports/public/web.json` 已有旧版 `s4.16` 的限定真实记录 |
| `packages/ima-agent/src/app/index.mjs` 的能力输出 | 多处 `realAcceptance:false` | 这是对当前候选的保守标记，历史证据另列；字段名容易误读，验收单统一后应改成三档写法 |
| `package.json` | 版本仍是 `0.1.0-alpha.2` | 当前分支已有未发布修复，不能当成已发布的 alpha.2 |

### 另一处要同步的代码问题

Provider A 的同名合并没有记住合并后得到的 ID。用离线合成事件核对时，“无 ID 引用 → 同名甲 ID → 同名乙 ID”只计 1 条，乙被漏掉；本仓库计 2 条。旧协议在删除前若继续使用，应单独修复；内核副本也要在第 3 批前后同步到本次修复。
