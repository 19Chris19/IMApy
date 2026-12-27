# Linux Docker 部署

[GitHub Linux 演练](https://github.com/19Chris19/IMApy/actions/runs/52102297911) 在原生 amd64 和 arm64 上用合成上游启动核心、网站和网关，每个架构各 18 项通过。覆盖空账号池的存活与就绪、非 root 与只读根、替换容器后数据保留、核心回环端口、首页与私有路由隔离、流式首段先于完整答案、同会话追问及重启后保留历史、在途问题停机落盘且只发送一次。也验证了从发布的 `0.9.0-alpha.3` 升级与退回后读取当前历史，以及开启沙箱的 Chromium 在管理页显示合成二维码。

真实账号、真人扫码、真实问答、公网域名和 HTTPS 证书、Mac 迁移、长时间运行及跨日续期均未验证。

## 首次启动

准备 amd64 或 arm64 Linux、Docker Engine、Compose v2.24.4 或更新版、域名和宿主 HTTPS 反向代理。使用 [deploy/linux/compose.yaml](../deploy/linux/compose.yaml) 和同目录的 [nginx.conf](../deploy/linux/nginx.conf)。初始资源预算为 2 核、4 GiB。核心（含 Chromium）上限 2 GiB，网站 768 MiB，网关 128 MiB。三个容器各保留至多三个 10 MiB 容器日志文件。容量与长期运行未做压力测试。

含 Chromium 的核心镜像约 0.94 GB（amd64）；arm64 约 0.97 GB。这里使用 Docker 报告的镜像大小。

在 `deploy/linux/` 中准备权限为 `0600` 的三个配置文件。使用经审查的镜像摘要。分别生成管理员、普通问答、内部服务和网站 Cookie 密钥。

```dotenv
# .env
PROVIDER_IMAGE=<核心镜像@sha256:摘要>
EXPLORER_IMAGE=<已核对的网站镜像@sha256:摘要>
```

```dotenv
# provider.env
IMA_QA_PROVIDER=ima-web-agent
IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=<已核对的数字知识库编号>
IMA_QA_ADMIN_TOKEN=<独立管理员密钥>
IMA_QA_API_TOKEN=<独立网站问答密钥>
IMA_QA_INTERNAL_SERVICE_TOKEN=<独立内部服务密钥>
IMA_WEB_AGENT_ACCOUNT_STORE_PATH=/app/runtime/ima-web-agent-accounts.json
IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH=/app/runtime/ima-web-agent-accounts.key
IMA_QA_CONVERSATION_STORE_PATH=/app/runtime/ima-qa-conversations.json
IMA_IMAPY_DEVICE_CONTEXT_PATH=/app/runtime/ima-device-contexts.json
IMA_IMAPY_ENABLED=1
IMA_WEB_AGENT_WEB_MODE=knowledge_agent
```

```dotenv
# website.env
PROVIDER_A_API_TOKEN=<与 provider.env 的普通问答密钥相同>
PROVIDER_A_INTERNAL_SERVICE_TOKEN=<与 provider.env 的内部服务密钥相同>
PROVIDER_A_KNOWLEDGE_SCOPE_REF=<知识库编号原字符串的 SHA-256；计算时不附加换行>
DEMO_COOKIE_SECRET=<独立且长期保存的网站 Cookie 密钥>
DEMO_COOKIE_SECURE=1
```

```sh
cd deploy/linux
docker compose pull
# 只在全新空卷上运行一次
docker compose run --rm --no-deps provider-a node scripts/init-state.mjs
docker compose up -d --wait
curl -fsS http://127.0.0.1:4417/
curl -fsS http://127.0.0.1:3317/healthz
curl -i http://127.0.0.1:3317/readyz
```

核心的 `/healthz` 表示进程可用。空池的 `/readyz` 返回 503 和 `no_ready_account`。账号验收后再次检查就绪及网站首问、流式回答、追问和刷新历史。

## HTTPS 和私有管理

公网只开放宿主 HTTPS 入口，转发到 `127.0.0.1:4417`。网关只代理网站公开路径。核心的 3317 只监听宿主回环，网站没有宿主端口。保留外层反代的原始 Host、HTTP/1.1 和持续流传输。Nginx 的 HTTPS 虚拟主机可用以下 `location`，证书由宿主配置。

```nginx
location / {
    proxy_pass http://127.0.0.1:4417;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 210s;
}
```

上层代理的空闲超时须允许 SSE 心跳通过，避免给整条问答套更短的绝对超时。检查公网无法访问 `/console.html`、`/admin.html`、`/api/admin/` 和 `/internal/`。

将下例的 `server.example` 换成 SSH 主机名或配置别名。

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13317:127.0.0.1:3317 server.example
```

在维护电脑打开 `http://127.0.0.1:13317/console.html`。输入管理员密钥，在账号栏添加账号并用已获得该知识库访问权的账号扫码。二维码由服务器上的临时无界面 Chromium 生成，页面关闭后仍可用管理页检查是否已保存登录、验证知识库并具备网站提问能力。浏览器必须通过容器沙箱启动。若出现沙箱启动错误，保存脱敏日志，暂停扫码并核实运行环境。

Chromium 的沙箱需要在非 root 容器里创建用户命名空间，因此核心使用一份基于 Docker 默认配置的 [seccomp 配置](../deploy/linux/chromium-seccomp.md)。该配置只额外放行 `clone`、`setns` 和 `unshare`，并保留 `no-new-privileges`。

## 更新、回退和日志

维护时先关闭公网入口接收新问题，再让核心通过 SIGTERM 等待已经发给上游的问题提交结果。Compose 为核心留 11 分钟。保持网站运行到核心停妥，之后再停止其余服务。用 `docker compose logs --tail=100 provider-a explorer-qa gateway` 查看启动与停机结果。若存储写满，核心可能报告 `storage_unavailable` 并以非零退出，腾出空间后先检查在途记录再恢复接单。

```sh
docker compose stop provider-a
docker compose stop explorer-qa gateway
# 先备份，再在 .env 更换审核过的 PROVIDER_IMAGE 摘要
docker compose pull provider-a
docker compose up -d --wait
```

回退同样更换摘要，使用当前卷。若目标仍要求 `IMA_QA_EXERCISE_REPORT_STORE_PATH`（如 alpha.4 或 alpha.3），在 `provider.env` 保留原报告的绝对路径。沿用默认布局时路径为 `/app/runtime/ima-qa-account-pool-exercises.json`。先核对目标版本可读取当前数据。遇到续期状态不确定时停止回退，先在当前版本处理续期标记。管理页可查看当前版本，镜像替换由 Compose 完成。网站更换镜像后重新启动网关，使其重新解析网站容器地址。

## 数据、备份和迁移

私有核心卷 `provider-state` 保存加密账号库、密钥、设备、会话、任务、幂等回执和状态标记。网站卷 `website-state` 保存会话归属、请求、排队和跟踪记录。配置文件、外置历史与 HTTPS 证书也要纳入加密的异地备份范围。保留相同的 Compose 项目名，避免启动时误挂空卷。磁盘空间与 inode 都需要监控。

从 Mac 迁移时，先关闭旧入口、排空、停止核心和网站并取消自动拉起，再用 [服务维护说明的 backup/restore](../packages/ima-service/docs/MANAGEMENT.md) 校验核心备份并恢复到目标卷。网站在同一停机点做冷备和恢复。保留 Cookie 密钥、原知识库及兼容镜像摘要，将配置中的数据路径改为容器内绝对路径。旧数据目录若由 root 管理，挂载前在目标宿主对确认过的专用目录执行 `sudo chown -R 1000:1000 <私有运行目录>`，目录限制为 0700，私有文件限制为 0600。先校验备份清单、账号身份、密钥、会话与任务状态，再开放问答。**同一账号只能在一台机器在线并续期。** 恢复演练使用合成账号。日常镜像回退使用当前卷，数据损坏才从备份恢复。
