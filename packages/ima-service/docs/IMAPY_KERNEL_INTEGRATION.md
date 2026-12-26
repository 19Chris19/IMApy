# IMApy 问答内核接入（本地候选，未部署）

第一阶段更新问答协议和页面选择器；第二阶段登录／续期统一尚未执行。
Provider 继续拥有凭证写入、自动维护、资格管理、账号池、队列、应用隔离、历史和任务日志。
没有启动个人 SDK profile、常驻真实浏览器或第二套真实账号池。

## 固定来源与启用条件

服务直接使用同一仓库的 `packages/ima-core`，不再保留副本；服务适配在 `src/imapy-kernel.js`。最低运行版本为 Node 22。
原副本取自 IMApy 提交 `c057cdb`。`test/core-replacement.test.js` 用同一组输入逐字段对照，差异只有同名引用的来源计数。
新路径默认关闭：`IMA_IMAPY_ENABLED=1` 仅在受控验收后启用。
`IMA_IMAPY_MODEL_POLICY_PATH` 可指定独立私有模型策略；默认与会话存储相邻。
没有策略文件时，默认跟随官方内置模型。没有 `followOfficial` 字段的旧文件继续只开放原来勾选的模型。
升级后，可在管理页选中「跟随官方内置模型（推荐）」并保存一次。选「只开放我勾选的模型」可继续手动管理。
跟随模式保存 `followOfficial: true`，也写入所选快速默认模型的 `defaultModelRef` 和当时完整的 `allowedModelRefs`，供旧版程序读取。
文件损坏或权限不正确时暂停新内核准入。

分类规则依据 2026-12-26 读取的 IMA 官网公开聊天脚本（`fe-static.ima.myqcloud.com/ima/assets/chat`）。
目录沿用接口顺序。根据 `model_type` 排除自定义（1000000）和官方付费（110000），也跳过标有「暂不可用」的模型和有字段错误的单条记录。
公用能力接口为每个模型提供 `isNew`。线上字段 `is_new` 和 `tags` 按已有字段的命名规则推断，未经真实样本确认。
目录按需核对，缓存五分钟。跟随模式优先采用仍可用的已保存快速默认模型，其次采用官方标记的快速默认模型，再取第一项支持快速模式的模型。
此顺序用于新任务的默认选择。已有会话的默认任务继续用检查点中的选择。提交指定型号或恢复已绑定任务时，模型已下架会返回冲突。

设备上下文缺失的账号不参与新内核。登录时可以自动保存，见[部署指南](DEPLOYMENT.md#登录时保存设备信息默认关闭)；也可通过 `IMA_IMAPY_DEVICE_CONTEXT_PATH` 指定
经过独立授权取证的本机私有文件（0600、同 UID、非符号链接）：

```json
{"version":1,"accounts":[{"principalFingerprint":"<Provider已核验的账号身份指纹>","deviceInfo":{"uskey":"<私有设备上下文>","uskey_bus_infos_input":"<私有业务上下文>"}}]}
```

此文件不含账号登录凭证，但仍按私有资料处理。身份摘要必须来自 Provider 已核验账号，
不得按名字、编号或其他账号猜配；损坏、重复或权限不正确时整份设备映射不启用。
对现有登录态，可在同一份条目附加从同一网页设备上下文核实的
`clientIdentity` 和 `userAgent`。两者须与设备签名对应。只在新内核的
模型目录、知识库与问答请求中合并网页客户端标识，账号池保存的凭证和 Air
既有请求路径沿用原样。若缺少这两个字段，仍可读取原有只含设备信息的映射。
未打开登录开关时只读取这个文件，不写入。真实部署需另行授权。

## 新接口与持久化

- `GET /api/chat-capabilities`；服务间对应 `/internal/provider-a/chat-capabilities`。
  可附 `conversationId`，使用既有普通／内部身份及会话归属；只返回脱敏模型、模式、联网支持和新模型标记。
- 管理员 `GET/PUT /api/admin/model-policy`；`POST .../refresh` 按需核对目录。
  读取目录本身不保存默认模型。策略文件私有原子替换和刷盘；保存失败暂停新内核准入。
- 新页面向原任务 POST 增加 `modelSelection:{modelRef,mode}` 和 `webSearch:boolean`。
  网站 BFF 保留 `sourceIntent`，转换为原内部 `source_intent`；矛盾的选择拒绝。
  旧客户端不带新字段继续使用旧实现；不改 Air 协议。
- 选择进入原任务指纹、待发快照与恢复记录。同键不同选择返回冲突。
  排队后目录过期会重新校验相同模型；删除或失效的模型不会被替换。
- 新会话用 `kernelVersion=imapy_chat_v1`。原账号和上游会话绑定继续保留。
  SDK 私有检查点进现有任务 JSONL，完成时归并会话快照；检查点单步变化经核心验证。
  对外消息只含请求模型／模式与未确认的上游版本，不含检查点、身份或设备数据。
- `selection` 事件及最终 `done`、历史、导出保留请求配置。当前上游解析没有可靠的版本
  确认字段，因此 `reported=null`；页面明确显示“上游模型版本未确认”。
- 派发回执不明保留 pending 检查点并进入 indeterminate，不重问；恢复必须通过核心的
  上游历史、身份、范围、答案摘要及模型类型核对。

## 前端与旧记录

默认页、嵌入页与配套网站共用原生 JS/CSS 选择器。桌面使用选择面板；手机使用底部面板。
快捷按钮表示下一次提交，旧回答单独保留当轮配置。支持关闭、焦点返回、原生模态焦点约束、
44px 命中、深色模式和减少动态效果。改变窗口关闭选择面板，保留草稿。
联网按钮不被选择器自动切换；不兼容时禁选并阻止提交。

旧会话继续旧内核，选择器说明需要新会话；不自动搬迁或重写原账号库、历史、缓存和导出。
模型目录加载失败时保留草稿，允许重新打开页面核对，不发送替代问题。

## 本地验证与预览

全部使用隔离临时目录、合成身份和本地模拟上游。`test-support/block-real-ima.cjs`
阻断真实 IMA 网络入口。首次提问、模型／模式切换、同会话与重启恢复、迟到网页引用、
未知派发、身份变更和目录失效均有回归。

```sh
node --require ./test-support/block-real-ima.cjs --test --test-concurrency=2
node --require ./test-support/block-real-ima.cjs scripts/benchmark-imapy-kernel.mjs reports/imapy-kernel-performance.json
node scripts/preview-imapy-kernel.mjs --website /absolute/path/to/website-candidate
```

预览固定 Provider 4590、网站 4591，数据仅在新建临时私有目录；模型名明确标为合成。
关闭预览会清理这些合成数据。不得将真实凭证配置给该脚本。

## 真实验收与部署门槛

真实目录、设备上下文获取、快速／深度、同会话模型切换、联网及重启追问分别设定次数；
未获授权不执行。独立测试通过后再验收真实 Provider 页面与 BFF 全链路。
iOS Safari、Android Chrome 真机与软键盘尚未验收；桌面触屏模拟不能替代。

部署前保留源码和数据备份，排空并核验全局任务／持久化。先兼容后端，再网站和网关，
最后开放已验证的新会话。迁移本机扫码自动匹配修复必须保留。
本机免 token 管理辅助入口若使用静态允许列表，需额外允许 `/model-policy-admin.js`；
本轮未修改该运行中的辅助入口。

功能回退使用本候选保留的旧实现和版本识别保护，关闭新内核开关后排空。
不直接用不认识新版本标记的旧源码覆盖新格式数据。新内核会话保留版本标记与检查点，不交给旧协议重放。
旧会话可继续旧内核，新会话暂停直到对应内核恢复；不回滚凭证或删除未知保护。
第二阶段保留 Provider 自动续期调度与可靠保存，仅逐步统一协议实现，另设跨天验收。

## 联合候选入口

上文 4590/4591 属于原独立内核研究入口。当前配套验收以
[联合候选说明](https://github.com/19Chris19/ima-qa-web-agent/blob/v0.8.2/docs/PAIRED_CANDIDATE_20261111.md) 的 4620/4621/4623 为准；旧报告和进程保留。

## 扩展机器人知识问答

默认关闭的机器人子灰度只作用于内部持久任务，复用应用名单、模型策略和检查点。启用条件、
旧会话与回退边界见 [默认选模和扩展机器人灰度](plans/provider-a-bot-default-imapy.md)，
真实库隔离与合同验收步骤见 [双库验收](IMAPY_BOT_TWO_LIBRARY_ACCEPTANCE.md)。
