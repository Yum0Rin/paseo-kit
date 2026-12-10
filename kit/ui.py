"""CustomTkinter 图形界面。

两页：
1. 快速开始 —— 勾选想用的 ACP，一键把 provider 接线、shell 兼容层、图片落盘全装好；
2. 模块 —— 四个插件（任务板、皮肤、用量面板、GitHub 项目）单独装 / 卸 / 自检 / 回滚。

长任务一律丢到线程里跑，日志走 queue，避免界面在 copytree 或 paseo reload 时假死。
Tk 不是线程安全的：所有 tk 变量的读写都只在主线程，工作线程只接收"已经读好的值"。
"""

from __future__ import annotations

import queue
import threading
import tkinter as tk

import customtkinter as ctk

from . import actions, catalog, config, env, recipes

ctk.set_appearance_mode("dark")
ctk.set_default_color_theme("blue")

STATUS_STYLE = {
    "ready": ("就绪", "#3f8f4f"),
    "needs-install": ("待装依赖", "#b5651d"),
    "needs-client": ("需客户端", "#b5651d"),
    "needs-tool": ("缺运行环境", "#a33"),
}


class App(ctk.CTk):
    def __init__(self) -> None:
        super().__init__()
        self.title("paseo-kit 安装器")
        self.geometry("1080x740")
        self.minsize(900, 600)

        self.modules: list[catalog.Module] = []
        self.vars: dict[str, tk.BooleanVar] = {}
        self.provider_vars: dict[str, dict[str, tk.BooleanVar]] = {}
        self.selected: catalog.Module | None = None

        self.acp_recipes: list[recipes.Recipe] = []
        self.acp_verify_labels: dict[str, ctk.CTkLabel] = {}
        self.acp_state: dict[str, dict] = {}
        self.acp_vars: dict[str, tk.BooleanVar] = {}
        self.acp_rows: dict[str, ctk.CTkFrame] = {}
        self.acp_env_entries: dict[str, dict[str, ctk.CTkEntry]] = {}
        self.acp_focus: str | None = None

        self.busy = False
        self.q: queue.Queue = queue.Queue()

        self._build_shell()
        self.refresh_modules()
        self.refresh_acp()
        self.after(80, self._drain)

    # ---------------------------------------------------------------- 布局
    def _build_shell(self) -> None:
        top = ctk.CTkFrame(self, corner_radius=0)
        top.pack(fill="x", padx=16, pady=(12, 4))
        ctk.CTkLabel(
            top, text="paseo-kit", font=ctk.CTkFont(size=20, weight="bold")
        ).pack(side="left")
        ctk.CTkLabel(
            top, text="把 Paseo 的改装装成本机可用的形态", text_color="gray60"
        ).pack(side="left", padx=(8, 0), pady=(4, 0))
        self.env_label = ctk.CTkLabel(top, text="", text_color="gray70")
        self.env_label.pack(side="right")

        self.tabs = ctk.CTkTabview(self)
        self.tabs.pack(fill="both", expand=True, padx=16, pady=(0, 4))
        self.tab_quick = self.tabs.add("快速开始")
        self.tab_mods = self.tabs.add("模块")

        self._build_quick(self.tab_quick)
        self._build_modules(self.tab_mods)

        ctk.CTkLabel(self, text="日志", anchor="w", text_color="gray60").pack(fill="x", padx=18)
        self.log = ctk.CTkTextbox(
            self, height=110, font=ctk.CTkFont(family="Consolas", size=12),
            border_width=1, border_color=("gray70", "gray35"),
        )
        # 让 tab 区吃掉多余高度、日志固定在底部 110px，否则底部留一大块死白
        self.log.pack(fill="x", padx=16, pady=(0, 2))
        self.log.configure(state="disabled")

        self.status = ctk.CTkLabel(self, text="", text_color="gray65")
        self.status.pack(fill="x", padx=18, pady=(0, 10))

    # ---------------- 快速开始 ----------------
    def _build_quick(self, host: ctk.CTkFrame) -> None:
        intro = ctk.CTkLabel(
            host,
            text="勾选想用的 AI 编程工具（ACP），点「一键装配」即可。"
            "装完后在 Paseo 里就多出这些 agent；首次使用按提示登录一次。",
            justify="left",
            anchor="w",
            wraplength=1040,
            text_color="gray75",
        )
        intro.pack(fill="x", padx=6, pady=(2, 6))

        opt = ctk.CTkFrame(host, fg_color="transparent")
        opt.pack(fill="x", padx=6, pady=(0, 6))
        self.opt_shellfix = tk.BooleanVar(value=True)
        ctk.CTkCheckBox(
            opt, text="shell 兼容层（推荐，修 Windows 下命令失效）",
            variable=self.opt_shellfix,
        ).pack(side="left")
        self.opt_inbox = tk.BooleanVar(value=True)
        ctk.CTkCheckBox(
            opt, text="图片附件落盘", variable=self.opt_inbox
        ).pack(side="left", padx=(18, 0))

        body = ctk.CTkFrame(host, fg_color="transparent")
        body.pack(fill="both", expand=True)
        # 用 grid 定死左栏宽度：pack 下左栏会被 ScrollableFrame 的请求宽度撑大，
        # 把右栏整个挤出窗口，输入框看不见（截图验证时才发现）。
        body.grid_columnconfigure(0, weight=0, minsize=470)
        body.grid_columnconfigure(1, weight=1)
        body.grid_rowconfigure(0, weight=1)

        left = ctk.CTkFrame(body, width=470)
        left.grid(row=0, column=0, sticky="ns", padx=(0, 8))
        # 必须关掉传播：ScrollableFrame 的请求宽度会把列撑到 800+，
        # 只设 minsize 是下限、压不住它，右栏照样被挤出窗口。
        left.grid_propagate(False)
        self.acp_list = ctk.CTkScrollableFrame(left, width=450)
        self.acp_list.pack(fill="both", expand=True)

        right = ctk.CTkFrame(body)
        right.grid(row=0, column=1, sticky="nsew")
        self.acp_detail = ctk.CTkLabel(
            right, text="点左边任一工具查看详情", justify="left", anchor="nw", wraplength=560
        )
        self.acp_detail.pack(fill="x", padx=12, pady=(8, 4))
        self.acp_form = ctk.CTkFrame(right, fg_color="transparent")
        self.acp_form.pack(fill="x", padx=12)
        self.acp_login_box = ctk.CTkFrame(right, fg_color="transparent")
        self.acp_login_box.pack(fill="x", padx=12)
        right.bind("<Configure>", self._on_right_resize)

        bar = ctk.CTkFrame(host, fg_color="transparent")
        bar.pack(fill="x", padx=6, pady=(6, 2))
        self.btn_provision = ctk.CTkButton(bar, text="一键装配所选", width=140, command=self.provision_clicked)
        self.btn_provision.pack(side="left")
        self.btn_remove_acp = ctk.CTkButton(
            bar, text="移除所选 ACP", width=130, fg_color="#7a3b3b", hover_color="#8f4646",
            command=self.remove_acp_clicked,
        )
        self.btn_remove_acp.pack(side="left", padx=8)
        ctk.CTkButton(bar, text="重新检测", width=90, fg_color="transparent", border_width=1, command=self.refresh_acp).pack(side="left")

    def refresh_acp(self) -> None:
        for widget in self.acp_list.winfo_children():
            widget.destroy()
        self.acp_vars.clear()
        self.acp_rows.clear()
        self.acp_env_entries.clear()
        self.acp_verify_labels.clear()
        try:
            self.acp_state = {i["id"]: i for i in actions.inspect_providers()}
        except Exception as exc:  # noqa: BLE001
            self.acp_state = {}
            self._log(f"读取 provider 状态失败：{exc}")
        self.acp_recipes = recipes.load()

        for rec in self.acp_recipes:
            st = self.acp_state.get(rec.id, {})
            frame = ctk.CTkFrame(self.acp_list, corner_radius=8)
            frame.pack(fill="x", pady=3, padx=2)
            # 默认勾选：推荐 + 就绪 + 还没装 + **没有任何必填项是空的**。
            # 最后这条是上次踩出来的：GLM 要 API Key，却因 recommend=true 被默认勾上，
            # 用户什么都没填就装出一个 enabled=false 的空壳，看起来"装好了"其实不能用。
            default = bool(
                rec.recommend
                and st.get("status") == "ready"
                and not st.get("exists")
                and not rec.missing_env()
            )
            var = tk.BooleanVar(value=default)
            self.acp_vars[rec.id] = var
            ctk.CTkCheckBox(frame, text="", variable=var, width=22).pack(side="left", padx=(10, 0), pady=10)

            col = ctk.CTkFrame(frame, fg_color="transparent")
            col.pack(side="left", fill="x", expand=True, padx=6, pady=6)
            head = ctk.CTkLabel(
                col, text=f"{rec.label}   ·   {rec.vendor}", anchor="w",
                font=ctk.CTkFont(size=13, weight="bold"),
            )
            head.pack(fill="x")

            badge_text, badge_color = STATUS_STYLE.get(st.get("status", ""), ("未检测", "gray60"))
            if st.get("exists"):
                badge_text = "已装配"
                badge_color = "#3f8f4f"
            sub = ctk.CTkLabel(
                col, text=f"{badge_text}   {st.get('status_detail') or rec.desc}",
                anchor="w", justify="left", wraplength=330,
                text_color=badge_color, font=ctk.CTkFont(size=11),
            )
            sub.pack(fill="x")
            for w in (frame, head, sub):
                w.bind("<Button-1>", lambda _e, r=rec: self.focus_acp(r))
            self.acp_rows[rec.id] = frame

        if self.acp_recipes:
            self.focus_acp(self.acp_recipes[0])

    def focus_acp(self, rec: recipes.Recipe) -> None:
        self.acp_focus = rec.id
        st = self.acp_state.get(rec.id, {})
        for rid, frame in self.acp_rows.items():
            frame.configure(fg_color=("#2b2b2b" if rid == rec.id else "transparent"))

        text = f"{rec.label}\n\n{rec.desc}"
        if st.get("status") and st["status"] != "ready":
            text += f"\n\n⚠ {st.get('status_detail')}"
            if st.get("fix"):
                text += f"\n修复：{st['fix']}"
        if not rec.portable:
            text += "\n\n注：需要本机已安装对应厂商客户端，无法靠 npm 自动获得。"
        if st.get("warning"):
            text += f"\n\n※ {st['warning']}"
        self.acp_detail.configure(text=text)

        for widget in self.acp_form.winfo_children():
            widget.destroy()
        entries: dict[str, ctk.CTkEntry] = {}
        if rec.env_spec:
            ctk.CTkLabel(
                self.acp_form, text="需要的配置项：", anchor="w",
                font=ctk.CTkFont(size=12, weight="bold"),
            ).pack(fill="x", pady=(0, 2))
            for key, spec in rec.env_spec.items():
                row = ctk.CTkFrame(self.acp_form, fg_color="transparent")
                row.pack(fill="x", pady=2)
                req = " *" if spec.get("required") else ""
                ctk.CTkLabel(row, text=f"{spec.get('label', key)}{req}", width=150, anchor="w").pack(side="left")
                entry = ctk.CTkEntry(
                    row, placeholder_text=("粘贴你的 Key" if spec.get("secret") else str(spec.get("default", ""))),
                    show="*" if spec.get("secret") else "",
                )
                if not spec.get("secret") and spec.get("default"):
                    entry.insert(0, str(spec["default"]))
                entry.pack(side="left", fill="x", expand=True)
                entries[key] = entry
                if spec.get("url"):
                    ctk.CTkLabel(row, text="获取", text_color="#4a9eff", width=40).pack(side="left", padx=(4, 0))
        self.acp_env_entries[rec.id] = entries

        for widget in self.acp_login_box.winfo_children():
            widget.destroy()
        cmd = st.get("login_command")
        if cmd:
            ctk.CTkLabel(
                self.acp_login_box, text="登录（复制到终端跑一次）：", anchor="w",
                font=ctk.CTkFont(size=12, weight="bold"),
            ).pack(fill="x", pady=(8, 2))
            row = ctk.CTkFrame(self.acp_login_box, fg_color="transparent")
            row.pack(fill="x")
            box = ctk.CTkEntry(row)
            box.insert(0, cmd)
            box.configure(state="readonly")
            box.pack(side="left", fill="x", expand=True)
            ctk.CTkButton(
                row, text="复制", width=60, command=lambda c=cmd: self._copy(c)
            ).pack(side="left", padx=(6, 0))
        if st.get("login_hint"):
            ctk.CTkLabel(
                self.acp_login_box, text=st["login_hint"], anchor="w", justify="left",
                wraplength=400, text_color="gray65", font=ctk.CTkFont(size=11),
            ).pack(fill="x", pady=(2, 0))
        # 装配过才给验证按钮：没接线时"验证"只会得到一句"配置里没有这个 provider"，
        # 那是噪声而不是结果。
        if st.get("exists"):
            vrow = ctk.CTkFrame(self.acp_login_box, fg_color="transparent")
            vrow.pack(fill="x", pady=(8, 0))
            ctk.CTkButton(
                vrow, text="验证连接", width=110,
                command=lambda r=rec.id: self.verify_acp_clicked(r),
            ).pack(side="left")
            vlabel = ctk.CTkLabel(vrow, text="", anchor="w", text_color="gray65")
            vlabel.pack(side="left", padx=10)
            self.acp_verify_labels[rec.id] = vlabel

    def verify_acp_clicked(self, rid: str) -> None:
        if self.busy:
            return

        def write(text: str, color: str) -> None:
            label = self.acp_verify_labels.get(rid)
            if label is not None and label.winfo_exists():
                label.configure(text=text, text_color=color)

        write("握手中…", "gray65")
        # 不走 _spawn：它收尾时会重建整个列表，把刚写上去的验证结果一起抹掉。
        self._set_busy(True, f"验证 {rid} 的连接…")

        def work() -> None:
            try:
                ok, _ = actions.verify_acp(rid, self._ask)
            except Exception as exc:  # noqa: BLE001
                self._ask(f"验证出错：{exc}")
                ok = False
            def report() -> None:
                write(
                    "✓ 已应答 initialize" if ok else "✗ 未通，见日志",
                    "#3f8f4f" if ok else "#c0563f",
                )
                self._set_busy(False, "")

            self.q.put(report)

    def _on_right_resize(self, event) -> None:
        """右栏宽度变了就同步换行宽度，否则窄的时候文字被裁。"""
        self.acp_detail.configure(wraplength=max(220, event.width - 48))

    def _copy(self, text: str) -> None:
        self.clipboard_clear()
        self.clipboard_append(text)
        self.status.configure(text=f"已复制：{text[:60]}")

    # ---------------- 模块页 ----------------
    def _build_modules(self, host: ctk.CTkFrame) -> None:
        body = ctk.CTkFrame(host, fg_color="transparent")
        body.pack(fill="both", expand=True)

        left = ctk.CTkFrame(body)
        left.pack(side="left", fill="y", padx=(0, 10))
        ctk.CTkLabel(left, text="模块", font=ctk.CTkFont(size=14, weight="bold")).pack(anchor="w", padx=12, pady=(8, 4))
        self.module_list = ctk.CTkScrollableFrame(left, width=430)
        self.module_list.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        right = ctk.CTkFrame(body)
        right.pack(side="left", fill="both", expand=True)
        # grid：让说明吃掉剩余高度，provider 勾选区固定贴在底部。
        # 之前两个都 pack(expand) 时，说明把勾选区挤出可视范围，checkbox 一个都看不见。
        right.grid_rowconfigure(0, weight=1)
        right.grid_columnconfigure(0, weight=1)
        self.detail = ctk.CTkLabel(right, text="选一个模块看说明", justify="left", anchor="nw", wraplength=520)
        self.detail.grid(row=0, column=0, sticky="nsew", padx=14, pady=12)
        self.provider_box = ctk.CTkFrame(right)
        self.provider_box.grid(row=1, column=0, sticky="ew", padx=14, pady=(0, 8))

        bar = ctk.CTkFrame(host, fg_color="transparent")
        bar.pack(fill="x", pady=(6, 2))
        self.btn_install = ctk.CTkButton(bar, text="安装所选", width=110, command=self.install_selected)
        self.btn_install.pack(side="left")
        self.btn_uninstall = ctk.CTkButton(
            bar, text="卸载所选", width=110, fg_color="#7a3b3b", hover_color="#8f4646",
            command=self.uninstall_selected,
        )
        self.btn_uninstall.pack(side="left", padx=8)
        ctk.CTkButton(bar, text="刷新", width=80, fg_color="transparent", border_width=1, command=self.refresh_modules).pack(side="left")
        ctk.CTkButton(
            bar, text="回滚到上一个安装前状态", width=190, fg_color="transparent", border_width=1,
            command=self.rollback_last,
        ).pack(side="right")

    def refresh_modules(self) -> None:
        self.modules = catalog.discover()
        for widget in self.module_list.winfo_children():
            widget.destroy()
        self.vars.clear()

        for mod in self.modules:
            frame = ctk.CTkFrame(self.module_list, corner_radius=8)
            frame.pack(fill="x", pady=4, padx=2)
            var = tk.BooleanVar(value=mod.installed)
            self.vars[mod.id] = var
            ctk.CTkCheckBox(frame, text="", variable=var, width=24, command=lambda m=mod: self.show(m)).pack(
                side="left", padx=(12, 0), pady=12
            )
            col = ctk.CTkFrame(frame, fg_color="transparent")
            col.pack(side="left", fill="x", expand=True, padx=6, pady=8)
            badge = "已装" if mod.installed else ("不可用" if mod.problems else "可安装")
            ctk.CTkLabel(
                col, text=f"{mod.name}   ·   {badge}", anchor="w",
                font=ctk.CTkFont(size=14, weight="bold"),
            ).pack(fill="x")
            sub = mod.problems[0] if mod.problems else mod.desc
            ctk.CTkLabel(
                col, text=sub, anchor="w", justify="left", wraplength=330,
                font=ctk.CTkFont(size=11),
            ).pack(fill="x")
            frame.bind("<Button-1>", lambda _e, m=mod: self.show(m))

        if self.modules:
            self.show(self.modules[0])

        base = f"{env.config_path()}  ·  台账 {env.ledger_path().name}"
        self.env_label.configure(text=f"探测 Paseo 版本中…  ·  {base}")

        def probe() -> None:
            ver = env.paseo_version()
            self.q.put(lambda: self.env_label.configure(text=f"Paseo {ver or '版本未知'}  ·  {base}"))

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
            self.provider_box.grid_remove()
            return

        wp = mod.install["wrapProviders"]
        ctk.CTkLabel(
            self.provider_box, text=wp.get("selectHint", "选择生效的 provider："),
            justify="left", anchor="w", wraplength=540,
            font=ctk.CTkFont(size=12, weight="bold"),
        ).pack(anchor="w", padx=10, pady=(8, 2))
        try:
            ids = config.acp_provider_ids(config.load())
        except config.ConfigError as exc:
            ctk.CTkLabel(self.provider_box, text=str(exc), text_color="#b5651d").pack(anchor="w", padx=10, pady=(0, 8))
            return
        # 三列排布：provider 多的时候单列会把勾选区撑到一屏高
        grid = ctk.CTkFrame(self.provider_box, fg_color="transparent")
        grid.pack(fill="x", padx=10, pady=(0, 8))
        vars_ = {}
        for i, pid in enumerate(ids):
            var = tk.BooleanVar(value=True)
            vars_[pid] = var
            ctk.CTkCheckBox(grid, text=pid, variable=var).grid(
                row=i // 3, column=i % 3, sticky="w", padx=(0, 14), pady=1
            )
        self.provider_vars[mod.id] = vars_
        self.provider_box.grid()

    # ---------------------------------------------------------------- 队列
    def _drain(self) -> None:
        try:
            while True:
                self.q.get_nowait()()
        except queue.Empty:
            pass
        self.after(80, self._drain)

    def _log(self, msg: str) -> None:
        self.log.configure(state="normal")
        self.log.insert("end", msg + "\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def _ask(self, msg: str) -> None:
        self.q.put(lambda: self._log(msg))

    def _set_busy(self, busy: bool, note: str = "") -> None:
        self.busy = busy
        state = "disabled" if busy else "normal"
        for btn in (self.btn_install, self.btn_uninstall, self.btn_provision, self.btn_remove_acp):
            btn.configure(state=state)
        self.status.configure(text=note)

    # ---------------------------------------------------------------- 动作
    def provision_clicked(self) -> None:
        # 所有 Tk 变量必须在这里（主线程）读成普通值，再交给后台线程
        picked = [rid for rid, var in self.acp_vars.items() if var.get()]
        if not picked:
            self._set_busy(False, "先勾选至少一个工具")
            return
        user_env = {
            rid: {k: e.get() for k, e in self.acp_env_entries.get(rid, {}).items() if e.get()}
            for rid in picked
        }
        with_shellfix = self.opt_shellfix.get()
        with_inbox = self.opt_inbox.get()
        # 需要图片落盘的 provider 也在主线程判定好，工作线程只读普通值
        inbox_ids = (
            [rid for rid in picked if (self.acp_state.get(rid) or {}).get("inbox")]
            if with_inbox
            else []
        )

        def work() -> None:
            module_ids = []
            if with_shellfix:
                module_ids.append("acp-shellfix")
            if inbox_ids:
                module_ids.append("acp-inbox")
            res = actions.provision(picked, module_ids, user_env, inbox_ids, log=self._ask)
            self._ask(
                f"装配完成：ACP {len(res['acp_ok'])} 个成功 / {len(res['acp_failed'])} 个失败；"
                f"模块 {len(res['modules_ok'])} 个成功"
            )
            if res["acp_failed"]:
                for rid, why in res["acp_failed"]:
                    self._ask(f"  {rid}：{why}")

        self._spawn("装配", work, after=self._refresh_both)

    def remove_acp_clicked(self) -> None:
        picked = [rid for rid, var in self.acp_vars.items() if var.get()]
        if not picked:
            self._set_busy(False, "先勾选要移除的工具")
            return

        def work() -> None:
            n = actions.remove_acp_providers(picked, log=self._ask)
            self._ask(f"已移除 {n} 个 ACP provider")
            # shellfix / inbox 是独立模块，移除 provider 不会连带卸载它们；
            # 留着无害（包不到任何东西），但不是干净状态，明确告诉用户去模块页处理
            ledger = actions.load_ledger().get("modules", {})
            leftover = [m for m in ("acp-shellfix", "acp-inbox") if m in ledger]
            if leftover:
                self._ask(f"提示：模块 {', '.join(leftover)} 仍装着，可在「模块」页卸载")

        self._spawn("移除", work, after=self._refresh_both)

    def install_selected(self) -> None:
        targets = [m for m in self.modules if self.vars[m.id].get() and not m.installed and not m.problems]
        if not targets:
            self._set_busy(False, "没有需要安装的新模块（已装的取消勾选可重看）")
            return
        picked = {m.id: (self._picked(m.id) or None) for m in targets}

        def work() -> None:
            for mod in targets:
                self._ask(f"—— 安装 {mod.name}")
                actions.install(mod, picked[mod.id], self._ask)

        self._spawn("安装", work, after=self._refresh_both)

    def uninstall_selected(self) -> None:
        targets = [m for m in self.modules if self.vars[m.id].get() and m.installed]
        if not targets:
            self._set_busy(False, "没有可卸载的模块")
            return

        def work() -> None:
            actions.uninstall_many(targets, self._ask)

        self._spawn("卸载", work, after=self._refresh_both)

    def rollback_last(self) -> None:
        items = actions.backups()
        if not items:
            self._set_busy(False, "还没有安装器产生的备份")
            return
        self._spawn("回滚", lambda: actions.restore_backup(items[0], self._ask), after=self._refresh_both)

    def _picked(self, module_id: str) -> list[str]:
        return [pid for pid, var in self.provider_vars.get(module_id, {}).items() if var.get()]

    def _spawn(self, label: str, work, after=None) -> None:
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
                self.q.put(lambda: self._finish(label, after))

        threading.Thread(target=runner, daemon=True).start()

    def _finish(self, label: str, after) -> None:
        self._log(f"{label}完成")
        if after:
            after()
        self._set_busy(False, "")

    def _refresh_both(self) -> None:
        self.refresh_modules()
        self.refresh_acp()


def main() -> None:
    App().mainloop()
