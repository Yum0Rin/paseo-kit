# AGENTS.md — paseo-kit

接手这个仓库前先读这份。这里写的不是风格偏好，是**踩过并且会再踩**的坑。

配套阅读：[docs/ENGINEERING.md](docs/ENGINEERING.md)（设计理由）、[SECURITY.md](SECURITY.md)（数据边界）、[ATTRIBUTION.md](ATTRIBUTION.md)（哪些不是我的）。

---

## 0. 四条不许破的线

1. **绝不改 Paseo 安装包。** `app.asar`、`app-dist` 一个字节都不动。官方更新会整目录替换，而且**失败不报错** —— 你会以为补丁还在。要改宿主行为，只有两条路：官方插件 API，或在宿主与 agent 之间的 stdio 通道加代理。
2. **绝不用黑名单发布。** 发布范围只由 `scripts/whitelist.json` 的显式 include 决定。想发一个新文件，先回答"这个文件里有没有可能出现 key、手机号、真实任务正文"。答不出来就别发。
3. **绝不在未开 `PASEO_KIT_OFFLINE=1` 的情况下做自动化测试。** `paseo` CLI 认它自己那套 `~/.paseo`，只设 `PASEO_HOME` **隔离不住** —— reload / plugin add 会照样写到真实配置上。
4. **路径一律走 `env.config_path()` 这类函数，不许做成 import 时求值的模块常量。** 做成常量的话，测试里事后设 `PASEO_HOME` 静默无效，"沙盒"会直接写真配置 —— 这事真发生过，代价见 [docs/CHANGELOG.md](docs/CHANGELOG.md) 第 0 条。端到端测试必须用 `scripts/e2e-sandbox.py`，它开头就有"写入目标必须在临时目录内"的硬断言。

---

## 1. 改安装器代码时的规矩

`kit/config.py` 对 `config.json` 有三条硬约束，任何新代码都要遵守：

- **写之前必须先落带时间戳的备份**（走 `config.save()`，别自己 `write_text`）。
- **原子写**：临时文件 + `replace()`。
- **字段级 merge，不整份覆盖**。用户自己加的键不能丢。

另外两条从测试里挖出来的，别改回去：

- **顺序**：先 `config.save()`，再调 `paseo plugin add/remove`。反过来会被 CLI 的重写覆盖。
- **台账紧贴落盘**：`config.save()` 之后立刻 `save_ledger()`，排在 `plugin add` 前。进程被杀时原始 `command` 已在盘上，卸载才救得回来。

## 2. 加一个模块

不用改安装器代码。

1. 建 `modules/<id>/`，写 `module.json`（`id` / `name` / `desc` / `requires` / `install` / `uninstall` / `verify`）。
2. 在 `scripts/whitelist.json` 里给这个模块加一条 include/exclude。
3. `python scripts/stage.py` 生成 `modules/<id>/src/`。
4. `python scripts/audit.py .` 必须 FAIL 0 / WARN 0。
5. 沙盒端到端：装 → 断言接线正确 → 重装（验台账不被覆盖）→ 卸 → **整份 `config.json` diff 为空**。

`wrapProviders.ids` 用 `"auto-acp"`（动态探测，别硬编码 provider 名单，各家名字会变）或 `"select"`（让用户挑）。多代理叠加时用 `"position": "inner"`，它的判定条件很保守，别放宽。

## 3. 卸载顺序

多代理叠在同一个 `command` 上，台账记的"原始 command"是**装它那一刻**的样子。所以卸载必须按安装栈**逆序**（`actions.uninstall_many`）。正序拆会留下指向已删文件的孤儿 wrapper —— 这个 bug 真实存在过。

任何新的"批量卸载"入口都要走 `uninstall_many`，不要自己循环调 `uninstall`。

## 4. 图形界面

- **Tk 不是线程安全的。** 工作线程只能往 `self.q` 投递闭包，由 `_drain` 在主线程执行。读 `tk.BooleanVar.get()` 也必须在主线程 —— 曾经在工作线程里读，安装按钮一按下就抛 `main thread is not in main loop`。
- 任何可能超过几百毫秒的调用（`paseo --version`、`copytree`、自检）都放线程里，别卡主循环。
- 改完界面**真的把窗口起起来看一眼**，别只 `import` 成功就报完成。

## 5. 验证命令

```bash
python scripts/stage.py                    # 重新生成可发布载荷
python scripts/audit.py .                  # 发布闸门，必须 0/0
python -m kit list                         # 探测与模块状态
python -m kit verify                       # 全部模块自检
python -m kit install acp-shellfix && python -m kit uninstall acp-shellfix
```

带 `PASEO_HOME=<空目录> PASEO_KIT_OFFLINE=1` 跑上面这些，才算在沙盒里。

## 6. 提交

- 提交前 `python scripts/audit.py .` 必须绿。**这条不是建议。**
- 不提交 `*.log`、`*.bak-*`、`历史版本/`、任何 `*.json` 运行时数据、浏览器 profile。
- `scripts/local-rules.json` 含个人 PII 的匹配模式，被 `.gitignore` 排除，**永远不要提交**。`audit.py` 会检查它确实被忽略了；如果那个检查失败，是检查生效了，不是它坏了。
- 推送、建公开仓库、打 tag 这类外向动作，先问用户。

## 7. 我知道还糙的地方

写进 [docs/CHANGELOG.md](docs/CHANGELOG.md) 的「已知限制」，也在 [docs/ENGINEERING.md](docs/ENGINEERING.md) 第 8 节。别把它们当已完成：

- 只有单机 Windows 端到端验证过。
- `verify` 只到"落地 + 语法/自测可跑"这一级，功能级要宿主在跑；provider 的 ACP 握手验证是界面上那个「验证连接」按钮手动触发，不在安装自动流程里。
- 协议代理整条消息进内存。
