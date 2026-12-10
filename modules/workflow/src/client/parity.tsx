import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ding } from "./ding";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { askAnswerRpc, askListRpc, capRpc, goalListRpc, goalSetRpc, permitDecideRpc, permitInboxRpc, skillRunRpc } from "../shared/parity";
import { boardRpc } from "../shared/board";

function relative(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.round(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.round(hour / 24)} 天前`;
}

function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const min = Math.floor(seconds / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h${min % 60}m`;
}

export function ParityItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const list = useRpc(askListRpc);
  const goals = useRpc(goalListRpc);
  const inbox = useRpc(permitInboxRpc);
  const permitQuery = useQuery({ queryKey: ["workflow", "permits"], queryFn: () => inbox({}), refetchInterval: 5_000, refetchIntervalInBackground: true });
  const ask = useQuery({ queryKey: ["workflow", "ask"], queryFn: () => list({}), refetchInterval: 5_000, refetchIntervalInBackground: true });
  const goalQuery = useQuery({ queryKey: ["workflow", "goals"], queryFn: () => goals({}), refetchInterval: 15_000, refetchIntervalInBackground: true });
  const questions = ask.data?.questions.length ?? 0;
  const over = (goalQuery.data?.goals ?? []).filter((g) => g.overLimit).length;
  const active = (goalQuery.data?.goals ?? []).filter((g) => g.status === "active").length;
  const permits = permitQuery.data?.pending.length ?? 0;
  const prev = useRef({ permits: 0, questions: 0, over: 0 });
  useEffect(() => {
    if (permits > prev.current.permits) void ding("two");
    else if (questions > prev.current.questions) void ding("one");
    else if (over > prev.current.over) void ding("low");
    prev.current = { permits, questions, over };
  }, [permits, questions, over]);

  const parts = [permits > 0 ? `🔐${permits} 待批` : null, questions > 0 ? `❓${questions} 待答` : null, over > 0 ? `⚠${over} 超预算` : null, active > 0 ? `${active} 目标` : null].filter(Boolean);
  return (
    <SidebarRow
      icon="Inbox"
      label={parts.length ? `交互台 · ${parts.join(" · ")}` : "交互台"}
      active={currentScreen?.screenId === "parity"}
      onPress={() => openScreen({ screenId: "parity" })}
    />
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ fontSize: 13, fontWeight: "600" }}>{title}</Text>
      {hint ? <Text style={{ fontSize: 11, opacity: 0.6 }}>{hint}</Text> : null}
      {children}
    </View>
  );
}

export function ParityScreen({ theme, layout, navigation }: PluginScreenProps) {
  const styles = useMemo(
    () => ({
      scroll: { flex: 1, backgroundColor: theme.colors.surface0 },
      screen: { flexGrow: 1, padding: layout.compact ? 16 : 24, gap: 14, maxWidth: 860 },
      card: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, padding: 12, gap: 6 },
      title: { color: theme.colors.foreground, fontSize: 18, fontWeight: "700" as const },
      group: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const, marginTop: 6 },
      name: { color: theme.colors.foreground, fontSize: 14 },
      meta: { color: theme.colors.foregroundMuted, fontSize: 11 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      action: { color: theme.colors.accent, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 12 },
      ok: { color: theme.colors.statusSuccess, fontSize: 12 },
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 8,
        fontSize: 13,
      },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
      bar: { height: 6, borderRadius: 3, backgroundColor: theme.colors.border, overflow: "hidden" as const },
      barFill: { height: 6, backgroundColor: theme.colors.accent },
    }),
    [theme, layout],
  );

  const listAsk = useRpc(askListRpc);
  const answerAsk = useRpc(askAnswerRpc);
  const listGoals = useRpc(goalListRpc);
  const setGoal = useRpc(goalSetRpc);
  const inspect = useRpc(capRpc);
  const runSkill = useRpc(skillRunRpc);
  const inbox = useRpc(permitInboxRpc);
  const decide = useRpc(permitDecideRpc);
  const board = useRpc(boardRpc);
  const boardQuery = useQuery({ queryKey: ["workflow", "board", "parity"], queryFn: () => board({}), refetchInterval: 30_000, refetchIntervalInBackground: true });
  const boardTasks = boardQuery.data?.tasks ?? [];
  const sessionTasks = boardTasks.filter((task) => task.source === "session");
  const manualTasks = boardTasks.filter((task) => task.source === "task");
  const activeTasks = boardTasks.filter((task) => task.status === "doing" || task.status === "needs_input" || task.status === "blocked");
  const permitQuery = useQuery({ queryKey: ["workflow", "permits"], queryFn: () => inbox({}), refetchInterval: 5_000, refetchIntervalInBackground: true });

  const askQuery = useQuery({ queryKey: ["workflow", "ask"], queryFn: () => listAsk({}), refetchInterval: 4_000, refetchIntervalInBackground: true });
  const goalQuery = useQuery({ queryKey: ["workflow", "goals"], queryFn: () => listGoals({}), refetchInterval: 10_000, refetchIntervalInBackground: true });
  const [capAgent, setCapAgent] = useState("");
  const capQuery = useQuery({
    queryKey: ["workflow", "cap", capAgent],
    queryFn: () => inspect({ agentId: capAgent || undefined }),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(timer);
  }, [notice]);

  const questions = askQuery.data?.questions ?? [];
  const answers = askQuery.data?.history ?? [];
  const goals = goalQuery.data?.goals ?? [];
  const permits = permitQuery.data?.pending ?? [];
  const decisions = permitQuery.data?.recent ?? [];
  const [denyNotes, setDenyNotes] = useState<Record<string, string>>({});
  const [judging, setJudging] = useState<string | null>(null);
  const judgingRef = useRef(new Set<string>());

  const judge = async (row: (typeof permits)[number], decision: "allow" | "deny", actionId?: string) => {
    if (judgingRef.current.has(row.requestId)) return;
    judgingRef.current.add(row.requestId);
    setJudging(row.requestId);
    try {
      const result = await decide({
        agentId: row.agentId,
        requestId: row.requestId,
        decision,
        actionId,
        note: decision === "deny" ? denyNotes[row.requestId] || "面板拒绝：理由见留言" : undefined,
      });
      setNotice(result.message);
      void permitQuery.refetch();
    } catch (error) {
      setNotice(`审批失败：${(error as Error)?.message ?? error}`);
    } finally {
      judgingRef.current.delete(row.requestId);
      setJudging(null);
    }
  };
  const cap = capQuery.data;

  const answer = async (id: string, patch: { label?: string; text?: string; append?: boolean; dismiss?: boolean }) => {
    try {
      const result = await answerAsk({ id, ...patch });
      if (result.ok) setPicked(prev => ({ ...prev, [id]: result.picked }));
      setNotice(result.message);
      void askQuery.refetch();
    } catch (error) {
      setNotice(`回答失败：${(error as Error)?.message ?? error}`);
    }
  };

  return (
    <ScrollView style={styles.scroll}>
      <View style={styles.screen}>
        <View>
          <Text style={styles.title}>交互台 · 提问 / 目标 / 能力</Text>
          <Text style={styles.hint}>
            对齐 Qoder 桌面端的三块结构：① 任何 provider 的 agent 都能用 wf_ask 弹结构化提问卡（不用再靠 ❓ 文字约定）；② 长任务登记目标后按轮次与用时记账；③
            插件 / provider / MCP / 技能一张台账，含 firefox 直连与技能副本漂移告警。
          </Text>
          {notice ? <Text style={styles.action}>回执：{notice}</Text> : null}
        </View>

        <Section
          title={`任务视角（${boardTasks.length}）· 与任务板 / 监控同源`}
          hint="你在任意工作区开的对话会自动投影成任务卡片，不用在任务板手动新建。"
        >
          <Text style={styles.meta}>对话自动投影 {sessionTasks.length} 条 · 人工登记 {manualTasks.length} 条 · 待处理 {activeTasks.length} 条</Text>
          {activeTasks.slice(0, 8).map((task) => (
            <View key={task.id} style={styles.card}>
              <Text style={styles.name}>{task.title}</Text>
              <Text style={styles.meta}>
                {task.source === "session" ? "会话" : "任务"} · {task.status}
                {task.note ? ` · ${task.note}` : ""}
              </Text>
            </View>
          ))}
          {activeTasks.length === 0 ? <Text style={styles.meta}>当前没有待处理的会话任务。</Text> : null}
        </Section>

        <Section
          title="快捷键与终端"
          hint="宿主快捷键：Windows/Linux 用 Ctrl+Shift+T，macOS 用 ⌘+Shift+T 新建终端标签；也可在 ⌘K / Ctrl+K 搜索「新建终端标签」。Ctrl+` 是右侧栏开关，不是终端开关。"
        >
          <Text style={styles.meta}>Qoder 的 Ctrl+J 底部终端面板开关属于宿主窗口能力；Paseo 0.17.3 的插件 SDK 没有对应接口，因此这里不伪造按钮或抢占快捷键。</Text>
        </Section>

        <Section
          title={`待你审批（${permits.length}）`}
          hint="直接在这批会话的原生权限请求上点批准/拒绝；拒绝对 provider 的语义就是 deny，可附理由。按钮只发一次原生响应，改不了 provider 自己的模式。"
        >
          {permits.length === 0 ? <Text style={styles.meta}>没有待审批的权限请求。</Text> : null}
          {permits.map((row) => (
            <View key={`${row.agentId}:${row.requestId}`} style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.name}>{row.title || row.name}</Text>
                <Text style={styles.meta}>
                  {row.kind}
                  {row.pluginTool ? " · 插件工具" : ""} · 已等 {row.waitingSeconds}s
                </Text>
              </View>
              <Text style={styles.meta}>
                {row.agentTitle || row.provider} · {row.agentId.slice(0, 8)}
              </Text>
              {row.description ? <Text style={styles.hint}>{row.description}</Text> : null}
              <View style={styles.row}>
                <Pressable disabled={judging === row.requestId} accessibilityRole="button" accessibilityState={{ disabled: judging === row.requestId }} onPress={() => void judge(row, "allow")}>
                  <Text style={styles.ok}>批准</Text>
                </Pressable>
                <TextInput
                  editable={judging !== row.requestId}
                  value={denyNotes[row.requestId] ?? ""}
                  onChangeText={(text) => setDenyNotes((prev) => ({ ...prev, [row.requestId]: text }))}
                  placeholder="拒绝理由（可选，会回给 agent）"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[styles.input, { flex: 1, minWidth: 180 }]}
                />
                <Pressable disabled={judging === row.requestId} accessibilityRole="button" accessibilityState={{ disabled: judging === row.requestId }} onPress={() => void judge(row, "deny")}>
                  <Text style={styles.danger}>拒绝</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => navigation?.openAgent?.({ agentId: row.agentId })}>
                  <Text style={styles.action}>去会话</Text>
                </Pressable>
              </View>
              {row.actions?.length ? (
                <View style={styles.row}>
                  {row.actions.map((act) => (
                    <Pressable key={act.id} disabled={judging === row.requestId} accessibilityRole="button" accessibilityState={{ disabled: judging === row.requestId }} onPress={() => void judge(row, act.behavior, act.id)}>
                      <Text style={act.behavior === "allow" ? styles.ok : styles.danger}>{act.label}</Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          ))}
          {decisions.length ? (
            <View style={styles.card}>
              <Text style={styles.group}>面板审批回执（{decisions.length}）</Text>
              {decisions.slice(0, 8).map((d, i) => (
                <Text key={`${d.requestId}-${i}`} style={styles.meta}>
                  [{d.decision === "allow" ? "批准" : "拒绝"}] {d.agentId.slice(0, 8)} · {d.requestId.slice(0, 8)} · {relative(d.ts)}
                  {d.note ? ` · ${d.note.slice(0, 40)}` : ""}
                </Text>
              ))}
            </View>
          ) : null}
        </Section>

        <Section title={`等你回答（${questions.length}）`} hint="选项即答案；不选也能直接输入。忽略/超时都不会算作许可。">
          {questions.length === 0 ? <Text style={styles.meta}>当前没有待答提问。</Text> : null}
          {questions.map((q) => (
            <View key={q.id} style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.name}>{q.header ? `【${q.header}】` : ""}{q.question}</Text>
              </View>
              <Text style={styles.meta}>
                {q.agentTitle || q.provider} · {q.agentId.slice(0, 8)} · 剩 {duration(q.secondsLeft)}
                {q.multiSelect ? " · 多选（点完要提交）" : ""}
              </Text>
              {q.options.map((opt) => {
                const selected = (picked[q.id] ?? q.picked).includes(opt.label);
                return (
                  <Pressable
                    key={opt.label}
                    accessibilityRole={q.multiSelect ? "checkbox" : "radio"}
                    accessibilityState={{ checked: selected }}
                    onPress={() => answer(q.id, { label: opt.label, append: q.multiSelect })}
                  >
                    <Text style={[styles.action, selected ? styles.ok : null]}>
                      {selected ? "●" : "○"} {opt.label}
                      {opt.description ? <Text style={styles.meta}>　{opt.description}</Text> : null}
                    </Text>
                  </Pressable>
                );
              })}
              <View style={styles.row}>
                <TextInput
                  value={drafts[q.id] ?? ""}
                  onChangeText={(text) => setDrafts((prev) => ({ ...prev, [q.id]: text }))}
                  placeholder="其他（自由输入）"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[styles.input, { flex: 1, minWidth: 220 }]}
                  onSubmitEditing={() => answer(q.id, { text: drafts[q.id] ?? "" })}
                  returnKeyType="send"
                />
                {q.multiSelect ? (
                  <Pressable accessibilityRole="button" onPress={() => answer(q.id, { text: drafts[q.id] ?? "" })}>
                    <Text style={styles.ok}>提交多选</Text>
                  </Pressable>
                ) : null}
                <Pressable accessibilityRole="button" onPress={() => answer(q.id, { dismiss: true })}>
                  <Text style={styles.danger}>忽略</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => navigation?.openAgent?.({ agentId: q.agentId })}>
                  <Text style={styles.action}>去会话</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </Section>

        <Section title={`目标与轮次预算（${goals.length}）`} hint="agent 用 wf_goal 登记；每结束一轮自动 +1，达预算记超预算事件。">
          {goals.length === 0 ? (
            <Text style={styles.meta}>
              还没有目标记录。长任务里让 agent 先跑 wf_goal（action=set，objective=最终交付，maxTurns=预算）。
            </Text>
          ) : null}
          {goals.map((g) => {
            const pct = g.maxTurns ? Math.min(100, Math.round((g.turnsUsed / g.maxTurns) * 100)) : 0;
            return (
              <View key={g.agentId} style={styles.card}>
                <Text style={styles.name}>{g.objective}</Text>
                <Text style={g.overLimit ? styles.danger : styles.meta}>
                  ⏱ {g.turnsUsed}/{g.maxTurns ?? "不限"} 轮 · 用时 {duration(g.timeUsedSeconds)} · {g.status} · {g.provider}
                  {g.overLimit ? " · 已到预算，先交状态再决定续不续" : ""}
                </Text>
                {g.maxTurns ? <View style={styles.bar}>{g.turnsUsed > 0 ? <View style={[styles.barFill, { width: `${pct}%` }]} /> : null}</View> : null}
                <View style={styles.row}>
                  <Pressable accessibilityRole="button" onPress={() => void setGoal({ agentId: g.agentId, status: g.status === "active" ? "paused" : "active" }).then((r) => setNotice(r.message))}>
                    <Text style={styles.action}>{g.status === "active" ? "暂停" : "恢复"}</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" onPress={() => void setGoal({ agentId: g.agentId, status: "complete" }).then((r) => setNotice(r.message))}>
                    <Text style={styles.ok}>标记完成</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" onPress={() => void setGoal({ agentId: g.agentId, reset: true }).then((r) => setNotice(r.message))}>
                    <Text style={styles.action}>归零重算</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" onPress={() => navigation?.openAgent?.({ agentId: g.agentId })}>
                    <Text style={styles.action}>去会话</Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </Section>

        <Section
          title="能力台账（插件 / provider / MCP / 技能）"
          hint="读 ~/.paseo/config.json 与各 skills 目录；「会话实际加载」来自 provider 现答的 commands()。"
        >
          <View style={styles.row}>
            <TextInput
              value={capAgent}
              onChangeText={setCapAgent}
              placeholder="会话 id（可空，空则取最近有名字的会话）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.input, { flex: 1, minWidth: 260 }]}
              onSubmitEditing={() => void capQuery.refetch()}
            />
            <Pressable accessibilityRole="button" onPress={() => void capQuery.refetch()}>
              <Text style={styles.action}>刷新</Text>
            </Pressable>
            {cap ? <Text style={styles.meta}>生成于 {relative(cap.generatedAt)}</Text> : null}
          </View>

          {cap?.drift.length ? (
            <View style={styles.card}>
              <Text style={styles.group}>漂移检查</Text>
              {cap.drift.map((d, i) => (
                <Text key={`${d.text}-${i}`} style={d.level === "warn" ? styles.danger : styles.meta}>
                  {d.level === "warn" ? "⚠ " : "· "}
                  {d.text}
                </Text>
              ))}
            </View>
          ) : (
            <Text style={styles.meta}>没发现配置漂移。</Text>
          )}

          <View style={styles.card}>
            <Text style={styles.group}>插件（{cap?.plugins.length ?? 0}）</Text>
            {cap?.plugins.map((p) => (
              <View key={p.id}>
                <Text style={styles.name}>
                  {p.enabled ? "●" : "○"} {p.name || p.id}
                  <Text style={styles.meta}>　{p.extensionPoints.length} 个扩展点：{p.extensionPoints.slice(0, 6).join(", ")}{p.extensionPoints.length > 6 ? "…" : ""}</Text>
                </Text>
                {p.description ? <Text style={styles.meta}>{p.description}</Text> : null}
              </View>
            ))}
          </View>

          <View style={styles.card}>
            <Text style={styles.group}>provider 与 MCP 注入（{cap?.providers.length ?? 0}）</Text>
            {cap?.providers.map((p) => (
              <View key={p.id}>
                <Text style={styles.name}>
                  {p.id}
                  <Text style={styles.meta}>　{p.command}{p.model ? ` · ${p.model}` : ""}{p.mcpServers.length ? ` · mcp: ${p.mcpServers.map((m) => `${m.name}(${m.via})`).join(" ")}` : " · 无 mcp"}</Text>
                </Text>
              </View>
            ))}
          </View>

          <View style={styles.card}>
            <Text style={styles.group}>技能台账（{cap?.skills.length ?? 0}）· 使用计数</Text>
            {cap?.agentSkills ? (
              <Text style={styles.meta}>
                会话 {cap.agentSkills.agentId.slice(0, 8)} 实际加载 {cap.agentSkills.commands.length} 个命令/技能
                {cap.agentSkills.error ? `（provider 报错：${cap.agentSkills.error}）` : ""}
              </Text>
            ) : (
              <Text style={styles.meta}>填会话 id 后点刷新，可看到该会话真正加载的技能清单。</Text>
            )}
            {cap?.agentSkills?.commands.slice(0, 12).map((c) => (
              <View key={c.name} style={styles.row}>
                <Text style={styles.name}>/{c.name}</Text>
                {c.description ? <Text style={styles.meta}>{c.description.slice(0, 60)}</Text> : null}
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void runSkill({ agentId: cap.agentSkills?.agentId ?? "", name: c.name }).then((r) => setNotice(r.message))}
                >
                  <Text style={styles.action}>触发</Text>
                </Pressable>
              </View>
            ))}
            <Text style={styles.group}>使用计数（skill-usage.json）</Text>
            {(cap?.usage.length ?? 0) === 0 ? <Text style={styles.meta}>还没有使用记录。</Text> : null}
            {cap?.usage.slice(0, 15).map((u) => (
              <Text key={u.key} style={styles.meta}>
                {u.key} ×{u.usageCount}
                {u.lastUsedAt ? ` · ${relative(u.lastUsedAt)}` : ""}
              </Text>
            ))}
            <Text style={styles.group}>磁盘上的技能（按命名空间）</Text>
            {(cap?.skills.length ?? 0) === 0 ? <Text style={styles.meta}>没扫到 SKILL.md。</Text> : null}
            {cap?.skills.slice(0, 40).map((s) => (
              <Text key={`${s.namespace}:${s.name}`} style={styles.meta} numberOfLines={2}>
                {s.namespace}:{s.name}
                {s.hasScripts ? " ⚙" : ""} — {s.description}
              </Text>
            ))}
          </View>

          <View style={styles.card}>
            <Text style={styles.group}>最近问答回执（{answers.length}）</Text>
            {answers.slice(0, 10).map((a, i) => (
              <Text key={`${a.id}-${i}`} style={styles.meta}>
                [{a.kind}] {a.question.slice(0, 40)} → {a.answer || "（无）"} · {relative(a.ts)}
              </Text>
            ))}
          </View>
        </Section>
      </View>
    </ScrollView>
  );
}
