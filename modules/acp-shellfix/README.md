# acp-shellfix · ACP shell 兼容层

## 症状

Windows 上接 ACP agent，agent 里的 shell 命令全废：`pwd` 输出成 `C:\...\Desktop\...`、`&&` 报语法错、`2>/dev/null` 变成写文件、heredoc 直接卡住。看起来像 agent 不会用 Windows，其实是宿主替它执行了。

## 因果链

1. Paseo 对所有 ACP 客户端**硬编码**声明 `clientCapabilities.terminal = true`；
2. agent 看到 `terminal: true`，就把 Bash 交给宿主的 `terminal/create`；
3. 宿主的 `resolveTerminalCommand()` 在 Windows 上返回 `cmd.exe`。

真正的修复点是第 1 步。改第 3 步要动安装包，而安装包会被官方更新整目录替换。

## 做法

在 provider 的 `command` 前面套一层 stdio 代理，把 `initialize` 响应里的 `terminal` 置为 `false`，其余 JSON-RPC 消息**逐字节透传**。agent 拿不到终端能力，就回落到自己探测的 shell —— 在 Windows 上通常是 Git Bash。

```
node acp-shellfix.js -- node <真实 CLI> [原参数]
```

不改 `app.asar`，不改宿主任何文件，官方升级不覆盖。

## 装完怎么验

安装器的 `verify` 只做"载荷落地 + 语法校验"。功能级验证要宿主在跑：

```bash
node ~/.paseo/acp-shellfix/probe-all.js              # 逐个 ACP provider 探测，全正常才 exit 0
node ~/.paseo/acp-shellfix/test-acp-init.js <id>     # 单个 provider
```

最直接的判断：在 agent 会话里让它执行 `pwd`，返回 `/c/Users/...` 就说明生效了，返回 `C:\Users\...` 就说明没生效。

## 边界

- 只改 `terminal` 这一个字段。任何"顺手规范化"都可能改变协议语义，而这种改变只在特定 agent 版本上暴露。
- 代理会多一跳进程。对启动时间敏感的话，只给需要的 provider 装。
- 它不改 shell 本身，只是**不再让宿主代打**。如果 agent 自己探测不到 Git Bash，问题在 PATH，不在这层。
