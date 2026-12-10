"""沙盒端到端验证：装 → 重装 → 卸 → 整份 config diff 必须为空。

这条脚本就是 AGENTS.md 里那句「验证过再提交」的可执行版本。CI 跑它，本地也跑它。

    python scripts/e2e-sandbox.py

它只在临时目录里动，绝不碰真实的 ~/.paseo：
- PASEO_HOME 指向临时目录，所有落地与台账都在里面；
- PASEO_KIT_OFFLINE=1 关掉一切 paseo CLI 调用（CLI 认它自己的 ~/.paseo，
  只设 PASEO_HOME 隔离不住，这一点是踩过才知道的）。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FAKE_CONFIG = {
    "agents": {
        "providers": {
            "glm": {
                "extends": "acp",
                "command": ["node", "/fake/glm.js"],
                "env": {"SOME_EXISTING_KEY": "keep-me"},
            },
            "qoder": {"extends": "acp", "command": ["node", "/fake/qoder.js"]},
            "kimi": {"extends": "acp", "command": ["node", "/fake/kimi.js"]},
            "native": {"command": ["/usr/bin/native"]},
        }
    },
    "plugins": {},
    "pluginsEnabled": True,
}


def fail(step: str, detail: str = "") -> None:
    print(f"FAIL  {step}\n      {detail}")
    sys.exit(1)


def main() -> int:
    sandbox = Path(tempfile.mkdtemp(prefix="paseo-kit-e2e-"))
    os.environ["PASEO_HOME"] = str(sandbox)
    os.environ["PASEO_KIT_OFFLINE"] = "1"

    from kit import actions, catalog, config, env  # 环境变量必须在导入之前设好

    # 硬断言：写入目标必须在临时目录里。
    # 这条不是装饰 —— 曾经 kit/config.py 把 CONFIG_PATH 做成 import 时求值的模块常量，
    # 事后改 env.PASEO_HOME 对它无效，于是"沙盒"脚本直接写进了真实的 ~/.paseo/config.json。
    target = env.config_path().resolve()
    if not target.is_relative_to(sandbox.resolve()):
        fail("沙盒隔离", f"写入目标 {target} 不在 {sandbox} 里，拒绝继续")
    if not env.offline():
        fail("沙盒隔离", "PASEO_KIT_OFFLINE 没生效，paseo CLI 会写到真实配置")
    print(f"沙盒：{sandbox}")

    orig = json.loads(json.dumps(FAKE_CONFIG))
    (sandbox / "config.json").write_text(
        json.dumps(FAKE_CONFIG, indent=2) + "\n", encoding="utf-8", newline="\n"
    )

    mods = {m.id: m for m in catalog.discover()}
    for need in ("acp-shellfix", "acp-inbox"):
        if need not in mods:
            fail("模块发现", f"没有 {need}，先跑 python scripts/stage.py")

    shellfix, inbox = mods["acp-shellfix"], mods["acp-inbox"]
    silent = lambda _s: None  # noqa: E731

    def providers() -> dict:
        return json.loads((sandbox / "config.json").read_text(encoding="utf-8"))[
            "agents"
        ]["providers"]

    try:
        # 1. 装两层代理，检查嵌套形状
        if not actions.install(inbox, ["glm", "qoder", "kimi"], silent):
            fail("安装 acp-inbox", "自检未通过")
        if not actions.install(shellfix, None, silent):
            fail("安装 acp-shellfix", "自检未通过")

        cmd = providers()["glm"]["command"]
        seps = [i for i, c in enumerate(cmd) if c == "--"]
        if len(seps) != 2:
            fail("代理嵌套", f"期望两层，实际 {cmd}")
        if not cmd[1].endswith("acp-shellfix.js") or not cmd[4].endswith("acp-inbox.js"):
            fail("代理层级", f"外层应是 shellfix、内层应是 inbox：{cmd}")
        if cmd[6:] != orig["agents"]["providers"]["glm"]["command"]:
            fail("真实命令透传", f"最内层不是原始 CLI：{cmd}")
        if providers()["native"]["command"] != ["/usr/bin/native"]:
            fail("非 ACP provider 不受影响", str(providers()["native"]))
        print("ok  两层代理嵌套正确，非 ACP provider 未被动")

        # 2. 重装不得改变台账（这个 bug 真存在过：第二次安装时 provider 被跳过，
        #    于是新的空 entry 覆盖了旧记录，原始 command 丢失，卸载再也还原不回来）
        before = json.loads(json.dumps(actions.load_ledger()["modules"]))
        actions.install(shellfix, None, silent)
        after = actions.load_ledger()["modules"]
        if after.get("acp-shellfix", {}).get("providers") != before["acp-shellfix"]["providers"]:
            fail(
                "重装后台账",
                f"装前 {before['acp-shellfix']['providers'].get('glm')} 装后 "
                f"{after.get('acp-shellfix', {}).get('providers', {}).get('glm')}",
            )
        if after.get("acp-inbox") != before.get("acp-inbox"):
            fail("重装后台账", "重装 shellfix 把 inbox 的台账也动了")
        print("ok  重装没有改动任何台账条目")

        # 3. 已有的 env 键必须留着，我们加的标记必须在
        if providers()["glm"]["env"].get("SOME_EXISTING_KEY") != "keep-me":
            fail("字段级 merge", "用户已有的 env 键被弄丢了")
        if "ACP_SHELLFIX" not in providers()["glm"]["env"]:
            fail("env 标记", "安装没写进标记键")

        # 4. 混装只拆外层：内层代理不能被台账里的旧值盖回去（逆序卸载的理由）
        actions.uninstall(shellfix, silent)
        mid = providers()["glm"]["command"]
        if not (len(mid) >= 2 and mid[1].endswith("acp-inbox.js")):
            fail("只卸外层", f"内层代理被抹掉了：{mid}")
        print("ok  只卸外层时内层代理完好")

        # 5. 全卸完，整份 config 必须逐字节等价于安装前
        actions.uninstall(inbox, silent)
        if providers() != orig["agents"]["providers"]:
            for pid in orig["agents"]["providers"]:
                if providers().get(pid) != orig["agents"]["providers"][pid]:
                    fail(
                        "卸载后 diff 为空",
                        f"{pid}: 期望 {orig['agents']['providers'][pid]} 实际 {providers().get(pid)}",
                    )
        if actions.load_ledger()["modules"]:
            fail("台账清空", str(actions.load_ledger()["modules"]))
        for leftover in ("acp-shellfix", "acp-inbox"):
            if (sandbox / leftover).exists():
                fail("载荷清理", f"{leftover} 目录还在")
        print("ok  卸载后整份 config 回到安装前，台账与载荷都清了")

        # 6. 备份与回滚本身要可用
        actions.install(shellfix, None, silent)
        baks = actions.backups()
        if not baks:
            fail("备份", "写盘前没产生带时间戳的备份")
        actions.restore_backup(baks[0], silent)
        if providers() != orig["agents"]["providers"]:
            fail("回滚", "回滚到安装前备份之后配置没回去")
        actions.uninstall(shellfix, silent)
        print("ok  备份存在且回滚可用")

        # 7. 开箱即用：空配置下从配方把 provider 从无到有建出来
        #    这是「别人拿到装上就能用」的核心 —— 新机器上没有任何 ACP，
        #    只靠 wrapProviders 是包装不到东西的。
        (sandbox / "config.json").write_text(
            json.dumps({"agents": {"providers": {}}}, indent=2) + "\n",
            encoding="utf-8", newline="\n",
        )
        if actions.load_ledger().get("acp"):
            fail("ACP 起始", "台账 acp 段应为空")

        res = actions.provision(
            ["kimi", "qoder", "glm"],
            ["acp-shellfix", "acp-inbox"],
            {"glm": {"Z_AI_API_KEY": "TEST"}},
            ["qoder"],
            silent,
        )
        if res["acp_failed"]:
            fail("ACP 新建", str(res["acp_failed"]))
        provs = providers()
        for pid in ("kimi", "qoder", "glm"):
            if pid not in provs:
                fail("ACP 新建", f"{pid} 没建出来")
            if not any("acp-shellfix.js" in x for x in provs[pid]["command"]):
                fail("ACP shellfix", f"{pid} 没被 shellfix 包：{provs[pid]['command']}")
        qc = provs["qoder"]["command"]
        if not any("acp-inbox.js" in x for x in qc):
            fail("ACP inbox", f"qoder 没被 inbox 包：{qc}")
        i_sf = next(i for i, x in enumerate(qc) if "acp-shellfix.js" in x)
        i_ib = next(i for i, x in enumerate(qc) if "acp-inbox.js" in x)
        if not i_sf < i_ib:
            fail("ACP 层级", f"inbox 应在 shellfix 内层：{qc}")
        if not any("kimi-code" in x for x in provs["kimi"]["command"]):
            fail("ACP 配方", f"kimi 的真实命令丢了：{provs['kimi']['command']}")
        if provs["kimi"].get("enabled") is not True:
            fail("ACP 启用", "kimi 应该是启用状态")
        if provs["glm"]["env"].get("Z_AI_API_KEY") != "TEST":
            fail("ACP env", f"glm 的 key 没写进去：{provs['glm'].get('env')}")
        print("ok  空配置从配方长出 3 个 ACP，shellfix 全包、inbox 只包 qoder")

        # 7b. 缺必填 key 的 provider 必须落成 enabled=false。
        #     启用它等于给用户一个"看着在、一调用就炸"的 agent；不启用才是可诊断的状态。
        (sandbox / "config.json").write_text(
            json.dumps({"agents": {"providers": {}}}, indent=2) + "\n",
            encoding="utf-8", newline="\n",
        )
        actions.remove_acp_providers(None, silent)
        actions.add_acp_providers(["glm"], log=silent)  # 不传 Z_AI_API_KEY
        gp = providers().get("glm") or {}
        if gp.get("enabled") is not False:
            fail("缺必填项", f"没给 key 却启用了：{gp.get('enabled')}")
        print("ok  缺必填 env 的 provider 建成未启用，而不是一个坏 agent")

        # 7c. 用户自己已有的同名 provider：只补我们缺的 env，**绝不覆盖他的 command**。
        #     这条护的是"在别人机器上跑"最坏的一种事故 —— 把人家调好的接线改掉。
        (sandbox / "config.json").write_text(
            json.dumps({"agents": {"providers": {}}}, indent=2) + "\n",
            encoding="utf-8", newline="\n",
        )
        actions.remove_acp_providers(None, silent)
        hand = ["node", "/user/own/kimi.js", "acp"]
        cur = providers()
        cur["kimi"] = {"extends": "acp", "command": hand}
        fresh_cfg = {"agents": {"providers": cur}}
        (sandbox / "config.json").write_text(
            json.dumps(fresh_cfg, indent=2) + "\n", encoding="utf-8", newline="\n"
        )
        actions.add_acp_providers(["kimi"], log=silent)
        kp = providers()["kimi"]
        if kp["command"] != hand:
            fail("不覆盖用户配置", f"原有的 command 被配方盖掉：{kp['command']}")
        if (actions.load_ledger().get("acp", {}).get("kimi") or {}).get("created"):
            fail("台账 created 判定", "用户已有的 provider 被误记成安装器新建，卸载会整条删掉")
        print("ok  已存在的 provider 不动 command，也不被误记为新建")

        # 8. 全卸回空
        actions.uninstall_many([shellfix, inbox], silent)
        actions.remove_acp_providers(None, silent)
        if providers():
            fail("ACP 卸载", f"还剩 {list(providers())}")
        if actions.load_ledger().get("acp"):
            fail("ACP 台账", "acp 台账没清")
        print("ok  ACP 全卸后回到空配置")

    finally:
        shutil.rmtree(sandbox, ignore_errors=True)

    print("\nPASS  沙盒端到端全绿（未触碰真实 ~/.paseo）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
