"""安装 / 卸载 / 自检 / 回滚。

台账 installed.json 是"卸载只删自己装过的东西"的依据：
每次包装 provider 前，先把该 provider 的原始 command 与被我们新增的 env 键记进台账，
卸载时按台账还原，而不是靠启发式去猜哪一段是我们加的。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Callable

from . import catalog, config, env

NOOP: Callable[[str], None] = lambda _s: None  # noqa: E731


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_ledger() -> dict:
    path = env.ledger_path()
    if path.is_file():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return {"version": 1, "modules": {}}
    return {"version": 1, "modules": {}}


def save_ledger(ledger: dict) -> None:
    path = env.ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(ledger, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )


def is_installed(module_id: str) -> bool:
    return module_id in load_ledger().get("modules", {})


def _place(cmd: list[str], seg: list[str], position: str) -> list[str]:
    """把 `node proxy.js --` 这一段插到 command 的哪一层。

    outer：套在最外（所有 wrapper 之前）。
    inner：插到最外层 wrapper 的 `--` 之后，即紧贴真实 CLI。
    判定"已有 wrapper"的条件很保守：`--` 之前正好是 2 个元素（node + 脚本）。
    """
    if position != "inner":
        return seg + cmd
    if "--" in cmd:
        idx = cmd.index("--")
        if idx == 2:
            return cmd[: idx + 1] + seg + cmd[idx + 1 :]
    return seg + cmd


def _resolve_ids(wp: dict, cfg: dict, override: list[str] | None, log: Callable) -> list[str]:
    declared = wp.get("ids", "auto-acp")
    if override is not None:
        ids = override
    elif declared == "auto-acp":
        ids = config.acp_provider_ids(cfg)
        log(f"自动识别到 {len(ids)} 个 ACP provider：{', '.join(ids)}")
    elif declared == "select":
        ids = []
        log("该模块需要指定生效的 provider 列表（module.json 里 ids=select），本次未选，跳过包装")
    elif isinstance(declared, list):
        ids = declared
    else:
        ids = []
    return [i for i in ids if i in config.providers(cfg)]


def install(
    mod: catalog.Module,
    provider_ids: list[str] | None = None,
    log: Callable[[str], None] = NOOP,
) -> bool:
    """装一个模块。返回是否成功（自检失败也算不成功，但已写入的内容会记录在台账里）。"""
    # 第一行就把写入目标打出来：PASEO_HOME 指错时这是唯一能当场看见的信号
    log(f"目标配置：{env.config_path()}")
    ledger = load_ledger()
    # 已装过就沿用旧台账：重复安装时 provider 会被"已挂该代理，跳过"，
    # 若从空 entry 起写，等于把安装前的原始 command 记录抹掉，卸载就还原不回来了。
    prev = ledger.get("modules", {}).get(mod.id) or {}
    entry: dict = {
        "installedAt": prev.get("installedAt") or now(),
        "copiedTo": list(prev.get("copiedTo") or []),
        "providers": dict(prev.get("providers") or {}),
        "pluginId": prev.get("pluginId"),
        "kind": mod.kind,
    }

    ct = mod.install.get("copyTree")
    if ct:
        dest = Path(env.expand(ct["to"]))
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(mod.payload, dest)
        if dest.as_posix() not in entry["copiedTo"]:
            entry["copiedTo"].append(dest.as_posix())
        log(f"载荷已复制 -> {dest}")

    cfg = config.load()
    touched = False

    wp = mod.install.get("wrapProviders")
    if wp:
        proxy = env.expand(wp["proxy"])
        seg = [env.node_path(), proxy, "--"]
        ids = _resolve_ids(wp, cfg, provider_ids, log)
        for pid in ids:
            spec = config.providers(cfg)[pid]
            cmd = config.provider_command(cfg, pid)
            if config.command_uses(cmd, proxy):
                log(f"provider {pid} 已挂该代理，跳过")
                continue
            record: dict = {
                "command": cmd,
                "envAdded": {},
                "hadEnv": "env" in spec,
            }
            spec["command"] = _place(cmd, seg, wp.get("position", "outer"))
            for key, val in (wp.get("env") or {}).items():
                if key not in (spec.get("env") or {}):
                    record["envAdded"][key] = val
                spec.setdefault("env", {})[key] = val
            entry["providers"][pid] = record
            touched = True
            log(f"provider {pid} 已包装（{wp.get('position', 'outer')}）")

    # 顺序很重要：先落盘我们自己的改动，再调 paseo CLI。
    # `paseo plugin add` 会重新读并写 config.json，反过来做会把刚注册的插件覆盖掉。
    if touched:
        bak = config.save(cfg)
        log(f"config.json 已写入，备份：{Path(bak).name}")
        # 台账紧贴 config 落盘：万一随后的 plugin add 卡死或进程被杀，
        # 原始 command 已经在盘上，卸载仍还原得回来。
        ledger.setdefault("modules", {})[mod.id] = entry
        save_ledger(ledger)
        log("台账已更新")

    plugin = mod.install.get("paseoPlugin")
    if plugin:
        dest = entry["copiedTo"][0] if entry["copiedTo"] else str(mod.payload)
        if env.offline():
            log(f"离线模式（PASEO_KIT_OFFLINE），未注册插件 {plugin}"
                f"；请手动执行：paseo plugin add {dest}")
        else:
            rc, out = _run([env.paseo_path(), "plugin", "add", dest])
            entry["pluginId"] = plugin
            log(f"paseo plugin add {plugin}：{'ok' if rc == 0 else out}")

    ledger.setdefault("modules", {})[mod.id] = entry
    save_ledger(ledger)
    if not touched:
        log("台账已更新")

    # 自检失败不回滚：回滚是用户看了日志之后的决定，不是安装器的猜测。
    # 但必须把话讲明白，否则用户以为装好了。
    ok, _ = run_verify(mod, log)
    rc, msg = config.reload_paseo()
    log(msg if rc == 0 else f"paseo reload 没成功（{msg}）：请在 Paseo 里手动 reload")
    if not ok:
        log("自检未通过：改动已保留在台账里，可先「回滚」再排查，或直接卸载还原。")
    return ok


def uninstall(mod: catalog.Module, log: Callable[[str], None] = NOOP) -> bool:
    ledger = load_ledger()
    entry = ledger.get("modules", {}).pop(mod.id, None)
    if not entry:
        log(f"{mod.id} 不在台账里，可能是手工装的 —— 不动它，请手动清理")
        return False

    cfg = config.load()
    touched = False

    for pid, record in (entry.get("providers") or {}).items():
        spec = config.providers(cfg).get(pid)
        if not spec:
            log(f"provider {pid} 已不存在，跳过还原")
            continue
        spec["command"] = record.get("command", [])
        for key in (record.get("envAdded") or {}):
            spec.get("env", {}).pop(key, None)
        # env 段是我们为打标记新建的话，卸载后不该留一个空 {} 在人家配置里
        if not record.get("hadEnv") and not spec.get("env"):
            spec.pop("env", None)
        touched = True
        log(f"provider {pid} 已按台账还原")

    if touched:
        bak = config.save(cfg)
        log(f"config.json 已写入，备份：{Path(bak).name}")

    # 与 install 同理：先落盘自己的改动，再调 paseo CLI，
    # 否则 plugin remove 重写的 config.json 会被随后的 save 覆盖掉。
    plugin = entry.get("pluginId")
    if plugin:
        if env.offline():
            log(f"离线模式（PASEO_KIT_OFFLINE），未注销插件 {plugin}"
                f"；请手动执行：paseo plugin remove {plugin}")
        else:
            rc, out = _run([env.paseo_path(), "plugin", "remove", plugin])
            log(f"paseo plugin remove {plugin}：{'ok' if rc == 0 else out}")

    for path_str in entry.get("copiedTo") or []:
        target = Path(path_str)
        if target.is_dir():
            shutil.rmtree(target, ignore_errors=True)
            log(f"已删除 {target}")
        elif target.is_file():
            target.unlink()

    save_ledger(ledger)
    rc, msg = config.reload_paseo()
    log(msg if rc == 0 else f"paseo reload 没成功（{msg}）：请在 Paseo 里手动 reload")
    return True


def uninstall_many(
    mods: list[catalog.Module],
    log: Callable[[str], None] = NOOP,
) -> bool:
    """按安装栈逆序卸载。

    多个代理会叠在同一个 provider 的 command 上，而台账里记的"原始 command"是**装它那一刻**
    的样子。正序卸先拆内层，外层还原时会把已删掉的内层代理又写回去，config.json 里就留下
    一个指向不存在文件的孤儿 wrapper。逆序（后装的先拆）才能逐层干净退回到安装前。
    """
    ledger = load_ledger().get("modules", {})
    # installedAt 只到秒，同一批装的会并列，用台账写入顺序兜底（后写的先拆）
    rank = {mid: i for i, mid in enumerate(ledger)}
    ordered = sorted(
        mods,
        key=lambda m: (
            (ledger.get(m.id) or {}).get("installedAt") or "",
            rank.get(m.id, -1),
        ),
        reverse=True,
    )
    ok = True
    for mod in ordered:
        log(f"—— 卸载 {mod.name}")
        if not uninstall(mod, log):
            ok = False
    return ok


def run_verify(mod: catalog.Module, log: Callable[[str], None] = NOOP) -> tuple[bool, str]:
    v = mod.verify
    if not v:
        log("该模块没有定义 verify，跳过自检")
        return True, ""
    if "exists" in v:
        target = Path(env.expand(v["exists"]))
        ok = target.is_file()
        log(f"自检（存在性）{target.name}：{'通过' if ok else '失败'}")
        return ok, ""
    cmd = [env.expand(part) for part in v["command"].split()]
    rc, out = _run(cmd, timeout=v.get("timeout", 120))
    ok = rc == 0
    log(f"自检 `{v['command']}`：{'通过' if ok else f'失败（exit {rc}）'}")
    if not ok and out:
        log(out[:500])
    return ok, out


def backups() -> list[Path]:
    path = env.config_path()
    if not path.is_file():
        return []
    return sorted(path.parent.glob("config.json.bak-kit-*"), reverse=True)


def restore_backup(path: Path, log: Callable[[str], None] = NOOP) -> bool:
    """一键回滚：把某个安装前备份盖回去（盖之前先备份当前，回滚本身也可回滚）。"""
    if not path.is_file():
        log(f"备份不存在：{path}")
        return False
    cfg = json.loads(path.read_text(encoding="utf-8"))
    bak = config.save(cfg)
    log(f"已回滚到 {path.name}，当前状态另存为 {Path(bak).name}")
    rc, msg = config.reload_paseo()
    log(msg if rc == 0 else f"paseo reload 没成功（{msg}）：请在 Paseo 里手动 reload")
    return True


def _run(cmd: list[str], timeout: int = 120) -> tuple[int, str]:
    try:
        out = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            # 宿主 CLI 的输出是 UTF-8，Windows 上不显式指定会按 GBK 解码并在读线程里抛
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        return out.returncode, (out.stdout or out.stderr or "").strip()
    except Exception as exc:  # noqa: BLE001
        return 1, str(exc)
