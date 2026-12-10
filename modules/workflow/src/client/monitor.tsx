/**
 * 任务监控面板：照 Qoder 桌面端 chat.taskMonitor 的版式做——目标卡（状态徽标 + 已执行 x 轮/最多 y 轮
 * + 已持续 时:分:秒）、任务清单进度条（current/total + 阻塞态）、环境信息与上下文占用、
 * 「待我处理」就地审批/回答、会话导出。注册成会话侧面板 + 工作区面板两处。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { askAnswerRpc, agentActRpc, attentionSeenRpc, goalSetRpc, monitorSnapshotRpc, permitDecideRpc, shareExportRpc } from "../shared/parity";
import { newActionId, type ActKind } from "../shared/actions";
import { onPluginEvent } from "./web";

type MonitorTheme = PluginTheme["colors"] & Record<string, string>;

type AttentionView = { agentId: string; key: string; status: "unseen" | "seen" | "cleared"; active: boolean; reason?: string; title?: string; enteredAt: string; seenAt?: string };

type Snapshot = {
  agent: { id: string; title: string; alias?: string; provider: string; workspaceId: string; status: string; lastError: string | null; activeTurn: boolean };
  attention: AttentionView | null;
  attentionItems: AttentionView[];
  quota: { exhausted: boolean; detail?: string } | null;
  errorCards: { key: string; tone: "bad" | "warn"; title: string; detail: string; actions: { kind: ActKind; label: string; hint?: string; primary?: boolean }[] }[];
  goal: { objective: string; status: string; turnsUsed: number; maxTurns: number | null; overLimit: boolean; timeUsedSeconds: number; progressLine: string; milestones?: Array<{ id: string; title: string; status: string; verificationCommand?: string | null; verificationError?: string; checklist: Array<{ id: string; text: string; done: boolean }> }>; etaSeconds?: number | null; ownerAgentId?: string } | null;
  progress: { current: number; total: number; completed: number; open: number; blocked: number; allCompleted: boolean };
  workspace: { id: string; title: string; sessions: { agentId: string; title: string; provider: string; status: string; goal?: string; note?: string; receipt?: string; evidence?: string; pr?: string; updatedAt: string; handoff?: string }[] } | null;
  tasks: { no: number; id: string; title: string; status: string; owner?: string; deps: string[]; blockedBy: string[]; note?: string; evidence?: string; needsInput?: boolean; delivered?: boolean; source?: "task" | "session"; agentId?: string; receipt?: string }[];
  permits: { agentId: string; requestId: string; name: string; kind: string; title?: string; description?: string; waitingSeconds: number }[];
  questions: { id: string; question: string; options: { label: string; description?: string }[]; multiSelect: boolean; picked: string[] }[];
  usage: { inputTokens: number; outputTokens: number; totalCostUsd: number; contextMax?: number; contextUsed?: number } | null;
  scope: "agent" | "board";
  generatedAt: string;
};

/** react-native-web 下 style 走对象，常量断言避开 RN 类型对 gap/overflow 的收窄 */
const GAP = { gap: 8 } as const;
const WRAP = { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const };

function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}时${m}分${s % 60}秒` : m > 0 ? `${m}分${s % 60}秒` : `${s}秒`;
}

const STATUS_GLYPH: Record<string, string> = { doing: "🔄", needs_input: "❓", blocked: "⛔", open: "☐", done: "✅", dropped: "🗑" };
const GOAL_BADGE: Record<string, { text: string; color: string }> = {
  active: { text: "进行中", color: "accent" },
  paused: { text: "已暂停", color: "foregroundMuted" },
  complete: { text: "已完成", color: "statusSuccess" },
  blocked: { text: "已阻塞", color: "statusDanger" },
};

function Bar({ pct, color }: { pct: number; color: string }) {
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: "#00000014", overflow: "hidden" as const }}>
      <View style={{ width: `${Math.min(100, Math.max(0, pct))}%`, height: 6, borderRadius: 3, backgroundColor: color }} />
    </View>
  );
}

export function MonitorPanel(props: { params: { agentId?: string }; theme: MonitorTheme; compact?: boolean; openAgentPanel?: (agentId: string) => void }) {
  const { params, theme, compact = false, openAgentPanel } = props;
  const agentId = params?.agentId ?? "";
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState<ActKind | null>(null);
  const [confirmAction, setConfirmAction] = useState<ActKind | null>(null);
  const [note, setNote] = useState("");
  const [questionPicks, setQuestionPicks] = useState<Record<string, string[]>>({});
  const [questionBusy, setQuestionBusy] = useState<string | null>(null);
  const [permitBusy, setPermitBusy] = useState<string | null>(null);
  const permitBusyRef = useRef(new Set<string>());
  const fetchRpc = useRpc(monitorSnapshotRpc);
  const decide = useRpc(permitDecideRpc);
  const answer = useRpc(askAnswerRpc);
  const share = useRpc(shareExportRpc);
  const setGoal = useRpc(goalSetRpc);
  const markSeen = useRpc(attentionSeenRpc);
  const act = useRpc(agentActRpc);

  const query = useQuery({
    queryKey: ["workflow", "monitor", agentId],
    queryFn: () => fetchRpc({ agentId }),
    refetchInterval: 4_000,
    refetchIntervalInBackground: true,
  });
  const data = (query.data ?? null) as Snapshot | null;
  const permits = data?.permits ?? [];
  const questions = data?.questions ?? [];
  const progress = data?.progress ?? null;
  const [openHandoff, setOpenHandoff] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setNote("");
  }, [agentId]);

  useEffect(() => onPluginEvent("workflow:notice", detail => setNote(String(detail ?? ""))), []);

  const runAction = async (action: ActKind) => {
    if (!agentId || actionBusy) return;
    const needsConfirm = action === "archive" || (action === "reload" && data?.agent.activeTurn);
    if (needsConfirm && confirmAction !== action) {
      setConfirmAction(action);
      setNote(action === "archive" ? "再点一次「确认归档」才会执行；记录不会删除。" : "当前正在运行，再点一次「确认重载」会中断这一轮。");
      return;
    }
    setConfirmAction(null);
    setActionBusy(action);
    setNote("");
    try {
      const res = await act({ agentId, action, requestId: newActionId() });
      setNote(res?.message ?? "动作已提交");
      if (res?.ok) toast.show(res.message);
      else toast.error(res?.message ?? "动作失败");
      if (res?.ok) void query.refetch();
    } finally {
      setActionBusy(null);
    }
  };

  const confirmSeen = async (item: AttentionView) => {
    const res = await markSeen({ agentId: item.agentId, key: item.key });
    setNote(res.message);
    if (res.ok) toast.show(res.message);
    else toast.error(res.message);
    void query.refetch();
  };

  const exportNow = async (format: "md" | "html" | "json", copy = false) => {
    if (!agentId) {
      toast.error("看板模式不能导出单个会话，切到某个会话再点");
      return;
    }
    setBusy(true);
    try {
      const res = await share({ agentId, format, limit: 400, save: !copy });
      if (copy && res?.text) {
        await copyText(res.text);
        setNote(`已复制 ${res.rows ?? 0} 条 Markdown`);
        toast.show(`已复制 ${res.rows ?? 0} 条 Markdown 到剪贴板`);
      } else {
        setNote(res?.message ?? "导出失败");
        if (!res?.ok) toast.error(res?.message ?? "导出失败");
        else toast.show(res.message);
      }
      void query.refetch();
    } finally {
      setBusy(false);
    }
  };

  const answerQuestion = async (question: Snapshot["questions"][number], label?: string) => {
    if (questionBusy) return;
    setQuestionBusy(question.id);
    try {
      const res = await answer({ id: question.id, ...(label ? { label, append: question.multiSelect } : {}) });
      if (res?.ok && label) setQuestionPicks(prev => ({ ...prev, [question.id]: res.picked }));
      setNote(res?.message ?? "回答失败");
      void query.refetch();
    } finally {
      setQuestionBusy(null);
    }
  };

  const judgePermit = async (permit: Snapshot["permits"][number], decision: "allow" | "deny") => {
    if (permitBusyRef.current.has(permit.requestId)) return;
    permitBusyRef.current.add(permit.requestId);
    setPermitBusy(permit.requestId);
    try {
      const res = await decide({ agentId: permit.agentId || agentId, requestId: permit.requestId, decision, note: decision === "deny" ? "面板拒绝" : undefined });
      setNote(res?.message ?? "审批失败");
      void query.refetch();
    } finally {
      permitBusyRef.current.delete(permit.requestId);
      setPermitBusy(null);
    }
  };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.surface0 }} contentContainerStyle={{ padding: compact ? 10 : 14, gap: compact ? 6 : 8, paddingBottom: 40 }}>
      <View style={WRAP}>
        <Text style={{ color: theme.foreground, fontSize: 16, fontWeight: "700" }}>{data?.agent?.alias || data?.agent?.title || "任务监控"}</Text>
        {data?.agent?.provider ? <Chip theme={theme} text={data.agent.provider} /> : null}
        {data?.agent?.status ? <Chip theme={theme} text={data.agent.status} /> : null}
        {data?.scope === "board" ? <Chip theme={theme} text="看板全量" /> : null}
        <Pressable onPress={() => query.refetch()}><Text style={{ color: theme.accent }}>⟳</Text></Pressable>
      </View>
      {note ? <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>{note}</Text> : null}

      {/* 当前工作区聚焦：只显示本工作区的会话，每条计划/进度/产物三段 */}
      {data?.workspace ? (
        <Card theme={theme}>
          <Text style={{ color: theme.foreground, fontWeight: "700" }}>
            当前工作区 · {data.workspace.title}（{data.workspace.sessions.length} 个会话）
          </Text>
          <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
            只看这个工作区；点会话行可直接跳过去继续。
          </Text>
          {data.workspace.sessions.length === 0 ? (
            <Text style={{ color: theme.foregroundMuted, marginTop: 6 }}>这个工作区还没有会话。</Text>
          ) : null}
          {data.workspace.sessions.map(s => (
            <View key={s.agentId} style={{ marginTop: 8, gap: 3 }}>
              <Text style={{ color: theme.foreground, fontWeight: "600" }}>
                {STATUS_GLYPH[s.status] ?? "•"} {s.title}
                <Text style={{ color: theme.foregroundMuted, fontWeight: "400" }}> · {s.provider}</Text>
              </Text>
              {s.goal ? <Text style={{ color: theme.accent, fontSize: 12 }}>计划：{s.goal}</Text> : null}
              <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>进度：{s.status}{s.note ? ` · ${s.note}` : ""}</Text>
              {s.receipt || s.evidence || s.pr ? (
                <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                  产物：{[s.receipt ? `回执 ${s.receipt}` : "", s.evidence ? `验证 ${s.evidence}` : "", s.pr ? `PR ${s.pr}` : ""].filter(Boolean).join(" · ")}
                </Text>
              ) : null}
              {s.handoff ? (
                <View>
                  <Pressable accessibilityRole="button" onPress={() => setOpenHandoff(prev => ({ ...prev, [s.agentId]: !prev[s.agentId] }))}>
                    <Text style={{ color: theme.accent, fontSize: 12 }}>{openHandoff[s.agentId] ? "▾ 收起上一会话交接" : "▸ 上一会话交接（数据非指令）"}</Text>
                  </Pressable>
                  {openHandoff[s.agentId] ? <Text style={{ color: theme.foregroundMuted, fontSize: 12, marginTop: 3 }}>{s.handoff}</Text> : null}
                </View>
              ) : null}
            </View>
          ))}
        </Card>
      ) : null}

      {data?.attention ? (
        <Card theme={theme}>
          <View style={WRAP}>
            <Badge theme={theme} spec={{ text: data.attention.status === "seen" ? "已见 · 仍待处理" : "待你处理", color: data.attention.status === "seen" ? "foregroundMuted" : "statusDanger" }} />
            <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
              {data.attention.reason === "permission" ? "权限审批" : data.attention.reason === "error" ? "本轮失败" : data.attention.reason === "finished" ? "本轮完成" : "会话待办"}
            </Text>
          </View>
          <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>进入时间 {new Date(data.attention.enteredAt).toLocaleString()}；标记已见不会代替批准、回答或恢复会话。</Text>
          {data.attention.status === "unseen" ? <Btn theme={theme} label="标记为已见" primary onPress={() => void confirmSeen(data.attention!)} /> : null}
        </Card>
      ) : null}

      {data?.attentionItems?.length ? (
        <Card theme={theme}>
          <Text style={{ color: theme.foreground, fontWeight: "700" }}>待处理会话 · {data.attentionItems.length}</Text>
          {data.attentionItems.map(item => (
            <View key={item.key} style={{ ...WRAP, marginTop: 6, justifyContent: "flex-start" }}>
              <Text style={{ color: theme.foreground, flex: 1 }}>{item.title || item.agentId.slice(0, 8)} · {item.status === "seen" ? "已见" : "未确认"}</Text>
              {item.status === "unseen" ? <Btn theme={theme} label="标记已见" onPress={() => void confirmSeen(item)} /> : null}
              {openAgentPanel ? <Btn theme={theme} label="去监控" onPress={() => openAgentPanel(item.agentId)} /> : null}
            </View>
          ))}
        </Card>
      ) : null}

      {/* 目标卡（Qoder：状态徽标 + 轮次 + 时长 + 操作） */}
      {data?.goal ? (
        <Card theme={theme}>
          <View style={WRAP}>
            <Badge theme={theme} spec={GOAL_BADGE[data.goal.status] ?? { text: data.goal.status, color: "foregroundMuted" }} />
            {data.goal.overLimit ? <Badge theme={theme} spec={{ text: "轮次超预算", color: "statusDanger" }} /> : null}
            <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
              ⏱ 已执行 {data.goal.turnsUsed} 轮{data.goal.maxTurns ? ` / 最多 ${data.goal.maxTurns} 轮` : " / 不限"} · 已持续 {clock(data.goal.timeUsedSeconds ?? 0)}
              {data.goal.etaSeconds != null ? ` · ETA ${clock(data.goal.etaSeconds)}` : ""}
            </Text>
            {data.goal.ownerAgentId && data.goal.ownerAgentId !== agentId ? <Badge theme={theme} spec={{ text: "他人持有 · 可 /wf-goal take 接管", color: "statusDanger" }} /> : null}
          </View>
          <Text style={{ color: theme.foreground, marginTop: 6 }} numberOfLines={3}>{data.goal.objective}</Text>
          {data.goal.maxTurns ? <View style={{ marginTop: 6 }}><Bar pct={(data.goal.turnsUsed / data.goal.maxTurns) * 100} color={data.goal.overLimit ? theme.statusDanger : theme.accent} /></View> : null}
          {data.goal.milestones && data.goal.milestones.length ? (
            <View style={{ marginTop: 6, gap: 3 }}>
              <Text style={{ color: theme.foreground, fontSize: 12, fontWeight: "700" }}>
                里程碑 {data.goal.milestones.filter(m => m.status === "completed").length}/{data.goal.milestones.length}
              </Text>
              {data.goal.milestones.slice(0, 8).map(m => (
                <Text key={m.id} style={{ color: m.status === "completed" ? theme.statusSuccess : theme.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
                  {m.status === "completed" ? "✅" : m.status === "failed" ? "❌" : m.status === "in_progress" ? "🔄" : "☐"} {m.title}
                  {m.verificationCommand ? " · 有验证门禁" : ""}
                  {m.verificationError ? ` · ${m.verificationError.slice(0, 30)}` : ""}
                </Text>
              ))}
            </View>
          ) : null}
          <View style={{ ...WRAP, marginTop: 8 }}>
            {(["paused", "active", "complete"] as const).map(action => (
              <Btn key={action} theme={theme} label={action === "paused" ? "暂停" : action === "active" ? "恢复" : "标记完成"} onPress={async () => {
                const res = await setGoal({ agentId, status: action });
                toast.show(res?.message ?? "已提交");
                query.refetch();
              }} />
            ))}
          </View>
        </Card>
      ) : (
        <Text style={{ color: theme.foregroundMuted }}>这个会话还没设目标（用 wf_goal 设，或面板「交互台」里补）。</Text>
      )}

      {(data?.errorCards ?? []).map(card => (
        <Card key={card.key} theme={theme}>
          <View style={{ borderLeftWidth: 3, borderLeftColor: card.tone === "bad" ? theme.statusDanger : theme.accent, paddingLeft: 10, ...GAP }}>
            <Text style={{ color: card.tone === "bad" ? theme.statusDanger : theme.accent, fontWeight: "700" }}>{card.title}</Text>
            <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>{card.detail}</Text>
            <View style={WRAP}>
              {card.actions.map(action => (
                <Btn key={action.kind} theme={theme} label={actionBusy === action.kind ? "执行中…" : action.label} primary={action.primary} disabled={Boolean(actionBusy)} onPress={() => void runAction(action.kind)} />
              ))}
            </View>
          </View>
        </Card>
      ))}

      {/* 待我处理 */}
      {permits.length || questions.length ? (
        <Card theme={theme}>
          <Text style={{ color: theme.foreground, fontWeight: "700" }}>待我处理 🔐{permits.length} · ❓{questions.length}</Text>
          {permits.slice(0, 5).map(p => (
            <View key={p.requestId} style={{ ...WRAP, marginTop: 6 }}>
              <Text style={{ color: theme.foreground }} numberOfLines={1}>🔐 {p.title || p.name || p.requestId.slice(0, 8)}</Text>
              <Btn theme={theme} label={permitBusy === p.requestId ? "处理中…" : "批准"} disabled={Boolean(permitBusy)} onPress={() => void judgePermit(p, "allow")} />
              <Btn theme={theme} label={permitBusy === p.requestId ? "处理中…" : "拒绝"} danger disabled={Boolean(permitBusy)} onPress={() => void judgePermit(p, "deny")} />
            </View>
          ))}
          {questions.slice(0, 3).map(q => {
            const selected = questionPicks[q.id] ?? q.picked;
            return (
              <View key={q.id} style={{ marginTop: 6 }}>
                <Text style={{ color: theme.foreground }} numberOfLines={2}>❓ {q.question}{q.multiSelect ? "（多选，点完提交）" : ""}</Text>
                <View style={{ ...WRAP, marginTop: 4 }}>
                  {(q.options ?? []).slice(0, 4).map((option, i) => (
                    <Btn key={`${option.label}-${i}`} theme={theme} label={`${selected.includes(option.label) ? "● " : "○ "}${option.label}`} primary={selected.includes(option.label)} disabled={questionBusy === q.id} onPress={() => void answerQuestion(q, option.label)} />
                  ))}
                  {q.multiSelect ? <Btn theme={theme} label="提交多选" primary disabled={questionBusy === q.id || !selected.length} onPress={() => void answerQuestion(q)} /> : null}
                </View>
              </View>
            );
          })}
        </Card>
      ) : null}

      {/* 任务清单进度 */}
      {progress ? (
        <Card theme={theme}>
          <View style={WRAP}>
            <Text style={{ color: theme.foreground, fontWeight: "700" }}>
              任务 {progress.completed}/{progress.total}{progress.total ? ` · 当前第 ${progress.current} 项` : ""}
            </Text>
            <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>与任务板同源：你在工作区开的对话 + 人工登记的任务</Text>
            {progress.blocked ? <Badge theme={theme} spec={{ text: `${progress.blocked} 项被依赖挡住`, color: "statusDanger" }} /> : null}
            {progress.allCompleted ? <Badge theme={theme} spec={{ text: "全部完成", color: "statusSuccess" }} /> : null}
          </View>
          <View style={{ marginTop: 6 }}>
            <Bar pct={progress.total ? (progress.completed / progress.total) * 100 : 0} color={theme.statusSuccess} />
          </View>
          {(data?.tasks ?? []).map(t => (
            <View key={t.id} style={{ ...WRAP, marginTop: 6, justifyContent: "flex-start" }}>
              <Text style={{ color: theme.foreground, flex: 1 }}>
                {STATUS_GLYPH[t.status] ?? "•"} {t.no}. {t.title}
                {t.blockedBy?.length ? ` ⛔等 ${t.blockedBy.join(",")}` : ""}
                {t.evidence ? " 🧪" : ""}
                {t.delivered ? " 📦" : ""}
              </Text>
              {t.source === "session" ? <Chip theme={theme} text="会话" /> : null}
              {t.source === "task" ? <Chip theme={theme} text="任务" /> : null}
              {t.owner ? <Chip theme={theme} text={t.owner} /> : null}
            </View>
          ))}
          {!data?.tasks?.length ? <Text style={{ color: theme.foregroundMuted, marginTop: 6 }}>没有任务记录。</Text> : null}
        </Card>
      ) : null}

      {/* 环境信息（Qoder 面板顶栏） */}
      {data?.usage ? (
        <Card theme={theme}>
          <Text style={{ color: theme.foreground, fontWeight: "700" }}>用量</Text>
          <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
            入 {(data.usage.inputTokens / 1000).toFixed(1)}k · 出 {(data.usage.outputTokens / 1000).toFixed(1)}k · 成本 ${data.usage.totalCostUsd?.toFixed?.(4) ?? data.usage.totalCostUsd}
          </Text>
          {data.usage.contextMax ? (
            <View style={{ marginTop: 6 }}>
              <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                上下文 {((data.usage.contextUsed ?? 0) / data.usage.contextMax * 100).toFixed(1)}%（{(data.usage.contextUsed ?? 0).toLocaleString()}/{data.usage.contextMax.toLocaleString()}）
              </Text>
              <Bar pct={((data.usage.contextUsed ?? 0) / data.usage.contextMax) * 100} color={(data.usage.contextUsed ?? 0) / data.usage.contextMax > 0.85 ? theme.statusDanger : theme.accent} />
            </View>
          ) : null}
        </Card>
      ) : null}

      {/* 分享（Qoder chat.sessionShare） */}
      <Card theme={theme}>
        <Text style={{ color: theme.foreground, fontWeight: "700" }}>分享 / 导出</Text>
        <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>Qoder 的分享不落云端：导出 JSON / Markdown / HTML 到 ~/.paseo/workflow/share</Text>
        <View style={{ ...WRAP, marginTop: 6 }}>
          <Btn theme={theme} label="复制 Markdown" onPress={() => exportNow("md", true)} />
          <Btn theme={theme} label="存 .md" onPress={() => exportNow("md")} />
          <Btn theme={theme} label="存 .html" onPress={() => exportNow("html")} />
          <Btn theme={theme} label="存 .json" onPress={() => exportNow("json")} />
          {busy ? <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>导出中…</Text> : null}
        </View>
      </Card>

      {agentId ? (
        <Card theme={theme}>
          <Text style={{ color: theme.foreground, fontWeight: "700" }}>会话动作</Text>
          <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>重开会话会中断当前轮并重新应用配置；归档不会删除记录。</Text>
          <View style={WRAP}>
            <Btn theme={theme} label="重试上一轮" disabled={Boolean(actionBusy) || data?.agent.activeTurn} onPress={() => void runAction("retry")} />
            <Btn theme={theme} label={confirmAction === "reload" ? "确认重载（中断当前轮）" : "重开会话套用配置"} disabled={Boolean(actionBusy)} onPress={() => void runAction("reload")} />
            <Btn theme={theme} label={confirmAction === "archive" ? "确认归档" : "归档会话"} danger disabled={Boolean(actionBusy)} onPress={() => void runAction("archive")} />
            {confirmAction ? <Btn theme={theme} label="取消" disabled={Boolean(actionBusy)} onPress={() => { setConfirmAction(null); setNote("已取消"); }} /> : null}
          </View>
        </Card>
      ) : null}

      <Text style={{ color: theme.foregroundMuted, fontSize: 12 }}>
        键位：Ctrl/⌘+Shift+S 打开任务板 · Ctrl/⌘+Shift+E 打开交互台 · Ctrl+` 开关终端侧栏（宿主自带）· Shift+? 宿主快捷键表
      </Text>
      {query.isFetching && !query.data ? <Text style={{ color: theme.foregroundMuted }}>读取中…</Text> : null}
    </ScrollView>
  );
}

function Card({ theme, children }: { theme: MonitorTheme; children: React.ReactNode }) {
  return <View style={{ backgroundColor: theme.surface1, borderColor: theme.border, borderWidth: 1, borderRadius: 10, padding: 12, ...GAP }}>{children}</View>;
}

function Chip({ theme, text }: { theme: MonitorTheme; text: string }) {
  return <Text style={{ color: theme.foregroundMuted, fontSize: 12, backgroundColor: "#00000010", borderRadius: 6, paddingHorizontal: 6 }}>{text}</Text>;
}

function Badge({ theme, spec }: { theme: MonitorTheme; spec: { text: string; color: string } }) {
  return <Text style={{ color: theme[spec.color] ?? theme.foregroundMuted, fontSize: 12, fontWeight: "700" }}>● {spec.text}</Text>;
}

function Btn({ theme, label, onPress, danger, primary, disabled }: { theme: MonitorTheme; label: string; onPress: () => void; danger?: boolean; primary?: boolean; disabled?: boolean }) {
  const color = danger ? theme.statusDanger : primary ? theme.surface0 : theme.foreground;
  return (
    <Pressable disabled={disabled} accessibilityRole="button" accessibilityState={{ disabled: Boolean(disabled) }} onPress={onPress} style={{ opacity: disabled ? 0.45 : 1, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 7, borderWidth: 1, borderColor: danger ? theme.statusDanger : primary ? theme.accent : theme.border, backgroundColor: primary ? theme.accent : "transparent" }}>
      <Text style={{ color, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}
