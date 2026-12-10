# acp-inbox · ACP 图片附件落盘

## 问题

从手机端或其他端发一张图片过来，daemon 走 ACP `session/prompt` 的 base64 内联块把它塞进模型上下文。图片**只存在于那条消息里**，本机磁盘上没有任何一份。后果：

- 本地脚本（OCR、ffmpeg、下载器、任何要读文件路径的东西）拿不到它；
- 大图整份吃 token，同一张图重复几轮就重复付几次；
- 会话一结束，图就没了。

## 做法

拦 `session/prompt`，把图片块解码写盘，并在消息里回写本机路径；其余 JSON-RPC 行**逐字节原样转发**。

```
落盘：~/.paseo/inbox/<YYYYMMDD>/<HHMMSS>-<pid>-<序号>.<ext>
索引：同目录 inbox.jsonl，一行一条，可回溯来源会话
```

## 配置

| 环境变量 | 作用 |
| --- | --- |
| `ACP_INBOX_DIR` | 换落盘目录 |
| `ACP_INBOX_DROP=1` | 落盘后**不再**把原图内联给模型（省 token；模型就看不见图了，只在你要它读路径时开） |

自检：`node ~/.paseo/acp-inbox/acp-inbox.js --selftest`（安装器的 `verify` 就跑这个）。

## 为什么默认要挑 provider

`module.json` 里 `wrapProviders.ids` 是 `"select"`，不是 `"auto-acp"`。落盘能力对所有 ACP agent 都有用，但**每包一层就多一跳进程**，而大多数人只有一两个 provider 真会收图（比如接手机的那个）。所以安装器会让你勾，命令行下默认全选并明确告诉你。

## 边界

- 整条消息进内存再解码，没有流式处理。日常图片够用，不代表它正确。
- 它只负责"落盘 + 回写路径"，不负责清理。目录会一直长，请自己定期扫。
- 与 `acp-shellfix` 可以叠加，叠加后是 `shellfix(outer) → inbox(inner) → 真实 CLI`。卸载请整批交给安装器，它按安装栈逆序拆。
