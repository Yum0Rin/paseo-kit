# Workflow

Workflow 是 Paseo 的本地任务板与会话运维层。它把 Paseo 的 agent 会话变成可追踪的工作流：带负责人和依赖的任务、带轮次预算与里程碑的目标、带投递回执的 agent 间留言，以及一轮静默失败后的自动接力。

## 工作方式

所有工作流状态追加写入 `~/.paseo/workflow/events.jsonl`。快照加尾部增量读取让任务板不必每次重放全量日志，其余文件（任务、job、目标、接力审计）都是这份日志之上的投影或配置。数据不发往外部服务。

## 配置

需要 Paseo 0.15.3 或更新版本，不需要额外账号。可选的余额与摘要卡片从 `~/.paseo/secrets.json` 读取各 provider 的 API Key（`keys.deepseek`、`keys.kimi`、`keys.glm`），留空只会关掉对应卡片。Windows 上可用 `bin/secure-paseo.ps1` 把 `config.json`、`usage-widget.json`、`secrets.json`、`agents/`、`workflow/` 收紧到当前用户与 SYSTEM。

## 提供的能力

- 给 agent 的任务板工具：建任务、认领、更新、完成、交付、留言（`wf_task_*`）。
- 目标跟踪：轮次预算、里程碑、ETA、可选自动驱动与无人值守模式切换。
- 侧栏监控、会话导出（Markdown、HTML、JSON）与任务板视图。
- 接力：一轮结束但没有任何产出或遇到 provider 错误时，按冷却与次数上限交给健康 provider 继续。
- watchdog：检测轮次外仍停留在 `running` 的会话，默认只观测不干预。
- 按 provider 与模型粒度的熔断，提供命令行查看与重置。
- 状态与兼容自检：`node bin/wf.mjs state status|map|check`、`node bin/wf.mjs compat`、`npm run verify`。

## 边界

接力与 watchdog 只处理本地 Paseo 数据；watchdog 的干预动作需要显式配置，默认关闭。费用数字来自 provider API 的估算。插件面向单机单用户，Windows ACL 脚本不属于任务板的共享逻辑。
