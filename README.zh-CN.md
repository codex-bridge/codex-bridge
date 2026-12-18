# Codex Bridge

[English](README.md)

Codex Bridge 让你通过 Telegram 或浏览器继续使用同一批本地 Codex
Session。它运行在 Codex CLI 旁边，通过官方 Codex App Server 协议通信，并
协调当前由哪个客户端控制每个 Session。

![Telegram 群里不同 Topic 分别操作各自的 Codex Session。搜索接口话题展示了工作汇总、测试结果和 Go、Next、Help 按钮。](docs/images/telegram-topics-zh.png)

*图中使用虚构项目和模拟对话。可通过[设置群组 Topic](docs/telegram-setup.md#group-topics) 并行操作多个 Session。*

项目面向自托管、单用户或可信团队环境。Codex 的登录、模型、权限、Skill、
MCP Server 和项目配置仍由 Codex 管理；Bridge 只增加访问本地 Runtime 的
入口。

Codex Bridge 于 2026 年 3 月开始开发，在首次公开发布前经历了超过 650 个
提交。

## 项目能力

- 从 Telegram 或局域网浏览器继续已有 Codex Session。
- 切换项目和 Session 时，不中断已经运行的任务。
- 显示回复、工作流活动、审批、问题、MCP 输入请求和受支持的附件。
- 可让 Codex 将本地文件发回当前 Telegram 聊天或 Topic。参见
  [文件发送说明](docs/file-delivery.md)。
- 协调 Session 所有权，避免多个客户端同时暗中操作同一个 Session。
- 使用本地 SQLite 保存 Bridge 路由状态和消息元数据。

## 支持的客户端

| 客户端 | 主要用途 | 当前支持 |
| --- | --- | --- |
| Telegram | 聊天与多 Session 并行 | 私聊、群组 Topic、图片、可选音频转写、汇总和审批。 |
| Web | 浏览器工作台 | 项目、Session、消息、图片上传、审批和连接接管。 |

按照 [Telegram 配置指南](docs/telegram-setup.md)连接 Bot。
Telegram 和 Web 都可以独立运行，也可以共享同一个 Bridge 进程和 Codex Runtime。

启用 Topic 的 Telegram 群可以同时与多个 Session 对话：每个 Topic 分别选择
并操作自己的 Session。所有权限制针对单个 Session，不是限制整个群只能使用
一个 Session。

## 兼容性

Codex App Server 的 Schema 与具体版本相关。当前 Bridge 基线验证日期为
2026-12-12 UTC：

**本项目最新验证的 Codex CLI 基线：`0.177.3`。**

| 组件 | 支持范围 | 已验证版本 |
| --- | --- | --- |
| Codex CLI | `>=0.177.3 <0.178.0`（推荐） | `0.177.3` |
| Node.js | `>=22.23.5 <23` | `22.23.5` |
| Yarn | `4.8.x` | `4.8.1` |

使用 `package.json` 中固定的 Node 和 Yarn 版本。Codex 推荐范围采用已经验证
的 `0.177` 协议系列，实际测试的仅为 `0.177.3`，不代表所有旧版本和其他
Provider 均已兼容。参见[验证范围与已知限制](docs/codex-compatibility.md)
以及[运行环境配置](docs/operations.md#pm2-lifecycle)。

官方资料：[安装 Codex CLI](https://developers.openai.com/codex/cli/)；
[Codex App Server](https://developers.openai.com/codex/app-server/)。

## 安全模型

Web UI 没有用户账号或面向公网的认证层。请只监听本机或可信局域网地址；远程
访问应通过你自己的 VPN，不要把 Bridge 直接暴露到公网。

如需报告安全漏洞，请遵循 [SECURITY.md](SECURITY.md) 中的流程。

浏览器连接权和 Codex Session 所有权是两套独立机制。同一时间只有一个浏览器
窗口持有 Web 连接权，也只有真正拥有 Session 的客户端才能读取对话或执行
操作。

## 前置条件

- 已安装并完成登录的 Codex CLI；运行 Bridge 和 Codex 的系统用户应相同。
- macOS/Linux 默认共享本机 Codex daemon，需要先确保它在运行；Windows
  默认通过 stdio 使用独立的 App Server。
- Git。
- `package.json` 中固定的 Node 和 Yarn 版本，推荐使用 Volta。
- 启用 Telegram、Web 或同时启用两者。

## 让 Codex 帮你配置

如果希望由 Codex 引导配置，而不是手动执行下面的步骤，可以克隆本仓库，在
仓库目录中打开 Codex，然后粘贴：

<details>
<summary>展开配置提示词</summary>

```text
帮我配置并运行 Codex Bridge，让我可以通过 Telegram 与 Codex 对话。
先阅读 README.zh-CN.md、docs/telegram-setup.md、docs/operations.md、package.json 和 .env.example。
如果是 Windows，使用仓库提供的对应脚本。

检查操作系统、项目固定的 Node/Yarn 版本，以及 Codex CLI 的兼容性和认证状态。
macOS/Linux 使用默认的共享 daemon 连接，并检查本机 Codex daemon 是否运行；
Windows 保持 stdio。启动前提缺失时说明原因，不要静默更换连接模式。
复用我已有的 Codex 配置；如果需要登录或凭据，引导我完成，不要让我把密钥
粘贴到对话中。安装缺失的项目依赖，并构建后端与 Web UI。

引导我用 BotFather 创建 Bot，在本地填写 TELEGRAM_BOT_TOKEN，不要显示令牌。
启动前帮我用 TELEGRAM_ALLOWED_CHAT_IDS 限制允许的聊天，并说明留空会允许
所有聊天。直接启动使用 .env，使用仓库的进程管理脚本时用 .env.bridge。
如果启用 Web，默认只监听本机，开放局域网访问前先问我，不要暴露到公网。
保留已有配置和数据。修改运行中的安装、安装系统工具或调整防火墙、证书信任、
自启设置之前，先征得我同意。

只启动一个 Bridge 实例，检查 app.telegram.ready。引导我发送 /help、/sessions，
再由我确认同一聊天或 Topic 能收到回复。分别说明服务启动和实际对话的验证结果，
告诉我遇到的阻碍以及停止、重启方法。
```

</details>

## 快速开始

1. 按照[官方说明](https://developers.openai.com/codex/cli/)安装 Codex CLI，
   运行 `codex` 并完成登录。macOS/Linux 启动 Bridge 前，确保共享 daemon 在运行：

   ```bash
   codex app-server daemon start
   codex app-server daemon version
   ```

   Windows 默认使用 stdio。macOS/Linux 如果需要独立 App Server，可以设置
   `CODEX_TRANSPORT=stdio`。参见[连接配置与迁移说明](docs/operations.md#codex-connection)。

2. 克隆本仓库并进入项目目录：

   ```bash
   git clone https://github.com/codex-bridge/codex-bridge.git
   cd codex-bridge
   ```

3. 安装依赖并构建后端与 Web UI：

   ```bash
   corepack yarn install --immutable
   corepack yarn build
   ```

4. 首次安装时复制配置示例。

   ```bash
   cp .env.example .env
   ```

   按照 [Telegram 配置指南](docs/telegram-setup.md)创建 Bot，设置
   `TELEGRAM_BOT_TOKEN` 并通过 `TELEGRAM_ALLOWED_CHAT_IDS` 限制访问。
   允许列表留空时会接受所有聊天。只用 Telegram 时设置 `WEB_ENABLED=false`。
   只用 Web 时保留示例配置即可。

5. 启动 Bridge：

   ```bash
   corepack yarn start
   ```

6. 如果启用了 Telegram，发送 `/help`，再发送 `/sessions`。选择或创建 Session，
   确认第一条回复回到同一聊天或 Topic。如果使用 Web，按下节操作。

## 使用 Web 工作台

如果启用了 Web，打开 <http://127.0.0.1:8787/>。

如需从可信局域网访问，将 `WEB_HOST` 改为机器的局域网 IP 或 `0.0.0.0`，再从
其他可信设备访问相同端口。当前 Host 校验只接受 IP 地址和 `localhost`，不
接受自定义 DNS Hostname。

1. 将当前浏览器窗口连接到 Bridge 服务。
2. 添加 Bridge 所在机器上已经存在的项目目录。
3. 创建或选择 Session，然后明确取得控制权。
4. 发送消息、上传图片，或处理审批、问题和 MCP 输入卡片。

同一时间只有一个浏览器窗口持有 Web 连接权。其他窗口可以明确接管，原窗口
随即失去访问权。选中的 Session 会保存在 URL 中，刷新时保留目标，但不会
暗中取得控制权。Bridge 允许释放时，也可从 Session 菜单交还给外部 Codex。

## 对话行为

- 切换 Session 不会中断已接受的任务。同一个 Session 在 Telegram 私聊、群组、
  Topic 和 Web 之间，同一时间只有一个入口持有操作权。
- 取得 Session 后恢复最多五条最近的用户/助手消息。临时进度统计不构成完整
  的对话存档。
- 单独发送 `go` 或 `g`，在已确认范围内继续执行。单独发送 `next` 或 `n`，
  请 Codex 总结进展、列出选项、推荐下一步并等待确认。快捷指令不区分大小写。
- Telegram 的 Go / Next 按钮会留下独立 User 消息。手动输入和
  Codex 回传的本端输入不会重复回显。
- 共享模式重连会恢复正在运行的 Session，以及符合绑定条件、最近 24 小时使用过的
  闲置 Session。选择和保存消息都算使用；更旧的闲置 Session 等待明确激活。
  已建立的订阅不会因定时到期而取消。
- Web 保留实时工作流活动。Telegram 只显示阶段结束汇总，Run
  只显示执行统计，Working 状态变化至少间隔 30 秒合并更新，计时不会持续刷新。
- 额度提醒按重置时间分别记录。普通变化在 Actions 前合并提示；额度耗尽立即提示。
- Telegram 连续的浅色执行过程合进 Worklog，只保留前面阶段的次数和最后一条详情。
  Hook、额度等提示进入独立 Status 块，保留各条内容。首条立即发送，Telegram 推送压力
  影响后续更新时间。正文和交互提问仍单独展示；
  重启后旧临时块保持原样，丢弃其待推送更新；新事件另起新块、重新统计。
  对话和任务状态保留。
- 成功的自动审批审核保持静默；审核异常、审批请求和问题仍会显示。MCP 连接
  状态在 Actions 前用独立的弱化消息展示，同一 Session 的状态变化时才再推送。
  Codex 版本提醒也会出现在符合条件的 Actions 之前。

## 启用 Telegram

| 仅批准本次命令 | [接收 Codex 发回的文件](docs/file-delivery.md) |
| --- | --- |
| ![模拟审批卡片，启动本地测试服务前可选择仅批准一次、拒绝或取消。](docs/images/telegram-approval-zh.png) | ![模拟文件回传，在同一 Topic 内请求发布说明并收到 PDF。](docs/images/telegram-file-zh.png) |

直接启动时使用 `.env`，使用 PM2 或 Windows 服务脚本时使用 `.env.bridge`。
[Telegram Bot 配置指南（英文）](docs/telegram-setup.md)介绍了 BotFather、
聊天 ID、群组 Topic、支持的附件类型和大小限制。

- 设置 `TELEGRAM_BOT_TOKEN`，并用 `TELEGRAM_ALLOWED_CHAT_IDS` 限制访问。
- 如需转写语音和音频，设置 `OPENAI_API_KEY`，还可指定 `AUDIO_TRANSCRIPTION_MODEL`
  （默认 `gpt-4o-mini-transcribe`）。转写使用独立的 API，与 Codex CLI 登录分开。
  图片输入无需额外密钥。

模型、Provider、Reasoning Effort、审批策略、Sandbox、Service Tier、
Personality、Skill、MCP 和 Feature Flag 仍属于 Codex 配置。请在
`~/.codex/config.toml` 或可信项目的 `.codex/config.toml` 中设置。

## Windows 安装

在仓库根目录使用 Windows PowerShell 5.1 或更新版本运行：

```powershell
.\scripts\windows\win-install-codex-cli.ps1
.\scripts\windows\win-install-bridge-dependencies.ps1
Copy-Item .env.example .env.bridge
# 启动前在 .env.bridge 中配置 Telegram。
.\scripts\windows\win-start-bridge.ps1
```

其他脚本：

- `win-update-and-build.ps1`：Fast-forward 更新代码并重新构建。
- `win-start-and-enable-autostart.ps1`：启动 Bridge，并创建或更新当前用户的
  登录自启任务，不重复启动进程。
- `win-stop-and-disable-autostart.ps1`：停止当前 Checkout 的 Bridge 进程并
  删除自启任务。

## 后台运行

在 macOS 或 Linux 上，可以选择使用 PM2 管理进程。将配置复制到
`.env.bridge`，单独安装 PM2，然后运行：

```bash
corepack yarn pm2:start
corepack yarn pm2:status
corepack yarn pm2:logs
```

生命周期操作使用 `corepack yarn pm2:restart`、`corepack yarn pm2:stop` 或
`corepack yarn pm2:delete`。不要使用相同的 Telegram Bot 令牌运行两个
Bridge 实例。

## 更新已有安装

```bash
git pull --ff-only
corepack yarn install --immutable
corepack yarn build
```

构建成功后再重启服务。Windows 对应脚本是
`scripts/windows/win-update-and-build.ps1`；它只构建，不会重启 Bridge。

macOS/Linux 现在默认使用共享 daemon。此前依赖隐式 stdio 的安装，重启前
请按照[连接迁移说明](docs/operations.md#codex-connection)调整；显式设置
`CODEX_TRANSPORT=stdio` 即可保留原模式。

如果 Node 版本发生变化，或启动时出现 `NODE_MODULE_VERSION` 不匹配，请运行：

```bash
corepack yarn native:rebuild
```

## 数据和备份

运行数据默认保存在已忽略的 `workspaces/` 目录中。移动或替换安装前，请保存
SQLite 数据库和仍然需要的附件。

执行破坏性迁移前，Bridge 会创建通过完整性检查的 SQLite 备份。可以先查看
待执行迁移而不修改数据库：

```bash
corepack yarn db:migrate --database /absolute/path/bridge.sqlite --dry-run
```

运行验收完成前，请保留命令报告的迁移备份。

## 更多文档

- [Web API 和行为](docs/web-api.md)
- [运维和适配器配置](docs/operations.md)
- [开发和协议验证](docs/development.md)

## License

[MIT](LICENSE)

贡献内容使用同一协议，详情参见 [CONTRIBUTING.md](CONTRIBUTING.md)。

Codex Bridge 是独立的社区项目，与 OpenAI 不存在隶属、认可或赞助关系。
