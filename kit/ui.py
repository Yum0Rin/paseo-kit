"""CustomTkinter 图形界面：勾选模块 → 安装 / 卸载 / 自检 / 回滚。

长任务一律丢到线程里跑，日志走 queue，避免界面在 copytree 或 paseo reload 时假死。
"""

from __future__ import annotations

import queue
import threading
import tkinter as tk
from pathlib import Path

import customtkinter as ctk

from . import actions, catalog, config, env

ctk.set_appearance_mode("dark")
ctk.set_default_color_theme("blue")

ROW_H = 58


class App(ctk.CTk):
    def __init__(self) -> None:
        super().__init__()
        self.title("paseo-kit 安装器")
        self.geometry("1040x680")
        self.minsize(880, 560)

        self.modules: list[catalog.Module] = []
        self.vars: dict[str, tk.BooleanVar] = {}
        self.rows: dict[str, ctk.CTkFrame] = {}
        self.provider_vars: dict[str, dict[str, tk.BooleanVar]] = {}
        self.selected: catalog.Module | None = None
        self.busy = False
        # Tk 不是线程安全的：工作线程只往队列里投递闭包，落到主线程再执行
        self.q: queue.Queue = queue.Queue()

        self._build_shell()
        self.refresh()
        self.after(80, self._drain)

    # ---------------------------------------------------------------- 布局
    def _build_shell(self) -> None:
        top = ctk.CTkFrame(self, corner_radius=0)
        top.pack(fill="x", padx=16, pady=(14, 6))
        ctk.CTkLabel(top, text="paseo-kit 安装器", font=ctk.CTkFont(size=20, weight="bold")).pack(side="left")
        self.env_label = ctk.CTkLabel(top, text="", text_color="gray70")
        self.env_label.pack(side="right")

        body = ctk.CTkFrame(self, corner_radius=0, fg_color="transparent")
        body.pack(fill="both", expand=True, padx=16)

        left = ctk.CTkFrame(body)
        left.pack(side="left", fill="y", padx=(0, 10))
        ctk.CTkLabel(left, text="模块", font=ctk.CTkFont(size=14, weight="bold")).pack(anchor="w", padx=12, pady=(10, 4))
        self.module_list = ctk.CTkScrollableFrame(left, width=430)
        self.module_list.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        right = ctk.CTkFrame(body)
        right.pack(side="left", fill="both", expand=True)
        self.detail = ctk.CTkLabel(right, text="选一个模块看说明", justify="left", anchor="nw", wraplength=520)
        self.detail.pack(fill="both", expand=True, padx=14, pady=12)

        self.provider_box = ctk.CTkFrame(right)
        self.provider_box.pack(fill="x", padx=14, pady=(0, 8))

        self.log = ctk.CTkTextbox(self, height=170, font=ctk.CTkFont(family="Consolas", size=12))
        self.log.pack(fill="x", padx=16, pady=(6, 4))
        self.log.configure(state="disabled")

        bar = ctk.CTkFrame(self, corner_radius=0, fg_color="transparent")
        bar.pack(fill="x", padx=16, pady=(0, 14))
        self.btn_install = ctk.CTkButton(bar, text="安装所选", width=120, command=self.install_selected)
        self.btn_install.pack(side="left")
        self.btn_uninstall = ctk.CTkButton(bar, text="卸载所选", width=120, fg_color="#7a3b3b", hover_color="#8f4646", command=self.uninstall_selected)
        self.btn_uninstall.pack(side="left", padx=8)
        ctk.CTkButton(bar, text="刷新", width=80, fg_color="transparent", border_width=1, command=self.refresh).pack(side="left")
        ctk.CTkButton(bar, text="回滚到上一个安装前状态", width=190, fg_color="transparent", border_width=1, command=self.rollback_last).pack(side="right")

        self.status = ctk.CTkLabel(self, text="", text_color="gray65")
        self.status.pack(fill="x", padx=18, pady=(0, 8))

    # ---------------------------------------------------------------- 列表
    def refresh(self) -> None:
        self.modules = catalog.discover()
        for widget in self.module_list.winfo_children():
            widget.destroy()
        self.vars.clear()
        self.rows.clear()

        for mod in self.modules:
            frame = ctk.CTkFrame(self.module_list, corner_radius=8)
            frame.pack(fill="x", pady=4, padx=2)
            var = tk.BooleanVar(value=mod.installed)
            self.vars[mod.id] = var
            box = ctk.CTkCheckBox(frame, text="", variable=var, width=24, command=lambda m=mod: self.show(m))
            box.pack(side="left", padx=(12, 0), pady=12)
            col = ctk.CTkFrame(frame, fg_color="transparent")
            col.pack(side="left", fill="x", expand=True, padx=6, pady=8)
            badge = "已装" if mod.installed else ("不可用" if mod.problems else "可安装")
            color = "#3f8f4f" if mod.installed else ("#b5651d" if mod.problems else "gray60")
            head = ctk.CTkLabel(col, text=f"{mod.name}   ·   {badge}", anchor="w", font=ctk.CTkFont(size=14, weight="bold"))
            head.pack(fill="x")
            head.configure(text_color=("gray10", "gray90"))
            sub = mod.problems[0] if mod.problems else mod.desc
            ctk.CTkLabel(col, text=sub, anchor="w", justify="left", wraplength=330, font=ctk.CTkFont(size=11)).pack(fill="x")
            frame.bind("<Button-1>", lambda _e, m=mod: self.show(m))
            self.rows[mod.id] = frame

        if self.modules:
            self.show(self.modules[0])

        base = f"{env.config_path()}  ·  台账 {env.ledger_path().name}"
        self.env_label.configure(text=f"探测 Paseo 版本中…  ·  {base}")

        def probe() -> None:
            # paseo --version 最坏等 20 秒，不能卡主线程；结果经队列回主线程落字
            ver = env.paseo_version()
            self.q.put(lambda: self.env_label.configure(
                text=f"Paseo {ver or '版本未知'}  ·  {base}"
            ))

        threading.Thread(target=probe, daemon=True).start()

    def show(self, mod: catalog.Module) -> None:
        self.selected = mod
        text = f"{mod.name}\n\n{mod.desc}"
        if mod.notes:
            text += f"\n\n备注：{mod.notes}"
        if mod.problems:
            text += "\n\n⚠ " + "\n⚠ ".join(mod.problems)
        self.detail.configure(text=text)
        self._build_provider_box(mod)

    def _build_provider_box(self, mod: catalog.Module) -> None:
        for widget in self.provider_box.winfo_children():
            widget.destroy()
        self.provider_vars.pop(mod.id, None)
        if not mod.selectable_providers:
            self.provider_box.pack_forget()
            return

        wp = mod.install["wrapProviders"]
        ctk.CTkLabel(
            self.provider_box,
            text=wp.get("selectHint", "选择生效的 provider："),
            font=ctk.CTkFont(size=12, weight="bold"),
        ).pack(anchor="w", padx=10, pady=(8, 2))
        try:
            ids = config.acp_provider_ids(config.load())
        except config.ConfigError as exc:
            ctk.CTkLabel(self.provider_box, text=str(exc), text_color="#b5651d").pack(anchor="w", padx=10, pady=(0, 8))
            return
        vars_ = {}
        for pid in ids:
            var = tk.BooleanVar(value=True)
            vars_[pid] = var
            ctk.CTkCheckBox(self.provider_box, text=pid, variable=var).pack(anchor="w", padx=18, pady=1)
        self.provider_vars[mod.id] = vars_
        self.provider_box.pack(fill="x", padx=14, pady=(0, 8))

    def _drain(self) -> None:
        try:
            while True:
                self.q.get_nowait()()
        except queue.Empty:
            pass
        self.after(80, self._drain)

    # ---------------------------------------------------------------- 动作
    def _log(self, msg: str) -> None:
        self.log.configure(state="normal")
        self.log.insert("end", msg + "\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def _ask(self, msg: str) -> None:
        """工作线程调用的日志入口：投递到主线程再写。"""
        self.q.put(lambda: self._log(msg))

    def _set_busy(self, busy: bool, note: str = "") -> None:
        self.busy = busy
        state = "disabled" if busy else "normal"
        for btn in (self.btn_install, self.btn_uninstall):
            btn.configure(state=state)
        self.status.configure(text=note)

    def install_selected(self) -> None:
        targets = [m for m in self.modules if self.vars[m.id].get() and not m.installed and not m.problems]
        if not targets:
            self._set_busy(False, "没有需要安装的新模块（已装的取消勾选可重看）")
            return
        self._run_async("安装", targets)

    def uninstall_selected(self) -> None:
        targets = [m for m in self.modules if self.vars[m.id].get() and m.installed]
        if not targets:
            self._set_busy(False, "没有可卸载的模块（卸载按钮只处理勾上的已装模块）")
            return
        self._run_async("卸载", targets, uninstall=True)

    def rollback_last(self) -> None:
        items = actions.backups()
        if not items:
            self._set_busy(False, "还没有安装器产生的备份")
            return
        self._spawn("回滚", lambda: actions.restore_backup(items[0], self._ask))

    def _run_async(self, label: str, targets: list[catalog.Module], uninstall: bool = False) -> None:
        # 勾选状态必须在主线程读：tk.BooleanVar.get() 跨线程会抛
        # "main thread is not in main loop"（曾经放进 work() 里，安装一按下就失败）
        picked = {m.id: (self._picked(m.id) or None) for m in targets}

        def work() -> None:
            for mod in targets:
                self._ask(f"—— {label} {mod.name}")
                if uninstall:
                    actions.uninstall_many(targets, self._ask)
                else:
                    for mod in targets:
                        actions.install(mod, picked[mod.id], self._ask)

        self._spawn(label, work)

    def _picked(self, module_id: str) -> list[str]:
        return [pid for pid, var in self.provider_vars.get(module_id, {}).items() if var.get()]

    def _spawn(self, label: str, work) -> None:
        if self.busy:
            return
        self._set_busy(True, f"{label}中…")
        self._log(f"[{actions.now()}] 开始{label}")

        def runner() -> None:
            try:
                work()
            except Exception as exc:  # noqa: BLE001
                self._ask(f"出错：{exc}")
            finally:
                self.q.put(self._finish)

        threading.Thread(target=runner, daemon=True).start()

    def _finish(self) -> None:
        self._log("完成，刷新列表")
        self._set_busy(False, "")
        self.refresh()


def main() -> None:
    App().mainloop()
