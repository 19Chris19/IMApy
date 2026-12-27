# 使用 IMApy

需要 Node.js 22。从发布页下载同一批交付文件，在下载目录校验并安装：

~~~sh
shasum -a 256 -c SHA256SUMS
npm install --offline --ignore-scripts --omit=dev --no-audit --no-fund \
  --update-notifier=false --prefix "$HOME/.local/opt/imapy-alpha" \
  ./ima-local-standalone-0.1.0-alpha.3.tgz
export PATH="$HOME/.local/opt/imapy-alpha/node_modules/.bin:$PATH"
ima-local doctor --local --json
~~~

安装只写入所选目录。按工作方式选入口：

| 入口 | 适合 |
| --- | --- |
| SDK | Node.js 应用和脚本，通过函数读取任务、答案和引用 |
| CLI | 终端、自动化脚本、流式输出和私有文件导出 |
| MCP | Claude Code 或 Codex 等宿主，使用本机 STDIO 工具 |
| Skill | 指导 Agent 选库、提问、续问和核对引用，可配合 MCP 或 CLI |

## 先创建 profile

### 直连个人 IMA

适合用自己的 IMA 账号，并且需要指定账号可见的知识库。本人扫码并在手机确认。
macOS 的 Chrome、Edge 或 Chromium 有此前的扫码记录。Windows 见[安装与限制](WINDOWS.md)。

~~~sh
ima-local init --profile personal --json
ima-local login --profile personal
ima-local models --profile personal --json
ima-local libraries --profile personal --json
~~~

默认状态目录为 ~/.local/share/ima-standalone-local。用 --state-dir 可指定其他私有目录。
不要共享状态、Cookie、二维码或令牌。账号访问凭证过期时，可在本人授权后执行
ima-local auth refresh --profile personal --json。长期自动维护和原生宿主真实问答的证据见[验收范围](ACCEPTANCE.md)。

### 连接自己的 IMApy 服务

适合已有服务部署且接受服务选定的知识库。准备服务地址和普通 API 令牌。
服务需要启用持久问答任务。远程地址使用 HTTPS，本机回环可使用 HTTP。
令牌存入自己可读的 0600 文件，或由自己的凭据工具注入环境变量：

~~~sh
ima-local init --profile work --service-url https://ima.example.org \
  --token-file "$HOME/.config/imapy/work-token" --json
ima-local status --profile work --json
ima-local models --profile work --json
~~~

把地址和令牌文件路径换成实际值。也可用 --token-env IMAPY_WORK_TOKEN 替换 --token-file；
只把变量名交给命令行。profile 保留令牌来源和固定客户端身份，请像私有配置一样备份，勿共享。
已有同名 profile 时选择另一名称。status 和 doctor 只检查本机，service.availability
显示 not_checked；models（MCP 的 ima_models）会验证连通和令牌，同时返回模型和模式。
knowledgeBaseId、列库、扫码、续期和上传由服务管理，服务问句请省略 knowledgeBaseId。
旧服务或关闭模型内核的服务可能返回空的模型目录；以 durableTasksAvailable 判断持久任务能力。

## CLI 提问

以下为 profile work 的服务示例。绝对路径 request.json 权限为 0600。内容示例：

~~~json
{"requestKey":"handbook-01","question":"报销须在什么时候提交？请逐条给出手册依据。"}
~~~

~~~sh
ima-local ask --profile work --input "$PWD/request.json" --stream
ima-local task --profile work --request-key handbook-01 --view result --json
ima-local recover-task --profile work --request-key handbook-01 --json
~~~

直连使用 --profile personal，同时在 JSON 中增加从 models 和 libraries 返回的
modelRef、knowledgeBaseId 和所选 mode（quick 或 deep）。在问之前保存稳定的 requestKey。
确认是新的追问时换新键，并加入上轮返回的 conversationId。需要当前会话可选的服务模型时，
用 ima-local models --profile work --conversation-id ID --json。webSearch 表示请求的联网意图，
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

取消用 cancel-task --task-id ID。直连取消由持有任务的进程执行；服务模式记录任务取消状态。
两种模式都以返回字段区分客户端或服务受理和上游取消。导出时选私有新路径：

~~~sh
ima-local export --profile work --request-key handbook-01 \
  --format json --output "$PWD/answer.json" --json
~~~

JSON 保留引用映射；CLI 的 Markdown 文件只保留正文。核对 complete、citationMap 和
citationReferences。缺来源、冲突或只有材料标题时，在交付中说明缺口。

## SDK

在已安装 @ima-local/standalone 的 Node.js 项目，用同一个 profile 做提问和恢复。
以下使用服务 profile work。直连设为 personal，并补充和 CLI 相同的三个选库及模型字段。

~~~js
import { createIMAClient } from '@ima-local/standalone';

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

STDIO 程序是 ima-local mcp --profile work。安装只提供程序。先生成计划，检查绝对命令、
参数数组和已有同名服务项，再由本人确认执行注册。直连使用 --profile personal。

~~~sh
ima-local setup plan --host claude-code --profile work --json
ima-local setup plan --host codex --profile work --json
~~~

Claude Code 使用计划中 commands.inspect（claude mcp get）、commands.register
（claude mcp add，当前项目 local scope）、commands.remove（claude mcp remove，同 scope）。
Codex 使用对应的 codex mcp get、add、remove。执行注册前私有备份宿主配置，避免覆盖同名项。
撤回时先核对当前项仍是这次生成的配置，再执行 remove。重新加载宿主后可先调用 ima_status。
注册参数只包含本机可执行路径、profile 和状态目录；桌面宿主优先选私有令牌文件，避免环境未继承。

已经用私有 mcpServers JSON 的宿主可走通用流程：

~~~sh
ima-local setup plan --profile work --json
ima-local setup inspect --config "$PWD/.mcp.json" --json
ima-local setup apply --config "$PWD/.mcp.json" --profile work --expected-sha "$SHA" --confirm --json
ima-local setup rollback --receipt "$RECEIPT" --confirm --json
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
引用数据太大时用 CLI 导出。默认工具列表有 11 个问答工具。此前使用上传候选工具的客户端
可刷新工具列表；本地上传规划仍可用直连 CLI 或 SDK。

## Skill

~~~sh
ima-local skill path --json
~~~

查看随包目录，经本人确认后按宿主的 Skill 安装方式加载，已有同名 Skill 先核对。然后可要求：

> 使用 ima-standalone，从已选的知识库找出报销提交期限。每条结论附依据，标出没有核验的内容。

可用 MCP 或 CLI 完成同一流程。见 [Skill 说明](../skills/ima-standalone/README.md)及[验收范围](ACCEPTANCE.md)。
