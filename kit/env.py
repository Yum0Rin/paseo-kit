"""运行环境探测与路径占位符。

不在源码里写死任何绝对路径 —— 一切从当前用户环境推导。
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

HOME = Path.home()

# 路径一律**调用时求值**，不做成模块常量。
# 曾经 CONFIG_PATH = env.PASEO_HOME / "config.json" 在 import 时就固化了，
# 于是测试里事后设 PASEO_HOME 完全无效，"沙盒"脚本直接写进了真实的 ~/.paseo/config.json。
def paseo_home() -> Path:
    """PASEO_HOME 可覆盖，方便在干净目录里做端到端验证。"""
    return Path(os.environ.get("PASEO_HOME") or (HOME / ".paseo"))


def config_path() -> Path:
    return paseo_home() / "config.json"


def kit_home() -> Path:
    return paseo_home() / "paseo-kit"


def ledger_path() -> Path:
    return kit_home() / "installed.json"


def _env_dir(var: str) -> str:
    """取系统环境变量目录，缺省时退回 HOME 下的常见位置。"""
    val = os.environ.get(var)
    if val:
        return Path(val).as_posix()
    fallback = {
        "LOCALAPPDATA": HOME / "AppData" / "Local",
        "APPDATA": HOME / "AppData" / "Roaming",
    }.get(var)
    return (fallback or HOME).as_posix()


def expand(text: str) -> str:
    """展开配方 / module.json 里的占位符。

    一律用正斜杠：这些字符串最终会进 config.json 的 command 数组，
    混用反斜杠在 JSON 和跨平台 spawn 时容易出岔子。
    """
    return (
        text.replace("{PASEO_HOME}", paseo_home().as_posix())
        .replace("{KIT_HOME}", kit_home().as_posix())
        .replace("{LOCALAPPDATA}", _env_dir("LOCALAPPDATA"))
        .replace("{APPDATA}", _env_dir("APPDATA"))
        .replace("{HOME}", HOME.as_posix())
    )


def find_tool(name: str) -> str | None:
    """Windows 上 npm 全局命令是 .cmd，shutil.which 在部分配置下需要显式允许。"""
    found = shutil.which(name)
    if found:
        return found
    if os.name == "nt":
        for suffix in (".cmd", ".bat", ".exe"):
            found = shutil.which(name + suffix)
            if found:
                return found
    return None


def node_path() -> str:
    path = find_tool("node")
    if not path:
        raise RuntimeError("找不到 node。ACP 代理层需要一个可用的 Node 运行时。")
    return path


def npx_invoker() -> list[str] | None:
    """把 "npx" 解析成可以直接 spawn 的 argv 前缀。

    优先 `node <npm>/bin/npx-cli.js`：绕开 .cmd，跨平台最稳，也不用担心 shell 转义。
    Windows 上 node 旁边通常就有这套 npm；找不到再退化到 npx / npx.cmd。
    """
    node = find_tool("node")
    if node:
        # node 一般在 <prefix>/node.exe，npm 在 <prefix>/node_modules/npm
        cli = Path(node).parent / "node_modules" / "npm" / "bin" / "npx-cli.js"
        if cli.is_file():
            return [node, cli.as_posix()]
    npx = find_tool("npx")
    if npx:
        return [npx]
    return None


def paseo_path() -> str:
    path = find_tool("paseo")
    if not path:
        raise RuntimeError("找不到 paseo 命令。请先确认 Paseo 已安装并在 PATH 里。")
    return path


def paseo_version() -> str | None:
    """尽力探测 Paseo 版本，探测失败不阻断安装（版本要求只作为提示）。"""
    import subprocess

    try:
        out = subprocess.run(
            [paseo_path(), "--version"], capture_output=True, text=True, timeout=20
        )
        text = (out.stdout or out.stderr).strip()
        return text.splitlines()[-1] if text else None
    except Exception:
        return None


def is_windows() -> bool:
    return sys.platform.startswith("win")


def offline() -> bool:
    """PASEO_KIT_OFFLINE=1：完全不碰正在运行的 Paseo。

    `paseo` CLI 用的是它自己那套 ~/.paseo，不受 PASEO_HOME 影响，所以只把 PASEO_HOME
    指到沙盒目录并不足以隔离 —— plugin add / reload 照样会写真人那份配置。
    沙盒验证、以及想手动接线的用户，都走这个开关。
    """
    return bool(os.environ.get("PASEO_KIT_OFFLINE"))
