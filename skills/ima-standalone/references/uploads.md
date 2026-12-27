# 文件入库规划

默认 MCP 工具列表只包含问答工具。直连 CLI 和 SDK 可以规划本地文件。内置真实上传适配器仍关闭。
收到 upload_web_contract_unverified 时保留计划，停止发送。服务 profile 的上传由服务管理员处理。

## 规划本地文件

让使用者指定文件和目标知识库，必要时指定文件夹。只处理明确列出的文件。
在 0600 的输入 JSON 写入 requestKey、knowledgeBaseId、可选 folderId 和绝对路径数组 files，
单批最多 100 个。运行：

~~~sh
ima-local upload plan --profile personal --input "$PWD/upload-plan.json" --json
~~~

把计划中的文件、检查结果和目标告知使用者。静态格式声明不证明网页可上传。
不要索取扫码 Cookie、官方 API 凭据或临时上传签名。真实上传必须等待独立适配器和验收。

## 已有批次

用 ima-local upload status --profile personal --batch-id ID --json 读取私有批次状态。
分别报告已传输、已登记、解析和检索验证。状态不明就保留原批次、请求键和保护文件。
本地 cancel 仅停止当前进程和队列。
