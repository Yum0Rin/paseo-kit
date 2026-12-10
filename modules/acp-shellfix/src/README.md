# acp-shellfix — 让 Paseo 里的 ACP agent 用 Git Bash 而不是 cmd.exe

## 为什么改

在 Paseo 里跑任何 ACP agent（CodeBuddy / Kimi / Qwen / MiniMax / GLM / Qoder / DSH），
Bash 工具的命令都不是被 agent 自己的 shell 执行的，而是被 Paseo 接走了：

1. Paseo 在 ACP `initialize` 里对所有客户端硬编码声明 `clientCapabilities.terminal = true`
   （`BASE_ACP_CLIENT_CAPABILITIES`）。
2. agent 看到这个能力，就把 Bash 工具调用转成 ACP `terminal/create` 交给 Paseo。
3. Paseo 的 `resolveTerminalCommand()` 在 Windows 上写死
   `buildStringCommandShellInvocation({ windowsShell: "cmd" })` → `cmd.exe /c "<命令>"`。

于是 `pwd`、`$0`、`;` 串联、`2>/dev/null`、`&&` 全部按 cmd 语义失败
（`'pwd' 不是内部或外部命令`、`系统找不到指定的路径`）。

实测证据（2026-11-20）：

- 进程树里 `cmd.exe /c "ping -n 20 127.0.0.1"` 的父进程是 `Paseo.exe` 守护进程，不是 agent 进程。
- agent 内执行 `echo %COMSPEC%` 被展开成 `C:\WINDOWS\system32\cmd.exe`，`ver` 输出 Windows 版本。

这是 Paseo 的行为，不是 Git Bash 缺失：本机 `C:\Program Files\Git\bin\bash.exe` 正常，
`SHELL` 也已指向它，codebuddy 的 shell snapshot 预热成功。

## 改了什么

一个 ACP stdio 中间层：`acp-shellfix.js`。它夹在 Paseo 和真正的 agent 之间，只做一件事：

> 收到 `initialize` 请求时，把 `params.clientCapabilities.terminal` 改成 `false`，其余字段原样保留；
> 其他所有 JSON-RPC 行原样透传。

`terminal:false` 之后，agent 不再走 Paseo 的终端，改用自己探测的 shell（本机 = Git Bash）。

接线方式（`~/.paseo/config.json`，由 `apply-shellfix.js` 幂等写入）：

```
node acp-shellfix.js -- <原 provider command>
```

已包装的 9 个 provider：`workbuddy`、`codebuddy-code`、`kimi`、`qwen-code`、
`minimax-code`、`glm`、`qoder`、`dsh`、`traecli`（2026-12-09 补：原 provider 用裸命令
`traecli`，Windows 上 spawn 不解析 PATHEXT 会 ENOENT，已改成 `traecli.cmd` 全路径再套本层）。
`opencode` / `copilot` 不是 `extends: "acp"`，不走 ACP 终端，未改动。

为什么不会被 Paseo 更新覆盖：脚本和配置都在 `~/.paseo/`（用户目录），
`C:\Program Files\Paseo\resources\app.asar` 一个字节都没动。

## 前后对比

| | 改前 | 改后 |
| --- | --- | --- |
| `pwd` | `'pwd' 不是内部或外部命令` | `/c/Users/<user>` |
| `echo $0` | `$0`（字面量） | `/usr/bin/bash` |
| `uname -s` | 报错 | `MINGW64_NT-10.0-26200` |
| `2>/dev/null` | `系统找不到指定的路径` | 正常重定向 |
| 命令执行者 | `cmd.exe /c "..."`（Paseo 子进程） | Git Bash（agent 子进程） |

## 怎么回滚

三种粒度，从轻到重：

1. **全局关掉（保留接线，立即生效）**：给 provider 加环境变量 `ACP_SHELLFIX_DISABLE=1`，
   代理会把所有消息原样透传。适合临时对照排查。
2. **拆掉某个 provider**：删掉该 provider `command` 数组里
   `node.exe` + `acp-shellfix.js` + `--` 这三项，恢复原命令，然后 `paseo reload`。
3. **整体还原**：用 `历史版本/provider-shellfix-v2-allproviders-2026-11-20/config.json.bak`
   覆盖 `~/.paseo/config.json`，然后 `paseo reload`。
   更早的单 provider 版本见 `历史版本/provider-shellfix-v1-2026-11-20/config.json.bak`。

回滚后**新开的会话**才会恢复旧行为，已运行的会话不受影响。

## 文件

| 文件 | 作用 |
| --- | --- |
| `acp-shellfix.js` | 中间层本体（NDJSON 透传 + initialize 改写） |
| `apply-shellfix.js` | 幂等接线脚本：`node apply-shellfix.js [--dry-run]` |
| `test-e2e.js` | 代理自身端到端测试（改写正确、其余透传） |
| `test-acp-init.js` | 按 provider 名探测真实 ACP 握手：`node test-acp-init.js glm` |
| `历史版本/` | 每次改动前的 config 快照 + 说明 |

## 已知边界

- 只影响 `terminal` 能力，`fs` 能力（readTextFile/writeTextFile）本来就没开，未改动。
- Paseo UI 里原本的「终端卡片」（terminal_update）不再出现，命令输出改由 agent 的
  tool_call 结果呈现。
- Paseo 对「某 provider 初始化失败」有短时缓存，改完立刻重试可能仍看到旧错误文本；
  用 `test-acp-init.js <provider>` 直接验证链路，或等缓存过期。

## 遗留与决定（2026-11-20）

- 遗留：`glm` 在 Paseo UI 里重复创建仍返回**同一条旧错误**（同一 PID `56204`、含已删掉的
  `shell:true` 警告文本）。这是 daemon 缓存了它第一次失败的结果，`paseo reload` 清不掉；
  链路本身已用 `node test-acp-init.js glm` 单独验证为 initialize OK。
- 用户决定：**先不重启 Paseo**。重启只是为了让这条旧错误消失，不值得为此打断正在跑的会话。
  下次自行关闭 / 重启 Paseo 时缓存自然清除，届时不需再做任何配置改动。
- 之后若要主动清：重启前确认没有在跑的会话；重启后在 UI 里重新创建 `glm` 会话，
  预期不再出现 PID `56204` 那条旧错误。若仍出现，说明不是缓存，重新排查 `apply-shellfix.js` 是否真的写进了 glm 的 provider 配置。
