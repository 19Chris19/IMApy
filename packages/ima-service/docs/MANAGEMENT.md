# 运维命令与管家接入

`imapy-service` 是安装和运行服务版的统一入口。管理多个模块的程序只读 [module.json](../module.json) 就能管理它，不需要特例。

[核心更新器](CORE_UPDATES.md) 负责独立安装的版本检查、切换和退回。

只用合成数据测过：没有用真实账号跑过，没有和任何主程序联调过，也没有在 Docker、Linux 和 Windows 上跑过这些命令。

每条命令只在标准输出打印一行 JSON。成功退出码 0；失败退出码 1，`error` 是固定代码。输出和日志不含凭证、问题和答案。

## 七件事

命令都写成 `node bin/imapy-service.js <命令>`。`--config` 给配置文件；不给时读环境变量，容器里就是这样。

| 动作 | 命令 | 说明 |
| --- | --- | --- |
| 安装 | `init --state-dir <绝对路径> [--knowledge-base-id <ID>] [--port <端口>]` | 写出 `service.env`，登记为新安装。可以重跑，见[安装](#安装) |
| 启动 | `start --config <文件>` | 前台运行，能接请求后才打印 `started` |
| 停止 | `stop --config <文件> [--timeout <秒>]` | 停止接单，等任务做完，再退出。默认最多等 900 秒 |
| 看状态 | `status --config <文件>` | `starting`、`running`、`draining` 或 `stopped`，带剩余任务数和账号情况 |
| 备份 | `backup --config <文件> --out <新目录>` | 要求服务已停 |
| 升级 | `upgrade --check --from <旧版本> --config <文件>` | 只检查。随后停止、备份、换程序目录、启动 |
| 退回 | `rollback --check --to <旧版本> --config <文件>` | 只检查。随后停止、备份、换回旧程序目录、启动，**继续用当前数据** |

另有 `adopt`（接管旧安装）、`drain`（只停止接单）、`restore`（恢复到空目录，或恢复成新实例）和 `version`。

换程序目录由管家做，`imapy-service` 不下载、不替换自己。

## 安装

`init` 中途断掉，再跑一次同样的命令就行。

| 目录里有什么 | 结果 |
| --- | --- |
| 空的，或还不存在 | 安装 |
| 上次没装完，留有 `.imapy-service-installing` | 接着装完，用这次给的参数 |
| 已经装好，给出的端口、知识库都相同 | 成功，带 `alreadyInstalled: true`，不改任何文件 |
| 已经装好，给出的端口或知识库不同 | 拒绝：`install_settings_conflict` |
| 别的文件，或装好后账号库丢了 | 拒绝：`existing_installation_protected` |

只比较这次给出的参数：没给 `--port` 或 `--knowledge-base-id`，就不算不同。

端口以配置文件为准。启动环境里也有 `PORT` 时，两者必须一致，否则返回 `port_conflict`，不启动。要换端口，先停止服务，再改配置里的 `PORT`。

### 还没填知识库 ID

安装时没给 `--knowledge-base-id` 也能启动，只是不能答题。

| 能用的 | 拒绝的，返回 503 `setup_required` |
| --- | --- |
| `/healthz` 返回 200，主页和管理页能打开，`status`、`stop`、`backup` 照常 | 所有提问入口，不发给 IMA，也不留下任务 |
| `/readyz` 返回 503，原因是 `setup_required` | 添加账号、扫码登录、账号测试：账号必须属于指定的知识库，测试还会发出提问 |

在 `service.env` 里填上 `IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID`，再重启。它是知识库网址里 `knowledgeBaseId` 那串数字；填了别的内容，返回 `config_invalid`，不启动。

安装时会在账号库旁留下 `.setup-required` 标记，第一次带着 ID 启动后删除。没有这个标记，或者已经有账号，ID 为空就按配置损坏处理，拒绝启动。

## 监听地址

`IMA_QA_LISTEN_ADDRESS` 决定谁能连上服务，只接受 IP 地址。填错返回 `config_invalid`；本机没有这个地址，返回 `listen_address_unavailable`。

| 情况 | 监听 |
| --- | --- |
| 用 `init` 新装 | `127.0.0.1`，只有本机能连 |
| 没有这项设置：旧安装、Docker | 所有网卡，与从前一样 |
| 换回原项目 `480d7d3` | **所有网卡**。旧程序不认识这项设置，其他不受影响 |

- 主页、管理页、`/api/`、`/internal/`、健康检查共用这一个地址和端口。
- 控制通道始终只在 `127.0.0.1`，端口随机，不受这项设置影响。
- 重跑 `init` 不改它。`adopt` 也不改，只在 `listen` 里报出地址；`external: true` 表示本机以外也能连。
- 容器里不要设成 `127.0.0.1`，否则端口映射连不上。

## 内部接口的令牌

启动方可以用环境变量 `LOCAL_MODULE_TOKEN` 给出令牌，调用 `/internal/` 接口时放在 `Authorization: Bearer` 里。

- 给了就只认它，配置里的 `IMA_QA_INTERNAL_SERVICE_TOKEN` 这次不生效；没给就照旧用配置里的。
- 它不写进配置、日志和备份，每次启动都要重新给。写在配置文件里不起作用。
- 换令牌要重启服务。已有会话和请求键不受影响。
- 只能是不含空格的可见 ASCII 字符，否则返回 `config_invalid`。

## 停止

1. 新问题一律返回 503 `service_draining`，不占用请求键，之后可以用原键重试。已受理任务仍可查询、续看和取消。
2. 等已受理的任务做完，包括排队的，也等正在进行的登录续期存好。
3. 超时返回 `drain_timeout` 和剩余数量。服务**继续运行并保持停止接单**，不强停，不丢任务。可以再执行 `stop`，或用 `drain --resume` 恢复接单。

`SIGTERM` 和 `SIGINT` 走另一条短路：只等已经发给 IMA 的问题答完；还没发的留在磁盘上，下次启动继续。重复发信号不会打断回答。托管程序的强制结束时间要留够，`compose.yaml` 设为 11 分钟。

| 意外 | 结果 |
| --- | --- |
| 进程被杀或断电 | 已发出的问题标为“结果未知”，不重问；没发的下次启动继续。留下的数据锁见[被强杀之后](#被强杀之后) |
| 磁盘写满 | `/readyz` 变为 `storage_unavailable`，拒收新问题。`stop` 如实报 `storage_unavailable`；腾出空间后发 `SIGTERM`，再启动。没存好时退出码非 0 |

## 被强杀之后

直接再 `start` 就行，通常几秒内恢复。服务持锁时，会在锁旁边的 `.lock.owner` 里记下自己是谁，下一次启动据此判断：

| 查到的情况 | 做法 |
| --- | --- |
| 同一台机器、同一次开机，原进程已不在，或进程号已被别的进程用了 | 立即接管 |
| 同一台机器，之后重启过 | 先看 6 秒有没有人续锁，没有就接管 |
| 原进程还活着 | 拒绝：`account_store_in_use` |
| 没有记录、读不到、对不上，或来自别的机器、容器 | 等锁过期，最多约两分钟 |

- 原项目 `480d7d3` 留下的锁没有记录，照旧等过期。它不认识 `.owner` 文件，不受影响。
- 容器重建后，进程号的范围变了，也要等过期。`docker compose` 直接启动 `provider-a-server.js`，不走这套接管，照旧由重启策略重试。
- 几个进程同时启动，只有一个能起来，其余返回 `account_store_in_use`。

等待期间：

- `status` 返回 `starting`，`waitingForLock` 说明是不是在等锁。
- `stop` 会让它退出；`SIGTERM` 和 `SIGINT` 也行。没接管锁之前，不写数据、不动锁。被停下的 `start` 返回 `start_cancelled`，退出码 1。
- 停下以后，它等的那把锁可能还在，`stop` 会带上 `unclean: true`。只有看到别的程序还在续锁，才返回 `service_unreachable`。
- 确定服务已经不在时，`status` 和 `stop` 返回 `stopped`，带 `unclean: true`。

## 接管旧安装

```sh
node bin/imapy-service.js adopt --config /原安装/.env --check
```

默认只读。它核对账号库、密钥能否配对、会话、任务日志和回执，给出数量，并在 `changes` 里列出每个相对路径或没写的路径应改成什么。

- 相对路径按配置文件所在目录计算。旧程序当时在别的目录启动，就加 `--working-dir`；程序放在别处，再加 `--program-dir`。
- `account_store_missing` 多半是算错了目录，**不要当成新安装**。
- 确认无误后加 `--write`。只改这些路径，先把原文件一字不动地留成 `<配置>.before-adopt-<时间>`。
- `notIncluded` 是数据目录里不认识的文件，备份不会带上。当前使用的配置文件会进备份，不列在这里。

## 能不能答

`GET /healthz` 只说明进程活着。`GET /readyz` 说明现在能不能答：能答是 200，不能是 503。

| 字段 | 含义 |
| --- | --- |
| `ready`、`reasons` | 不能答的原因：`draining`、`storage_unavailable`、`setup_required`、`no_ready_account` |
| `accounts.usable` | 现在可用的账号数 |
| `accounts.expired` | 需要重新登录的账号数。**有账号还没核对过时是 `"unknown"`**，不是 0 |
| `accounts.confirmedExpired`、`unchecked` | 已确认过期的数量、还没核对的数量 |
| `accounts.unconfirmedRefresh` | 续期没有得到确认、等人重新登录的账号数，已算进 `confirmedExpired`。没有时不出现 |
| `accounts.nearestExpiryAt`、`unknownExpiry` | 最近一次登录到期时间、到期时间未知的账号数。IMA 没给就是 `"unknown"` |

`/readyz` 不需要凭证，只有数量，不含账号名。不要经公网反代开放。

## 续期没有得到确认

`IMA_WEB_AGENT_REFRESH_RECORD_FIRST=1` 让每次登录续期先记到 `<账号库>.pending-refresh.json`，再发给 IMA；存好新登录后删掉记录。默认关闭，不改账号库。

| 中断的位置 | 结果 |
| --- | --- |
| 已记录，还没发出 | 账号停用等人，不再续期。这时分不清发没发出 |
| 已发出，没收到回答，或回答看不懂 | 同上 |
| 收到新登录，没有存好 | 重启后同上；进程还在时会继续尝试保存，存好即恢复 |
| 新登录已存好，记录没删掉 | 正常使用 |
| IMA 明确拒绝 | 账号等人重新登录，续期日志无需保留 |
| 根本没连上 | 不算未确认，照原有定时节奏再试 |

- 账号显示为 `refresh_unconfirmed`，不再接问题。在管理后台给它重新扫码登录，或删除账号，就解除。
- **打开后，一次续期超时就要有人重新扫码。** 不打开时，超时会自动再续，可能重复。
- 关掉开关也不会忽略已有的记录。`status`、`stop`、`backup`、`restore`、`adopt` 都会报出数量，备份和恢复会带上它。
- 旧程序不认识这份记录，会把同一个登录再续一次。所以 `rollback --check` 返回 `refresh_unconfirmed` 并拒绝：先在当前版本里重新扫码或删除账号，停止服务，再检查一次。账号转移同样拒绝，代码是 `transfer_refresh_unconfirmed`。
- 记录损坏时服务不启动，返回 `refresh_marker_invalid`。直接删掉它再启动，可能把同一个登录再续一次；能承受时才这么做，之后给失效的账号重新扫码。

## 与旧程序互换

用合成数据演练过原项目登记提交 `480d7d3`、正式版 `v0.8.2`（`2747704`）和本版互换。`IMA_QA_DEEP_ASK_AS_TASK` 与 `IMA_WEB_AGENT_REFRESH_RECORD_FIRST` 一起关、一起开都跑过。下表的发出次数是在模拟上游实际收到的累计次数。

退回前先从入口停止接收新问题，让本版继续处理已接单的工作。等保留中的题、运行中的回答和待保存的答案都到终态，并确认没有未确认的登录续期；有的话先重新扫码登录或删除该账号。然后停止本版，备份当前数据，再换程序。同一份数据只交给一个运行中的进程。**还可能退回旧程序时，先别配置兜底模型。**

| 本版交接时的状态 | 两个旧程序接手的实测结果 |
| --- | --- |
| 发出后中断、排队、取消 | 没看见完整答案的已发题标为结果未知，排队题各发一次，已取消题发零次。允许替换回答时，本版接手同一份中断数据，演练中重问一次后成功，累计两次。 |
| 日志末行只写了一半 | 忽略末尾半行，已发题标为结果未知，累计一次。 |
| 完整答案已记入任务日志 | 补上历史，累计一次。 |
| 已准备绑定新 Session、问题尚未发出 | 旧程序以 `model_selection_unavailable` 结束，零次。本版接手同一份数据时回答成功，发一次。 |
| 同一直接提问进行中被中断 | 相同请求键再交给接手端，返回 409，上游仍只收到一次。 |
| 保留中，已发零次或一次 | 旧程序以 `model_selection_unavailable` 结束，两种情况都没有再发。换回本版也不会继续原任务。 |
| 首轮断线，第二轮回答中被杀 | 原题标为结果未知，两次发送分别使用不同的 Session。旧程序和换回后的本版都没有再发。本版可新开 Session 接着追问。 |
| 换 Session 或换账号后已答成 | 历史和完整答案保留，原题累计两次。旧程序显式指定模型后可用获胜的 Session 追问，本版接手后也可沿用。 |
| 账号容量证据和两条兜底配置已保存，兜底未答过题 | 旧程序能启动，保留容量文件、默认及显式指定的策略文件。换回本版后可继续读取配置和回答。 |
| 当前 Session 用自定义兜底模型答成 | 旧程序用当前数据启动时返回 `kernel_session_conflict`。退出前后状态文件逐字节一致，本版可用原数据启动并继续追问。 |
| 兜底答过，后来换到新 Session 由官方模型答成 | 在演练的这一份数据上，两个旧程序能启动，旧的兜底问答也在历史里。这个结果只覆盖了当前会话绑定已由官方 Session 替换的情况。 |

旧程序对绑定了本版内核的对话要求显式传 `modelSelection`，省略时返回 409 `model_selection_required`，原任务和历史仍在，上游不会收到这次请求。上游模型目录如果仍返回旧程序无法解析的自定义模型条目，显式选官方模型也可能返回 409 `model_selection_unavailable`。演练中，上游只返回官方模型目录时，后来换回官方 Session 的对话和仅配置兜底的对话均能在旧程序继续追问。对本版带 `answerRestart` 提交的原请求键，旧程序返回 409 `idempotency_conflict` 并保留原任务。换回本版后可用原键重放，且不会重新发送。

换路重答后，本版用空的 `superseded` 事件占住首轮事件编号。两个旧程序的快照编号仍连续，但会显示日志里的首轮事件。首轮已输出半截正文、换路后答完的任务，读取旧版快照时可能看到首轮半截接着第二轮完整答案。历史里的最终答案仍是一份。首轮没有出正文的换路任务没有这段多余文字。

已经用兜底答过题的安装，应继续运行本版，或恢复到开始使用兜底前的备份再使用旧程序。**恢复较早的备份会丢掉备份之后的问答**，也会回到那份备份记录的账号凭证状态。

在服务包目录使用 Node 22 重跑。旧程序需提前按自身锁文件安装依赖。测试核对登记提交的文件摘要，或核对 `v0.8.2` 的提交和工作区状态，前后各检查一次。

```sh
IMA_FORMER_SERVICE_ROOT="<旧程序目录>" ROUND_TRIP_SWITCHES=off node --test test/data-round-trip.test.mjs
IMA_FORMER_SERVICE_ROOT="<旧程序目录>" ROUND_TRIP_SWITCHES=on node --test test/data-round-trip.test.mjs
```

省略 `IMA_FORMER_SERVICE_ROOT` 时只跑本版重启，与旧程序的对照会标为跳过。

## 备份与恢复

备份包含账号库、**账号密钥**、会话、任务、回执和配置，拿到它就能使用这些账号。目录权限 `0700`，文件 `0600`；要离开本机，请先加密。

- 写完、逐个读回核对摘要后，目录才得到正式名字。中途被杀会留下 `<目录>.partial-…`，里面同样有密钥，确认后删除。
- 恢复先核对全部摘要，再写入空目录，最后才放账号库。中途被杀留下的目录启动不了：删掉它，重新恢复。
- `restore` 不会启动服务。**原服务还在用这些账号时，不要启动恢复出来的那一份**，两边同时续期会让登录失效。输出里的 `notice` 也写着这一条。
- 续期标记随备份恢复，没得到确认的续期不会再续一次。
- 退回版本不要用备份。备份之后凭证可能已续期，旧凭证会失效，新会话也会丢。备份只用于当前数据已损坏时。

### 恢复后不会自动提问

备份之后，原服务可能已经把没做完的问题答完了，所以恢复出来的那一份不再问。普通重启不受影响，排队的任务照旧继续。

| 备份时的样子 | 恢复后 | 同一个请求键再来 |
| --- | --- | --- |
| 排队中，或正在问 | 任务成为 `indeterminate`，原因 `execution_interrupted` | 返回原任务，不重问 |
| 直接提问（`deep-ask`）还没有结果 | 回执成为 `unknown`，从恢复时起再留 7 天 | 返回 409，不重问 |
| 答案已收全，还没写进会话 | 下次启动写进会话，任务成功 | 返回原任务 |
| 已经结束 | 不变 | 与原服务相同 |

`unfinished` 给出改了几个任务、几张回执。需要再问的，由人换新的请求键提问。

### 恢复成一个新实例

```
restore --from <备份> --state-dir <临时目录> --target-dir <最终目录> --port <端口>
```

先写进临时目录，再由管家把整个目录改名到最终位置，然后才启动。两个新参数要一起给；最终目录必须还不存在。

| 配置 | 写成什么 |
| --- | --- |
| 全部数据路径 | 最终目录下的位置 |
| `PORT` | 给出的端口 |
| `IMA_QA_LISTEN_ADDRESS` | `127.0.0.1` |
| `IMA_QA_INTERNAL_SERVICE_TOKEN` | 留空；启动时用 `LOCAL_MODULE_TOKEN` 给，没给时内部接口不开放 |
| 其他设置，含 `IMA_QA_API_TOKEN`、`IMA_QA_ADMIN_TOKEN`、`IMA_QA_APPLICATIONS_JSON` | 与备份相同 |

账号密钥和登录信息照旧来自备份。写到一半被杀，换一个临时目录重来，备份不会变；留下的临时目录里有密钥，确认后删除。

不给这两个参数时，端口、监听地址和内部令牌都保持备份里的样子，只改数据路径。

不在备份里：`web-agent-accounts/` 旧明文导出、网页预览缓存、配套网站自己的数据。

## 给管家的约定

[module.json](../module.json) 写明名字、版本、启动方式、健康检查、数据位置、数据格式版本和兼容的程序版本。约定名是 `local-module/1`，不绑定任何一个主程序。

- 单独安装包的根目录有一份 `module.json`，打包时由服务自己的那份生成，只有入口和装依赖的命令多了目录。解开、装好依赖后，把整个 `package` 目录交给管家。
- 端口由管家定：安装时替换 `{port}`，启动时用 `health.portSetting` 写的变量名给同一个端口。
- `actions.start.timeoutSeconds` 是启动最多要等的秒数，已算上等锁过期。
- `listen` 写明监听设置的名字、新装时的值和没设置时的行为。
- `credentials.internalToken` 写明令牌的变量名、用法和适用路径。
- 装好的依赖里只有指向包内的相对链接，服务运行时不往程序目录写东西。
- `actions` 是上面七件事，加上可选的 `restore`（[恢复成一个新实例](#恢复成一个新实例)）；`{config}` 这类占位符在 `placeholders` 里说明。
- `upgrade` 和 `rollback` 的 `steps` 按顺序执行，任一步失败就停下。带 `host` 的步骤由管家完成。
- `host.verifiedHostVersions` 现在是空的：还没有和任何主程序联调过。
- 本机控制口只监听 `127.0.0.1`，令牌在账号库旁边的 `.control.json`，权限 `0600`，随进程结束删除。管家应使用命令，不要直接调用它。

## 给引导页的接口

装机引导用这组接口填知识库 ID、扫码登录、做一次测试提问。三个条件都满足才存在，否则和没有这组接口时一样：

- 用 `imapy-service start --config` 启动；
- 启动环境给了 `LOCAL_MODULE_TOKEN`，写在配置文件里不算；
- `IMA_QA_LISTEN_ADDRESS` 是 `127.0.0.1`（或 `::1`）。

每个请求都带 `Authorization: Bearer <LOCAL_MODULE_TOKEN>`。后台密码、应用自己的令牌在这里都不能用，这个令牌也进不了后台。出错一律是 `{"error":"固定代码"}`。

| 请求，前面加 `/internal/setup` | 作用 |
| --- | --- |
| `GET /state` | `knowledge`、`login`、`scopeRef`、`restartRequired`、`knowledgeChangeable`、`reason`、`devicePreparation` |
| `PUT /knowledge` | 正文 `{"knowledgeBaseId":"..."}`，接受数字 ID、带 `knowledgeBaseId` 的官方链接和官方 `/wiki/?shareId=…` 分享链接。写进配置文件，重启后生效。同值重发成功 |
| `POST /login` | 正文 `{"requestId":"<UUID>"}`，返回 `attemptId`、`state`、`expiresAt` |
| `GET /login/:attemptId` | 进度：`state`、`reason`、`qrVersion`（二维码换一张加 1，还没有是 0） |
| `GET /login/:attemptId/qr` | 二维码图片；没有时 404 `qr_not_ready` |
| `DELETE /login/:attemptId` | 取消，浏览器关干净后才返回。已经结束的，返回原来的结果 |
| `POST /test-question` | 正文 `{"requestId":"<UUID>"}`，**向 IMA 发一次固定的测试提问**，返回 `requestId`、`state`、`reason` |
| `GET /test-question/:requestId` | 测试提问的结果，字段同上；没有这次时 404 `question_not_found` |

**登录成功不等于能答题。** 登录不发起任何提问，而账号要通过一次测试提问才会启用。所以登录后 `login` 是 `ready`，`reason` 是 `qualification_required`，`/readyz` 仍是 503，直到有人点一次测试提问，或在管理页验证这个账号。

- `knowledgeChangeable` 是 `true` 时才能换成别的知识库 ID。改回正在运行的那个，不用重启。
- 改了 ID 还没重启时，本进程不接受提问，也不能添加账号，`/readyz` 是 `setup_required`。改回来就恢复。
- `imapy-service init --knowledge-base-id` 和生成部署配置的 `npm run setup:provider-a -- --kb` 接受同样的输入。只有主动提交分享链接时才访问 IMA 换取编号。

| `PUT /knowledge` 被拒绝，配置没有改动 | 含义 |
| --- | --- |
| 409 `knowledge_already_set` | 已有账号（包括停用和配置中的账号），或解析分享链接期间另一个设置请求已写入 |
| 409 `login_busy` | 有进行中的登录，管理页的也算 |
| 409 `knowledge_in_use` | 没有账号，但有问过的会话、任务或请求回执。它们没有都记下属于哪个库，换库后可能串到新库 |
| 503 `storage_unavailable` | 账号库或这些数据读不到、数不清 |
| 400 `knowledge_id_invalid` | ID 格式不对 |
| 400 `knowledge_share_invalid` | 分享链接格式或地址不对 |
| 403 `knowledge_share_login_required` | IMA 明确要求登录才能打开分享 |
| 422 `knowledge_share_unreadable` | 没有读到与此分享相符的知识库信息 |
| 503 `knowledge_share_unavailable` | 连接超时、请求失败或响应超过大小上限 |
| 503 `config_unreadable`、`config_not_writable`、`disk_full` | 配置读不了、写不了、磁盘满 |

- 同一个登录的 `requestId` 只开一次，重启后也一样。已有进行中的，新的 `requestId` 归到那一次。
- 管理页正在接入账号时，返回 409 `login_busy`。
- 没填 ID 返回 409 `setup_required`；填了还没重启返回 409 `restart_required`；正在停止返回 503 `service_draining`。
- 停止服务会立刻取消这里开的登录，不等它超时。
- 登录记录在账号库旁的 `.setup-logins.json`，只有编号、状态和临时浏览器的目录，不进备份。旧程序不读它。
- 服务被强杀时，没做完的登录下次启动后是 `failed`、`service_restarted`，留下的临时浏览器同时清掉。

| 登录的 `reason` | 含义 |
| --- | --- |
| `qr_expired`、`qr_unavailable` | 二维码过期；页面上还没读到二维码，仍在试 |
| `browser_not_found`、`browser_start_failed`、`browser_closed` | 没装浏览器、起不来、中途被关 |
| `ima_unreachable` | 打不开 IMA 页面 |
| `knowledge_access_denied`、`knowledge_check_failed` | 账号不能用这个知识库；没查清 |
| `account_conflict` | 账号已停用或与已有账号冲突，要到管理页处理 |
| `quick_login_blocked` | 页面走了本机微信快捷登录，已停止 |
| `device_info_failed`、`device_info_not_saved` | 设备信息没读到；登录已保存但设备信息没存好 |
| `cancelled`、`service_stopping`、`service_restarted`、`login_already_saved` | 被取消、服务停止、服务重启过、取消时登录已保存 |
| `storage_unavailable`、`restart_required`、`login_failed` | 没存好、登录已保存但要重启才生效、其他失败 |

### 测试提问

整组接口里只有 `POST /test-question` 会提问，必须由人点了才调用。它就是管理页的“验证账号”，问题固定，返回里没有答案。

`devicePreparation` 为 `null` 时，当前没有适用的已登录账号，或未配置自动补取。其它情况下返回 `{ state, reason }`。状态 `ready` 表示设备信息已就绪，`preparing` 表示后台正在补取或已排队，`failed` 附带最近的固定原因码。单次补取限时 25 秒，失败后可按后台计划重试。补取过程中试答返回 409 `device_preparing`，这次点击不发题也不登记请求编号，可以用原编号重试。补取失败时仍可按原有规则试答。

| `state` | 含义 |
| --- | --- |
| `running` | 正在问，最长约一分钟 |
| `passed` | 通过，`/readyz` 可用。本来就能答题时不提问，`reason` 是 `already_ready` |
| `failed` | 确定没通过 |
| `unknown` | 问题可能已发出，但不知道结果。不会自动重问 |

- 同一个 `requestId` 最多问一次，重启后也一样。已有进行中的，新的 `requestId` 归到那一次。想再试，由人再点一次，换新的 `requestId`。
- 一次只问一个账号，通过一个就能答题。有多个待验证时，先选还没试过、最近添加的；没通过也不会自动换下一个，再点一次才换。
- 停止服务时等这次问完再退出；被强杀的，下次启动后是 `unknown`、`service_restarted`。
- 记录在账号库旁的 `.setup-questions.json`，只有编号和结果，不进备份，保留最近 100 次。这个文件损坏时不提问，返回 503 `storage_unavailable`。

| 没有提问就拒绝，同一个 `requestId` 可以再用 | 含义 |
| --- | --- |
| 409 `setup_required`、`restart_required` | 没填知识库 ID；要先重启 |
| 409 `login_required`、`login_expired`、`login_unknown` | 没登录、登录过期、登录状态没查清 |
| 409 `verification_busy`、`account_busy`、`account_cooling` | 管理页正在验证、账号正忙、账号在冷却 |
| 409 `no_ready_account` | 没有等待验证的账号，例如都被停用，要到管理页处理 |
| 503 `service_draining`、`storage_unavailable`、`config_unreadable` | 正在停止、无法落盘、配置读不了 |

| 结果的 `reason` | 含义 |
| --- | --- |
| `quota_exceeded`、`upstream_error` | IMA 说额度用完或太频繁；IMA 明确报错 |
| `login_expired`、`knowledge_access_denied` | 登录失效；账号不能用这个知识库 |
| `timeout`、`connection_lost` | 超时；问题发出后连接断了或回答不完整 |
| `answer_unconfirmed` | 有回答，但不能确认引用了知识库 |
| `result_unconfirmed`、`restart_required` | 问完了但没确认账号已启用；已通过但要重启才生效 |
| `cancelled`、`verification_busy` | 在管理页被取消；管理页抢先开始验证 |
| `service_restarted`、`storage_unavailable` | 问到一半服务没了；结果没存好 |

## 错误代码

| 代码 | 含义 |
| --- | --- |
| `arguments_invalid`、`command_unknown` | 参数或命令不对 |
| `config_missing`、`config_invalid` | 配置文件不存在、内容不对 |
| `config_edit_unsafe`、`config_not_representable`、`config_backup_failed` | 无法只改路径、有值写不进配置文件、原配置没留好；配置没有改动 |
| `existing_installation_protected`、`target_not_empty`、`output_exists` | 目标已有内容，没有改动 |
| `install_settings_conflict` | 已经装好，端口或知识库与这次给的不同，没有改动 |
| `listen_address_unavailable` | 本机没有 `IMA_QA_LISTEN_ADDRESS` 写的地址 |
| `port_conflict` | 启动环境里的 `PORT` 与配置不一致，没有启动 |
| `account_store_missing`、`account_store_invalid`、`account_store_retired` | 账号库不在、损坏、已迁往别处 |
| `account_key_missing`、`account_key_mismatch` | 密钥不在、与账号库不配对 |
| `conversation_store_invalid`、`request_receipts_invalid`、`state_file_unsafe` | 会话或回执损坏、数据文件是链接 |
| `task_journal_unpaired`、`task_journal_corrupt`、`task_store_unavailable` | 任务日志不成对、损坏、无法使用 |
| `state_format_unsupported`、`version_unverified` | 数据格式不认识、版本没有核对过 |
| `account_store_in_use`、`service_running`、`port_in_use` | 数据被占用、服务在运行、端口被占用 |
| `service_not_running`、`service_unreachable`、`service_stopping` | 没在运行、占着数据但没有回应、已在停止 |
| `refresh_unconfirmed`、`refresh_marker_invalid` | 有续期没有得到确认，不能退回；续期记录损坏 |
| `service_starting`、`start_cancelled` | 还在启动，没有任务可等；启动途中被要求停止 |
| `drain_timeout`、`storage_unavailable` | 还有任务没做完、无法落盘 |
| `output_parent_missing`、`output_inside_state` | 备份目标的上级目录不存在、目标在任务目录里 |
| `disk_full`、`permission_denied`、`backup_write_failed`、`restore_write_failed` | 写入失败，没有留下半份结果 |
| `backup_corrupt`、`state_changed` | 备份摘要不一致、备份期间数据有变化 |
| `command_failed` | 其他错误，不显示原文以免泄露内容 |
