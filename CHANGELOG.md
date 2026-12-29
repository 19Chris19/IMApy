# 更新记录

IMApy 从 `0.10.0-beta.1` 使用一个版本和一个安装包。此前的网页与服务改动见[历史更新记录](packages/ima-service/CHANGELOG.md)。

## 0.10.0-beta.1 候选

- 一个离线安装包同时提供直连 CLI、SDK、MCP、Skill，以及网页、后台和接口。用 `imapy start` 启动服务，可直接用 `imapy mcp` 或其他直连命令。
- 新启动的本机服务支持一次性后台链接和知识库配置引导。旧账号资料、历史、任务及旧命令继续可用。
- 该候选的真实扫码、提问和追问尚未测试。[验收范围](docs/ACCEPTANCE.md)。

## 合并前的更新
- 扫码登录：IMA 官网调整设备模块的导出方式后，个人版和服务版都读不到设备信息，已同时支持新旧两种方式。
- 服务版测试版 `0.9.0-beta.1`：删除产品名后句子不再断开，要求回答直接从答案写起；上一版的身份回答和设备信息自动补已用真实账号测过，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-beta.1/packages/ima-service/CHANGELOG.md)。
- 服务版测试版 `0.9.0-alpha.7`：账号缺设备信息时后台自动补，不用重新扫码；模型列表自动读取。只用合成数据测过，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-alpha.7/packages/ima-service/CHANGELOG.md)。
- 服务版测试版 `0.9.0-alpha.6`：修复上面的扫码问题，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-alpha.6/packages/ima-service/CHANGELOG.md)。
- 服务版测试版 `0.9.0-alpha.5`：新增 Linux 三容器部署，删除旧的账号池演练和连问 7 题验证。只用合成数据测过，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-alpha.5/packages/ima-service/CHANGELOG.md)。
- 服务版测试版 `0.9.0-alpha.4`：单个账号出错不再拖停整个账号池，管理页新增服务状态时间条和每个账号的经过，可设置自我介绍。只用合成数据测过，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-alpha.4/packages/ima-service/CHANGELOG.md)。
- 服务版测试候选 `0.9.0-alpha.3` 接入网站续问调度，已完成的 scoped Agent 对话从持久检查点在原 Session 续问。个人版包版本维持现有编号。
- 服务版单独发布测试版 `0.9.0-alpha.2`，附带可直接安装的服务包，个人版版本不变。新增出错后的调度、兜底账号、性能测量、一页管理和核心更新，只用合成数据测过，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/service-v0.9.0-alpha.2/packages/ima-service/CHANGELOG.md)。
- `ima-core` 新增只读方法，按原请求编号到原会话里找回答案，不重新提问。
- 模型目录按 2026-12-26 的 IMA 官网公开脚本过滤自定义、付费和暂不可用模型，单条字段异常不再影响其他模型。`is_new` 尚未经真实样本确认。
- 服务版新装默认跟随官方内置模型。旧策略继续使用原勾选范围，升级后可在管理页改选跟随并保存一次。只用合成数据测试过。

## 0.1.0-alpha.3 — 开发预览版

- 修复来源提取中的字典回退、按来源身份去重和严格类型识别。保留未知类型的显式引用，但不计入来源数。变更经离线合成复现，真实 IMA 是否出现这些情形尚未验证。
- 修复同一来源被计两次：没有 ID 和网址、但类型明确的引用，与已有 ID 或网址的来源同类同名且只有一个候选时，只计一次；有多个候选、ID 或网址冲突时仍分开计数。跨事件和两种先后顺序已通过离线合成测试，未经真实 IMA 验证。
- 合一准备：自动检查各包依赖方向，源码改为逐包导出；验收单统一为真实测过、只模拟过、没测过三档。个人版功能和依赖不变。
- 扫码抓取与凭证整理抽成 `packages/ima-login`，个人版和服务版共用；个人版行为不变。
- 服务版（原 `ima-qa-web-agent`）合入 `packages/ima-service`，版本 `0.9.0-alpha.1`，随源码公开，暂不提供安装包。只用合成数据测过，见[服务版更新日志](https://github.com/19Chris19/IMApy/blob/v0.1.0-alpha.3/packages/ima-service/CHANGELOG.md)。
- 重写 README，图片换成三张 SVG 动画，不再附带 PNG 和 GIF。

## 0.1.0-alpha.2 — 开发预览版

- 修复 Windows 私有配置权限、扫码浏览器启动和临时文件清理；Windows 原生合成测试通过，真实扫码仍待验收。
- 加入实验性的文件上传规划、串行队列与恢复，以及官方凭据使用指引；真实上传适配器仍关闭，私密凭据配置界面尚未实现。
- Windows 单文件合成批次（含初始化、模拟登录和恢复）约 68 秒；真实上传性能及各格式支持均待验收。

## 0.1.0-alpha.1 — 开发预览版

- 首次按 IMApy 品牌整理独立 SDK、CLI、MCP 和 Skill。
- 明确首版仅支持 8 类已有验收依据的核心能力；开发、调研、实验与待验收项不作当前功能承诺。
- 保留个人扫码与设备上下文、显式凭证续期、指定知识库流式问答、模型/模式切换、
  同会话追问、精确引用、任务恢复和结构化导出。
- 保留包名 `@ima-local/standalone`、命令 `ima-local` 与现有 MCP/Skill 标识。
- 用公开白名单摘要说明历史实测；不分发真实状态、原始抓包或原 Git 历史。
- Provider 适配标为实验能力；没有更新现有服务或生产五账号。
- 新增干净源码导出、文件检查与 Node 22 离线回归工作流；结果见 GitHub Actions 和预发布验收附件。
