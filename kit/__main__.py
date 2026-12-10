"""入口：默认开图形界面；带子命令时走命令行（方便 CI 与无界面机器）。

    python -m kit                      # 图形界面
    python -m kit list                 # 列模块与安装状态
    python -m kit install workflow acp-shellfix
    python -m kit uninstall acp-inbox
    python -m kit verify workflow
    python -m kit backups              # 列出安装器产生的 config.json 备份
    python -m kit rollback [备份名]     # 回滚，默认最近一份
"""

from __future__ import annotations

import sys
from pathlib import Path

from . import actions, catalog, config


def _log(msg: str) -> None:
    print(msg)


def cmd_list() -> int:
    mods = catalog.discover()
    if not mods:
        print("没找到任何 modules/*/module.json")
        return 1
    for mod in mods:
        state = "已装" if mod.installed else ("不可用" if mod.problems else "可安装")
        print(f"{mod.id:16s} {state:6s} {mod.name}")
        for problem in mod.problems:
            print(f"{'':16s}        ⚠ {problem}")
    return 0


def cmd_install(ids: list[str]) -> int:
    mods = {m.id: m for m in catalog.discover()}
    rc = 0
    for mid in ids:
        mod = mods.get(mid)
        if not mod:
            print(f"没有这个模块：{mid}")
            rc = 1
            continue
        if mod.problems:
            print(f"{mid} 前置条件不满足：{'; '.join(mod.problems)}")
            rc = 1
            continue
        print(f"—— 安装 {mod.name}")
        if not actions.install(mod, _prompt_providers(mod), _log):
            rc = 1
    return rc


def cmd_uninstall(ids: list[str]) -> int:
    mods = {m.id: m for m in catalog.discover()}
    targets = []
    for mid in ids:
        mod = mods.get(mid)
        if not mod:
            print(f"没有这个模块：{mid}")
            return 1
        targets.append(mod)
    # 交给 uninstall_many 按安装栈逆序拆，正序会留下指向已删文件的孤儿代理
    return 0 if actions.uninstall_many(targets, _log) else 1


def cmd_verify(ids: list[str]) -> int:
    mods = {m.id: m for m in catalog.discover()}
    targets = ids or list(mods)
    rc = 0
    for mid in targets:
        mod = mods.get(mid)
        if not mod:
            print(f"没有这个模块：{mid}")
            rc = 1
            continue
        ok, _ = actions.run_verify(mod, _log)
        rc = rc or (0 if ok else 1)
    return rc


def cmd_backups() -> int:
    items = actions.backups()
    if not items:
        print("还没有安装器产生的备份")
        return 0
    for path in items:
        print(path.name)
    return 0


def cmd_rollback(arg: str | None) -> int:
    items = actions.backups()
    if not items:
        print("没有可回滚的备份")
        return 1
    target = Path(arg) if arg else items[0]
    return 0 if actions.restore_backup(target, _log) else 1


def _prompt_providers(mod: catalog.Module) -> list[str] | None:
    """ids=select 的模块在命令行下默认全选 ACP provider，并告知用户。"""
    if not mod.selectable_providers:
        return None
    try:
        ids = config.acp_provider_ids(config.load())
    except config.ConfigError:
        return []
    print(f"该模块需要挑 provider，命令行下默认全选：{', '.join(ids)}（想少选请用图形界面）")
    return ids


def main(argv: list[str]) -> int:
    # Windows 控制台默认 GBK，日志里有中文和箭头，不强制 utf-8 会刷一片乱码
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass

    if not argv:
        from .ui import main as gui_main

        gui_main()
        return 0

    cmd, rest = argv[0], argv[1:]
    if cmd == "list":
        return cmd_list()
    if cmd == "install":
        return cmd_install(rest)
    if cmd == "uninstall":
        return cmd_uninstall(rest)
    if cmd == "verify":
        return cmd_verify(rest)
    if cmd == "backups":
        return cmd_backups()
    if cmd == "rollback":
        return cmd_rollback(rest[0] if rest else None)
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
