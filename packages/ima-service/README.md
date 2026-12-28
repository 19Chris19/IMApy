# IMApy 服务版

> **本目录是 IMApy 的服务版**，由 `ima-qa-web-agent` 提交 `480d7d3` 搬入，接口、环境变量名和数据格式不变；问答内核改用同仓库的 `packages/ima-core`。逐文件来源见 [source-provenance.json](source-provenance.json)。
>
> 当前是测试版 `0.9.0-beta.1`，对应发布标签 `service-v0.9.0-beta.1`。上一版的身份回答和设备信息自动补已用真实账号测过，这一版的新改动只用合成数据测过，正式使用前请先自己验收。

**把你已获授权的 IMA 共享知识库，接成网站、机器人和自己程序可以调用的问答服务。** 多个账号一起答题，出错自动换路，一页看清每个账号和每个问题。

使用 IMA 网页端能力，不需要 IMA OpenAPI，也不建本地知识索引。它不是腾讯官方产品，IMA 网页变化、账号权限和登录过期都可能影响使用。

[安装](#安装) · [管理页](#管理页) · [接入自己的网站](#接入自己的网站) · [更新和退回](#更新和退回) · [更新日志](CHANGELOG.md)

## 先看体验

![管理页：服务状态时间条、调度路线、账号状态和提问记录，全部为合成数据](assets/readme/screenshots/console.png)

**合成演示，不是真实账号和回答。** 生成方式见[资产说明](assets/readme/ASSETS.md)。

## 一个问题怎么被答出来

```text
网站 / 机器人 / 自己的程序
            ↓
   持久任务：先存下来，断线也能接着看
            ↓
   调度：选账号、排队、出错换路
            ↓
   IMA 里你已获授权的知识库
```

| 遇到什么 | 怎么办 |
| --- | --- |
| 追问 | 一直留在原来的 IMA Session 里，不换账号；原账号只是忙，先等最多 20 秒 |
| 断线，不知道答没答完 | 先回原 Session 找答案，找到就直接用；找不到才重问 |
| 登录失效、限流、模型不可用 | 换别的账号；都不行再用兜底账号 |
| 一条路都走不通 | 问题最多留两小时，恢复后自动回答，随时可取消 |

**一个问题最多向 IMA 发送两次**，每次发送前先落盘，重启也不会多发。规则都在 [`packages/ima-dispatch`](../ima-dispatch) 的一张表里。

## 安装

需要 **Node.js 22**，macOS 或 Linux。从[发布页](https://github.com/19Chris19/IMApy/releases)下载 `imapy-service-0.9.0-beta.1.tgz` 和 `SHA256SUMS`，已带好依赖：

```sh
shasum -a 256 -c SHA256SUMS
tar -xzf imapy-service-0.9.0-beta.1.tgz
cd package/packages/ima-service
node bin/imapy-service.js init --state-dir /绝对路径/数据目录 --port 3117 --knowledge-base-id 知识库编号
```

无桌面的 Linux 服务器用 Docker 部署核心、网站和网关，见 [Linux Docker 部署](../../docs/LINUX.md)。

知识库编号是知识库网址里 `knowledgeBaseId` 后面那串数字。新装默认不开新内核，调度、换模型和同 Session 追问都要它。在 `数据目录/service.env` 末尾加三行再启动：

```sh
IMA_IMAPY_ENABLED=1
IMA_WEB_AGENT_WEB_MODE=knowledge_agent
IMA_IMAPY_DEVICE_CONTEXT_PATH=/绝对路径/数据目录/ima-device-contexts.json
```

```sh
node bin/imapy-service.js start --config /绝对路径/数据目录/service.env
```

打开 `http://127.0.0.1:3117/console.html`，用 `service.env` 里的 `IMA_QA_ADMIN_TOKEN` 登录，扫码加账号。扫码后会用一道题试答，答成才开始接题。

- 新装默认只允许本机访问，对外开放前先看[监听地址](docs/MANAGEMENT.md#监听地址)。
- 长期运行交给更新器托管，才能在管理页里一键更新，见[核心更新](docs/CORE_UPDATES.md)。
- 已有 `ima-qa-web-agent` 的安装用 `adopt` 接管，不要重新初始化，见[接管旧安装](docs/MANAGEMENT.md#接管旧安装)。
- 不要直接 `npm pack`，自己打包见[打包说明](docs/VERSIONED_IMAGES.md#从源码构建或单独打包)。

## 管理页

`/console.html` 一页看完，不用切换：

- **服务状态**：绿、黄、红时间条，可看 24 小时、7 天和 30 天。没有记录的时间显示灰色，不当作正常。
- **账号**：登录、知识库、网站提问三项分开显示，点开能看近 24 小时状态和每次变化的原因。登录能自动续期，续不上时提醒重新扫码。
- **提问**：按编号或账号查，能看到每次换路的时间和原因。
- **自我介绍**：设置名字和介绍。被问到“你是谁”时按设置回答，不提底层产品和模型。
- **模型、兜底账号、核心版本**：跟随 IMA 官方模型更新，可逐个关闭；兜底账号可用你自己在 IMA 里添加的模型。

扫码得到的登录信息加密存在服务端，管理页不显示任何密钥。旧管理页 `/admin.html` 仍保留。

## 接入自己的网站

浏览器只访问你自己的后端，由后端带令牌调用服务。普通、内部和管理员三种令牌分开，`/internal/` 和管理接口不要开放到公网。

| 文档 | 内容 |
| --- | --- |
| [网页后端合同](docs/WEB_BFF_CONTRACT.md) | 鉴权、能力声明 `durable_qa_tasks_v1`、会话 |
| [持久任务 API](docs/DURABLE_QA_TASKS.md) | 提交、续看、取消、重新回答 |
| [最小网站示例](examples/web-bff/README.md) | 默认合成模式，不需要账号 |
| [机器人示例](examples/bot-adapter/README.md) | 用户到会话的映射 |

只想要一个现成页面，可以嵌入 `/embed.html`，允许的来源按[部署文档](docs/DEPLOYMENT.md)配置。用代码或 Agent 调用，见 IMApy 的 [SDK、CLI、MCP 和 Skill](https://github.com/19Chris19/IMApy#readme)。

## 更新和退回

管理页会检查 GitHub 上的新版本，点一下即可更新：先停止接单，等在答的问题答完，备份，再切换；启动失败自动退回。用命令操作见[运维命令](docs/MANAGEMENT.md)。

退回 `v0.8.2` 时继续使用当前数据，新增的对话和账号都在。**还打算退回时，先不要配置兜底账号。**

## 哪些测过

| 有证据 | 还要验证 |
| --- | --- |
| 合成环境里的完整问答、换路、断线、重启、更新和退回；与 v0.8.2 来回切换数据 | 这一版在真实 IMA 上的问答、续期和长时间运行 |
| 桌面和手机宽度的页面检查 | 手机真机 |
| macOS 上的安装和托管 | Windows；Linux 上的真实扫码和问答 |

容量大于零、容器能启动或截图好看，都不等于真实问答成功。IMA 生图没有验证过，不支持。

## 开发

```sh
npm ci --ignore-scripts
npm test
```

测试只用合成数据，不连真实 IMA。仓库不含账号、令牌、浏览器资料和真实问答。MIT 许可，见 [LICENSE](LICENSE)。
