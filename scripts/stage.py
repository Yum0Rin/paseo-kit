#!/usr/bin/env python3
"""stage.py — 按白名单把本机源码复制进 modules/<id>/src/，同时做内容脱敏。

设计原则：白名单制（只有 include 命中的文件才进仓库），而不是 .gitignore 黑名单。
原因是敏感文件种类太杂（*.log、带时间戳的 .bak、历史版本/、浏览器 profile、
events.jsonl 里的真实任务正文），靠排除规则必然漏，靠包含规则可以证明"没列出来的就没有"。

只重写 modules/<id>/src/，不动 module.json 等人工撰写的文件。

用法：
    python scripts/stage.py            # 重新生成各模块 src/
    python scripts/stage.py --dry-run  # 只报告将复制哪些文件，不落盘
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WHITELIST = ROOT / "scripts" / "whitelist.json"
HOME = Path.home().as_posix()

BINARY_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".bmp",
    ".woff", ".woff2", ".ttf", ".otf", ".mp4", ".webm", ".gifv",
    ".sqlite", ".db", ".pdf", ".zip", ".exe", ".dll",
}
MAX_TEXT_BYTES = 2 * 1024 * 1024


def matches(rel: str, pat: str) -> bool:
    """相对路径 glob 匹配。支持 'dir/**' 前缀语义。"""
    rel = rel.replace("\\", "/")
    pat = pat.replace("\\", "/")
    if pat.endswith("/**"):
        prefix = pat[:-3].rstrip("/")
        return rel == prefix or rel.startswith(prefix + "/")
    if "/" in pat:
        return fnmatch.fnmatch(rel, pat)
    return fnmatch.fnmatch(rel.rsplit("/", 1)[-1], pat)


def selected(rel: str, includes: list[str], excludes: list[str]) -> bool:
    if any(matches(rel, p) for p in excludes):
        return False
    return any(matches(rel, p) for p in includes)


def scrub(text: str, rules: list[dict]) -> tuple[str, dict[str, int]]:
    hits: dict[str, int] = {}
    for rule in rules:
        flags = re.IGNORECASE if "i" in rule.get("flags", "") else 0
        pattern = re.compile(rule["pattern"], flags)
        text, n = pattern.subn(rule["replace"], text)
        if n:
            hits[rule["label"]] = hits.get(rule["label"], 0) + n
    return text, hits


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def expand(path_str: str) -> str:
    return path_str.replace("${HOME}", HOME)


def build_rules(cfg_rules: list[dict]) -> list[dict]:
    """家目录/用户名由本机推导，仓库里不留字面量；个人 PII 规则来自 local-rules.json。

    local-rules.json 已 gitignore：它的内容本身就是隐私（手机号、邮箱），
    把"要删什么"写进公开仓库等于把隐私换了个地方放。
    """
    home = Path.home()
    user = home.name
    rules = [
        {
            "label": "windows-home-path",
            "pattern": re.escape(f"{home.drive}\\Users\\{user}") if home.drive else re.escape(str(home)),
            "replace": "${HOME}",
            "flags": "i",
        },
        {
            "label": "posix-home-path",
            "pattern": re.escape(home.as_posix()),
            "replace": "${HOME}",
            "flags": "i",
        },
        {
            "label": "username",
            "pattern": rf"\b{re.escape(user)}\b",
            "replace": "<user>",
        },
    ]
    rules.extend(cfg_rules)

    local = ROOT / "scripts" / "local-rules.json"
    if local.is_file():
        extra = json.loads(local.read_text(encoding="utf-8"))
        rules.extend(extra.get("scrub", []))
        print(f"[local] 已加载 {len(extra.get('scrub', []))} 条本机专属脱敏规则")
    else:
        print("[local] 未找到 scripts/local-rules.json，跳过 PII 专项脱敏（仅做家目录/用户名脱敏）")
    return rules


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    cfg = json.loads(WHITELIST.read_text(encoding="utf-8"))
    rules = build_rules(cfg["scrub"])

    manifest: dict = {"modules": {}, "skipped": {}, "scrubTotals": {}}
    total_files = 0
    warnings: list[str] = []

    for mod in cfg["modules"]:
        mid = mod["id"]
        if not mod.get("enabled", True):
            manifest["skipped"][mid] = mod.get("_disabledReason", "enabled=false")
            print(f"[skip] {mid}: {manifest['skipped'][mid]}")
            continue

        src = Path(expand(mod["src"]))
        if not src.is_dir():
            warnings.append(f"源目录不存在：{mid} -> {src}")
            continue

        payload = ROOT / "modules" / mid / "src"
        if payload.exists() and not args.dry_run:
            shutil.rmtree(payload)

        includes = mod.get("include", [])
        excludes = mod.get("exclude", [])
        files: list[dict] = []

        for path in sorted(src.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(src).as_posix()
            if not selected(rel, includes, excludes):
                continue

            data = path.read_bytes()
            if path.suffix.lower() in BINARY_EXT:
                out = data
                hits: dict[str, int] = {}
            else:
                if len(data) > MAX_TEXT_BYTES:
                    warnings.append(f"文本文件过大，跳过：{mid}/{rel}")
                    continue
                try:
                    text = data.decode("utf-8")
                except UnicodeDecodeError:
                    warnings.append(f"非 UTF-8 文本，跳过：{mid}/{rel}")
                    continue
                text, hits = scrub(text, rules)
                out = text.encode("utf-8")

            dest = payload / rel
            if not args.dry_run:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(out)

            for label, n in hits.items():
                manifest["scrubTotals"][label] = manifest["scrubTotals"].get(label, 0) + n
            files.append({
                "path": rel,
                "bytes": len(out),
                "sha256": sha256(out),
                "scrub": hits,
            })
            total_files += 1

        manifest["modules"][mid] = {
            "source": mod["src"],
            "count": len(files),
            "files": files,
        }
        print(f"[ok]   {mid}: {len(files)} 个文件")

    if not args.dry_run:
        modules_dir = ROOT / "modules"
        modules_dir.mkdir(parents=True, exist_ok=True)
        (modules_dir / ".staging-manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    print(f"\n合计 {total_files} 个文件 -> {ROOT / 'modules' if not args.dry_run else '(dry-run)'}")
    if manifest["scrubTotals"]:
        print("脱敏命中统计：")
        for label, n in sorted(manifest["scrubTotals"].items(), key=lambda x: -x[1]):
            print(f"  {label:20s} {n}")
    for w in warnings:
        print(f"[warn] {w}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
