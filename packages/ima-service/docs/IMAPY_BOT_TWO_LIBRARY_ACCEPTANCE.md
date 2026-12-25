# IMApy 机器人双库验收

在获准的 Provider A 测试部署上执行。让同一测试账号可以读两个独立测试库，在各库的测试资料标题和正文中放不同的随机标记。配置 Provider 只绑定目标库，另一个库用作负对照。标记由 12–100 个 ASCII 字母、数字、下划线或连字符组成，彼此不包含。问题和近期上下文都不要提供这两个标记。选择可从目标资料答出标记的问题，并为要求联网的场景选择还能产生可核对网页来源的问题。

启用 Air 扩展合同和 IMApy 内核，配置指定库、合格账号、设备上下文和支持联网增强的默认快速模型。把测试应用加入现有应用名单，仅在该验收部署开启 `IMA_IMAPY_DEFAULT_TASKS_ENABLED=1` 和 `IMA_IMAPY_DEFAULT_KNOWLEDGE_AGENT_TASKS_ENABLED=1`。确保该部署的新会话模式是 `knowledge_agent`。普通 API 和内部服务 token 属于同一测试应用。管理员 token 用于读取脱敏请求轨迹。

准备一份权限为 0600 的私有 JSON，包含 `provider`（HTTPS 或本机 HTTP 源地址），`apiToken`、`internalToken`、`adminToken`、`scopeRef`（目标库 ID 的 SHA-256 十六进制摘要）、`targetMarker`、`otherMarker` 和 `turns`。按不联网首问、不联网追问、联网首问、联网追问的顺序填四个对象。每个对象含 `question`、单次使用的 `contextRef`、签发时的 `binding`、正整数 `expectedContext` 与 `expectedKnowledge`，以及 `expectedWeb`（不联网为零，联网为正整数）。`binding` 直接使用近期上下文签发方给该引用的 `account_id`、`group_id`、`route_ref`、`route_generation`、`feature_generation`。别把私有配置加入仓库或验收输出。

```sh
node scripts/acceptance-imapy-bot-two-libraries.mjs
node scripts/acceptance-imapy-bot-two-libraries.mjs --simulate-pass
node scripts/acceptance-imapy-bot-two-libraries.mjs --simulate-fail
node scripts/acceptance-imapy-bot-two-libraries.mjs --run private-acceptance.json
```

默认演练零提问。模拟通过返回 0，异库模拟返回 1。真实模式先打印问答上限四次，创建两个新会话，每个首问和追问各一次。任何一项失败时停止后续提问。报告包含逐项通过状态、来源和上下文计数、终态唯一性及派发数。真实派发数取自 Provider 在调用上游 QA 之前写入的运行事件，模拟模式同时核对上游实际收包数。真实的近期上下文检查结合单次消费计数和终态注入计数。报告分别列出显式目标库、仅请求绑定、显式异库三类上游声明的观察次数，和去重后的终态来源条数。仅请求绑定的知识来源仍计入终态，单轮全是这类来源也可通过，隔离判断由答案及来源列表中的目标标记与负对照支撑。任何明确异库的观察都判失败。

真实模式会在配置文件旁创建权限为 0600 的 `.receipts.jsonl` 私有回执文件，并在提交前记录每轮请求键。若连接中断，用回执的 `visitor` 作 `X-IMA-Client-Id`，用原内部 token 查询 `GET /internal/provider-a/tasks?requestKey=<requestKey>`，勿直接重跑。相同配置文件已有回执时脚本会停止。正式切换前另行在受控条件下验证派发后中断与重启、同键回放、关闭灰度后的原会话追问，并用测试部署的上游计数器交叉核对真实收包数。报告失败时保留灰度关闭，先核对引用是否提供显式归属以及上游是否确实返回网页依据。
