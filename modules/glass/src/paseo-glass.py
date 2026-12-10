#!/usr/bin/env python3
"""paseo-glass — 给 Paseo 窗口加整体半透明（Windows 分层窗口）。

原理：给顶层窗口加 WS_EX_LAYERED 扩展样式，再用 SetLayeredWindowAttributes 设整体 alpha，
由 DWM 把窗口和桌面合成。不修改 Paseo 安装包，升级不会被覆盖。

用法：
  python paseo-glass.py --list              # 列出匹配到的窗口
  python paseo-glass.py --alpha 235         # 设为 92% 不透明
  python paseo-glass.py --reset             # 恢复不透明
  python paseo-glass.py --alpha 235 --watch # 常驻，窗口重建后自动重设
"""

import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import time

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
LWA_ALPHA = 0x00000002
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

WNDENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

# 64 位用 ...LongPtrW，32 位只有 ...LongW
_get = getattr(user32, "GetWindowLongPtrW", user32.GetWindowLongW)
_set = getattr(user32, "SetWindowLongPtrW", user32.SetWindowLongW)
_get.restype = ctypes.c_ssize_t
_get.argtypes = [wt.HWND, ctypes.c_int]
_set.restype = ctypes.c_ssize_t
_set.argtypes = [wt.HWND, ctypes.c_int, ctypes.c_ssize_t]

user32.SetLayeredWindowAttributes.restype = wt.BOOL
user32.SetLayeredWindowAttributes.argtypes = [wt.HWND, wt.COLORREF, ctypes.c_ubyte, wt.DWORD]
user32.GetLayeredWindowAttributes.restype = wt.BOOL
user32.GetLayeredWindowAttributes.argtypes = [
    wt.HWND,
    ctypes.POINTER(wt.COLORREF),
    ctypes.POINTER(ctypes.c_ubyte),
    ctypes.POINTER(wt.DWORD),
]
user32.IsWindowVisible.argtypes = [wt.HWND]
user32.GetWindowTextLengthW.argtypes = [wt.HWND]
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.CloseHandle.argtypes = [wt.HANDLE]


def exe_name(hwnd):
    pid = wt.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not handle:
        return None
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value)
        return None
    finally:
        kernel32.CloseHandle(handle)


def title_of(hwnd):
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value


def find_windows(process="Paseo.exe"):
    found = []

    @WNDENUMPROC
    def callback(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        if (exe_name(hwnd) or "").lower() == process.lower():
            found.append((hwnd, title_of(hwnd)))
        return True

    user32.EnumWindows(callback, 0)
    return found


def read_alpha(hwnd):
    """返回 (是否分层, 当前 alpha)；非分层窗口 alpha 记作 255。"""
    style = _get(hwnd, GWL_EXSTYLE)
    if not style & WS_EX_LAYERED:
        return False, 255
    color = wt.COLORREF()
    alpha = ctypes.c_ubyte()
    flags = wt.DWORD()
    if not user32.GetLayeredWindowAttributes(hwnd, ctypes.byref(color), ctypes.byref(alpha), ctypes.byref(flags)):
        return True, None
    return True, alpha.value


def apply_alpha(hwnd, alpha):
    style = _get(hwnd, GWL_EXSTYLE)
    if not style & WS_EX_LAYERED:
        _set(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED)
    if not user32.SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA):
        return False, ctypes.get_last_error()
    return True, 0


def reset(hwnd):
    style = _get(hwnd, GWL_EXSTYLE)
    if style & WS_EX_LAYERED:
        _set(hwnd, GWL_EXSTYLE, style & ~WS_EX_LAYERED)
    return True


def read_config_alpha(default=255):
    """配置文件是唯一真源：手动调、插件调、开机自启都读这一份。"""
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as handle:
            value = json.load(handle).get("alpha", default)
        if isinstance(value, int) and 0 <= value <= 255:
            return value
    except (OSError, ValueError, AttributeError):
        pass
    return default


def write_config_alpha(alpha):
    try:
        with open(CONFIG_PATH, "w", encoding="utf-8") as handle:
            json.dump({"alpha": alpha}, handle)
    except OSError as error:
        print(f"写配置失败：{error}", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description="让 Paseo 窗口整体半透明")
    parser.add_argument("--alpha", type=int, help="0-255，255 为完全不透明；会写入 config.json")
    parser.add_argument("--reset", action="store_true", help="恢复不透明（并把配置写成 255）")
    parser.add_argument("--list", action="store_true", help="只列出窗口和当前状态")
    parser.add_argument("--watch", action="store_true", help="常驻，跟随 config.json 并在窗口重建后重设")
    parser.add_argument("--interval", type=float, default=2.0, help="watch 轮询间隔（秒）")
    args = parser.parse_args()

    if args.alpha is not None and not 0 <= args.alpha <= 255:
        print("--alpha 需要在 0-255 之间", file=sys.stderr)
        return 2

    if args.list:
        windows = find_windows()
        if not windows:
            print("没找到 Paseo 窗口", file=sys.stderr)
            return 1
        print(f"config alpha = {read_config_alpha()}")
        for hwnd, title in windows:
            layered, alpha = read_alpha(hwnd)
            print(f"hwnd=0x{hwnd:X}  layered={layered}  alpha={alpha}  title={title!r}")
        return 0

    if not (args.watch or args.reset or args.alpha is not None):
        parser.print_help()
        return 2

    # 显式参数优先，并落盘；否则跟随配置文件。
    if args.reset:
        write_config_alpha(255)
    elif args.alpha is not None:
        write_config_alpha(args.alpha)

    target = read_config_alpha()

    def apply_target(alpha):
        windows = find_windows()
        if not windows:
            return False
        for hwnd, title in windows:
            if alpha >= 255:
                reset(hwnd)
                print(f"已恢复不透明  hwnd=0x{hwnd:X}  {title!r}")
                continue
            ok, err = apply_alpha(hwnd, alpha)
            layered, actual = read_alpha(hwnd)
            if ok and layered and actual == alpha:
                print(f"已应用 alpha={alpha}  hwnd=0x{hwnd:X}  {title!r}")
            else:
                print(f"失败 hwnd=0x{hwnd:X} err={err} layered={layered} actual={actual}", file=sys.stderr)
        return True

    if not apply_target(target):
        print("没找到 Paseo 窗口（进程名 Paseo.exe，且窗口可见）", file=sys.stderr)
        if not args.watch:
            return 1

    if not args.watch:
        return 0

    print("watch 模式：跟随 config.json，Ctrl+C 退出")
    last = target
    try:
        while True:
            time.sleep(args.interval)
            wanted = read_config_alpha()
            changed = wanted != last
            last = wanted
            for hwnd, title in find_windows():
                layered, actual = read_alpha(hwnd)
                if wanted >= 255:
                    if layered:
                        reset(hwnd)
                        print(f"已恢复不透明  hwnd=0x{hwnd:X}")
                    continue
                if changed or not layered or actual != wanted:
                    apply_alpha(hwnd, wanted)
                    print(f"重新应用 alpha={wanted}  hwnd=0x{hwnd:X}  {title!r}")
    except KeyboardInterrupt:
        print("已退出")
    return 0


if __name__ == "__main__":
    sys.exit(main())
