"""~/.paseo/config.json 的读、备份、原子写。

三条硬规矩，都是被自己的坑教出来的：
1. 任何写入之前先落一份带时间戳的备份，备份名可排序、可 diff；
2. 原子写：先写 .tmp 再 replace，中途断电不会留下半个 config；
3. 只改自己该改的字段（字段级 merge），绝不整份覆盖。
"""

from __future__ import annotations

import json
import shutil
from datetime import datetime
from pathlib import Path

from . import env

class ConfigError(RuntimeError):
    pass


def load() -> dict:
    path = env.config_path()
    if not path.is_file():
        raise ConfigError(f"没找到 {path}。Paseo 是否已经初始化过？")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"{path} 解析失败，先修好再来：{exc}") from exc


def backup(reason: str = "write") -> Path:
    """返回备份路径。写入前必调。

    时间戳带到微秒：只到秒的话，同一秒内的两次写盘会生成同名备份并互相覆盖 ——
    一次连装两个模块就撞上，干净的那份备份会被后一次冲掉，等于没有备份。
    """
    path = env.config_path()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    dest = path.with_name(f"config.json.bak-kit-{stamp}-{reason}")
    dest.write_bytes(path.read_bytes())
    return dest


def save(cfg: dict) -> Path:
    """原子写。返回本次备份路径。"""
    path = env.config_path()
    bak = backup()
    tmp = path.with_suffix(".json.tmp")
    text = json.dumps(cfg, ensure_ascii=False, indent=2) + "\n"
    tmp.write_text(text, encoding="utf-8", newline="\n")
    tmp.replace(path)
    return bak


def providers(cfg: dict) -> dict:
    return cfg.setdefault("agents", {}).setdefault("providers", {})


def acp_provider_ids(cfg: dict) -> list[str]:
    """ACP provider 自动识别：extends == "acp"。

    不硬编码 id 列表 —— 别人机器上的 provider 集合跟我的不一样。
    """
    return [
        pid
        for pid, spec in providers(cfg).items()
        if isinstance(spec, dict) and spec.get("extends") == "acp"
    ]


def provider_command(cfg: dict, pid: str) -> list[str]:
    spec = providers(cfg).get(pid) or {}
    cmd = spec.get("command")
    if isinstance(cmd, str):
        return [cmd]
    if isinstance(cmd, list):
        return [str(c) for c in cmd]
    return []


def command_uses(cmd: list[str], proxy: str) -> bool:
    """幂等判定：这条 command 里是否已经挂了这个代理。"""
    return any(proxy in str(c) for c in cmd)


def plugins(cfg: dict) -> dict:
    return cfg.setdefault("plugins", {})


def reload_paseo() -> tuple[int, str]:
    """让 daemon 重新读配置。失败不致命，界面里手动 reload 也行。"""
    import subprocess

    if env.offline():
        return 0, "离线模式（PASEO_KIT_OFFLINE），未重载宿主；需要生效请手动执行 paseo reload"

    try:
        out = subprocess.run(
            [env.paseo_path(), "reload", "--json"],
            capture_output=True,
            text=True,
            timeout=60,
        )
        return out.returncode, "paseo reload 完成" if out.returncode == 0 else (
            (out.stdout or out.stderr).strip()[:400] or f"exit {out.returncode}"
        )
    except Exception as exc:  # noqa: BLE001
        return 1, f"reload 调用失败：{exc}"


def plugin_ls() -> dict[str, dict]:
    """当前已注册插件。读不到就返回空表，由调用方决定怎么提示。"""
    import subprocess

    try:
        out = subprocess.run(
            [env.paseo_path(), "plugin", "ls", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        data = json.loads(out.stdout or "[]")
    except Exception:  # noqa: BLE001
        return {}
    result: dict[str, dict] = {}
    for item in data if isinstance(data, list) else []:
        if isinstance(item, dict) and item.get("id"):
            result[item["id"]] = item
    return result
