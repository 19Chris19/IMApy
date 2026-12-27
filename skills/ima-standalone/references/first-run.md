# 首次接入与问答命令

先安装 Node.js 22 和 IMApy 的独立安装包，按[使用指南](../../../docs/USAGE.md)核对发布文件。
已安装时用 ima-local doctor --local --json 检查本机。安装和注册分别由使用者确认。

## 选择连接方式

**直连个人账号**

~~~sh
ima-local init --profile personal --json
ima-local login --profile personal
ima-local models --profile personal --json
ima-local libraries --profile personal --json
~~~

登录由本人扫码并确认。访问凭证过期，经本人同意执行 ima-local auth refresh --profile personal --json。
遇认证状态未知，先看 ima-local auth status --profile personal --json，保留原状态和保护文件。

**自建服务**

~~~sh
ima-local init --profile work --service-url https://ima.example.org \
  --token-file "$HOME/.config/imapy/work-token" --json
ima-local status --profile work --json
ima-local models --profile work --json
~~~

服务提供普通 API 令牌和已配置的库。令牌文件权限是 0600；也可用 --token-env 指定已有环境变量的名称。
远程服务用 HTTPS。status 不联网，models 检查连接和令牌。出现 service_managed 时向服务管理员确认库范围或账号，
服务 profile 中的问题省略 knowledgeBaseId。

## 提问和恢复

服务首问文件 request.json 内容可为 {"requestKey":"policy-01","question":"请列出报销期限并给出依据。"}。
直连还需 modelRef、mode 和 knowledgeBaseId，取自本次目录。文件保存为 0600。

~~~sh
ima-local ask --profile work --input "$PWD/request.json" --stream
ima-local task --profile work --request-key policy-01 --view result --json
ima-local recover-task --profile work --request-key policy-01 --json
ima-local export --profile work --request-key policy-01 --format json --json
~~~

MCP 用 ima_ask、ima_task、ima_recover_task、ima_export_task。新追问传原 conversationId 和新请求键。
服务流事件 restart 表示前面的半截作废。服务和 IMA 之间出错时，服务可查原会话并按调度规则额外发一次。
客户端断线仅续读事件。CLI/MCP 仍接不上时，保留原键或编号，连通后查询。若本机缺少收据而服务已有同键任务，
用原键恢复。直连找不到、查失败或正文对不上时都保留未知状态。

## 注册与撤回

~~~sh
ima-local setup plan --host claude-code --profile work --json
ima-local setup plan --host codex --profile work --json
ima-local skill path --json
~~~

让使用者先检查计划的 commands.inspect 与同名项，私有备份宿主配置，确认后执行 commands.register。
需要撤回时先确认当前项仍与本次配置一致，再执行 commands.remove。按宿主方式经确认安装 Skill。
通用私有 JSON 配置的 inspect、apply、rollback 命令见[使用指南](../../../docs/USAGE.md#mcp-接入-claude-code-或-codex)。
