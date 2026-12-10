/**
 * 每个会话 composer pill 的 popover：直接在这个对话里开关目标（抄 dsh-goal 的目标横幅 + 里程碑抽屉）。
 * props 展开 PluginButtonContext：context==="agent" 时有 agentId；close() 关弹层。
 */
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { goalListRpc, goalSetRpc, type milestoneSchema } from "../shared/parity";
import type { z } from "zod";

type Colors = Record<string, string>;
type Milestone = z.infer<typeof milestoneSchema>;

const STATUS_LABEL: Record<string, string> = { active: "进行中", paused: "已暂停", complete: "已完成", blocked: "已阻塞" };
const MS_LABEL: Record<string, string> = { pending: "待办", in_progress: "进行中", completed: "已完成", failed: "失败" };

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

/**
 * 弹层可能被宿主重建（切会话、pill 变更），本地 useState 会整份丢掉，打字中途白打。
 * 草稿按 agentId 放在模块级，重挂后捞得回来；edited 标记哪些字段是人写的，没写过的等 goal 到齐后回填。
 */
type DraftField = "objective" | "maxTurns" | "msTitle" | "verifyCmd";
type Draft = Record<DraftField, string> & { edited: Partial<Record<DraftField, boolean>> };
const drafts = new Map<string, Draft>();

function draftOf(agentId: string): Draft {
  let d = drafts.get(agentId);
  if (!d) {
    d = { objective: "", maxTurns: "", msTitle: "", verifyCmd: "", edited: {} };
    drafts.set(agentId, d);
  }
  return d;
}

export function GoalPopover(props: PluginButtonContentProps & { theme?: { colors: Colors } }) {
  const colors = (props.theme?.colors ?? {}) as Colors;
  const { close } = props;
  const agentId = props.context === "agent" ? props.agentId : "";
  const list = useRpc(goalListRpc);
  const setGoal = useRpc(goalSetRpc);
  const query = useQuery({
    queryKey: ["workflow", "goal-popover", agentId],
    queryFn: () => list({}),
    refetchInterval: 5000,
    refetchIntervalInBackground: true,
  });
  const goal = (query.data?.goals ?? []).find(g => g.agentId === agentId) ?? null;
  const draft = draftOf(agentId);
  const [objective, setObjective] = useState(draft.objective);
  const [maxTurns, setMaxTurns] = useState(draft.maxTurns);
  const [msTitle, setMsTitle] = useState(draft.msTitle);
  const [verifyCmd, setVerifyCmd] = useState(draft.verifyCmd);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  const bind = (field: DraftField, setter: (v: string) => void) => (v: string) => {
    draft[field] = v;
    draft.edited[field] = true;
    setter(v);
  };

  // goal 是异步到的：首帧常常还是 null，此时若不做回填，「发布更新」会把没填的预算当成"不限"写掉
  const serverObjective = goal?.objective ?? "";
  const serverMaxTurns = goal?.maxTurns ? String(goal.maxTurns) : "";
  useEffect(() => {
    if (!goal) return;
    if (!draft.edited.objective && draft.objective !== serverObjective) {
      draft.objective = serverObjective; setObjective(serverObjective);
    }
    if (!draft.edited.maxTurns && draft.maxTurns !== serverMaxTurns) {
      draft.maxTurns = serverMaxTurns; setMaxTurns(serverMaxTurns);
    }
  }, [goal, serverObjective, serverMaxTurns, draft]);

  const call = async (patch: Record<string, unknown>) => {
    if (!agentId || busy) return;
    setBusy(true); setNote("");
    try {
      const text = objective.trim() || goal?.objective || "";
      const turns = maxTurns.trim() ? Math.max(1, Number(maxTurns)) : null;
      const result = await setGoal({
        agentId,
        ...patch,
        ...(patch.objective !== undefined || patch.clear ? { objective: text || undefined, maxTurns: turns } : {}),
      } as Parameters<typeof setGoal>[0]);
      setNote(result.message);
      draft.objective = text; draft.edited.objective = false; setObjective(text);
      draft.maxTurns = turns ? String(turns) : ""; draft.edited.maxTurns = false; setMaxTurns(draft.maxTurns);
      await query.refetch();
    } catch (error) {
      setNote(`失败：${(error as Error)?.message ?? error}`);
    } finally { setBusy(false); }
  };

  const pct = goal?.maxTurns ? Math.min(100, (goal.turnsUsed / goal.maxTurns) * 100) : 0;
  const done = goal?.milestones.filter(m => m.status === "completed").length ?? 0;
  const msTone = (status: string): string =>
    status === "completed" ? colors.statusSuccess
      : status === "failed" ? (colors.statusDanger ?? colors.error)
        : status === "in_progress" ? colors.accent
          : colors.foregroundMuted;

  // 用时/轮次原本只在 turn 结束时累加，整个本轮期间数字冻着，看着就是"0s / 0 轮 坏了"。
  // runningSince 是服务端写的本轮开始时刻（同一台机器，时钟可直接减），本地每秒插值一次。
  const runningSince = goal?.runningSince ?? null;
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!runningSince) return;
    setTick(Date.now());
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runningSince]);
  const liveSeconds = (goal?.timeUsedSeconds ?? 0) + (runningSince ? Math.max(0, (tick - runningSince) / 1000) : 0);
  const meta = { color: colors.foregroundMuted, fontSize: 11 } as const;
  const turnText = goal ? `${goal.turnsUsed}${goal.maxTurns ? ` / ${goal.maxTurns}` : ""} 轮` : "";
  // startedAt 是设目标的时刻：没有任何 live 轮次时用它说明"目标挂着但在等"，别让界面只剩一个像坏掉的 0s
  const sinceSet = goal && Number.isFinite(Date.parse(goal.startedAt)) ? Math.max(0, (Date.now() - Date.parse(goal.startedAt)) / 1000) : 0;

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : Platform.OS === "android" ? "height" : undefined}
      keyboardVerticalOffset={8}
      style={{ maxHeight: 460 }}
    >
    <ScrollView
      style={{ maxHeight: 460 }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{ gap: 8, minWidth: 300, maxWidth: 380, padding: 4 }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 14 }}>这个对话的目标</Text>
        <Pressable accessibilityRole="button" onPress={close}><Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>收起</Text></Pressable>
      </View>

      {goal ? (
        <View style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8, gap: 4 }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }} numberOfLines={3}>{goal.objective}</Text>
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            <Text style={{ color: goal.overLimit ? colors.statusDanger : colors.accent, fontSize: 11 }}>
              {STATUS_LABEL[goal.status] ?? goal.status}
            </Text>
            {runningSince ? (
              <>
                <Text style={meta}>· 用时 {clock(liveSeconds)}</Text>
                <Text style={meta}>· {turnText}（本轮进行中）</Text>
              </>
            ) : goal.turnsUsed > 0 ? (
              <>
                <Text style={meta}>· 用时 {clock(liveSeconds)}</Text>
                <Text style={meta}>· {turnText}（待下一轮）</Text>
              </>
            ) : (
              <Text style={meta}>· 已挂 {clock(sinceSet)} · 0 轮（还没跑完一轮）</Text>
            )}
            {goal.etaSeconds != null ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>· ETA {clock(goal.etaSeconds)}</Text> : null}
            {goal.ownerAgentId && goal.ownerAgentId !== agentId ? <Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 11 }}>他人持有</Text> : null}
          </View>
          {goal.maxTurns ? (
            <View style={{ height: 4, backgroundColor: colors.border, borderRadius: 2, overflow: "hidden" }}>
              <View style={{ height: 4, width: `${pct}%`, backgroundColor: goal.overLimit ? colors.statusDanger : colors.accent }} />
            </View>
          ) : null}
          {goal.milestones.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>里程碑 {done}/{goal.milestones.length}</Text> : null}
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: Boolean(goal.autoDrive) }}
            onPress={() => void call({ autoDrive: !goal.autoDrive })}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}
          >
            <Text style={{ color: goal.autoDrive ? colors.accent : colors.foregroundMuted, fontSize: 12 }}>
              {goal.autoDrive ? "☑" : "☐"} 伪自动驱动（每轮结束自动发继续消息，超预算/暂停自动停）
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: Boolean(goal.autoMode) }}
            onPress={() => void call({ autoMode: !goal.autoMode })}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}
          >
            <Text style={{ color: goal.autoMode ? colors.accent : colors.foregroundMuted, fontSize: 12 }}>
              {goal.autoMode ? "☑" : "☐"} 无人值守（自动切 auto/yolo，不等拍板；目标结束恢复原模式）
            </Text>
          </Pressable>
          {goal.unattendedModeId ? <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>当前无人值守模式：{goal.unattendedModeId}</Text> : null}
        </View>
      ) : (
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>还没设目标。设了之后每轮自动记账，超预算会提醒，里程碑可挂验证命令。</Text>
      )}

      {/* 目标编辑 */}
      <TextInput
        style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8, color: colors.foreground, fontSize: 12 }}
        placeholder="最终交付是什么？（一句话，可验证）"
        placeholderTextColor={colors.foregroundMuted}
        value={objective}
        onChangeText={bind("objective", setObjective)}
      />
      <TextInput
        style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8, color: colors.foreground, fontSize: 12 }}
        placeholder="轮次预算（留空=不限）"
        placeholderTextColor={colors.foregroundMuted}
        keyboardType="numeric"
        value={maxTurns}
        onChangeText={bind("maxTurns", setMaxTurns)}
      />
      {/* 主操作：实心按钮，填完目标后一眼能看到 */}
      <Pressable
        accessibilityRole="button"
        disabled={busy || (!objective.trim() && !goal)}
        accessibilityState={{ disabled: busy || (!objective.trim() && !goal) }}
        onPress={() => void call({ objective: objective.trim() || goal?.objective, autoMode: true })}
        style={{ opacity: busy || (!objective.trim() && !goal) ? 0.45 : 1, backgroundColor: colors.accent, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 12, alignItems: "center" }}
      >
        <Text style={{ color: colors.surface0 ?? colors.background, fontSize: 13, fontWeight: "700" }}>
          {busy ? "提交中…" : goal ? "发布更新" : "发布目标"}
        </Text>
      </Pressable>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {goal?.status === "active" ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void call({ status: "paused" })} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, borderWidth: 1, borderColor: colors.border }}><Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>暂停</Text></Pressable>
        ) : null}
        {goal?.status === "paused" || goal?.status === "blocked" ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void call({ status: "active" })} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, borderWidth: 1, borderColor: colors.accent }}><Text style={{ color: colors.accent, fontSize: 12 }}>继续</Text></Pressable>
        ) : null}
        {goal && goal.status !== "complete" ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void call({ status: "complete" })} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, borderWidth: 1, borderColor: colors.border }}><Text style={{ color: colors.statusSuccess ?? colors.accent, fontSize: 12 }}>完成</Text></Pressable>
        ) : null}
        {goal ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void call({ clear: true })} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, borderWidth: 1, borderColor: colors.border }}><Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 12 }}>关闭目标</Text></Pressable>
        ) : null}
      </View>

      {/* 里程碑：抄 dsh-goal 的清单 + 验证命令 */}
      {goal ? (
        <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 8, gap: 6 }}>
          <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>里程碑</Text>
          {goal.milestones.map((m, i) => (
            <View key={m.id} style={{ backgroundColor: colors.surface1, borderRadius: 6, padding: 7, gap: 3 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text style={{ color: msTone(m.status), fontSize: 11 }}>{MS_LABEL[m.status] ?? m.status}</Text>
                <Text style={{ color: colors.foreground, fontSize: 12, flex: 1 }} numberOfLines={2}>{m.title}</Text>
                {m.status !== "completed" ? (
                  <Pressable accessibilityRole="button" disabled={busy} onPress={() => void call({ milestoneOp: "complete", milestoneId: m.id })}>
                    <Text style={{ color: colors.accent, fontSize: 11 }}>完成</Text>
                  </Pressable>
                ) : null}
                <Pressable accessibilityRole="button" disabled={busy} onPress={() => void call({ milestoneOp: "remove", milestoneId: m.id })}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>删</Text>
                </Pressable>
              </View>
              {m.verificationCommand ? <Text style={{ color: colors.foregroundMuted, fontSize: 10 }} numberOfLines={1}>验证：{m.verificationCommand}</Text> : null}
              {m.verificationError ? <Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 10 }} numberOfLines={2}>门禁未过：{m.verificationError}</Text> : null}
              {m.checklist.map((c, ci) => (
                <Pressable key={c.id} accessibilityRole="checkbox" onPress={() => void call({ milestoneOp: "check", milestoneId: m.id, checkIndex: ci, checkDone: !c.done })}>
                  <Text style={{ color: c.done ? colors.statusSuccess : colors.foregroundMuted, fontSize: 11 }}>  {c.done ? "☑" : "☐"} {c.text}</Text>
                </Pressable>
              ))}
            </View>
          ))}
          <TextInput
            style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 7, color: colors.foreground, fontSize: 12 }}
            placeholder="新里程碑标题"
            placeholderTextColor={colors.foregroundMuted}
            value={msTitle}
            onChangeText={bind("msTitle", setMsTitle)}
          />
          <TextInput
            style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 7, color: colors.foreground, fontSize: 12 }}
            placeholder="验证命令（可选，如 npm test；走安全门禁）"
            placeholderTextColor={colors.foregroundMuted}
            value={verifyCmd}
            onChangeText={bind("verifyCmd", setVerifyCmd)}
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy || !msTitle.trim()}
            accessibilityState={{ disabled: busy || !msTitle.trim() }}
            onPress={() => {
              void call({ milestoneOp: "add", milestoneTitle: msTitle.trim(), verificationCommand: verifyCmd.trim() || null }).then(() => {
                draft.msTitle = ""; draft.edited.msTitle = false; setMsTitle("");
                draft.verifyCmd = ""; draft.edited.verifyCmd = false; setVerifyCmd("");
              });
            }}
            style={{ opacity: busy || !msTitle.trim() ? 0.45 : 1, backgroundColor: colors.accent, borderRadius: 8, paddingVertical: 9, alignItems: "center" }}
          >
            <Text style={{ color: colors.surface0 ?? colors.background, fontSize: 12, fontWeight: "700" }}>加里程碑</Text>
          </Pressable>
        </View>
      ) : null}

      {note ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{note}</Text> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>命令族：/wf-goal status|pause|resume|complete|clear|take|milestone|autodrive</Text>
    </ScrollView>
    </KeyboardAvoidingView>
  );
}
