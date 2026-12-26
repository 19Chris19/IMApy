# 双向查询

管理页可以按账号查它接过的题和状态变化，也可以从任务编号、会话编号或 64 位请求键找到题和账号。管理员可直接读取 `GET /api/admin/trail`。响应禁止缓存。

| 参数 | 说明 |
| --- | --- |
| `q` | 完整任务编号、至少前 8 位的任务编号、会话编号或请求键 |
| `account` | 尝试过的任一账号编号 |
| `status` | `active` 排队或执行中，`succeeded` 答成，`rescued` 查回或换路答成，`failed` 失败、取消或结果不明 |
| `before` | 原样传回上一页的 `nextBefore`。同时用最后一条的时间和任务编号定位 |
| `limit` | 默认 30 条，最多 100 条 |

响应中的 `schema` 固定为 `imapy_trail_v1`，`observedAt` 是查询时间，`nextBefore` 为空表示没有更早的任务。时间用 UTC。

- `account` 是按账号查询时的现况，含 `id`、`name`、`state`、`evidence`（最近答成或检查的证据）、`loginExpiresAt`、`loginFailedAt`、`loginFailedBy` 和 `limit`（并发上限）。
- `tasks` 含 `taskId`、`conversationId`、`application`、`internal`、`model`（`ref` 和可能为空的 `name`）、`web`、`status` 和固定 `reason`。`receivedAt`、`startedAt`、`sentAt`、`firstTextAt`、`finishedAt` 分别是收到、开工、发出、出字和结束时间。任务的 `account` 含 `id`、`name`、`deleted`、`stateNow`。`accountChanges` 含最后一个账号在开工前五分钟到结束后五分钟内的最近五条变化，以及其他尝试账号与本题直接关联的变化。
- `attempts` 是各次尝试的步骤、路线、账号及名称、开始和结束时间、发送时间、故障与查答结果。直接答成的 `rescued` 为空。`heldAt` 是首次保留时间。
- `changes` 最多 50 条，含 `at`、`accountId`、`accountName`、`from`、`to`、`cause`、`taskId`。历史把回答中、检查中和未确认并入可用。添加、删除、恢复登录、续期和检查失败也会记录。没有关联题目的变化中 `taskId` 为空。按题查时该列表为空，相关状态变化仍在题目里。
- `refused` 最多 50 条，含 `at`、`kind`、`code`、`application`、`conversationId`、`requestKey`。按账号查时为空，按题查时用会话编号或请求键匹配。如果任务已经被接收，账号不足时仍按服务的调度状态显示为排队或失败。

账号历史和拒绝摘要保存在账号库旁的私有文件，最多 90 天、5 MB，先移除最老的记录。服务重启后继续读取同一份历史。备份和恢复会带上它。拒绝和启用 `IMA_QA_DEEP_ASK_AS_TASK` 后留存的直接提问失败摘要共用每分钟 60 条额度，超出时累计次数。失败摘要会显示为内部失败任务，未记录的字段为空。直接提问关闭该开关时没有任务编号，开启后直接提问的成功任务仍在答完后移除。

持久任务的留存见 [持久问答任务](DURABLE_QA_TASKS.md)。查不到可能是编号没匹配、记录已过期、旧任务从未记下账号，或历史写盘失败。查询不返回问题、答案、来源标题或账号凭证。


## 调度看板与兜底

- `GET /api/admin/board` 的 `dispatch` 提供规则表、当前保留数和按看板时区划分的最近七天结局。取消和仍在保留的题不计入七天结局。
- 七天统计取自现有的持久任务收据。回放事件通常在 24 小时后裁剪，收据最长保留 30 天。达到存储数量上限时，超过两天的收据可能提前淘汰。看板只计入还留在盘上的记录。
- `PUT /api/admin/model-policy/backups` 用 `{backups:[{accountId,modelRef,coversModelRef}]}` 保存零至两个有顺序的兜底。两个兜底须覆盖同一官方模型，空数组取消兜底。
- `POST /api/admin/model-policy/backups/test` 接收 `{accountId,confirm:true,authorizedRequestCount:1}`，给指定的兜底账号发一条固定试答问题。
- `accounts[].limitTested` 表示该账号的当前身份有实测并发资格证明。已验证上限大于一时，配置为兜底的账号会为兜底路线保留一个可用名额。
