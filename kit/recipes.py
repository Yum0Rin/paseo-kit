"""ACP provider 配方：把 providers.json 编译成可以直接写进 config.json 的接线。

安装器本身不懂任何具体厂商 —— 加一个 ACP provider = 往 providers.json 里加一条。
launch 只描述"真实 CLI 怎么启动"，要不要套 shellfix / inbox 由安装动作决定。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from . import env

PROVIDERS_FILE = Path(__file__).resolve().parent / "providers.json"


class RecipeError(RuntimeError):
    pass


@dataclass
class Status:
    level: str  # ready | needs-install | needs-client | needs-tool
    detail: str = ""
    fix: str = ""  # 缺什么时给用户复制的命令

    @property
    def ok(self) -> bool:
        return self.level == "ready"


@dataclass
class Recipe:
    id: str
    label: str
    vendor: str
    desc: str
    launch: dict
    env_spec: dict
    login: dict
    portable: bool = True
    recommend: bool = False
    inbox: bool = False
    warning: str = ""
    official: bool = True
    raw: dict = field(default_factory=dict)

    # ---------- 依赖状态 ----------

    def status(self) -> Status:
        if not env.find_tool("node"):
            return Status("needs-tool", "PATH 里找不到 node", "去 https://nodejs.org 装 LTS 版")
        t = self.launch["type"]
        if t == "npx":
            if env.npx_invoker() is None:
                return Status("needs-tool", "找不到 npx", "装好 Node 后 npx 会一起装上")
            return Status("ready", "首次启动会联网下载，约几十秒")
        if t == "global":
            if self._global_bin():
                return Status("ready")
            return Status(
                "needs-install",
                f"缺全局命令 {self.launch['bin']}",
                f"npm i -g {self.launch['npm']}",
            )
        if t == "path":
            if self._path_bin():
                return Status("ready")
            return Status(
                "needs-client" if not self.portable else "needs-install",
                f"没在预期位置找到 {self.launch['candidates'][0]}",
                "先装官方客户端" if not self.portable else "",
            )
        if t == "node-script":
            p = Path(env.expand(self.launch["script"]))
            if p.is_file():
                return Status("ready")
            return Status("needs-client", f"找不到桥接脚本 {p}", "需先装对应厂商客户端")
        return Status("needs-client", f"未知的 launch 类型 {t}")

    def _global_bin(self) -> str | None:
        bin_name = self.launch["bin"]
        found = env.find_tool(bin_name)
        if found:
            return found
        # npm 全局目录里的可执行文件布局在 Windows 上不止一种：
        #   <prefix>/<bin>.cmd
        #   <prefix>/node_modules/<pkg>/bin/<bin>   （无扩展名的 node 脚本）
        if env.is_windows():
            prefix = Path(env._env_dir("APPDATA")) / "npm"
            for cand in (prefix / f"{bin_name}.cmd", prefix / f"{bin_name}"):
                if cand.is_file():
                    return cand.as_posix()
            pkg = self.launch.get("npm", "")
            nested = prefix / "node_modules" / pkg / "bin" / bin_name
            if nested.is_file():
                return nested.as_posix()
        return None

    def _path_bin(self) -> str | None:
        for cand in self.launch.get("candidates", []):
            p = Path(env.expand(cand))
            if p.is_file():
                return p.as_posix()
        return None

    # ---------- 编译 ----------

    def build_command(self) -> list[str]:
        """真实 CLI 的 argv（**不含** shellfix / inbox 包装）。"""
        t = self.launch["type"]
        args = list(self.launch.get("args", []))

        if t == "npx":
            inv = env.npx_invoker()
            if inv is None:
                raise RecipeError("找不到 npx")
            pkg = self.launch["package"]
            bin_name = self.launch.get("bin") or ""
            # 有 bin 用 -p 指定包再点 bin；没 bin 直接让 npx 跑这个包
            if bin_name:
                return [*inv, "-y", "-p", pkg, bin_name, *args]
            return [*inv, "-y", pkg, *args]

        if t == "global":
            exe = self._global_bin()
            if not exe:
                raise RecipeError(
                    f"缺 {self.launch['bin']}，先执行：npm i -g {self.launch['npm']}"
                )
            return [exe, *args]

        if t == "path":
            exe = self._path_bin()
            if not exe:
                raise RecipeError(f"找不到可执行文件：{self.launch['candidates'][0]}")
            return [exe, *args]

        if t == "node-script":
            script = Path(env.expand(self.launch["script"]))
            if not script.is_file():
                raise RecipeError(f"找不到脚本：{script}")
            return [env.node_path(), script.as_posix(), *args]

        raise RecipeError(f"未知的 launch 类型 {t}")

    def resolve_env(self, user_values: dict | None = None) -> dict[str, str]:
        """合并默认值与用户输入。secret 项没填就跳过（由调用方提示）。"""
        user_values = user_values or {}
        out: dict[str, str] = {}
        for key, spec in self.env_spec.items():
            val = user_values.get(key)
            if val is None or val == "":
                val = spec.get("default")
            if val is None or val == "":
                continue
            out[key] = env.expand(str(val))
        return out

    def missing_env(self, user_values: dict | None = None) -> list[str]:
        user_values = user_values or {}
        out = []
        for key, spec in self.env_spec.items():
            if not spec.get("required"):
                continue
            val = user_values.get(key) or spec.get("default")
            if not val:
                out.append(key)
        return out

    def login_command(self) -> str | None:
        cmd = self.login.get("command")
        if not cmd:
            return None
        # 登录命令里的 npx 用可读形式（用户要复制到终端），不用 node npx-cli.js
        text = cmd
        if "{NPX}" in text:
            text = text.replace("{NPX}", "npx")
        if "{NODE}" in text:
            text = text.replace("{NODE}", "node")
        pkg = self.launch.get("package")
        if pkg:
            text = text.replace("{package}", pkg)
        bin_name = self.launch.get("bin")
        if bin_name:
            text = text.replace("{bin}", bin_name)
        return env.expand(text)


def load(path: Path = PROVIDERS_FILE) -> list[Recipe]:
    data = json.loads(path.read_text(encoding="utf-8"))
    out: list[Recipe] = []
    for item in data.get("providers", []):
        out.append(
            Recipe(
                id=item["id"],
                label=item.get("label", item["id"]),
                vendor=item.get("vendor", ""),
                desc=item.get("desc", ""),
                launch=item["launch"],
                env_spec=item.get("env", {}),
                login=item.get("login", {}),
                portable=item.get("portable", True),
                recommend=item.get("recommend", False),
                inbox=item.get("inbox", False),
                warning=item.get("warning", ""),
                official=item.get("official", True),
                raw=item,
            )
        )
    return out


def by_id(rid: str) -> Recipe | None:
    return next((r for r in load() if r.id == rid), None)
