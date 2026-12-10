# 项目档案插件（原 GitHub 项目预览）

像 Paseo 看工作区一样浏览你的所有项目，但不止看仓库元信息——点开本机项目进入**项目档案**，一页看清：① 能干什么 / 简介 ② 优缺点 / 已知限制 ③ 优化规划 ④ 迭代记录（版本时间线）⑤ Agent 联动（哪个对话哪天改了哪里）⑥ 架构（目录树 + 依赖）。

> 2026-12-08 按用户真实目的重做：用户要的是"自己的项目能干什么、优缺点、优化规划、迭代记录清清楚楚"，不是仓库列表。旧的 README/提交/分支预览保留在 `projects.detail` RPC，但界面入口已改为档案。

## 数据源

- **GitHub 账号仓库**：`gh repo list <account> --limit 300`（当前登录账号 Yum0Rin，gh 已授权 repo scope）。
- **本机 git 仓库**：递归扫描 `%USERPROFILE%` 下（最多 4 层，跳过 node_modules/AppData 等）带 `.git` 的目录，读 `origin` remote 关联 GitHub 仓库；同名 fullName 与 GitHub 列表合并，带 `📁 本机` 标记。
- **详情**：README 优先读本地文件（`README.md` 等，20KB 截断），没有则 `gh api repos/<fullName>/readme`；最近提交优先本地 `git log -8`，否则 gh API。

## 缓存

`~/.paseo/github-projects.json`，TTL 30 分钟。点界面「⟳ 刷新」强制重拉（`refresh=true`）。缓存损坏自动重拉。

## RPC

| 方法 | 输入 | 输出 |
| --- | --- | --- |
| `projects.list` | `{refresh?: boolean}` | `{projects, fetchedAt, account, error?}` |
| `projects.detail` | `{fullName, localPath?}` | `{readme, recentCommits, branches, error?}`（旧预览，界面未用） |
| `projects.archive` | `{cwd}` | 项目档案六块（见下） |

## 项目档案数据源与边界

| 档案块 | 真源 | 边界 |
| --- | --- | --- |
| ① 能干什么 | README「功能/特性」章节（列表 + 表格） | 没有该章节时退化为 README 原文摘要 |
| ② 优缺点 | README「已知限制」+ CHANGELOG「已知取舍/限制」 | 非推断 |
| ③ 优化规划 | CHANGELOG 显式「规划/待办」；没有则从限制里挑带"不支持/仍需/待"的作候选 | 候选标「（从限制推断）」，不是承诺 |
| ④ 迭代记录 | CHANGELOG.md 版本时间线（版本/日期/新增/修复/变更） | 最多 30 个版本 |
| ⑤ Agent 联动 | ① codebuddy 系 jsonl `function_call`；② qoder jsonl `assistant.message.content[].tool_use`；③ 其余 provider（opencode/glm/workbuddy/copilot/qwen-code/dsh）走 Paseo `timeline.refetch` API 的 `tool_call` → 日期/对话/涉及文件 | 本地 jsonl 快；API 回退最多 8 个 agent、每个 limit 120。标题优先会话自带，再退 agent json title，再退首条用户消息。API 条目 timestamp 是 refetch 时间，日期用 agent json 的 `createdAt`（避免全部显示今天） |
| ⑥ 架构 | 项目根目录两级目录树 + 依赖文件（requirements.txt / package.json 等） | 不深入子目录 |

实测（cx-downloader）：12 功能 / 8 限制 / 3 规划 / 23 版本 / 3 会话，数据全部来自本地真源。21 个本机项目里 7 个有可提取档案数据；没 README/CHANGELOG 的项目显示 warnings 和空区块（诚实降级）。

## 验证（2026-12-08）

- `npm run typecheck` → 0 error
- 插件运行：`paseo plugin ls --json` 显示 `github-projects / running`
- 数据实测：账号 Yum0Rin，22 个项目（GitHub 10 + 本地 12）；README 13127 字符、提交 8 条、分支 1 条
- stderr 静默：git 的 `No such remote origin` 不再打进插件日志

## 配置与回滚

插件注册在 `~/.paseo/config.json` 的 `plugins.github-projects`（`source: directory`，path 指向本目录）。改动前备份：`config.json.before`。

回滚：
1. 从 config.json 删除 `plugins.github-projects` 项（或设 `enabled:false`）；
2. `paseo reload --json` → 提示需 daemon restart 时执行 `paseo daemon restart --home "${HOME}\.paseo"`；
3. 插件目录可保留或送回收站。

## 边界

- 校园网下走 `gh` CLI（本机 FastGithub 常开），不涉及新开代理。
- 只展示项目元信息 + README/提交，不执行任何 git 写操作（不 pull / 不 checkout）。
- 本机扫描深度 4 层、上限 200 个仓库，避免卡顿。
