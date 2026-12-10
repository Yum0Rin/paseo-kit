# SECURITY

## 数据边界

这个仓库里的东西**不收集、不上传任何数据**。安装器只做两件事：读写你本机的 `~/.paseo/config.json`，以及调用你机器上已有的 `paseo` / `node` 命令。它没有任何网络请求，没有遥测，没有统计上报。

## 安装器会碰哪些文件

| 路径 | 读写 |
| --- | --- |
| `~/.paseo/config.json` | 读 + 写（写之前先备份，只做字段级 merge） |
| `~/.paseo/config.json.bak-kit-<时间戳>-<原因>` | 写，每次落盘前自动产生 |
| `~/.paseo/paseo-kit/installed.json` | 读写，安装台账 |
| `~/.paseo/acp-shellfix/`、`~/.paseo/acp-inbox/`、`~/.paseo/paseo-kit/<模块>/` | 写，模块载荷落地位置 |

**不会读**：`secrets.json`、任何 `*-signin-cred.json`、任何浏览器 profile / cookie 数据库、任何 API key 的值。安装器代码里没有读取这些文件的路径，`grep` 一遍即可验证。

## 凭据一律留在本地

`config.json` 里 provider 的 `env` 段可能含你的 API key。安装器对它的处理规则是：

- 包装 provider 时只**新增**自己那一个标记键（如 `ACP_SHELLFIX`），并在台账里记下"这个 `env` 段原本存不存在"；
- 卸载时只删台账里记着的、**由我们新增**的键；如果因此留下空的 `env: {}`，就把这个空段一起删掉；
- 全程不打印、不复制、不上传任何 key 的值。

## 发布前闸门

`scripts/audit.py` 会在每次发布前扫全仓库，命中即 `exit 1`：

- API key 形态（`sk-…`）、JWT / `Bearer` 令牌、PEM 私钥块、`ExponentPushToken`
- 中国大陆手机号、`root@<IP>` 形式的 SSH 主机、cookie 数据库文件名
- 本机用户名与家目录 —— 这些规则**从运行环境推导**，仓库里不写死任何字面量

它自己也在扫描范围内。唯一豁免的三个文件（`scripts/audit.py`、`scripts/whitelist.json`、`scripts/local-rules.json`）是因为它们**必须携带检测规则本身**；其中 `local-rules.json` 存放个人身份信息的具体模式，被 `.gitignore` 排除、永不发布，而 `audit.py` 会强制检查"这个豁免文件确实被 gitignore 了"，豁免一旦失效就报 FAIL。

## 已知的信任边界

- **插件的 server 代码没有沙箱**，它以你 daemon 进程的同一身份运行。这是 Paseo 插件机制本身的性质，不是本仓库引入的。只装你看懂了的、或你信得过的代码。
- `acp-shellfix` / `acp-inbox` 是**协议层中间人**：它们站在 Paseo 与 agent CLI 之间转发 stdin/stdout。设计上只改一个字段、其余字节透传，但你要清楚这在架构上就是中间人。源码各不到 200 行，可以直接读。
- `glass` 会起一个本机子进程调 Win32 API 改窗口样式，不涉及网络。

## 本仓库不包含的东西

以下在我本机确实在用，但**故意不发**，因为它们要么涉及他人私有接口、要么容易被理解为绕过风控，公开出去对任何人都不是好事：

- 自动签到 / 自动领取免费额度的脚本
- 读取并解密桌面端本地存储的脚本
- mitmproxy 抓包脚本
- 各家余额接口的抓取端（只保留展示层）

需要这类能力请自己评估合规性。参考 [ATTRIBUTION.md](ATTRIBUTION.md) 里列的第三方项目。

## 报漏洞

开 issue，或直接私信我。涉及凭据的问题请不要在 issue 里贴出 key 本身。
