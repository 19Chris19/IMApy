# 账号容量实测

在受控窗口测量。先确认有权使用指定账号和共享知识库，账号已登录、可访问知识库、已具备问答资格且未在休息。等普通用户题答完、队列清空再开始。这会实际消耗问答额度。题目由服务固定生成，每题创建新会话，结果不进入用户历史或用户统计。

以下命令使用运维环境设置的 `BASE_URL` 和 `ADMIN_TOKEN`。把示例账号 ID 和题数替换为本次批准的值。

```sh
curl -fsS "$BASE_URL/api/admin/capacity-tests/plan" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"accountIds":["fixture-id"],"mode":"measure"}'

curl -fsS "$BASE_URL/api/admin/capacity-tests" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"accountIds":["fixture-id"],"mode":"measure","maxQuestions":120,"confirm":true,"authorizedRequestCount":120}'

curl -fsS "$BASE_URL/api/admin/capacity-tests" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -fsS -X DELETE "$BASE_URL/api/admin/capacity-tests" -H "Authorization: Bearer $ADMIN_TOKEN"
```

先看计划的 `maxQuestions`、`maxSeconds` 和 `estimatedQuestions`、`estimatedSeconds`。上界根据阶段时长、最短间隔、最多恢复探针和请求超时推算。估算按每题 42 秒、验证间隔 3 秒、一次验证且无需恢复探针计算。实际题数由 `maxQuestions` 硬限制，必须和 `authorizedRequestCount` 一致。单次计划最多批准 4000 题。多账号先逐个测，再一起测三分钟。使用 `mode:"verify"` 可以借用现有实测账号中吞吐最低的一组参数，从验证阶段开始。

## 读报告

- `gapMs` 是确认安全的启动间隔，`gapRange` 保留观测区间。并发上限可能遮住真实间隔。出现 `gapEstimated` 时，调度取该观察值和 3 秒中的较小值。
- `concurrent` 是验证选中的并发数。`perMinuteStarts` 是每分钟启动数。`atLeast` 表示只观察到下界。观察不到分钟上限时，调度沿用验证过的启动间隔。
- `recoverMs` 是从限流到恢复的安全观察值。`recoveries` 保留每次的上下界、原因、在途数和观察是否推迟。`recoveryConflict` 提示区间有冲突。若上界都受并发或分钟窗口遮挡，`recoveryEstimated` 标记短休息估计；再次限流会延长休息。
- `secondsPerAnswer`、`firstTextSeconds` 分别是完成和首字的中位数。`perMinute` 是三分钟验证窗内实际答成数折算为每分钟。
- `together` 的 `ok` 表示一起测达到单账号结果之和的 85%，`slower` 表示低于这个值，`failed` 表示一起答时发生限流或失败。`combinedPerMinute` 给出一起测的吞吐。
- 预算用尽、收到用户题或手工取消后停止新探针。已通过的账号结论继续生效。服务重启后可用同账号、同模型再次发起测试，从已落盘阶段接着做。更换登录身份后，旧证据失效。

账号结论保存在账号库旁的 `.capacity.json` 伴随文件。恢复旧调度时可设 `IMA_QA_ELASTIC_ENABLED=0` 后重启，走静态名额。要保留弹性调度并恢复先前的实测结论，先停止服务，从同一个账号库的备份恢复伴随文件，再启动。备份和恢复都应保留文件的私有权限。

仓库验收使用合成账号、本机假 IMA 和逻辑时钟。隐藏上限、探针耗量、吞吐和等待时间都是离线模拟结果。实际账号的吞吐、额度和冷却需要在获准的窗口另行验证。
