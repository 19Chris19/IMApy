# 服务版核心更新

更新器用独立进程托管服务。给 `--home` 一个绝对路径，目录权限为 `0700`。其中 `versions/` 保留当前和上一个程序目录，`backups/` 保留最近三份更新前备份，`manager.json` 记录配置位置、版本和最近一次操作。备份含密钥，请限制访问。把服务数据和 `service.env` 放在托管目录之外。

## 第一次安装

在构建机运行 `npm run pack:standalone -- --with-dependencies`。将得到的 `imapy-service-<版本>.tgz` 放到目标机器。把它解开到一个固定的启动目录，保留这个启动目录供系统调用更新器。用原有 `imapy-service init` 生成配置，或者使用已经检查过的绝对路径配置。接着运行：

```sh
node /opt/imapy-bootstrap/package/packages/ima-service/bin/imapy-manager.js setup \
  --home /var/lib/imapy-manager --archive /opt/imapy-bootstrap/imapy-service-0.9.0-alpha.3.tgz \
  --config /var/lib/imapy-data/service.env
```

`setup` 完成后，由系统启动 `run`。启动服务前会先正常停止同一配置仍在运行的旧进程。给运行用户启动目录的读取权限、托管目录的写入权限，以及原服务所需的数据权限。下面的路径和服务用户是示例。

### systemd

```ini
[Unit]
Description=IMApy service manager

[Service]
User=imapy
ExecStart=/usr/bin/node /opt/imapy-bootstrap/package/packages/ima-service/bin/imapy-manager.js run --home /var/lib/imapy-manager
Restart=on-failure
KillMode=process
TimeoutStopSec=infinity

[Install]
WantedBy=multi-user.target
```

### launchd

将下面的配置保存为运行用户的 LaunchAgent，替换 Node、启动文件和托管目录的绝对路径。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>org.imapy.manager</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/opt/imapy-bootstrap/package/packages/ima-service/bin/imapy-manager.js</string>
    <string>run</string>
    <string>--home</string>
    <string>/var/lib/imapy-manager</string>
  </array>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
```

## 更新和退回

更新器从公开 GitHub 发布页检查版本，每六小时查一次。也可以用管理页的核心更新接口或命令行 `check` 立即检查，三十秒内重复查询会返回上次结果。正式版只提示更新的正式版。确认更新后，更新器核对摘要、包内容和数据兼容性，停止接单并排空，备份，启动新程序，再检查存活和原先可用的账号是否仍有可用项。管理员可以从 `GET /api/admin/core` 或 `status` 查询进度和结果。切换期间服务会暂时断开。

没能停下来时会恢复接单。开始备份后失败，更新器会尝试启动操作前的版本，并继续使用当前数据。手动 `rollback` 也会先备份和确认，使用当前数据。如果回退启动失败，更新器持续重试原版本，结果记录 `rolledBack:false`。更新器中途被强杀后，重启会把未完成的切换恢复到原版本，结果记为 `interrupted`。

| 代码 | 含义 |
| --- | --- |
| `manager_not_running`、`manager_unreachable` | 更新器未运行或本地控制通道未回应 |
| `operation_in_progress`、`core_version_changed` | 已有操作运行，或页面展示的版本已变化 |
| `release_check_failed`、`release_unverifiable` | 发布列表不可用，或所选附件缺少 SHA-256 摘要 |
| `download_failed`、`download_idle`、`download_timeout`、`download_too_large`、`download_url_forbidden` | 下载中断、超时、超限或地址被拒绝 |
| `archive_digest_mismatch`、`archive_invalid`、`archive_files_invalid`、`archive_version_mismatch`、`archive_dependencies_missing` | 安装包未通过核对 |
| `version_unverified`、`compatibility_failed`、`refresh_unconfirmed` | 数据兼容或账号续期状态未通过检查 |
| `drain_timeout`、`backup_failed`、`backup_write_failed`、`start_failed`、`healthcheck_failed`、`no_ready_account`、`interrupted` | 排空、备份、启动、确认或中途退出 |

更新器本身由管理员更新。确认步骤只读健康接口和账号计数，不发真实提问。Docker 部署请更换镜像，使用容器的部署流程。
