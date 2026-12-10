# CHANGELOG

## v0.1.0 · 2026-12-10

第一个可发布版本。把本机在用的改装整理成"别人能勾选安装"的形态。

### 新增

- **安装器 `kit/`**：模块清单驱动，图形界面 + 命令行两条入口。
  - `catalog.py` 读 `modules/*/module.json`；`actions.py` 执行安装/卸载/自检/回滚；`config.py` 负责备份与原子写；`ui.py` 是 CustomTkinter 界面。
  - provider 识别不硬编码名单，靠 `extends: "acp"` 动态探测。
  - `PASEO_HOME` 可覆盖，`PASEO_KIT_OFFLINE=1` 完全不碰宿主。
  - 台账 `installed.json` + 每次写盘前的时间戳备份 + 一键回滚。
- **6 个模块**：`acp-shellfix`、`acp-inbox`、`workflow`、`skin`、`github-projects`、`glass`。
- **发布管线**：`scripts/whitelist.json`（显式 include）+ `scripts/stage.py`（复制并脱敏）+ `scripts/audit.py`（密钥/PII/本机路径扫描，命中即失败）。
- **文档**：README、SECURITY、ATTRIBUTION、docs/ENGINEERING.md、仓库 `AGENTS.md`。

### 修掉（全部在沙盒端到端测试里暴露，不是读代码读出来的）

0. **最严重的一条：所谓"沙盒"测试其实写到了真实的 `~/.paseo/config.json`。**
   `kit/config.py` 把 `CONFIG_PATH` 做成 **import 时求值**的模块常量，测试脚本事后设 `PASEO_HOME` 对它完全无效，
   于是 `install()` 直接给 10 个真实 provider 套上了指向临时目录的代理 —— 而那些临时目录随后就被删了，
   接线全是悬空引用。更糟的是备份文件名只到秒，同一秒内的第二次写盘**把干净的那份备份冲掉了**。
   修法三处：路径改为调用时求值（`env.config_path()` 等函数）；备份时间戳带到微秒；
   `scripts/e2e-sandbox.py` 在动手之前硬断言"写入目标必须在临时目录内 + 离线开关已生效"，
   并在安装日志第一行就把写入目标打出来。
   事故现场已完整还原（逐段与备份交叉校验后写回），真实配置哈希验证未再变动。
1. 重复安装会用空台账覆盖掉安装前的原始 `command` → 卸载还原不回来。
2. `uninstall()` 里 `config.save()` 排在 `paseo plugin remove` 之后，把插件注销的写入覆盖掉了。
3. 多代理叠加时正序卸载会留下指向已删文件的孤儿代理 → 改为按安装栈逆序。
4. 图形界面在工作线程里读 `tk.BooleanVar`，安装一按下就抛 `main thread is not in main loop` → 勾选状态改在主线程快照。
5. 子进程按 GBK 解码宿主输出，在读线程里抛 `UnicodeDecodeError` → 显式 `encoding="utf-8", errors="replace"`。
6. `ui.py` 调度了一个从未定义的 `_drain_log`；工作线程直接写 Tk 文本框 → 改为队列回主线程。
7. `env.CONFIG_PATH` 被引用但从未定义。
8. `acp-shellfix` 的 `verify` 原本调 `test-acp-init.js`，而它必须传 providerId，安装器无法通用调用 → 自检改为落地 + 语法校验，功能级探测留成手动命令并写进 `notes`。
9. `whitelist.json` 曾把本机用户名写在自己的脱敏规则里，被自己的闸门拦下 → 规则改为从运行环境推导。
10. `audit.py` 的私钥字段规则命中了它自己 → 字段名用拼接构造。
11. `local-rules.json` 被自己的 forbid 规则命中 → 加入豁免名单，同时新增"豁免文件必须命中 `.gitignore`"的反向检查。

### 已知限制

- 只在单机 Windows 上端到端验证过；macOS / Linux 未测。
- 未做 PyInstaller 打包，发布形态目前是"clone + `python -m kit`"。
- 载荷里的插件 `package.json` 版本仍是 `0.0.0` / `0.1.0` 占位，随载荷原样发布，没有替它们重新定版。
- 协议代理对超大消息整条进内存，未做流式处理。

---

## 背景：这些模块在我机器上的来历

版本历史按"模块"记，因为它们是各自独立长出来的，不是一次发布。

| 时间 | 事件 |
| --- | --- |
| ~2026-10 | 起点是往 `app-dist` 注入补丁。第一次官方更新把补丁整目录覆盖且**无任何报错**，路线被判死刑。 |
| 之后 | 定死"不碰安装包"，界面能力迁到官方插件 API；插件 API 覆盖不到的（ACP 能力协商）改在宿主与 agent 之间的 stdio 通道上加代理层。 |
| 2026-11-16 | 调研社区 harness 生态（deepseek-harness、awesome-deepseekharness 174 项目快照、Vibe Kanban），确定"状态由执行方主动上报"与"不做 worktree 隔离"两条取舍。 |
| 2026-11-17 | 面板优化与灵感记录成文。 |
| 2026-11-18 | provider 接线扩展：`qwen-code` 的 ACP 限制导致模型选择器只上报一个模型，改为拆成独立 provider（23 个变体）。踩到 provider id 不能带点号、批量 reload 后需逐个 diagnostic 才转 available。 |
| 2026-11-16 | 皮肤工坊的 customCss 用于修复模型选择器里长模型名把倍率挤出视野。 |
| 2026-12-08 | 调研 Girru 与 FreeHand 的多 agent 协作，落成 handoff 作用域约束与工具面收敛的取舍（明确不照搬"只留一个 bash"）。 |
| 2026-12-10 | `workflow` 插件 P1 七轮验收完成：R1 持久化底座、R2 watchdog、R3 密钥与权限、R4 provider 熔断、R5 状态真源、R6 瘦身与兼容、R7 交付闭环；`npm run verify` 15 步失败 0。同日整理成 paseo-kit v0.1.0。 |
