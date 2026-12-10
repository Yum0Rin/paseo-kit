# workflow · 多 agent 任务板

Paseo 的插件。它把"同时开着的几个 agent 会话"变成**可追踪的工作流**：带负责人和依赖的任务、带轮次预算与里程碑的目标、带投递回执的 agent 间留言，以及一轮静默失败后的自动接力。

## 核心决定：状态落在磁盘上，不落在上下文里

单一真源是 `~/.paseo/workflow/events.jsonl` —— 追加式，一行一个事件。任务、job、目标、审计、界面**全部是这份日志之上的投影**，没有第二份状态。

为什么不"存一份当前状态"就完事：会话会崩、进程会被杀、我会在 provider 之间接力。任何内存里的状态在这些情况下都会丢，而丢了之后只能靠模型复述它记得什么 —— 那不是状态，那是回忆。

读取走**快照 + 尾部增量**，不必每次重放全量；折叠逻辑只有一份，快照与增量共用，不会出现两条路径算出不同结果。数据不发往任何外部服务。

## 能力

| | |
| --- | --- |
| 任务板工具 | `wf_task_create` / `list` / `claim` / `update` / `done` / `deliver` / `message`，通过 `agent.open.before` 注入给 agent，新开会话可见 |
| 审计钩子 | `agent.create.after`、`agent.turn.after`、`agent.permission.before`、`workspace.create.after` 自动写事件，不需要人工登记 |
| 目标跟踪 | 轮次预算、里程碑、ETA、可选自动驱动与无人值守模式切换 |
| 接力 | 一轮结束但没有任何产出、或遇到 provider 错误时，按冷却与次数上限交给健康 provider 继续 |
| watchdog | 检测轮次外仍停留在 `running` 的会话。**默认只观测不干预**，干预动作要显式配置 |
| 熔断 | 按 provider 与模型粒度，命令行可查可重置 |
| 界面 | 侧栏「任务板」，按 进行中 / 待认领 / 阻塞 / 已完成 分组；下方「最近活动」由事件流投影，同名事件合并计数 |
| 导出 | 会话导出为 Markdown / HTML / JSON |

界面同时收两类卡片：`任务`（`wf_task_*` 人工登记）和 `会话`（由宿主的工作区与 agent 数据自动投影）。所以**你不登记任务，分组也会随真实会话变化** —— 运行中与空闲 2 小时内算进行中，error 算阻塞，closed 或空闲超时算已完成，没有会话的工作区算待认领。

## 命令行

不依赖插件工具，任意 shell 可用：

```bash
node bin/wf.mjs task list
node bin/wf.mjs task create --title "..." --goal "..."
node bin/wf.mjs task claim <id> --owner me
node bin/wf.mjs task done <id> --receipt "改动/验证/遗留"
node bin/wf.mjs job run --title "..." -- <command>
node bin/wf.mjs run --timeout 120 -- <command>    # 超时守护 + tool.run 事件
node bin/wf.mjs event tail --n 20
node bin/wf.mjs state status|map|check            # 状态与兼容自检
node bin/wf.mjs compat                            # 旧数据兼容检查（安装器的 verify 就跑这个）
```

job 落盘为 `~/.paseo/workflow/jobs/<id>.json` + `<id>.log`；监管进程独立于会话，会话断了 job 照跑。

## 取舍：我不做什么

这些是看过别人的做法之后**主动不做**的，不是没做到：

- **不做 git worktree 隔离 / 自动 merge。** Vibe Kanban 那套卡片→独立 worktree 的做法前提是分支工作流；Paseo 的会话是同一 cwd 上的多个 agent，硬套只会引入冲突管理成本。
- **不把工具面砍到 1。** Microsoft 的 FreeHand 得出"只留一个 bash"的结论，建立在*前沿模型 + 无人类审批 + 无任务板*的 harness 上。我跨档位用模型、有人类审批、有任务板，所以正确学法是**减少重复决策的工具**，而不是减少工具数。收敛前我先加工具调用计数，看真实分布再删。
- **接力与 watchdog 默认不干预。** 自动接管别人的会话是有代价的动作，宁可先只观测。
- **v1 不做 exact / fingerprint 去重。** Girru 有这套机制，我只要它的"作用域约束"那一条（见下）。

借鉴出处逐条记在仓库根的 [ATTRIBUTION.md](../ATTRIBUTION.md)。

## 一个具体的设计：handoff 笔记的作用域

agent 之间传笔记时，**不允许模型自己传参决定"读谁的笔记"** —— 否则它会读到不该读的东西，而且这种错误在演示时看不出来。作用域由运行时决定；找不到时回退到同 agent 的最新一份。这个约束来自 Girru，实现是我自己写的（`server/handoff.ts` 的注释里标了出处）。

## 配置

需要 Paseo 0.15.3 或更新，不需要额外账号。可选的余额与摘要卡片从 `~/.paseo/secrets.json` 读各 provider 的 API key，留空只会关掉对应卡片。

Windows 上可用 `bin/secure-paseo.ps1` 把 `config.json`、`secrets.json`、`agents/`、`workflow/` 收紧到当前用户与 SYSTEM 独占。

## 边界

- 只处理本地 Paseo 数据，面向单机单用户。
- 费用数字来自 provider API 的估算，不是账单。
- 卸载本模块**只删插件目录，不动 `events.jsonl`**。想彻底清数据请手动删 `~/.paseo/workflow/`。
