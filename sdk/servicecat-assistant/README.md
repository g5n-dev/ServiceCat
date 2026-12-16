# ServiceCat 运营助手 · 阿里云 Token Plan

在本人操作的 Claude Code 交互终端中读取一项工作台需求，生成一份供人工确认的建议。支持策略候选、上线门禁、自动质检和群通知规则。插件只能读取本次配对内容和交回建议，无权发布、审批或发送机器人消息。

## 方式一 · 使用个人阿里云 Token Plan

需要 macOS 或 Linux、Bash、Node.js 22.16+ 和已安装的官方 Claude Code。先从 ServiceCat 项目根目录启动，终端就绪后再生成配对指令。

```sh
bash sdk/servicecat-assistant/start.sh
```

首次启动按提示**在终端隐藏输入**本人 Token Plan 密钥。不要粘贴到聊天、浏览器、命令行参数或群消息。启动器使用[阿里云官方 Claude Code 配置](https://help.aliyun.com/zh/model-studio/claude-code)的北京 Token Plan 接口和 `auto` 模型选择，限定在前台终端运行，不传入提示词。遇到 Claude Code 自身的首次使用提示，请核实目录后按界面操作。

- 专用 [Claude Code 配置目录](https://code.claude.com/docs/en/settings)为 `~/.config/servicecat-claude`，权限为 `0700`。其中 `settings.json` 以**明文**保存密钥，权限为 `0600`。请勿分享、同步或提交该目录。原有 `~/.claude/settings.json` 保持不变。
- 启动器只加载专用用户设置，在独立工作目录启动。后台启动、重定向、任意额外参数以及权限过宽或链接形式的配置文件会被拒绝。
- 更换密钥时运行 `bash sdk/servicecat-assistant/start.sh --reset`，重新隐藏输入。确认格式后替换专用设置。若密钥泄露，先去阿里云控制台撤销。
- 请遵守[套餐使用范围](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage)。仅供本人交互式使用，禁止自动批量调用、无人值守任务或给工作台后端配置该套餐密钥。

## 方式二 · 沿用本人已配置的 Claude Code

完整复制 `servicecat-assistant` 目录，须包括隐藏文件夹 `.claude-plugin` 和 `.mcp.json`。无须安装 npm 依赖。从项目根目录执行以下命令，复制后可将路径换成插件目录的绝对路径。

```sh
claude plugin validate ./sdk/servicecat-assistant
claude --plugin-dir ./sdk/servicecat-assistant
```

[官方临时插件加载方式](https://code.claude.com/docs/en/plugins/create)只对当前会话生效。此方式沿用现有模型配置，不读取方式一的专用设置。用 `/mcp` 确认插件自带的 `servicecat` 服务已连接。

## 配对与复核

1. 打开本人可信的 ServiceCat 工作台，点击顶栏头像旁的「运营助手」，选择「阿里云 Token Plan」。输入具体需求，例如“把策略上线的最少样本数改为 50”。
2. 点击“生成并复制指令”，把完整命令粘贴到新开的 Claude Code 交互会话，按回车。命令形如 `/servicecat:configure <一次性配对串>`。浏览器无法写入剪贴板时，可手动复制。核对插件来源后按需允许 `read_request` 与 `propose` 两个工具。助手显示「需求已读取」表示插件已经取到请求，此时尚未收到建议。
3. 返回工作台核对建议，按现有权限和流程自行确认。建议只针对一个设置模块。需求不明确或跨模块时可能只返回说明。失败时重新生成配对指令，原配对会失效。

配对串包含站点、租户路径及短期授权，编码并不提供保密性。它只允许读取本次输入、页面类型和语言，提交一次建议，服务端有效期 5 分钟。配对命令、上下文与建议可能进入 Claude Code 对话记录和当前模型服务。请勿输入客户信息、凭据或转发配对串。插件通过本地标准输入输出接收结构化参数，不执行命令，不读项目文件，不在网址内放配对码。工作台仅通过 `Authorization` 请求头收取配对码。请在反向代理中关闭请求头和请求体日志。

## 企业 HTTPS 工作台

默认仅接受带端口的本机 `http://127.0.0.1`、`http://localhost` 和 `http://[::1]`。用远程站点前，先向管理员独立核实 HTTPS 来源，再在启动 Claude Code 时设置精确值。下例的域名须换成自己的站点。非默认端口需保留，不加路径或末尾斜杠。

```sh
SERVICECAT_TRUSTED_ORIGIN=https://studio.example.com bash sdk/servicecat-assistant/start.sh
```

沿用已有配置时同样可把该变量加在 `claude --plugin-dir` 前。仅允许精确来源、有效 TLS 证书以及 `/api/copilot/bridge` 或 `/t/<租户>/api/copilot/bridge`，不跟随重定向，不接受从配对串传入的信任设置。插件不监听网络端口。
