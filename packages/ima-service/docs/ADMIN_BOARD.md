# 管理看板

`GET /api/admin/board?utcOffset=480` 沿用管理员鉴权，禁止缓存。页面可每三秒读取。接口只使用已加载状态。时区参数单位为分钟，范围为 −720 到 840，必须是 60 的倍数。缺省为 0，无效值返回 400。例中 `today.timezone` 为 `UTC+08:00`，`observedAt` 仍是 UTC 时间。

- `service` 汇总能否答题。能答且有登录异常、未确认状态或非人工停用的账号时为 `attention`，其余可答情况为 `ok`。账号休息、人工停用和检查中不算待处理。没有可答账号为 `down`，未配置库或账号为 `setup`，维护为 `maintenance`，证据不足为 `unknown`。
- `capacity` 给出可答账号、登记账号、并发上限、执行中和排队数。`accounts` 给出状态、证据、回答阶段、登录时间、今日数据和可用动作。账号状态取自 `accountEvidence`。
- `models` 读取已加载的模型目录。开启 `followOfficial` 时使用官方策略决定默认模型和启用集合，否则使用本地策略。`isNew` 缺省为 `false`。库可达性来自历史检查。`events` 仅输出有证据的最近二十条。未知值用 `null`。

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
