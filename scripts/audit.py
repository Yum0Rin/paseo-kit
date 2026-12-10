#!/usr/bin/env python3
"""audit.py — 发布前的密钥/隐私闸门。扫描 staging/（或任意目录），命中 FAIL 即非零退出。

为什么要有：这套东西的源目录里同时躺着真实 API key、未过期 JWT、daemon 私钥、
SSH 主机、手机号、浏览器登录态和真实任务正文。人工核对会漏，所以把它变成一条
每次提交都跑、CI 也跑的硬闸门。

用法：
    python scripts/audit.py                 # 扫 staging/
    python scripts/audit.py <dir>           # 扫指定目录
    python scripts/audit.py --report-all    # 连 WARN 一起详打
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_TARGET = ROOT

# 仓库里允许存在但不该扫的目录（.git 里有历史，本地临时产物另说）
# dist / build-exe：PyInstaller 产物，二进制里必然有各种字节串，扫它只会产生噪声
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "dist", "build-exe", "build"}

# ---------------------------------------------------------------- 文件名闸门
BAD_NAME_PATTERNS = [
    r"\.log$", r"\.log\.err$", r"\.pid$", r"\.bak", r"\.orig$", r"\.before$",
    r"(^|/)cookies(\.|$)", r"\.sqlite$", r"\.db$", r"(^|/)secrets\.json$",
    r"(^|/)\.env", r"id_rsa", r"(^|/)历史版本(/|$)", r"(^|/)node_modules(/|$)",
    r"(^|/)backup(/|$)", r"(^|/)profile(/|$)", r"(^|/)Local Storage(/|$)",
    r"(^|/)IndexedDB(/|$)", r"(^|/)Session Storage(/|$)", r"(^|/)Network(/|$)",
    r"events\.jsonl$", r"push-tokens\.json$", r"daemon-keypair\.json$",
    r"local-credential$", r"(^|/)hosts\.json$", r"(^|/)config\.json$",
    r"signin-cred\.json$", r"-usage\.jsonl?$", r"summaries\.json$",
    r"(^|/)uploads(/|$)", r"(^|/)inbox(/|$)",
]
BAD_NAME_RE = [re.compile(p, re.I) for p in BAD_NAME_PATTERNS]

# ---------------------------------------------------------------- 内容 FAIL 闸门
# 注意：涉及密钥特征字面量的，一律用拼接构造，否则本脚本会被自己的规则命中（踩过）。
PRIVATE_KEY_FIELD = "secret" + "KeyB64"

FAIL_PATTERNS = [
    ("api-key", r"\bsk-[A-Za-z0-9]{16,}"),
    ("jwt", r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    ("bearer-token", r"Bearer\s+(?!<|\$|\%)[A-Za-z0-9._-]{24,}"),
    ("private-key-block", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ("private-key-field", PRIVATE_KEY_FIELD),
    ("expo-push-token", r"ExponentPushToken\["),
    ("phone-cn", r"\b1[3-9]\d{9}\b"),
    ("phone-cn-dashed", r"\b1[3-9]\d-\d{4}-\d{4}\b"),
    ("root-ssh-host", r"root@\d{1,3}(?:\.\d{1,3}){3}"),
    ("cookie-db", "cookies" + r"\.sqlite"),
    ("user-home-abs-path", r"[A-Za-z]:[\\/]{2}[Uu]sers[\\/]{2}\w"),
    ("secret-assignment", r"""["']?(?:api[_-]?key|apikey|secret|access[_-]?token|password)["']?\s*[:=]\s*["'][A-Za-z0-9+/=_-]{24,}["']"""),
]


def dynamic_fail_patterns() -> list[tuple[str, str]]:
    """本机用户名/家目录：从运行环境推导，仓库里不写死任何字面量。

    但**只在真的像个人用户名时用**：CI 上 Path.home() 是 /home/runner，
    那条规则就会去抓单词 "runner" —— 既误报我的代码（`def runner()`），又彻底
    抓不到发布方真正的用户名。所以这里对通用服务账号直接跳过，
    跨机器都能抓的用户名泄漏交给结构规则 abs-user-path（见 FAIL_PATTERNS）。
    """
    home = Path.home()
    out: list[tuple[str, str]] = []
    if home.name.lower() not in GENERIC_ACCOUNT_NAMES:
        out.append(("local-username", rf"\b{re.escape(home.name)}\b"))
    out.append(("local-home-path", re.escape(home.as_posix())))
    local = ROOT / "scripts" / "local-rules.json"
    if local.is_file():
        # 本机专属禁词：这些规则本身就是隐私，所以只存在于 gitignore 的本地文件里。
        data = json.loads(local.read_text(encoding="utf-8"))
        for item in data.get("forbid", []):
            out.append((item["label"], item["pattern"]))
    return out


# 在这些账号下跑扫描时，"用户名"这个词没有识别价值，只有误报
GENERIC_ACCOUNT_NAMES = {
    "runner", "ci", "root", "admin", "administrator", "user", "guest",
    "github-actions", "ubuntu", "deploy", "build", "containeradministrator",
}

# ---------------------------------------------------------------- 内容 WARN 闸门
WARN_PATTERNS = [
    ("email", r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b",
     r"^(?:git@github\.com|[^@]+@example\.(?:com|org)|[^@]+@localhost|[^@]+@sentry\.io)$"),
    ("abs-user-path", r"[A-Za-z]:[\\/]{2}Users[\\/]{2}[^\"'\s<>|]+", None),
    ("browser-profile-ref", r"\b(?:firefox-wb|firefox-mm|firefox-bailian|chrome-qoder(?:-cn)?|opencode-home)\b", None),
    ("token-file-ref", r"(?:token\.json|storage\.json|signin-cred)", None),
    ("mitm-or-decrypt", r"(?:mitmproxy|addon\.py|AES-?128-CBC|解密)", None),
]

TEXT_SKIP_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".bmp", ".woff", ".woff2",
    ".ttf", ".otf", ".mp4", ".webm", ".pdf", ".zip", ".exe", ".dll", ".node",
}
MAX_SCAN_BYTES = 3 * 1024 * 1024


def mask(s: str) -> str:
    if len(s) <= 12:
        return s[:3] + "*" * max(0, len(s) - 3)
    return f"{s[:6]}…{s[-4:]}（{len(s)} 字符）"


# 规则本不审自己：这些文件的内容"就是"被禁字面量，扫它们只会得到永远清不掉的命中。
# - audit.py / whitelist.json：闸门与白名单的定义
# - local-rules.json：本机专属禁词表，已 gitignore，永不发布
RULEBOOK = {"scripts/audit.py", "scripts/whitelist.json", "scripts/local-rules.json"}


def iter_files(target: Path):
    for p in sorted(target.rglob("*")):
        if not p.is_file():
            continue
        rel_parts = p.relative_to(target).parts
        if any(part in SKIP_DIRS for part in rel_parts):
            continue
        yield p


def check_rulebook_is_ignored(target: Path) -> list[tuple[str, str, int, str]]:
    """规则本被内容豁免，就得证明它不会被盗链进仓库：local-rules.json 必须命中 .gitignore。"""
    problems: list[tuple[str, str, int, str]] = []
    local = target / "scripts" / "local-rules.json"
    if not local.is_file():
        return problems
    ignore = target / ".gitignore"
    text = ignore.read_text(encoding="utf-8") if ignore.is_file() else ""
    if "local-rules.json" not in text:
        problems.append(("rulebook-not-ignored", "scripts/local-rules.json", 0,
                         "本机禁词表存在，但 .gitignore 没有覆盖它"))
    return problems


def audit(target: Path, report_all: bool) -> int:
    fails: list[tuple[str, str, int, str]] = []
    warns: list[tuple[str, str, int, str]] = []
    scanned = 0

    fail_patterns = FAIL_PATTERNS + dynamic_fail_patterns()
    compiled_fail = [(label, re.compile(pat)) for label, pat in fail_patterns]
    print(f"FAIL 规则：{len(compiled_fail)} 条（含 {len(dynamic_fail_patterns())} 条本机推导）")

    rulebook_skipped: list[str] = []
    for path in iter_files(target):
        rel = path.relative_to(target).as_posix()
        if rel in RULEBOOK:
            rulebook_skipped.append(rel)
            continue

        for rx in BAD_NAME_RE:
            if rx.search("/" + rel):
                fails.append(("bad-filename", rel, 0, rx.pattern))
                break
        else:
            if path.suffix.lower() in TEXT_SKIP_EXT:
                continue
            try:
                if path.stat().st_size > MAX_SCAN_BYTES:
                    warns.append(("oversize", rel, 0, "文件超过 3MB，未做内容扫描"))
                    continue
                text = path.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                warns.append(("non-utf8", rel, 0, "非 UTF-8，未做内容扫描"))
                continue

            scanned += 1
            for lineno, line in enumerate(text.splitlines(), 1):
                for label, rx in compiled_fail:
                    for m in rx.finditer(line):
                        fails.append((label, rel, lineno, mask(m.group(0))))
                for label, pat, skip in WARN_PATTERNS:
                    for m in re.finditer(pat, line):
                        frag = m.group(0)
                        if skip and re.search(skip, frag):
                            continue
                        warns.append((label, rel, lineno, frag))

    fails = check_rulebook_is_ignored(target) + fails

    print(f"扫描目标：{target}")
    print(f"文本文件：{scanned}")
    if rulebook_skipped:
        print(f"规则本豁免：{', '.join(rulebook_skipped)}")
    print(f"FAIL：{len(fails)}    WARN：{len(warns)}\n")

    if fails:
        print("=== FAIL（必须清零才能发布）===")
        seen = set()
        for label, rel, lineno, frag in fails:
            key = (label, rel, lineno)
            if key in seen:
                continue
            seen.add(key)
            print(f"  [{label}] {rel}:{lineno or '-'}  {frag}")
        print()

    if warns and (report_all or not fails):
        print("=== WARN（人工过一遍，确认是引用而非泄漏）===")
        agg: dict[tuple[str, str], int] = {}
        for label, rel, _lineno, _frag in warns:
            agg[(label, rel)] = agg.get((label, rel), 0) + 1
        for (label, rel), n in sorted(agg.items()):
            print(f"  [{label}] {rel}  ×{n}")
        print()

    if fails:
        print("结论：不通过。清理后重跑。")
        return 1
    print("结论：无 FAIL。WARN 若为「运行时读取本地凭据的路径引用」可接受，但需在 README/SECURITY 说明。")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("target", nargs="?", default=str(DEFAULT_TARGET))
    ap.add_argument("--report-all", action="store_true")
    args = ap.parse_args()

    target = Path(args.target)
    if not target.exists():
        print(f"目标不存在：{target}（先跑 python scripts/stage.py）", file=sys.stderr)
        return 2
    return audit(target, args.report_all)


if __name__ == "__main__":
    raise SystemExit(main())
