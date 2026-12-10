# paseo-kit

把 Paseo 这台多 agent 运行环境里**我自己在用的改装**整理成一套别人能装的东西：勾选模块 → 安装 → 自检 → 可卸载 → 可回滚。

Paseo 本身很好，但它在 Windows 上有一堆让人用不下去的地方：agent 的 shell 命令被宿主按 `cmd.exe` 语义执行、图片附件落不到任何可读的地方、没有一个能追踪多 agent 任务状态的界面、外观改不动。这些我都自己解决了，解决方式不是改它的安装包，而是在**协议层和插件层**加东西 —— 所以官方升级不会覆盖掉任何一处。

```
python -m kit          # 图形界面，勾选模块安装
```

## 为什么这么做

我坚持**不碰 Paseo 的安装包**（`app.asar` / `app-dist` 一律不改）。早期我试过注入脚本，结果每次官方更新就被覆盖一次，等于每周重新踩同一个坑。现在全部走官方扩展点：

| 想改的东西 | 不做的做法 | 现在的做法 |
| --- | --- | --- |
| shell 语义 | 注入 `app-dist` | 在 provider 的 `command` 前面套一层 stdio 代理，协商掉 `terminal` 能力 |
| 界面功能 | 改前端 bundle | 官方插件 API（`@getpaseo/plugin`） |
| 外观 | 换 CSS 文件 | 插件写宿主自己的设置存储 + DOM 图层 |

代价是要在协议层做中间人，好处是**升级免疫**，而且随时能摘掉。细节见 [docs/ENGINEERING.md](docs/ENGINEERING.md)。

## 模块

| 模块 | 干什么 | 动了什么 |
| --- | --- | --- |
| `acp-shellfix` | 让 ACP agent 用自己探测的 shell（Git Bash），而不是被宿主按 `cmd.exe` 执行 | 包一层 stdio 代理，改 `initialize` 里的能力声明 |
| `acp-inbox` | 把会话里收到的图片附件解码落盘并建索引，否则它们只活在 base64 里 | 包一层 stdio 代理，拦 `session/prompt` |
| `workflow` | 侧栏任务板：任务、依赖、负责人、job、事件流、失败接力 | 注册一个 Paseo 插件 |
| `skin` | 主题 / 字体 / 背景 / 窗口透明，四层各自可单独开关 | 官方 `addTheme` + 宿主设置存储 |
| `github-projects` | 在界面里管本地仓库与 GitHub 项目 | 注册一个 Paseo 插件 |
| `glass` | 整窗半透明（透出桌面壁纸），`skin` 的可选依赖 | 独立 Win32 小工具，不改 Paseo |

每个模块目录里有一份 `module.json` 描述它怎么装、怎么卸、怎么自检。**安装器不认具体模块名 —— 加模块 = 加一个目录 + 一份 `module.json`，不用改安装器代码。**

## 安装

**最省事**：下载 Release 里的 `paseo-kit.exe`，双击运行。自带 Python 运行时，不用装任何环境（Paseo 本身要装好）。

或者从源码跑（需要 Python 3.10+ 和 Node 18+，Paseo 0.15.3 或更新）：

```bash
git clone https://github.com/Yum0Rin/paseo-kit.git
cd paseo-kit
pip install customtkinter
python -m kit list          # 先看看探测到什么、能不能装
python -m kit               # 打开图形界面
```

自己打包 exe：

```powershell
pwsh -NoProfile -File scripts\build-exe.ps1   # 产出 dist\paseo-kit.exe
```

命令行也能用（从源码，无界面机器 / CI）：

```bash
python -m kit install acp-shellfix workflow
python -m kit verify
python -m kit uninstall acp-shellfix
python -m kit backups       # 列出安装器产生的 config.json 备份
python -m kit rollback      # 回到最近一份安装前状态
```

> exe 是 `--windowed` 打包的（不带控制台黑框），所以 exe 的命令行输出看不到；
> 要命令行请用源码。exe 带 `selftest` 参数可以做一次不弹窗的自检，结果写到 `%TEMP%\paseo-kit-selftest.txt`。

## 五分钟上手

Paseo 装好后运行 `python -m kit`，在**「快速开始」**页：

1. 勾选想用的 AI 编程工具。**默认只勾那些什么都不用填就能用的**：Kimi、MiniMax、Qoder。
   需要 API Key 的（GLM / Qwen / DeepSeek）不会默认勾上 —— 勾了也只会装成一个未启用的空壳。
2. 需要 API Key 的，在右边输入框粘贴 —— 每项旁边有获取地址。
3. 点**「一键装配」**。安装器会把 provider 写进 `~/.paseo/config.json`、给它们套上 shell 兼容层，对需要收图的工具套上图片落盘。
4. 每个工具右边都有一条**登录命令**，复制到终端跑一次即可，例如：
   `npx -y -p @moonshot-ai/kimi-code@2.6.2 kimi login`
   凭证由各工具自己存到用户目录，安装器全程不碰。
5. 回到这一页点该工具的**「验证连接」**。它直接对配好的命令发一次 ACP `initialize`，
   回包了才标「✓ 已应答」。这一步是把"我配好了"变成"确实能通"，别跳过。
6. 回到 Paseo，agent 列表里就多出这些工具了。以后想加，回这一页勾上再点一次；想减，勾上点「移除所选 ACP」。

命令行等价操作（无界面机器 / 脚本）：

```bash
python -m kit acp list                        # 有哪些工具、本机能不能装
python -m kit acp add kimi qoder              # 装配（自动带 shell 兼容层与图片落盘）
Z_AI_API_KEY=xxx python -m kit acp add glm    # 需要 key 的，从环境变量读
python -m kit acp remove kimi                 # 只摘掉这一个
```

**加工具不用改代码**：`kit/providers.json` 是一张配方表，一条描述一个 provider 怎么启动、需要什么 key、怎么登录。新工具写一条 JSON 就出现在界面上。

## 它不会做的事

- **不读你的凭据。** 安装器只碰 `~/.paseo/config.json` 这一个文件，写之前先备份，且只做字段级 merge，不整份覆盖。
- **不上网。** 除了调你本机已有的 `paseo` / `node` 命令，没有任何网络请求。
- **卸载只删自己装的东西。** 判定依据是 `~/.paseo/paseo-kit/installed.json` 台账：装的时候把每个 provider 的原始 `command` 和我们新增的 `env` 键记下来，卸载按台账还原。不在台账里的东西它不碰，会提示你手工清理。
- **不隐藏失败。** 每个模块有 `verify`，自检不过会在日志里写清楚，并告诉你现在可以回滚或卸载 —— 它不会自作主张回滚你的配置。

详见 [SECURITY.md](SECURITY.md)。

## 署名

这套东西里有别人的作品和灵感，我在 [ATTRIBUTION.md](ATTRIBUTION.md) 里分三档写清了：直接使用的第三方项目（含我本地部署过但**不在本仓库里**的 `88lin/workbuddy-auto-signin`）、借鉴机制的项目、以及官方依赖。我不把别人的活算成自己的。

## 目录

```
paseo-kit/
├─ kit/
│  ├─ __main__.py        命令行入口（list / install / acp / rollback …）
│  ├─ ui.py              图形界面（快速开始 + 模块两页）
│  ├─ actions.py         装 / 卸 / 自检 / 回滚，台账
│  ├─ catalog.py         读 modules/*/module.json
│  ├─ recipes.py         读 providers.json，编译成 provider 接线
│  ├─ providers.json     ACP 配方表：一条描述一个工具怎么启动、要什么 key、怎么登录
│  └─ config.py / env.py 配置读写、路径与工具探测
├─ modules/<id>/         每个模块：module.json + src/ 载荷（由 scripts/stage.py 生成）
├─ scripts/
│  ├─ stage.py           从我的本机按白名单复制 + 脱敏，生成可发布载荷
│  ├─ whitelist.json     只列允许公开的文件；没列出来的物理上不进仓库
│  ├─ audit.py           发布闸门：扫密钥 / 手机号 / 本机路径 / cookie 库，命中即 exit 1
│  └─ e2e-sandbox.py     沙盒端到端：装 → 卸 → 回滚 → 空配置从配方长出 provider
├─ docs/                 ENGINEERING.md（为什么这么做）、CHANGELOG.md
├─ SECURITY.md           数据边界
└─ ATTRIBUTION.md        哪些是别人的，借了什么
```

`modules/*/src/` 是 `stage.py` 的产物，不是我手工放的。想改发布范围就改 `whitelist.json`，重跑 `stage.py`，再跑 `audit.py`。

## 许可

MIT。见 [LICENSE](LICENSE)。
