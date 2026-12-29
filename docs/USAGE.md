# 使用 IMApy

IMApy `0.10.0-beta.1` 候选需要 Node.js 22。拿到同一批交付文件后，在下载目录校验并安装：

~~~sh
shasum -a 256 -c SHA256SUMS
npm install --offline --ignore-scripts --omit=dev --no-audit --no-fund \
  --update-notifier=false --prefix "$HOME/.local/opt/imapy" \
  ./imapy-service-0.10.0-beta.1.tgz
export PATH="$HOME/.local/opt/imapy/node_modules/.bin:$PATH"
imapy doctor --local --json
~~~

安装将程序写入所选前缀，npm 可能另写本机缓存和日志。按工作方式选入口：

| 入口 | 适合 |
| --- | --- |
| SDK | Node.js 应用和脚本，通过函数读取任务、答案和引用 |
| CLI | 终端、自动化脚本、流式输出和私有文件导出 |
| MCP | Claude Code 或 Codex 等宿主，使用本机 STDIO 工具 |
| Skill | 指导 Agent 选库、提问、续问和核对引用，可配合 MCP 或 CLI |
| 网页、后台和 HTTP API | `imapy start` 启动本机服务，一个账号也能用，多个账号自动调度 |

## 启动网页和后台

运行 `imapy start`。终端会给出网页和后台地址。忘了管理密码，在后台登录页点“不知道密码？”。链接里的打开码十分钟内可用一次。
第一次在后台输入知识库编号，或粘贴带 `knowledgeBaseId` 的 IMA 知识库网址。等待同一端口重新连上，再按页面提示扫码。
默认配置文件是 `$HOME/.local/share/ima-standalone-local/service/service.env`。如果已有 `IMA_STANDALONE_HOME`，服务配置放在它的 `service` 子目录。
默认只监听本机，端口为 `3117`。端口占用时可用 `PORT=3118 imapy start` 选择其他空闲端口。

安装后可以直接使用 CLI 或 MCP，只有执行启动命令时才会运行网页服务。

## 从旧版本迁移

- 原个人版沿用同一个 profile，原登录资料、历史和任务在原路径读。原来的 `IMA_STANDALONE_HOME` 或 `--state-dir` 继续使用。`ima-local` 命令仍可使用；MCP 若写了旧安装的绝对路径，重新生成注册计划并核对命令位置。Node.js 项目把 `@ima-local/standalone` 导入改为 `imapy-service`。公共子路径是 `imapy-service/protocol` 和 `imapy-service/provider-adapter`。`createIMAClient` 从主包导入，适配器是实验接口。
- 原服务版已由更新器托管时，通过管理页更新。自主运行时先停止并备份，再用 `imapy start --config <原配置>`。服务账号、任务和历史仍读原数据路径。旧配置含相对路径时先用 `imapy adopt --config <原配置> --check` 检查实际位置。[更新与退回](../packages/ima-service/docs/CORE_UPDATES.md)。

## 先创建 profile

### 直连个人 IMA

适合用自己的 IMA 账号，并且需要指定账号可见的知识库。本人扫码并在手机确认。
macOS 的 Chrome、Edge 或 Chromium 有此前的扫码记录。Windows 见[安装与限制](WINDOWS.md)。

~~~sh
imapy init --profile personal --json
imapy login --profile personal
imapy models --profile personal --json
imapy libraries --profile personal --json
~~~

默认状态目录为 ~/.local/share/ima-standalone-local。用 --state-dir 可指定其他私有目录。
`imapy status --profile personal --json` 显示本地是否保存了凭证。`stored_unverified`
表示本机有凭证，需用 models 和 libraries 核对上游可用性。`auth_access_expired`
是访问凭证过期，`auth_reauthentication_required` 表示需要本人重新扫码。
不要共享状态、Cookie、二维码或令牌。账号访问凭证过期时，可在本人授权后执行
imapy auth refresh --profile personal --json。长期自动维护和原生宿主真实问答的证据见[验收范围](ACCEPTANCE.md)。

### 连接自己的 IMApy 服务

适合已有服务部署且接受服务选定的知识库。准备服务地址和普通 API 令牌。
服务需要启用持久问答任务。远程地址使用 HTTPS，本机回环可使用 HTTP。
令牌存入自己可读的 0600 文件，或由自己的凭据工具注入环境变量：

~~~sh
imapy init --profile work --service-url https://ima.example.org \
  --token-file "$HOME/.config/imapy/work-token" --json
imapy status --profile work --json
imapy models --profile work --json
~~~

把地址和令牌文件路径换成实际值。也可用 --token-env IMAPY_WORK_TOKEN 替换 --token-file；
只把变量名交给命令行。profile 保留令牌来源和固定客户端身份，请像私有配置一样备份，勿共享。
已有同名 profile 时选择另一名称。status 和 doctor 只检查本机，service.availability
显示 not_checked；models（MCP 的 ima_models）会验证连通和令牌，同时返回模型和模式。
knowledgeBaseId、列库、扫码、续期和上传由服务管理，服务问句请省略 knowledgeBaseId。
旧服务或关闭模型内核的服务可能返回空的模型目录；以 durableTasksAvailable 判断持久任务能力。

默认 `imapy start` 是无普通 API 令牌的本机服务。若要让自己的本机客户端连接这个默认实例，
仍需给 profile 提供一个私有令牌文件，可在文件内写入任意非空占位值。此时服务仅靠回环监听限制访问。
已设置普通 API 令牌的服务必须使用匹配的令牌。普通 API 令牌与后台打开码、管理员密码、内部服务令牌各自独立。

## CLI 提问

以下为 profile work 的服务示例。绝对路径 request.json 权限为 0600。内容示例：

~~~json
{"requestKey":"handbook-01","question":"报销须在什么时候提交？请逐条给出手册依据。"}
~~~

~~~sh
imapy ask --profile work --input "$PWD/request.json" --stream
imapy task --profile work --request-key handbook-01 --view result --json
imapy recover-task --profile work --request-key handbook-01 --json
~~~

直连使用 --profile personal，同时在 JSON 中增加从 models 和 libraries 返回的
modelRef、knowledgeBaseId 和所选 mode（quick 或 deep）。在问之前保存稳定的 requestKey。
确认是新的追问时换新键，并加入上轮返回的 conversationId。需要当前会话可选的服务模型时，
用 imapy models --profile work --conversation-id ID --json。webSearch 表示请求的联网意图，
实际网页依据见 webEvidenceStatus 和 citationReferences。

流输出是每行一个 JSON 对象。服务订阅断开时会从最后一个事件编号续读，超时后用原键或
原任务编号恢复。如果事件 type=restart，前面的半截作废，以后面为准。若重答终止而还没有
新文字，查任务会把之前的半截标为部分结果。服务与 IMA 断线时，服务可查原 Session 后
按其调度规则额外发问一次。客户端续读和恢复使用原任务。

直连 recover-task 会用已保存的 scoped_agent 派发记录去原会话查询一次。已找到且和已收
正文相符时，返回并保存答案和引用。若显示 missing、generating、lookup_failed 或 mismatch，
保留未知状态和原键。经典 knowledge 会话和缺少可验证检查点的旧任务只能读取本地已存内容。
查服务任务时若收到 service_request_already_exists，表示服务上已有此键而本机缺收据，
请用 recover-task --request-key 原键 读回。任务和历史都有服务保留期限，逾期可能找不回。

服务取消用 `imapy cancel-task --profile work --task-id ID --json`。直连 CLI 在运行
`ask` 的终端按 Ctrl+C。直连 SDK 或 MCP 可从持有任务的同一进程请求取消。
两种模式都以返回字段区分客户端或服务受理和上游取消。导出时选私有新路径：

~~~sh
imapy export --profile work --request-key handbook-01 \
  --format json --output "$PWD/answer.json" --json
~~~

JSON 保留引用映射；CLI 的 Markdown 文件只保留正文。核对 complete、citationMap 和
citationReferences。缺来源、冲突或只有材料标题时，在交付中说明缺口。

## SDK

在已安装 imapy-service 的 Node.js 项目，用同一个 profile 做提问和恢复。
以下使用服务 profile work。直连设为 personal，并补充和 CLI 相同的三个选库及模型字段。

~~~js
import { createIMAClient } from 'imapy-service';

const client = createIMAClient({ profile: 'work' });
try {
  const task = await client.ask({ requestKey: 'handbook-sdk-01', question: '报销的提交期限是什么？' });
  console.log(task.result.answer, task.result.citationReferences);
} finally {
  await client.close();
}
~~~

需要逐事件处理时用 streamAsk，或给 ask 的第二个参数传 onEvent。持有原键时可调用
recoverTask({ requestKey: 'handbook-sdk-01' })。选用直连专用的 openPersonalProfile 可检查本机认证状态。

## MCP 接入 Claude Code 或 Codex

STDIO 程序是 imapy mcp --profile work。安装只提供程序。先生成计划，检查绝对命令、
参数数组和已有同名服务项，再由本人确认执行注册。直连使用 --profile personal。

~~~sh
imapy setup plan --host claude-code --profile work --json
imapy setup plan --host codex --profile work --json
~~~

Claude Code 使用计划中 commands.inspect（claude mcp get）、commands.register
（claude mcp add，当前项目 local scope）、commands.remove（claude mcp remove，同 scope）。
Codex 使用对应的 codex mcp get、add、remove。执行注册前私有备份宿主配置，避免覆盖同名项。
Codex 每次用 `ima_ask` 提问前会请你确认。无人值守的 `codex exec` 没人能确认，提问会被拒绝；确实需要时，自己在 Codex 配置里只给这一个工具加 `approval_mode = "approve"`。
撤回时先核对当前项仍是这次生成的配置，再执行 remove。重新加载宿主后可先调用 ima_status。
注册参数只包含本机可执行路径、profile 和状态目录；桌面宿主优先选私有令牌文件，避免环境未继承。

已经用私有 mcpServers JSON 的宿主可走通用流程：

~~~sh
imapy setup plan --profile work --json
imapy setup inspect --config "$PWD/.mcp.json" --json
imapy setup apply --config "$PWD/.mcp.json" --profile work --expected-sha "$SHA" --confirm --json
imapy setup rollback --receipt "$RECEIPT" --confirm --json
~~~

$SHA 取 inspect 返回的 sha256，$RECEIPT 取 apply 返回的 receipt。配置所在目录要私有。
只有用户确认时才 apply 或 rollback。Codex 的 TOML 由 Codex 命令管理。

服务 profile 的最短工具调用示例：

~~~text
ima_ask({"requestKey":"handbook-mcp-01","question":"报销的提交期限是什么？"})
ima_task({"requestKey":"handbook-mcp-01","view":"result"})
~~~

ima_ask 返回 taskId、conversationId 和任务状态。queued 或 running 时至少间隔一秒再查。
断线用 ima_recover_task，传原键或 taskId。正文过长时用 ima_task 的 answerOffset 分页；
想查看流式进度，用 `ima_task` 的 `view=events` 和 `afterEventId` 读新事件。引用数据太大时用 CLI 导出。
默认工具列表有 11 个问答工具。此前使用上传候选工具的客户端
可刷新工具列表；本地上传规划仍可用直连 CLI 或 SDK。

## Skill

~~~sh
imapy skill path --json
~~~

查看随包目录，经本人确认后按宿主的 Skill 安装方式加载，已有同名 Skill 先核对。然后可要求：

> 使用 ima-standalone，从已选的知识库找出报销提交期限。每条结论附依据，标出没有核验的内容。

可用 MCP 或 CLI 完成同一流程。见 [Skill 说明](../skills/ima-standalone/README.md)及[验收范围](ACCEPTANCE.md)。

## 试跑 HTTP 接入示例

在已安装包的服务目录运行下列任一示例。它们默认使用合成回答。

~~~sh
cd "$HOME/.local/opt/imapy/node_modules/imapy-service/packages/ima-service"
node examples/bot-adapter/run.mjs
node examples/web-bff/server.mjs
~~~

网页示例默认在 `http://127.0.0.1:4320/`，可用 `WEB_BFF_PORT` 选择其他空闲回环端口。
正式接入时，[网页后端合同](../packages/ima-service/docs/WEB_BFF_CONTRACT.md)描述带请求键的原生流式接口，
[持久任务 API](../packages/ima-service/docs/DURABLE_QA_TASKS.md)描述提交、事件续读、取消和
`durable_qa_tasks_v1` 能力声明。服务会优先沿用上轮的 IMA 会话，原路线失效时可按规则换路。
