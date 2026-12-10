# CHANGELOG

## v0.2.0 · 2026-12-10

从"只能包装你已有的 provider"变成"别人的空机器上也能从零装出可用的 agent"。

### 新增

- **ACP 配方表 `kit/providers.json`**：10 个 provider 的可安装配方，一条描述一个工具怎么启动（`npx` / 全局命令 / 固定路径 / 桥接脚本四种）、需要哪些环境变量、怎么登录、要不要收图片附件。路径一律用 `{HOME}` `{LOCALAPPDATA}` 等占位符，运行时从当前机器解析，不含任何用户名。
- **`kit/recipes.py`**：把配方编译成 `config.json` 里的 provider 接线。`npx` 优先用 `node <npm>/bin/npx-cli.js` 而不是 `.cmd`，绕开 shell 转义；`global` 在 Windows 上依次尝试 PATH、`%APPDATA%\npm\<bin>.cmd`、`npm/node_modules/<pkg>/bin/<bin>` 三种布局。
- **`actions.add_acp_providers / remove_acp_providers`**：provider 从无到有建出来，并按台账记 `created` 标记 —— 是我们建的，卸载时整条删除；是用户本来就有的，只还原我们补的 env，绝不动原 `command`。
- **`actions.provision`**：按正确顺序装配 —— 先建 provider，再 `acp-shellfix`（`auto-acp` 扫全部），最后 `acp-inbox`（`inner`，只包需要收图的）。顺序是硬约束：反过来 shellfix 包不到新 provider，inbox 也会套错层。
- **`actions.inspect_providers`**：给界面用的逐项状态（可装 / 缺依赖 / 需客户端 / 已装配、是否已套代理层）。
- **图形界面「快速开始」页**：勾选工具 → 一键装配；需要 key 的当场输入，登录命令一键复制。
- **命令行 `python -m kit acp`**：`list` / `add` / `remove`，无界面机器也能装配，key 从环境变量读。
- **单文件 exe**：`scripts/build-exe.ps1` + `scripts/kit_entry.py`，PyInstaller 打包成 32MB 的 `paseo-kit.exe`，双击即用，自带 Python 运行时。`kit/providers.json` 与 `modules/` 全部打进包里，别人拿到不需要 Python 也不需要源码。
- **`selftest` 子命令**：`--windowed` 下 `sys.stdout` 是 `None`、任何 print 都会抛异常，所以 exe 的自检不打印，只把「模块数 / provider 数 / 配置路径」写进 `%TEMP%\paseo-kit-selftest.txt`，靠 exit code 判定。exe 实测 6 模块可用 / 10 provider。

### 设计决定

- **缺必填项的 provider 建成 `enabled: false`**：否则 reload 后它一被调用就失败，用户看到的是一个坏掉的 agent，而不是"还差个 key"。填好 key 再装配即自动启用。
- **`portable: false` 标注两个不通用项**：CodeBuddy CN 走厂商自带的桥接脚本、Qoder CN 装在固定路径，无法靠 npm 获得，界面上明确写"需先装客户端"，不做虚假的"一键可用"。
- **`qwen-code` 的 Base URL 默认给通用百炼端点**，不是某个人的专属 workspace 端点；说明里写清"有专属端点就填自己的"。

### 已知限制

- `npx` 类型的 provider 首次启动要联网下载包，约几十秒；离线环境装不上，会停在"缺运行环境"。
- 登录态由各工具自己管理，安装器不检测"是否已登录"，只给登录命令。

---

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
