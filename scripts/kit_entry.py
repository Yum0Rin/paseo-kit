"""PyInstaller 入口：双击 = 图形界面，带参数 = 命令行。

打包命令见 scripts/build-exe.ps1。
"""

from __future__ import annotations

import os
import sys
import traceback
from pathlib import Path


def _write_crash() -> None:
    """--windowed 下没有控制台，异常必须落到文件，否则双击闪退查不出原因。"""
    try:
        p = Path(os.environ.get("TEMP", ".")) / "paseo-kit-crash.log"
        p.write_text(traceback.format_exc(), encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass


if __name__ == "__main__":
    try:
        from kit.__main__ import main

        sys.exit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except BaseException:  # noqa: BLE001
        _write_crash()
        raise
