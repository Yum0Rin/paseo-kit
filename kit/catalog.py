"""模块目录：读 modules/*/module.json，判定装没装、能不能装。

安装器不认具体模块名，加模块 = 加一个目录 + 一份 module.json。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from . import env

REPO_ROOT = Path(__file__).resolve().parent.parent
MODULES_DIR = REPO_ROOT / "modules"


@dataclass
class Module:
    id: str
    name: str
    desc: str
    kind: str
    requires: dict
    spec: dict
    path: Path
    installed: bool = False
    problems: list[str] = field(default_factory=list)

    @property
    def payload(self) -> Path:
        return self.path / "src"

    @property
    def install(self) -> dict:
        return self.spec.get("install", {})

    @property
    def uninstall(self) -> dict:
        return self.spec.get("uninstall", {})

    @property
    def verify(self) -> dict:
        return self.spec.get("verify", {})

    @property
    def notes(self) -> str:
        return self.spec.get("notes", "")

    @property
    def selectable_providers(self) -> bool:
        """wrapProviders.ids == "select" 时，GUI 需要让用户挑 provider。"""
        wp = self.install.get("wrapProviders")
        return bool(wp) and wp.get("ids") == "select"


def _check_requires(requires: dict) -> list[str]:
    problems: list[str] = []
    if requires.get("node") and not env.find_tool("node"):
        problems.append("需要 node，但 PATH 里找不到")
    if requires.get("python") and not env.find_tool("python"):
        problems.append("需要 python，但 PATH 里找不到")
    if requires.get("os") and not any(
        (w and env.is_windows()) for w in requires["os"]
    ):
        problems.append(f"只支持 {requires['os']}，当前平台不适用")
    return problems


def discover(modules_dir: Path = MODULES_DIR) -> list[Module]:
    from . import actions

    out: list[Module] = []
    for mf in sorted(modules_dir.glob("*/module.json")):
        import json

        spec = json.loads(mf.read_text(encoding="utf-8"))
        mod = Module(
            id=spec["id"],
            name=spec.get("name", spec["id"]),
            desc=spec.get("desc", ""),
            kind=spec.get("kind", "plugin"),
            requires=spec.get("requires", {}),
            spec=spec,
            path=mf.parent,
            problems=_check_requires(spec.get("requires", {})),
        )
        if not mod.payload.is_dir():
            mod.problems.append("缺少 src/ 载荷，先跑 python scripts/stage.py")
        mod.installed = actions.is_installed(mod.id)
        out.append(mod)
    return out
