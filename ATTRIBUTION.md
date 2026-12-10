# ATTRIBUTION

这份仓库里哪些是我做的、哪些是别人的、我借了什么。分三档，越靠前越要划清。

---

## A 档 · 直接使用的第三方项目（**不是我的作品，本仓库也不含其源码**）

| 项目 | 许可证 | 我和它的关系 |
| --- | --- | --- |
| [`88lin/workbuddy-auto-signin`](https://github.com/88lin/workbuddy-auto-signin) | MIT | 我本地 clone 下来跑过，用来自动签到。**源码不在本仓库里**，我一行都没改写成自己的东西。它的 PR #31 由 `CaoLongyang` 贡献，也一并致谢。 |

需要这一类能力请点上面的链接去找原作者，别用我的名字搜到这儿。

我本机还有几个 `*-signin.py` / `*-claim.mjs` 属于同类工具脚本，按 [SECURITY.md](SECURITY.md) 里写的理由**故意不发布**，所以它们和本仓库无关。

---

## B 档 · 借鉴机制 / 受其启发（我的实现是独立写的）

这一档我只借**设计思路**，没有复制源码。仓库里可以直接验证：`grep -rin "girru\|freehand\|vibe\|conductor" modules/*/src` 只会命中注释里的出处说明，不会命中实现代码。

| 来源 | 我借了什么 | 我的实现差异在哪 |
| --- | --- | --- |
| [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) 与 [awesome-deepseekharness](https://awesome-deepseekharness.github.io) 榜单（2026-11-16 快照，174 项目 / 11 类） | "harness 层"这个提法本身，以及分层选型（按档位挑模型）的思路 | 我做的是 Paseo 宿主上的插件与协议层代理，不是模型侧 harness；榜单星数是自报快照，我未逐个核实，选型时二次点开过，其中有失效条目 |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban)（Apache-2.0，~28k★，原公司已停运、社区维护） | 「状态由执行方主动上报」这一条 —— 体现为 `wf_task_done` 必须带回执 | **明确不做 git worktree 隔离**：Paseo 的会话是同一 cwd 上的多个 agent，不是分支工作流，硬套只会引入冲突管理成本 |
| [`Dpro-at/Girru`](https://github.com/Dpro-at/Girru)（README、`FEATURES.md`、`packages/backend/src/memory/handoff/{store,scope}.ts`、`docs/handoff/NEXT.md`） | handoff 笔记的**作用域约束**：不允许模型自己传参决定"读谁的笔记"；找不到时回退到同 agent 的最新一份 | 我的 `server/handoff.ts` 独立实现，只保留这两条约束。它的 exact / fingerprint 机制我**没做**，理由记在调研文档里 |
| [`microsoft/FreeHand`](https://github.com/microsoft/FreeHand)（README、`src/freehand/prompt.md`、`docs/security.md`、`meter.py`）+ [arXiv:2612.02442](https://arxiv.org/abs/2612.02442) | 「工具面做减法」和「运行时生成工具描述」两条 | 它的"只留一个 bash"结论建立在*前沿模型 + 无人类审批 + 无任务板*的 harness 上。Paseo 是多人机协作的桌面客户端，且我实际跨档位用模型，所以正确学法是**减少重复决策的工具**，不是把工具数砍到 1 |

调研原文（含逐条事实/推断标注）在我本机的 `多agent协作学习-girru与freehand-2026-12-08.md` 与 `Paseo面板优化与GitHub灵感-2026-11-17.md`。这两份是内部备忘体，含个人路径与运维细节，不直接公开；上面的出处与差异说明是从里面核出来的。

**如果日后发现某处确实发生了代码级复用，我会把它从 B 档升到 A 档并保留原许可证。** 现在这三处我逐条对过源码文件名与实现，是独立写的。

---

## C 档 · 官方依赖与协议

我不是这些项目的作者，本仓库只是在它们提供的扩展点上做事。

| 依赖 | 用在哪 |
| --- | --- |
| Paseo（宿主） | 全部模块的运行环境。我通过官方插件 API 与 provider 配置接线，**不改它的安装包** |
| `@getpaseo/plugin` | `workflow` / `skin` / `github-projects` 三个插件的宿主接口 |
| ACP（Agent Client Protocol） | `acp-shellfix` / `acp-inbox` 是在这条协议的 stdio 通道上做中间人；我只改一个字段，其余字节透传 |
| React 19、TypeScript 5.9、zod 4、`@tanstack/react-query` | 插件的前端与 schema |
| CustomTkinter 6、PyInstaller | 本仓库安装器的界面与打包 |
| Node.js | 两个协议代理的运行时 |
| Git Bash | `acp-shellfix` 协商掉 `terminal` 能力后，agent 自己探测到的 shell |

### 配方表接的那些 AI 编程工具

`kit/providers.json` 只是把**别人家的 CLI** 写进 Paseo 的 provider 配置。这些工具的代码、账号、模型、计费都与本仓库无关，我不对它们的质量或安全性背书；锁定的版本号是我当时验证通过的快照，不是"推荐版本"。

| 工具 | 归属 | 备注 |
| --- | --- | --- |
| `@qoder-ai/qodercli` | 阿里 Qoder | 官方包 |
| `@moonshot-ai/kimi-code` | 月之暗面 Kimi | 官方包 |
| `@tencent-ai/codebuddy-code` | 腾讯 CodeBuddy | 官方包 |
| `@minimax-ai/code` | MiniMax | 官方包 |
| `@qwen-code/qwen-code` | 阿里 Qwen Code | 官方包 |
| `@deepseek-ai/dsh` | DeepSeek | 官方包；npm latest 目前是 RC |
| Trae CLI | 字节 Trae | 官方，但不在 npm 上，需自行安装 |
| **`glm-acp-agent`** | **Stefan de Vogelaere（个人开发者，社区维护）** | **不是智谱官方包**，模型调用打的是智谱 API。作者与许可证见 [stefandevo/glm-acp-agent](https://github.com/stefandevo/glm-acp-agent) |

---

## 关于我自己

这套东西是我（GitHub 账号 Yum0Rin）在自己 Windows 本机上一边用一边改出来的，动机很实在：**官方安装包每次更新都会覆盖掉我注入的补丁**，逼着我从"改它的文件"迁移到"用它的扩展点"。这段迁移记录在 [docs/ENGINEERING.md](docs/ENGINEERING.md)。

本仓库里所有代码的版权与责任在我。上面列出的第三方项目，版权与责任在各自作者。
