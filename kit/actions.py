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


# ---------- ACP provider：从配方新建 / 移除 ----------
#
# 与 wrapProviders 的区别：那一套只"包装配置里已经有的 provider"，
# 新机器上一个 ACP 都没有，包装等于 0 个生效。这一段负责把 provider 从无到有建出来。


def _acp_ledger(ledger: dict) -> dict:
    return ledger.setdefault("acp", {})


def add_acp_providers(
    recipe_ids: list[str],
    user_env: dict[str, dict] | None = None,
    log: Callable[[str], None] = NOOP,
) -> tuple[list[str], list[tuple[str, str]]]:
    """把选中的 ACP 建进 config.json（已存在的只补缺省 env，不覆盖 command）。

    user_env: {recipe_id: {ENV_KEY: value}}，按 provider 分别传。
    返回 (成功 id, [(id, 失败原因)])。台账 acp.<id>.created=True 表示是我们新建的，
    卸载时整条删除；created=False 表示用户本来就有，只还原我们补的 env。
    """
    from . import recipes

    user_env = user_env or {}
    cfg = config.load()
    provs = config.providers(cfg)

    ledger = load_ledger()
    acp_led = _acp_ledger(ledger)

    ok_ids: list[str] = []
    failed: list[tuple[str, str]] = []
    touched = False

    for rid in recipe_ids:
        rec = recipes.by_id(rid)
        if rec is None:
            failed.append((rid, "配方表里没有这个 id"))
            continue
        try:
            cmd = rec.build_command()
        except (recipes.RecipeError, RuntimeError) as exc:
            failed.append((rid, str(exc)))
            log(f"{rec.label}：跳过 —— {exc}")
            continue

        envs = rec.resolve_env(user_env.get(rid))
        missing = rec.missing_env(user_env.get(rid))
        if missing:
            log(f"{rec.label}：还缺必填项 {', '.join(missing)}，先建成未启用状态")

        existing = provs.get(rid)
        if existing is not None:
            spec = existing
            created = bool((acp_led.get(rid) or {}).get("created"))
            if not created:
                # 用户自己的配置，只补我们没有的 env，绝不动 command
                log(f"{rec.label}：配置里已存在，只补缺的 env")
            else:
                spec["command"] = cmd  # 是我们建的，允许随配方更新
        else:
            spec = {
                "extends": "acp",
                "label": rec.label,
                "description": rec.desc,
                "command": cmd,
                "enabled": True,
            }
            provs[rid] = spec
            created = True
            log(f"{rec.label}：已新建 provider")

        # 缺必填 env 的 provider 不启用：否则 reload 后它一被调用就失败，
        # 用户看到的是一个坏掉的 agent，而不是"还差点东西"。
        if missing:
            spec["enabled"] = False
        elif spec.get("enabled") is False and created:
            spec["enabled"] = True

        record = acp_led.get(rid) or {"created": created, "envAdded": {}}
        record["created"] = created
        record["command"] = cmd
        for key, val in envs.items():
            if key not in (spec.get("env") or {}):
                record.setdefault("envAdded", {})[key] = val
            spec.setdefault("env", {})[key] = val
        acp_led[rid] = record
        ok_ids.append(rid)
        touched = True

    if touched:
        bak = config.save(cfg)
        save_ledger(ledger)
        log(f"config.json 已写入，备份：{Path(bak).name}")
    return ok_ids, failed


def remove_acp_providers(
    recipe_ids: list[str] | None = None,
    log: Callable[[str], None] = NOOP,
) -> int:
    """移除以配方新建的 ACP。recipe_ids=None 表示清空所有台账里的 ACP。"""
    ledger = load_ledger()
    acp_led = _acp_ledger(ledger)
    targets = list(recipe_ids) if recipe_ids is not None else list(acp_led.keys())

    cfg = config.load()
    provs = config.providers(cfg)
    removed = 0
    for rid in targets:
        record = acp_led.get(rid)
        if not record:
            continue
        spec = provs.get(rid)
        if spec is not None:
            if record.get("created"):
                provs.pop(rid, None)
                log(f"provider {rid}：已删除（安装器新建的）")
            else:
                for key in (record.get("envAdded") or {}):
                    spec.get("env", {}).pop(key, None)
                if not spec.get("env"):
                    spec.pop("env", None)
                log(f"provider {rid}：已移除安装器补的 env（原有配置保留）")
        acp_led.pop(rid, None)
        removed += 1

    if removed:
        bak = config.save(cfg)
        save_ledger(ledger)
        log(f"config.json 已写入，备份：{Path(bak).name}")
    return removed


# ---------- 开箱即用：按正确顺序装配 ----------
#
# 顺序是硬约束，不是风格问题：
#   1. 先把 ACP provider 从无到有建出来（否则没有任何东西可包）
#   2. 再装 acp-shellfix（auto-acp 会扫全部 extends=acp，含刚建的）
#   3. 最后装 acp-inbox（position=inner，必须插在 shellfix 的 -- 之后）
# 反过来做，shellfix 就包不到新 provider，inbox 也会套错层。


def _module_discover() -> dict[str, catalog.Module]:
    return {m.id: m for m in catalog.discover()}


def provision(
    acp_ids: list[str],
    module_ids: list[str],
    user_env: dict[str, dict] | None = None,
    inbox_ids: list[str] | None = None,
    log: Callable[[str], None] = NOOP,
) -> dict:
    """一次装好：建 ACP → shellfix → inbox → 其它插件。

    返回 {"acp_ok": [], "acp_failed": [], "modules_ok": [], "modules_failed": [],
          "skipped": []}
    """
    mods = _module_discover()
    result: dict = {
        "acp_ok": [],
        "acp_failed": [],
        "modules_ok": [],
        "modules_failed": [],
        "skipped": [],
    }

    # 1) 先把 provider 建出来
    if acp_ids:
        log("—— 第 1 步：装配 ACP provider")
        ok_ids, failed = add_acp_providers(acp_ids, user_env, log)
        result["acp_ok"] = ok_ids
        result["acp_failed"] = failed

    # 2) 排序：shellfix 一定先于 inbox，其余插件互不依赖放最后
    def rank(mid: str) -> tuple[int, str]:
        if mid == "acp-shellfix":
            return (0, mid)
        if mid == "acp-inbox":
            return (1, mid)
        return (2, mid)

    ordered = sorted([m for m in module_ids if m in mods], key=rank)
    for mid in module_ids:
        if mid not in mods:
            result["skipped"].append(mid)
            log(f"跳过未知模块 {mid}")

    for mid in ordered:
        mod = mods[mid]
        log(f"—— 装配模块 {mod.name}")
        if mid == "acp-inbox":
            ids = inbox_ids or []
            if not ids:
                log("没有指定需要收图片附件的 provider，跳过 inbox")
                result["skipped"].append(mid)
                continue
            ok = install(mod, provider_ids=ids, log=log)
        else:
            # shellfix 的 ids=auto-acp，install 自己会扫全部 ACP；
            # 其它插件不涉及 provider，传 None 即可
            ok = install(mod, log=log)
        (result["modules_ok"] if ok else result["modules_failed"]).append(mid)

    return result


def verify_acp(recipe_id: str, log: Callable[[str], None] = NOOP) -> tuple[bool, str]:
    """接线 + 登录之后跑一次真实 ACP initialize 握手，把"我配好了"变成"通了"。

    探测脚本是 acp-shellfix 载荷里的 test-acp-init.js，它自己读 os.homedir()/.paseo，
    不认 PASEO_HOME 覆盖 —— 所以离线/沙盒下它测的是真机配置，必须显式拒绝而不是给个假结果。
    """
    if env.offline():
        return False, "离线模式（PASEO_KIT_OFFLINE）下不做握手验证：探测脚本读真实 ~/.paseo"

    probe = Path(env.expand("{PASEO_HOME}/acp-shellfix/test-acp-init.js"))
    if not probe.is_file():
        alt = catalog.MODULES_DIR / "acp-shellfix" / "src" / "test-acp-init.js"
        probe = alt if alt.is_file() else None
    if probe is None:
        return False, "找不到 ACP 握手探测脚本，先安装 acp-shellfix 模块"

    cfg = config.load()
    spec = config.providers(cfg).get(recipe_id)
    if not spec:
        return False, f"配置里没有 provider {recipe_id}，先装配它"
    if spec.get("enabled") is False:
        return False, f"{recipe_id} 处于未启用状态（必填项还没填全），补完 env 再验证"

    rc, out = _run([env.node_path(), probe.as_posix(), recipe_id, "--timeout", "25000"], timeout=60)
    ok = rc == 0
    tail = "\n".join(out.splitlines()[-6:]) if out else ""
    log(f"握手 {recipe_id}：{'通过' if ok else f'未通过（exit {rc}）'}")
    if tail:
        log(tail)
    return ok, tail


def inspect_providers() -> list[dict]:
    """给界面用：配方里每个 ACP 在本机的真实状态。"""
    from . import recipes

    try:
        cfg = config.load()
    except Exception:  # noqa: BLE001
        cfg = {}
    provs = (cfg.get("agents") or {}).get("providers") or {}
    ledger_acp = _acp_ledger(load_ledger())
    shellfix_bs = "acp-shellfix\\acp-shellfix.js"
    shellfix_slash = "acp-shellfix/acp-shellfix.js"
    inbox_proxy = "acp-inbox/acp-inbox.js"

    out: list[dict] = []
    for rec in recipes.load():
        st = rec.status()
        spec = provs.get(rec.id)
        cmd = " ".join(str(c) for c in (spec or {}).get("command", []))
        out.append(
            {
                "id": rec.id,
                "label": rec.label,
                "vendor": rec.vendor,
                "desc": rec.desc,
                "portable": rec.portable,
                "recommend": rec.recommend,
                "inbox": rec.inbox,
                "status": st.level,
                "status_detail": st.detail,
                "fix": st.fix,
                "exists": spec is not None,
                "enabled": bool((spec or {}).get("enabled", False)),
                "managed": rec.id in ledger_acp,
                "wrapped_shellfix": shellfix_bs in cmd or shellfix_slash in cmd,
                "wrapped_inbox": inbox_proxy in cmd,
                "login_command": rec.login_command(),
                "login_hint": rec.login.get("hint", ""),
                "login_mode": rec.login.get("mode", ""),
                "env_spec": rec.env_spec,
                "warning": rec.warning,
                "official": rec.official,
            }
        )
    return out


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
