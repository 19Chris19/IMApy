# 管理看板

`GET /api/admin/board?utcOffset=480` 沿用管理员鉴权，禁止缓存。页面可每三秒读取。接口只使用已加载状态。时区参数单位为分钟，范围为 −720 到 840，必须是 60 的倍数。缺省为 0，无效值返回 400。例中 `today.timezone` 为 `UTC+08:00`，`observedAt` 仍是 UTC 时间。

- `service` 汇总能否答题。能答且有登录异常、未确认状态或非人工停用的账号时为 `attention`，其余可答情况为 `ok`。账号休息、人工停用和检查中不算待处理。没有可答账号为 `down`，未配置库或账号为 `setup`，维护为 `maintenance`，证据不足为 `unknown`。
- `capacity` 给出可答账号、登记账号、并发上限、执行中和排队数。`accounts` 给出状态、证据、回答阶段、登录时间、今日数据和可用动作。账号状态取自 `accountEvidence`。
- `models` 读取已加载的模型目录。开启 `followOfficial` 时使用官方策略决定默认模型和启用集合，否则使用本地策略。`isNew` 缺省为 `false`。库可达性来自历史检查。`events` 仅输出有证据的最近二十条。未知值用 `null`。

## 当前准入和真实换路

标题和调度图共用 `admission` 的 `state`、`canAccept` 和 `reasons`。其中 `canAccept=null` 表示证据不足。`website` 和 `bot` 分别给出可派发的账号数和名额。机器人名额对应 `knowledge_agent`，其他 Bot 策略另有资格和容量。两个渠道共用账号池和队列，不能把名额相加。`slots` 是共享队列上限，`busy` 和 `free` 是共享队列的在用和剩余名额，另可读取 `queued` 和 `held`。保存不可用时两个渠道都无法接题。

`dispatch.rules` 是策略说明。`dispatch.recent` 最多返回十条实际发生故障、换路、查回或兜底的记录，包含每次尝试的 `sentAt`、`reasonCode` 和查回结果，以及整题剩余发送次数 `sendsRemaining`。账号行的 `reasonCode` 是当前状态，`lastDispatchFailure` 只保留带时间的历史原因。健康历史中的 `partialShare` 是部分可用时间占已知运行时间的比例，分母和 `uptime` 相同，排除维护与未知时间。

| 原因 | 是否派题 | 自动恢复 | 管理员动作 |
| --- | --- | --- | --- |
| `device_context_missing`、`ima_web_device_context_missing`、`model_device_context_missing` | 跳过需设备信息的线路 | 本账号设备补齐后恢复，旧线路依据自己的资格 | 查看自动补录，补录失败时可扫码 |
| `ima_web_library_not_in_catalog`、`knowledge_base_unavailable` | 完整目录确认缺库后跳过账号 | 加回知识库后，现有空闲检查可复核并恢复，默认间隔 30 分钟 | 恢复库访问后可立即检查。历史停用记录需具备资格后启用 |
| `model_knowledge_scope_mismatch` | 拒绝作用域冲突的请求，或在现行任务中换路 | 取决于任务实际库范围和账号资格 | 核对请求和账号的知识库 |
| `credential_generation_stale` | 停止使用旧凭据的尝试 | 新代凭据、目录与线路资格就绪后可以接新题 | 核对凭据保存和目录，不凭历史原因要求扫码 |
| `ima_web_model_unavailable`、`model_selection_unavailable` | 跳过不支持的模型或线路，其他合格线路可用 | 目录和策略可用后恢复。已发送且明确返回失败的官方线路可有 10 分钟的临时阻断 | 查看模型与目录 |
| `model_temporarily_unavailable` | 受影响的官方模型按现有策略换路 | 临时阻断到期后再试，有弹性调度时还可能冷却 | 核对模型状态。1301 和 200005 的额度含义未证实 |
| `rate_limited` | 冷却期间跳过受影响账号 | 弹性退避结束，或常规可配置冷却结束，默认 120 秒 | 等待恢复 |
| `auth_expired`、`auth_rejected`、`refresh_rejected` | 跳过账号 | 如满足现有续期条件，可从成功的续期恢复 | 扫码恢复 |
| `refresh_unconfirmed` | 跳过账号 | 等待确认，遵守续期防重规则 | 先检查状态 |
| `account_disabled_no_reason` | 跳过账号 | 需管理员处理 | 已停用，没有记录原因。检查后按需启用 |

## 今日统计

终态回执按绝对小时入桶。查询合并当地零点到当前小时的桶，`hour` 是当地 0–23。内存保留最近 48 个绝对小时，旧桶在新写入或读取时清理。保存和丢弃成功后更新索引，重启从保留的回执重建。只统计成功和失败，排除取消、结果不明和未保留的旧请求。每账号依赖回执能证明的归属。中位数取成功请求从接收到终态的毫秒数。正文事件保留 24 小时，终态回执可继续用于统计。

## 网站设备信息

账号的网站检查因缺设备信息而未就绪时，`checks.website.device` 可显示 `waiting`、`reading` 或 `retry_wait`。`failureReason` 是 `timeout`、`network`、`browser_unavailable`、`page_changed`、`identity_mismatch`、`save_failed` 或 `null`。`failedAt` 和 `nextRetryAt` 使用 UTC 时间或 `null`。设备补上后由现有流程读取模型列表。历史沿用 `device_saved` 和 `website_off/on`。

## 扫码与预览

管理员发起 `POST /api/admin/enrollments`，轮询任务并从 `…/:id/qr` 取图。关注 `preparing → scan → confirm → library → test → done`，任务也可能结束为 `failed` 或 `cancelled`。`qrUpdatedAt` 表示观察到图像变化。上游自动换码未做真实验证。任务过期时按 `failure.canRestart` 重新发起。配置私有 `IMA_IMAPY_DEVICE_CONTEXT_PATH` 后，启用网站内核时会自动补录缺失设备信息。`IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE=0` 只关闭扫码窗口里的设备采集。

轮询结果的 `result` 分别记录三项。

- `login` 为 `saved` 或 `not_saved`，表示本次是否保存了登录态。
- `knowledge` 为 `passed`、`failed`、`answered_not_saved` 或 `not_tested`。`answered_not_saved` 表示试答通过但资格未存上，任务结束为 `failed`，已保存的登录仍可用于重试资格。重新登录同一账号时，保留下来的有效资格也显示 `passed`。
- `website` 为 `available`、`device_context_missing`、`catalog_unavailable` 或其他固定的不可用原因码。

只有 `login=saved`、`knowledge=passed`、`website=available` 同时成立时，`result.complete` 才为 `true`。`state=completed` 表示本次接入流程已结束，具体完成项以 `result` 为准。

在服务目录运行 `node test-support/admin-board-preview.mjs`，仅监听回环地址 3318。`?scene=ok|one|all|setup|slow|error` 切换场景，`?enroll=expired|failed` 切换扫码失败场景，`?enroll=ok` 恢复正常。数据、流程和二维码均为模拟。
