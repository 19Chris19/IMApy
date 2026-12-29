# 管理密码帮助的验收

后台登录框下方的“不知道密码？”会原地展开。本机可用时，文件夹按钮显示当前平台的名称，并提示用文本编辑器打开实际文件。复制按钮提供固定的 AI 提示，剪贴板拒绝时会选中文本供手动复制。旧后台只添加指向新后台的链接。

## 离线预览

在服务目录运行：

```sh
node --require ./test-support/block-real-ima.cjs test-support/admin-board-preview.mjs 3318
```

| 画面 | 地址 |
| --- | --- |
| 本机可打开 | http://127.0.0.1:3318/console.html?scene=login_local |
| 远程或不可打开 | http://127.0.0.1:3318/console.html?scene=login_remote |
| 剪贴板被拒 | http://127.0.0.1:3318/console.html?scene=login_no_clipboard |

三个场景都使用真实登录页代码。打开文件夹由预览服务模拟，第三种通过浏览器权限策略禁止页面写剪贴板。

## 配置来源与兼容性

- 核心管理器在 `src/ops/manager/state.js` 保存配置的绝对真实路径。`src/ops/manager/index.js` 传出 `state.config`，`src/ops/manager/service.js` 将它作为独立的 `--config` 参数启动子进程。`bin/imapy-service.js` 记录实际提供密码的配置文件，传给 `provider-a-server.js` 和应用。合成验收直接用管理器的子进程启动路径验证了自定义配置文件名，并确认管理数据仍返回 401。
- 命令行默认配置位置来自根 `bin/imapy.mjs` 的 `homedir()` 与相同的默认目录拼接逻辑，Windows 也用用户家目录下的同一相对位置。设置 `IMA_STANDALONE_HOME` 或显式配置可改变位置。
- 启动输出新增“管理密码”说明，保留“读取后台令牌”旧行，因为 `tests/integration/unified-package.test.mjs` 用该行结束读取。已有认证接口、数据和配置格式沿用。
- 本机接口为 `GET /api/admin/password-folder` 和同路径的执行 `POST`。页面借助只读的 `POST /api/admin/password-folder/status`，因为浏览器的同源 GET 通常省略 Origin。可用时仅返回平台和文件名。应用只在回环监听、直连、Host 和 Origin 完全吻合且没有转发标记时放行。回环上的反向代理若剥去所有标记并伪造完全相同的 Host、Origin 与对端，HTTP 服务无法辨认其身份。配置了受信代理的部署一律屏蔽此功能。
- 命令用固定参数运行，脱离 shell，限制子进程环境和运行时间。测试用替身核对 macOS、Windows 和 Linux 的参数与错误，实际打开系统文件夹未执行。

## 回归证据

旧版缺少登录帮助和对应本机路由，终端只显示旧提示。当前测试覆盖双击、限频、特殊字符、非回环监听、转发头、Host、Origin、跨站、无 Origin、容器、Linux 无桌面、命令缺失、退出失败、超时和响应去敏。真实 Chromium 在桌面及 390 像素下验证三种预览，覆盖键盘展开、主按钮、复制成功和手动复制。全服务合成测试也核对新旧两行终端输出。

119 项相关 Node 回归与 2 项离线发布包集成测试通过，根构建及打包均通过。最后一次接口收紧后，8 项接口及配置测试和 2 项浏览器及管理器启动测试再次通过。
