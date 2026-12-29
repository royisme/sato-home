# sato-home

sato-home 让你在一台 Mac 上运行个人智能体。
Pi 或 Claude Code 在后台做任务时，你可以继续用浏览器、Telegram 或语音跟它交谈。

![Build log 空间的产物面板展示构建耗时柱状图，对话区包含覆盖 baseline.csv 的审批请求。](.github/sato-home.png)

*图中为合成样例数据：图表在右侧产物面板展开，自定义审批规则在执行 `cp latest.csv baseline.csv` 前暂停等待确认。*

[English](README.md)

## 准备工作

- 一台装有 [Bun](https://bun.sh/)、Node.js（推荐 24 LTS）和 [pnpm](https://pnpm.io/) 的 Mac。
- 用 `scripts/homeagent config set <KEY> --stdin` 保存 `GEMINI_API_KEY` 和 `FISH_AUDIO_API_KEY`。即使只用文字聊天，网关启动时也会检查这两项。
- 后台任务默认使用 Pi。请确保能从 PATH 找到 `pi`，并为它配置任务模型的访问凭据。Claude Code 后端使用 Claude Agent SDK，需单独配置身份验证。

网关把事件记录和工作文件保存在这台 Mac 上。
你配置的服务商会收到模型输入，也可能按请求收费。

**默认情况下，任务直接在 Mac 上执行。** 许多命令无需确认即可运行。
如需沙箱，请在启动前把 [`executor.sandbox`](docs/config.md#task) 设为 `"srt"`。

## 快速开始

保存密钥后，进入仓库根目录，依次运行以下命令。

```sh
bun install
bun run webui:build
bun run start
```

打开[网页](http://127.0.0.1:8787/webui/)，点「空间」旁的「添加空间」，取名为 **Build log**。
试着让它画一张图。

> 画一张标题为「构建耗时（秒）」的柱状图，周一 42，周二 28，周三 19。

点图表下方的「展开」，就能在「产物」面板里查看这张图。发送按钮旁的模型选择器可以单独设置这个空间使用的模型。

## 日常使用

打开[语音页](http://127.0.0.1:8787/voice/)，启用声音并允许访问麦克风。
要接入 Telegram，请在启动前设置 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`。收发语音消息还需要 FFmpeg。
在 Telegram 里发 `/tasks` 看任务进度，发 `/approvals` 看待处理的请求。用按钮允许或拒绝请求。

## 工作方式

[网关](apps/gateway/src/)负责对话，把耗时的任务交给[执行器](apps/gateway/src/executor/)。
[网页端](apps/webui/)按空间显示消息、图表和待处理的请求。
智能体把笔记和可复用的技能保存在自己的工作目录里。对话变长时，它可以把较早的内容整理成摘要，为新消息腾出空间。

## 文档

- [选择对话模型](docs/config.md#controller)或[配置语音](docs/config.md#voice)。
- [设置任务模型和命令规则](docs/config.md#task)。
- [查看 Telegram 和语音支持的操作](docs/features.md)。
- [查看初始角色设定](persona/)。

## 许可

[MIT](LICENSE)
