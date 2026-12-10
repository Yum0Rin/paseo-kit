# glass · 整窗半透明工具

给 Paseo 主窗口加整体透明，透出桌面壁纸。

## 为什么要单独一个工具

插件 API 碰不到 Electron 的窗口参数 —— 透明是窗口样式位，不是 DOM 能表达的。所以这是一个**独立的 Win32 小工具**：`WS_EX_LAYERED` + `SetLayeredWindowAttributes`。

`skin` 模块的「窗口」层会转调它（daemon 侧起子进程执行）。**不改 Paseo 安装包**，官方升级不影响。

## 形态

`kind: "tool"` —— 它**不注册插件、不改 `config.json`**。安装就是把文件复制到 `{PASEO_HOME}/paseo-kit/paseo-glass`，卸载就是删这个目录。

所以：

- 安装器不会自动启用它，也不会动你的开机自启。
- 想开机自启请自己把 `start.vbs` 放到启动项。
- 配置在 `paseo-glass\config.json`（本机生成，**不在仓库里**）。

## 依赖

Windows + Python 3.9+。`module.json` 里 `requires.os: ["windows"]`，其他平台安装器会标「不可用」并说明原因，不会让你装到一个装不上的东西上。

## 和 skin 的关系

`skin` 声明了 `requires.modules.optional: ["glass"]`。没装 glass，`skin` 照样能用，只是「窗口」那一层不可用 —— 界面里会告诉你缺什么，而不是点下去没反应。
