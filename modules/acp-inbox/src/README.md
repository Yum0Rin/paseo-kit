# acp-inbox —— 把 paseo 发来的图片附件落到本机磁盘

## 为什么改

从手机/其他端在 Paseo 里**粘贴或发送图片**时，daemon 走的是 ACP `session/prompt` 的
`{type:"image", data:<base64>, mimeType}` 内联块（见 `@getpaseo/server` 的
`prompt-attachments.js` → `buildAgentPrompt` 与 `acp-agent.js` → `toACPContentBlocks`）。
**图片只进模型上下文，从不落盘**，所以任何本地脚本（OCR、ffmpeg、下载器）都拿不到路径。

后果：让 agent 处理一张图，agent 只能「用眼睛看」，没法把它交给本地工具；
大图的 base64 还整份吃进 token。

（对比：走「上传文件」通道的附件本来就会落盘 —— `file-upload/index.js` 的
`FileUploadStore` 写到 `~/.paseo/uploads/upload_<uuid>/<文件名>`，并在 prompt 里给出 `Path:`。
缺的正是图片这一条。）

## 改了什么

一个 **ACP stdio 代理**，插在 paseo 与 provider 进程之间，只做一件事：
拦截 `session/prompt`，把每个 image 块的 base64 解码写盘，并在 prompt 末尾追加一个 text 块
列出本机路径；其余 JSON-RPC 行**逐字节原样转发**（已验证）。

| 项 | 值 |
| --- | --- |
| 代理本体 | `${HOME}\.paseo\acp-inbox\acp-inbox.js`（`v1-2026-11-17`） |
| 图片落盘 | `${HOME}\.paseo\inbox\<YYYYMMDD>\<HHMMSS>-<pid>-<序号>.<ext>` |
| 索引日志 | `${HOME}\.paseo\inbox\inbox.jsonl`（时间/路径/mime/字节/sha256 前 16 位） |
| 注册点 | `~/.paseo/config.json` → `agents.providers.qoder.command` |
| 开关 | `ACP_INBOX_DIR` 换目录；`ACP_INBOX_DROP=1` 落盘后**不再**把原图内联给模型（省 token） |
| 自检 | `node acp-inbox.js --selftest` / `--version` |

选 provider 侧 shim 而不是改 `app.asar`，理由：`app.asar` 123MB，重打包会破坏签名与完整性校验；
`app.asar.unpacked` 里只有 45 个原生二进制，没有 server 的 JS；插件 API 的 hook 只覆盖
workspace/worktree/agent 生命周期与 turn/permission，**没有能改 prompt 的钩子**。
shim 与本机既有的 `cn-acp.js`、`firefox-mcp shim.py` 同一个路子，**Paseo 更新不会覆盖**。

## 前后对比

| | 改前 | 改后 |
| --- | --- | --- |
| 模型能否看到图 | 能（内联 base64） | 能（默认保留），或 `ACP_INBOX_DROP=1` 只看路径 |
| 本地脚本能否按路径读图 | **不能** | 能，路径直接写在 prompt 里 |
| 非 prompt 消息 | — | 逐字节不变（单测断言过） |
| 生效范围 | — | 仅 qoder provider；其他 provider 未接 |

## 生效条件（重要，实测纠正过一次）

daemon 在**启动时**就把 `agents.providers` 读进内存了。实测：改完 config 后新建 agent，
进程链里**没有** `acp-inbox.js`（用的还是旧命令）。

- **不需要重启 daemon**（那会带走所有会话）。跑一次就够：
  ```
  paseo reload
  ```
  返回 `Configuration reloaded.` 之后新建的 agent 才会被包上。
- 已经跑着的 agent 进程不会被追溯包装，只能等它结束或换新 agent。
- 读回验证（不靠猜）：
  ```
  paseo provider diagnostic qoder
  ```
  看 `Configured command` 是否含 `acp-inbox.js`，以及 `ACP spawn/initialize/session/new`
  是否全 ok、stderr 里有没有 `[acp-inbox v1-...]` 自报行。
  实测结果：三项全 ok、17 models、自报行在——shim 不破坏握手。
  （同一份输出末尾有个 `Status: Error: spawn EPERM`，出现在 `ACP cleanup: ok` 之后，
  像是诊断脚本自己最后一步探测失败，不影响 provider 可用性；**未深究，标记待查**。）
- 另一个读回法：`Get-CimInstance Win32_Process` 按 `Name -eq 'node.exe'` 过滤
  `CommandLine -like '*acp-inbox.js*'`。**不要**用命令行字符串直接 grep 全表——
  会自匹配到发起查询的那个进程，第一次就踩了这个假阳性。

## 怎么回滚

```
Copy-Item "$env:USERPROFILE\.paseo\历史版本\acp-inbox-v1-20261117\config.json.before" `
          "$env:USERPROFILE\.paseo\config.json" -Force
```
再重启 Paseo daemon。`acp-inbox\` 与 `inbox\` 目录可以直接删（走回收站），
删掉后 provider 起不来，所以**必须先回滚 config**。

## 已验证 / 未验证

- 已验证：`--selftest` 出路径；假 ACP 子进程端到端（非 prompt 行逐字一致、prompt 被改写、响应回传）；
  经 shim 拉起真实 `qodercli --acp` 完成 `initialize` 握手。
- 已验证（2026-11-17 真机实测）：从 Paseo 客户端发真实手写信件图（377KB jpeg），
  落盘 `inbox\20261117\145335-39092-1.jpg`，prompt 末尾正确追加本机路径，
  本地脚本按路径读图成功（hwocr 两层 OCR 全链路跑通）。进程链自检也确认 shim 在位。
- **已知缺陷（待修）**：`--selftest` 生成的 70 字节 fixture png 本身损坏——
  IDAT 的 CRC 与 zlib Adler-32 双错，任何解码器都读不了（cv2 返回 None）。
  三张 `inbox\_selftest\*.png` 均如此。修复副本见
  `~/.config/opencode/tools/hwocr/_selftest/selftest-fixed.png`（重算两处校验和）。
  修 selftest 的 fixture 生成逻辑时参考该副本；原 fixture 未动。
