# IMA 调度规则

`@ima-local/dispatch` 是服务版使用的 CommonJS 纯函数包。调用方传入时间、失败记录和路线状态。规则包只返回一个带原因代码的动作。

- **对话**一直留在服务这边，换账号或换 Session 时沿用这条对话。
- **Session** 是 IMA 里的会话，同一时间只答一个问题，需要时可以换一个。
- **账号**可以同时开多个 Session。
- **路线**由账号和模型类型组成。`official` 用官方模型，`backup` 用你在 IMA 里配置的模型。

## 规则表

`rules.js` 导出的 `STEPS`、`TROUBLES` 和 `LIMITS` 都能直接转成 JSON。阶梯从左到右找第一个能走的步骤。空阶梯表示直接结束。

<!-- rules:start -->
| 步骤 | 名称 | 说明 |
| --- | --- | --- |
| `same_session` | 原 Session | 接着上次聊 |
| `new_session` | 换个 Session | 还用这个账号 |
| `other_account` | 换个账号 | 别的官方账号 |
| `backup` | 兜底账号 | 用你自己的模型 |
| `hold` | 先保留问题 | 恢复后自动答 |
| `look_up` | 回去查答案 | 看它答完没有 |
| `first_ask` | 新对话 | 选一个能答的账号 |

| 故障 | 名称 | 说明 | 阶梯 |
| --- | --- | --- | --- |
| `unknown_outcome` | 断线 | 不知道答没答完，先回原 Session 查。查到就直接给用户，查不到再换一个 Session 重问。 | `look_up` → `new_session` → `other_account` → `backup` → `hold` |
| `session_lost` | Session 失效 | 账号没有问题，在同一个账号里开个新 Session，带上最近几轮接着答。 | `new_session` → `other_account` → `backup` → `hold` |
| `limited` | 限流 | 是账号被限了，换 Session 没用。让它歇一会儿，直接换别的账号。 | `other_account` → `backup` → `hold` |
| `account_unfit` | 账号用不了 | 这次先换别的账号答。账号需要怎么处理，要看具体原因。 | `other_account` → `backup` → `hold` |
| `model_gone` | 模型用不了 | 当前线路的模型用不了，先找别的官方账号，都不行再用兜底。 | `other_account` → `backup` → `hold` |
| `ima_error` | IMA 临时出错 | 先换一个 Session 再试一次，还不行就换账号。 | `new_session` → `other_account` → `backup` → `hold` |
| `refused` | IMA 拒答 | 换谁答都一样，所以不重试，直接把原因告诉用户。 | 直接结束 |

| 时限和次数 | 值 |
| --- | --- |
| `sends` | 2 |
| `holdMs` | 7200000 |
| `busyWaitMs` | 20000 |
| `recentTurns` | 3 |
| `recentChars` | 6000 |
| `lookupMs` | [0,5000,15000,30000,60000] |
| `holdRetryMs` | [30000,60000,120000,300000] |
<!-- rules:end -->

`classify` 先识别 HTTP 401、403、429 和 5xx，再识别结束码 1402 和 429，接着匹配错误码。其他非零整数结束码归为 `ima_error`。其余错误按是否已经发到提问接口，归为 `unknown_outcome` 或 `ima_error`。断线或空答案也按这条规则处理。

同一个问题跨轮最多发送两次，查答案和发送前失败不计入。发送前失败的同一账号、类型和 Session 方式，本轮只试一次。限流或账号用不了会排除该账号的两条路线，模型用不了只排除出错路线。起点优先官方路线，官方还有名额在忙时也先等它。换新 Session 时，最近 3 轮、最多 6000 字符的上下文由调用方提供。

## 五种动作

| 动作 | 调用方拿到什么 |
| --- | --- |
| `ask` | `step`、账号 `accountId`、路线类型 `kind` 和 Session 方式 `session` |
| `look_up` | 查哪一个账号的原 Session，以及过多少毫秒查 `afterMs` |
| `wait` | 等空位。`untilMs` 是重新选择路线的时间，`null` 表示等外部状态变化 |
| `hold` | 保留问题，过 `afterMs` 毫秒再评估。醒来时把 `round` 加一 |
| `finish` | `outcome` 为 `answered`、`refused`、`stopped`、`failed` 或 `unknown` |

每个动作都带固定的 `reason` 代码。`lookup.count` 是对最后一次提问已完成的查答次数。`held.since` 是首次保留的时间，`held.count` 是已经保留的次数。每次重新评估若仍需保留，才检查两小时期限。

## 断线例子

问题已经发到 IMA，连接却断了。`classify` 返回 `unknown_outcome`，`decide` 先返回 `look_up`，让服务立即回原 Session 查。如果查到答案，返回 `finish` 和 `answered`。如果没找到，两次查验后就继续尝试新 Session。用户已经看到半截且页面无法替换时，返回 `finish` 和 `unknown`，避免把第二份回答接到半截后面。
