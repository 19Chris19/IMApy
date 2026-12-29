# 提问页合成交接

## 合并

`public/console.html` 需要在 `console.js` 前加载共享脚本。提问页和嵌入页由 `public/ask.mjs` 启动。嵌入页继续使用原地址及访客请求头。

```html
<script src="admin-session.js" defer></script>
<script src="console.js" defer></script>
```

唯一删除的生产文件是 `public/client.js`。原页面的提交、恢复、复制、重问及触屏用例已迁到新入口。保留 `qa-tasks.js`、`qa-experience.js`、`answer-renderer.js`、`answer-markdown.js`、`chat-presentation.js`、`model-picker.js`、`chat-controls.js` 及涉及它们的测试。`styles.css` 仍由管理页面引用。构建、服务包清单及功能测试无需更新依赖。

原有任务、会话、模型和预览接口继续使用原字段与存储格式。新增的只读外观路由是 `GET /api/ask-skin` 及 `GET /api/ask-skin/logo`。配置项 `IMA_QA_ASK_SKIN_PATH` 见部署文档。按钮内的图标保留样稿样式，窄屏输入框底部保留 32 像素触控余量，来源栏用横向滚动规避整页横溢。

## 预览

在服务目录运行以下命令。预览服务只监听回环地址，所有问题、二维码、模型、资料及登录凭据均为合成。省略端口会选空闲端口，单独启动一个场景可把 `all` 改成对应名称。浏览器只发往同源预览服务器。

```sh
node --require ./test-support/block-real-ima.cjs test-support/ask-preview.mjs all 4700
```

下表地址的主机为 `127.0.0.1`。标有启动链接的场景使用表中完整路径，链接兑换后应立即清除片段。

| 场景 | 端口 | 路径 |
| --- | ---: | --- |
| `first` 从粘贴知识库开始 | 4700 | `/#open=synthetic-open-code` |
| `link-error` 保存时链接被拒 | 4701 | `/#open=synthetic-open-code` |
| `qr` 二维码待扫 | 4702 | `/#open=synthetic-open-code` |
| `qr-expired` 第一次二维码失效，可重新获取 | 4703 | `/#open=synthetic-open-code` |
| `admin-required` 扫码后账号冲突 | 4704 | `/#open=synthetic-open-code` |
| `trial` 手动试答通过 | 4705 | `/#open=synthetic-open-code` |
| `trial-failed` 服务明确拒绝试答 | 4706 | `/#open=synthetic-open-code` |
| `trial-unknown` 试答结果未知 | 4707 | `/#open=synthetic-open-code` |
| `empty` 空白页 | 4708 | `/` |
| `stream` 分段回答 | 4709 | `/` |
| `burst` 一次送达全文并缓慢出字 | 4710 | `/` |
| `reconnect` 中间断流再续 | 4711 | `/` |
| `no-sources` 检索未找到资料 | 4712 | `/` |
| `wide` 宽表格和长代码 | 4713 | `/` |
| `failure` 回答失败后可重试 | 4714 | `/` |
| `stop` 停止等待中的任务 | 4715 | `/` |
| `follow-up` 同一会话追问 | 4716 | `/` |
| `many-history` 50 条历史 | 4717 | `/` |

## 逐项证据

| 项目 | 对照与当前证据 |
| --- | --- |
| 页面和嵌入 | 基线 `ed31d82` 两页加载旧问答壳。Chromium 跑新提问页及 `/embed.html?embed=1`，验证问答、模型及嵌入身份头。 |
| 接口 | 新客户端的真实请求到 `/api/tasks`、`/api/conversations`、`/api/chat-capabilities`、`/api/source-preview`。Chromium 读到预览图片。接口名称和字段沿用现有合约。 |
| 直连和恢复 | 基线确认 POST 后先 GET 快照。当前 `qa-task-observation` 验证新回执先打开 `after=0`，EOF、首流 404、序号跳跃都立即 GET 快照，重放结果有序且去重。浏览器实测断流。迁移的 `client-durable-tasks` 继续覆盖刷新、历史、BFCache、丢回执及 408，原键查询后没有二次 POST。部分恢复能力基线已有。 |
| 出字和复制 | 对同一份 850 字符的合成答复，旧参考模块在 420 毫秒显示全部。新模块 420 毫秒只显示 121 字符，3000 毫秒显示全部。虚拟时钟覆盖停帧的截止时限、代理对、表格和 Markdown 边界。Chromium 覆盖尾段尚未显示时复制全文、双击只提交一次、可发送下一题并补齐上一题，以及减动设置即时显示。后台事件由浏览器注入，实际切到系统后台未做验收。 |
| 真实进度 | 基线用排队和等待标签。当前测试分别注入收件状态、结构化检索、来源数量、正文，检查对应文案和缺失阶段不显示。未识别的上游文本不会被当作阶段或写入回答。Chromium 验证无资料、明确失败、停止和下一步。 |
| 来源和 Markdown | 基线没有右侧来源栏，并漏掉句后粘连标题等格式。Chromium 验证来源栏、正文编号双向高亮以及同源预览。迁移的 Markdown 测试覆盖长表、代码及列表、粘连修复、稳定 DOM、危险链接和原始 HTML。现有来源预览接口只授权网页图片；普通知识库引用显示可用的题名或引用提示。 |
| 交互 | Chromium 验证模型选项来自目录、联网意图实际随 POST 发送、移动菜单靠按钮展开、历史打开及建议填入。迁移回归覆盖新对话、保留草稿、原任务核对后重问、取消和复制。首问追问的普通请求共享同一个会话。 |
| 引导和管理会话 | 基线没有问答引导和启动码兑换。全服务实验从 `imapy start` 打印的链接开始，走完知识库保存和真实进程重启、合成二维码、扫码状态、手动试答通过、普通提问及追问。试答前没有上游问题，试答一次，随后两条普通问题在同一上游会话；服务派题核心未改。浏览器另测错误链接、过期二维码重来、账号冲突去后台、试答失败和未知、刷新只查原编号、无管理权限时保持空白页。共享脚本验证两种打开顺序、同时打开、过期、失效令牌和嵌入页。后台测试通过测试注入先加载脚本，合并时需补上上述标签。 |
| 外观 | 基线没有皮肤契约。服务包测试验证默认行为、允许字段、颜色、图片类型和路径限制。全服务浏览器实验核对标题和示例以纯文本插入，以及主色生效。 |
| 手机和键盘 | 浏览器覆盖 320、390、430 像素宽、桌面及缩短视口。表格、代码与来源在各自区域滚动。键盘覆盖模型菜单关闭和输入，状态使用可读的状态区域。未试实体手机的系统软键盘及专用读屏软件。 |

首字计时使用 Chromium、固定首段合成延迟 90 毫秒、快照合成延迟 240 毫秒，同一局部夹具各运行五次。从点击发送计到首字符写入 DOM。基线为 410、281、271、276、281 毫秒，新页为 106、103、105、103、105 毫秒，中位数从 281 毫秒降至 105 毫秒。此结果仅说明在该合成网络配置下省去了前置快照，不能外推线上。

## 核验命令与范围

相关 Node 测试共 243 项通过，Chromium 场景共 8 项通过。旧触屏验收入口也通过，覆盖主页面和嵌入页的真实触控命中、重问及保留草稿。

所有 Node 测试加载 `test-support/block-real-ima.cjs`。浏览器使用 `CHROME_PATH` 提供的 Chromium，浏览器的应用请求只放行合成回环来源。实际服务实验采用独立的新安装目录、合成登录页、合成传输及合成资料目录。

```sh
node --require ./test-support/block-real-ima.cjs --test --test-concurrency=2 test-support/ask-browser-check.mjs
node --require ./test-support/block-real-ima.cjs scripts/check-mobile-ui.mjs
```

来源登记校验的哈希项按分支约定留待汇总，实测首先在 `docs/DEPLOYMENT.md` 命中旧哈希。根打包器从暂存索引列出网页资源，此工作区禁止暂存，实测因索引仍列已删除的 `public/client.js` 而中止。根构建通过，服务包离线 dry-run 包含全部新增网页资源且不再列旧入口。完整套件由集成方统一执行。

对本次代码与文档的名称、域名及拼音扫描为零。仓库基线的 `eval/questions.jsonl` 第 36 和 45 行仍有同名评测题，评测内容原样保留。

授权参考只迁入出字缓冲、Markdown 修复和对应测试，第三方受限特效未引用或带入。沿用仓库已有 MIT 归属与已登记的渲染依赖。参考输入 SHA-256 如下，便于合并时补来源登记。

| 参考输入 | SHA-256 |
| --- | --- |
| 确认样稿 `ask.html` | `1ee2828aa1d92e17fd83ac33c4d822538c6e1749d382bf250df0fd70c96d821c` |
| `public/stream-reveal.mjs` | `12b55ead02e8c580d760199a6fe6e86e984bf933313a118d13e69f355c21bd83` |
| `public/answer-markdown.js` | `72a739ccb8165d9c60d11abd22b79c01ab89b6fa1484c564aa3a7e71dbed066e` |
| `test/stream-reveal.test.mjs` | `9c3feb29ff18c1bd1b7ccfaf8eafcc7bb11e727d2246d41c27388d2329bb188b` |
| `test/markdown.test.mjs` | `65ca5969c7b39fd2d4a3f071df539b1f8f24b9ce93c9b597deb1463a3fc6982a` |
