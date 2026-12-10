# paseo-glass — Paseo 窗口整体半透明

让 Paseo 窗口本身半透明、透出桌面壁纸。**不改 Paseo 安装包**，所以升级不会被覆盖。

## 原理

给 Paseo 顶层窗口加 `WS_EX_LAYERED` 扩展样式，再用 `SetLayeredWindowAttributes` 设整体 alpha，
由 Windows DWM 把窗口和桌面合成。这是 Win32 层的能力，Electron / 插件 API 都没有入口，
所以做成独立小工具，用 Python `ctypes` 直接调 user32（本机 C# 编译被安全策略拦，故不走 Add-Type）。

## 用法

```powershell
python ${HOME}\Tools\paseo-glass\paseo-glass.py --list          # 看窗口和当前 alpha
python ${HOME}\Tools\paseo-glass\paseo-glass.py --alpha 210     # 82% 不透明
python ${HOME}\Tools\paseo-glass\paseo-glass.py --reset         # 恢复不透明
python ${HOME}\Tools\paseo-glass\paseo-glass.py --alpha 210 --watch   # 常驻，窗口重建后自动重设
```

或直接 `paseo-glass.cmd --alpha 210`。

## alpha 怎么选

| alpha | 不透明度 | 观感 |
| --- | --- | --- |
| 255 | 100% | 原样 |
| 235 | 92% | 只有边缘能看出壁纸 |
| 210 | 82% | 壁纸明显透出来，文字仍清晰（当前值） |
| 190 | 75% | 偏透，长文会有点吃力 |
| 160 | 63% | 基本是毛玻璃，只适合摆着看 |

注意：整体 alpha 会连**文字一起**变透明，不是「背景透、文字实」。想文字更实就把 alpha 调高。

## 配置文件与开机自启

`config.json`（`{"alpha": 230}`）是唯一真源：`--alpha` 会写它，`--watch` 每 2 秒读它，
所以手动调、插件调、开机自启三条路永远一致。

开机自启走 **HKCU Run**（和 `start-bridge.vbs` 等能稳定自启的项同一机制）：

```
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
  PaseoGlass = wscript.exe "${HOME}\Tools\paseo-glass\start.vbs"
```

`start.vbs` 无窗口拉起 `pythonw.exe paseo-glass.py --watch`，并在同目录追加 `startup.log`：
- 已在跑时记 `skip: already running pid=...`，不会双开；
- 找不到 pythonw / 脚本时记 `ERROR ...`；
- 正常拉起记 `launched pythonw --watch`。

旧入口 `%APPDATA%\...\Startup\paseo-glass.vbs` 已送回收站（该方式实测登录时未被 Explorer 执行）。
卸载自启：删掉 Run 项 `PaseoGlass` 即可（不需要管理员权限），再跑一次 `--reset` 还原透明度。

## 已知限制

- **每次 Paseo 重启后失效**（窗口重建，扩展样式丢了）。要么每次跑一遍，要么用 `--watch` 常驻，
  要么加一个登录时启动的计划任务。
- 和 `paseo-skin` 的背景层是两件事：skin 是「窗口内表面透出背景图」，这里是「整个窗口透出桌面」。
  两个都开可以叠加，但画面容易脏，建议只用其中一个。
- 全屏 / 最大化切换、缩放后，个别情况会重置样式，`--watch` 会补回来。
- 只匹配进程名 `Paseo.exe` 的可见顶层窗口。

## 回滚

```powershell
python ${HOME}\Tools\paseo-glass\paseo-glass.py --reset
```

关掉 `--watch` 进程（或计划任务）即彻底还原，磁盘上不留痕迹。
