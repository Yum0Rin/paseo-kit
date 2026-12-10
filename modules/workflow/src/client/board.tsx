import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Pressable, ScrollView, Text, TextInput, View, type ViewStyle } from "react-native";
import type { z } from "zod";
import {
  boardActRpc,
  boardRpc,
  memorySetRpc,
  relaySetRpc,
  relayStatusRpc,
  schedulerSetRpc,
  schedulerStatusRpc,
  type activityViewSchema,
  type memoryViewSchema,
  type taskViewSchema,
  type worklineSchema,
} from "../shared/board";

type TaskView = z.infer<typeof taskViewSchema>;
type ActivityView = z.infer<typeof activityViewSchema>;
type WorklineView = z.infer<typeof worklineSchema>;
type MemoryView = z.infer<typeof memoryViewSchema>;

const GROUPS: Array<{ status: TaskView["status"]; label: string; hint: string }> = [
  { status: "doing", label: "进行中", hint: "已派发给会话、正在跑；点卡片标题直接跳到那个会话" },
  { status: "needs_input", label: "等你处理", hint: "agent 停下来等你拍板，去对应会话回它一句就能继续" },
  { status: "open", label: "待认领", hint: "还没人开工：可「认领」自己接，或「派发」给自动选型的供应商" },
  { status: "blocked", label: "阻塞", hint: "前置任务没完成或重排到达上限，需人工介入" },
  { status: "done", label: "已完成", hint: "做完的活；带验证证据的会进上方「可交付 · 待你 review」队列" },
];

const ORDER_RANK = ["doing", "needs_input", "blocked", "open", "done", "dropped"];

const KIND_LABEL: Record<ActivityView["kind"], string> = {
  agent: "会话",
  turn: "对话",
  job: "任务",
  tool: "命令",
  workspace: "工作区",
  permission: "权限",
  relay: "接力",
  task: "交付",
  message: "留言",
  memory: "内存",
};

const PRESSURE_LABEL: Record<MemoryView["pressure"], string> = {
  ok: "正常",
  warn: "偏紧",
  high: "高压",
  unknown: "未知",
};

const LINE_STATE_LABEL: Record<WorklineView["state"], string> = {
  open: "待开工",
  doing: "进行中",
  blocked: "阻塞",
  needs_input: "等你确认",
  done: "已完成",
};

function useBoard() {
  const list = useRpc(boardRpc);
  return useQuery({
    queryKey: ["workflow", "board"],
    queryFn: () => list({}),
    refetchInterval: 10_000,
    refetchIntervalInBackground: true,
    staleTime: 0,
  });
}

function useRelay() {
  const status = useRpc(relayStatusRpc);
  return useQuery({
    queryKey: ["workflow", "relay"],
    queryFn: () => status({}),
    refetchInterval: 10_000,
    refetchIntervalInBackground: true,
    staleTime: 0,
  });
}

function useScheduler() {
  const status = useRpc(schedulerStatusRpc);
  return useQuery({
    queryKey: ["workflow", "scheduler"],
    queryFn: () => status({}),
    refetchInterval: 10_000,
    refetchIntervalInBackground: true,
    staleTime: 0,
  });
}

/** 「几秒前」：用来确认轮询是否真的在跑 */
function secondsAgo(at: number): string {
  if (!at) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 2) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  return `${Math.floor(seconds / 60)} 分钟前`;
}

/** 截断显示，避免长 provider/model 名撑破卡片 */
function clipText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 刚刚 / 3 分钟前 / 2 小时前 / 具体时间 */
function relative(iso: string): string {
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return iso;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return new Date(iso).toLocaleString();
}

export function BoardItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const query = useBoard();
  const tasks = query.data?.tasks ?? [];
  const doing = tasks.filter((task) => task.status === "doing").length;
  const needsInput = tasks.filter((task) => task.status === "needs_input").length;
  const waiting = tasks.filter((task) => task.status === "open").length;
  const blocked = tasks.filter((task) => task.status === "blocked").length;
  const ready = tasks.filter((task) => task.reviewReady && !task.delivered).length;
  const parts = [
    needsInput > 0 ? `⚠${needsInput} 待确认` : null,
    ready > 0 ? `✓${ready} 可交付` : null,
    doing > 0 ? `${doing} 进行` : null,
    waiting > 0 ? `${waiting} 待领` : null,
    blocked > 0 ? `${blocked} 阻塞` : null,
  ].filter(Boolean);
  return (
    <SidebarRow
      icon="ListChecks"
      label={parts.length > 0 ? `任务板 · ${parts.join(" · ")}` : "任务板"}
      active={currentScreen?.screenId === "board"}
      onPress={() => openScreen({ screenId: "board" })}
    />
  );
}

export function BoardScreen({ theme, layout, navigation }: PluginScreenProps) {
  const query = useBoard();
  const relayQuery = useRelay();
  const schedulerQuery = useScheduler();
  const act = useRpc(boardActRpc);
  const setRelay = useRpc(relaySetRpc);
  const setScheduler = useRpc(schedulerSetRpc);
  const setMemory = useRpc(memorySetRpc);
  const tasks = query.data?.tasks ?? [];
  const relay = relayQuery.data;
  const scheduler = schedulerQuery.data;

  const [creating, setCreating] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftGoal, setDraftGoal] = useState("");
  const [dispatchNow, setDispatchNow] = useState(false);
  const [saveError, setSaveError] = useState("");
  // 留言：每张卡片独立的输入框开关与草稿
  const [composing, setComposing] = useState<Record<string, boolean>>({});
  const [msgDraft, setMsgDraft] = useState<Record<string, string>>({});

  async function run(id: string, action: "claim" | "done" | "reopen" | "dispatch" | "review_ready" | "delivered") {
    const result = await act({ id, action });
    if (!result.ok) setSaveError(result.message);
    await query.refetch();
  }

  async function sendMessage(id: string) {
    const text = (msgDraft[id] ?? "").trim();
    if (!text) return;
    const result = await act({ id, action: "message", text });
    if (result.ok) {
      setMsgDraft((prev) => ({ ...prev, [id]: "" }));
      setComposing((prev) => ({ ...prev, [id]: false }));
      setSaveError("");
    } else {
      setSaveError(result.message);
    }
    await query.refetch();
  }

  async function createTask() {
    const title = draftTitle.trim();
    if (!title) return;
    const result = await act({ action: "create", title, goal: draftGoal.trim() || undefined });
    if (result.ok) {
      if (dispatchNow && result.id) await act({ id: result.id, action: "dispatch" });
      setDraftTitle("");
      setDraftGoal("");
      setDispatchNow(false);
      setCreating(false);
      setSaveError("");
      await query.refetch();
    } else {
      setSaveError(result.message);
    }
  }

  async function toggleRelay(patch: { enabled?: boolean; dryRun?: boolean }) {
    await setRelay(patch);
    await relayQuery.refetch();
  }

  async function toggleScheduler(patch: { enabled?: boolean; dryRun?: boolean; autoDispatch?: boolean }) {
    await setScheduler(patch);
    await schedulerQuery.refetch();
  }
  async function toggleMemoryGate() {
    if (!memory) return;
    await setMemory({ gateEnabled: !memory.gateEnabled });
    await query.refetch();
  }
  const activity = query.data?.activity ?? [];
  const lines = query.data?.lines ?? [];
  const memory = query.data?.memory ?? null;
  const live = tasks.filter((task) => task.status !== "dropped");
  const archived = tasks.length - live.length;
  // 可交付队列：done 且带证据、尚未确认交付的人工任务
  const reviewReady = tasks.filter((task) => task.source === "task" && task.reviewReady && !task.delivered);
  const reviewIds = new Set(reviewReady.map((task) => task.id));

  // 每 5 秒重渲染一次让相对时间走字（原来 1 秒全列表重渲染，iPad 上偏卡）
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((value) => value + 1), 5_000);
    return () => clearInterval(timer);
  }, []);

  const styles = useMemo(
    () => ({
      // 滚动视口自身撑满宿主；内容容器不能再写 flex:1，否则高度被锁成视口高度、内容溢出也不可滚（iPad 上表现为一拖就回弹）
      scroll: { flex: 1, backgroundColor: theme.colors.surface0 },
      screen: { flexGrow: 1, padding: layout.compact ? 16 : 24, gap: 12 },
      column: { gap: 10, maxWidth: 760 },
      head: { flexDirection: "row" as const, alignItems: "baseline" as const, justifyContent: "space-between" as const },
      title: { color: theme.colors.foreground, fontSize: 18, fontWeight: "700" as const },
      action: { color: theme.colors.accent, fontSize: 12 },
      actionActive: { color: theme.colors.accent, fontSize: 12, fontWeight: "700" as const, textDecorationLine: "underline" as const },
      group: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const, marginTop: 8 },
      card: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 12,
        gap: 4,
      },
      name: { color: theme.colors.foreground, fontSize: 14 },
      meta: { color: theme.colors.foregroundMuted, fontSize: 11 },
      goal: { color: theme.colors.foregroundMuted, fontSize: 12 },
      receipt: { color: theme.colors.statusSuccess, fontSize: 11 },
      empty: { color: theme.colors.foregroundMuted, fontSize: 12 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 8,
        fontSize: 13,
      },
      error: { color: theme.colors.statusDanger, fontSize: 11 },
      relayRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const },
      chipOn: { color: theme.colors.statusSuccess, fontSize: 12, fontWeight: "600" as const },
      chipOff: { color: theme.colors.foregroundMuted, fontSize: 12 },
      row: { flexDirection: "row" as const, gap: 10, alignItems: "baseline" as const },
      kind: { color: theme.colors.foregroundMuted, fontSize: 11, width: 44 },
      feedText: { color: theme.colors.foreground, fontSize: 12, flex: 1 },
      feedTime: { color: theme.colors.foregroundMuted, fontSize: 11, width: 68, textAlign: "right" as const },
      divider: { height: 1, backgroundColor: theme.colors.border, marginVertical: 6 },
      lineHead: { flexDirection: "row" as const, alignItems: "baseline" as const, justifyContent: "space-between" as const, gap: 8 },
      lineTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const, flex: 1 },
      lineState: { color: theme.colors.foregroundMuted, fontSize: 11 },
      lineTask: { color: theme.colors.foregroundMuted, fontSize: 12 },
      msgText: { color: theme.colors.foreground, fontSize: 12 },
      badge: { color: theme.colors.accent, fontSize: 11 },
      // 深链接卡：左侧强调条 + 标题保持正文色（不整片下划线），右下角单独给「打开会话」入口标识
      cardTitle: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const, flex: 1 as const },
      cardShell: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, gap: 5 },
      cardJump: { borderLeftWidth: 3, borderLeftColor: theme.colors.accent },
      cardPressedBorder: { borderColor: theme.colors.accent },
      // 活动流是扁的一行，套同一个可点外壳但收窄内边距
      feedShell: { paddingVertical: 8, paddingHorizontal: 11, gap: 0 },
      errorBanner: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusDanger, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, gap: 5 },
      errorText: { color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" as const },
      errorHint: { color: theme.colors.foregroundMuted, fontSize: 11 },
      // 动作区：分隔线 + 右对齐胶囊按钮，与整卡「打开」热区分层
      actionRow: { flexDirection: "row" as const, gap: 8, justifyContent: "flex-end" as const, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 9, marginTop: 5 },
      actionGroup: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, justifyContent: "flex-end" as const },
      actionPill: { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 6, paddingHorizontal: 9, paddingVertical: 5 },
      actionPillPressed: { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1, opacity: 0.75 },
      groupHint: { color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 2 },
      primary: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" as const, backgroundColor: theme.colors.accent, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6 },
    }),
    [theme, layout.compact],
  );

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [groupBy, setGroupBy] = useState<"status" | "workspace">("status");

  const byStatus = (status: TaskView["status"]) =>
    tasks
      .filter((task) => task.status === status && !(status === "done" && reviewIds.has(task.id)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // 按工作区分门别类：无 workspaceId 的归到「未归属」；每个工作区内按状态排序
  const byWorkspace = useMemo(() => {
    const groups = new Map<string, TaskView[]>();
    for (const task of tasks) {
      const key = task.workspaceId || "__none__";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(task);
    }
    return [...groups.entries()]
      .map(([id, items]) => ({
        id,
        items: items.sort((a, b) => ORDER_RANK.indexOf(a.status) - ORDER_RANK.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt)),
      }))
      .sort((a, b) => b.items.length - a.items.length);
  }, [tasks]);

  const openAgent = navigation?.openAgent;

  /** 动作一律做成有底的小胶囊：一眼看出「这是按钮」，按下有回色 */
  function pill(label: string, onPress: () => void) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
        onPress={onPress}
        style={({ pressed }) => [styles.actionPill, pressed ? styles.actionPillPressed : null]}
      >
        <Text style={styles.action}>{label}</Text>
      </Pressable>
    );
  }

  /**
   * 可点卡的唯一外壳：整卡热区跳会话，左 3px 强调条 = 能跳，按下弹簧压缩、松手回弹。
   * 解析不到会话就退回静态卡，绝不留「点了没反应」的假热区。
   */
  function PressCard({
    agentId,
    jumpLabel,
    shell,
    children,
  }: {
    agentId?: string;
    jumpLabel: string;
    shell?: ViewStyle | ViewStyle[];
    children: ReactNode;
  }) {
    const jumpable = !!openAgent && !!agentId;
    const press = useRef(new Animated.Value(0)).current;
    const depth = press.interpolate({ inputRange: [0, 1], outputRange: [0, 1.5] });
    const springTo = (value: number) => {
      Animated.spring(press, { toValue: value, useNativeDriver: true, friction: 4, tension: 240 }).start();
    };
    if (!jumpable) {
      return <View style={[styles.cardShell, shell]}>{children}</View>;
    }
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={jumpLabel}
        onPressIn={() => springTo(1)}
        onPressOut={() => springTo(0)}
        onPress={() => openAgent?.({ agentId: agentId ?? "" })}
        style={({ pressed }) => [
          styles.cardShell,
          styles.cardJump,
          pressed ? styles.cardPressedBorder : null,
          shell,
        ]}
      >
        <Animated.View
          style={{
            flex: 1,
            gap: 5,
            transform: [
              { scale: press.interpolate({ inputRange: [0, 1], outputRange: [1, 0.98] }) },
              { translateY: depth },
            ],
          }}
        >
          {children}
        </Animated.View>
      </Pressable>
    );
  }

  /** 共享任务卡：整卡热区跳会话，动作区是分隔线下的胶囊按钮。 */
  function TaskCardRow({ task }: { task: TaskView }) {
    const agentId = task.dispatchedAgentId ?? task.agentId;
    const body = (
      <>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {task.title}
        </Text>
        <Text style={styles.meta}>
          {task.source === "session" ? "会话" : "任务"}
          {task.owner ? ` · @${task.ownerName ?? task.owner.slice(0, 8)}` : ""} · 更新 {relative(task.updatedAt)}
          {task.deps.length > 0 ? ` · 依赖 ${task.deps.join(", ")}` : ""}
          {task.priority ? ` · P${task.priority}` : ""}
          {task.attempts ? ` · 重排${task.attempts}` : ""}
        </Text>
        {task.blockedReason ? <Text style={styles.error}>阻塞：{task.blockedReason}</Text> : null}
        {task.usage && task.usage.cost > 0 ? (
          <Text style={styles.meta}>
            用量 {task.usage.input.toLocaleString()}↑ / {task.usage.output.toLocaleString()}↓ · ${task.usage.cost.toFixed(4)}
          </Text>
        ) : null}
        {task.goal ? <Text style={styles.goal}>目标：{task.goal}</Text> : null}
        {task.routing ? (
          <Text style={styles.goal}>
            自动选型：{task.routing.provider}/{task.routing.model} [{task.routing.tier}] · {task.routing.reason}
            {task.routing.balanceStale ? "（余额快照过期）" : ""}
          </Text>
        ) : null}
        {task.note ? <Text style={styles.meta}>备注：{task.note}</Text> : null}
        {task.receipt ? <Text style={styles.receipt}>回执：{task.receipt}</Text> : null}
        {task.evidence ? <Text style={styles.receipt}>验证：{task.evidence}</Text> : null}
        {task.status === "done" && !task.reviewReady && !task.delivered && task.source === "task" ? (
          <Text style={styles.meta}>缺验证证据，未进可交付队列（agent 用 wf_task_deliver 补证）</Text>
        ) : null}
        {task.messages && task.messages.length > 0 ? (
          <View>
            <Text style={styles.badge}>💬 {task.messages.length} 条留言</Text>
            {task.messages.slice(-2).map((m) => (
              <Text key={m.msgId} style={styles.msgText} numberOfLines={2}>
                [{m.from === "user" ? "我" : m.from.slice(0, 8)}] {m.text}
              </Text>
            ))}
          </View>
        ) : null}
        {task.source === "task" ? (
          <View style={styles.actionRow}>
            <View style={styles.actionGroup}>
              {task.routing && task.status !== "done" && task.status !== "blocked" ? (
                pill(task.dispatchedAgentId ? "再派发" : "派发", () => run(task.id, "dispatch"))
              ) : null}
              {task.status === "open" ? pill("认领", () => run(task.id, "claim")) : null}
              {task.status !== "done"
                ? pill("标记完成", () => run(task.id, "done"))
                : pill("重新打开", () => run(task.id, "reopen"))}
              {pill(composing[task.id] ? "取消留言" : "留言", () =>
                setComposing((prev) => ({ ...prev, [task.id]: !prev[task.id] })),
              )}
            </View>
          </View>
        ) : null}
        {task.source === "task" && composing[task.id] ? (
          <View style={{ gap: 6 }}>
            <TextInput
              style={styles.input}
              placeholder="给这条线的 agent 留言 / 交接…"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={msgDraft[task.id] ?? ""}
              onChangeText={(text) => setMsgDraft((prev) => ({ ...prev, [task.id]: text }))}
            />
            {pill("发送留言", () => void sendMessage(task.id))}
          </View>
        ) : null}
      </>
    );
    return (
      <PressCard agentId={agentId} jumpLabel={`打开会话：${clipText(task.title, 40)}`}>
        {body}
      </PressCard>
    );
  }

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.screen}>
      <View style={styles.column}>
        <View style={styles.head}>
          <Text style={styles.title}>任务板（{live.length}）</Text>
          <View style={{ flexDirection: "row", gap: 12 }}>
            <Pressable accessibilityRole="button" onPress={() => setCreating((v) => !v)}>
              <Text style={styles.action}>{creating ? "取消" : "+ 新建"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => query.refetch()}>
              <Text style={styles.action}>{query.isFetching ? "刷新中…" : "刷新"}</Text>
            </Pressable>
          </View>
        </View>
        <Text style={styles.meta}>
          更新于 {secondsAgo(query.dataUpdatedAt)} · 每 10 秒自动刷新 · 事件日志 ~/.paseo/workflow/events.jsonl
          {archived > 0 ? ` · ${archived} 条已归档` : ""}
        </Text>

        {/* board.list 挂掉时以前是「静默变 0」（曾踩坑：输出 zod 校验越界让整包失败），现在必须把故障和重试上屏 */}
        {query.isError ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorText}>
              任务数据拉取失败：{String(query.error?.message ?? query.error ?? "未知错误")}
            </Text>
            <Text style={styles.errorHint}>
              服务侧日志正常 ≠ 客户端拿到数据。先点「立刻重试」；仍失败就查 shared/board.ts 的 board.list 输出校验与 `paseo plugin logs workflow`。
            </Text>
            <View style={styles.actionRow}>
              <View style={styles.actionGroup}>
                {pill("立刻重试", () => void query.refetch())}
              </View>
            </View>
          </View>
        ) : null}

        {creating ? (
          <View style={styles.card}>
            <TextInput
              style={styles.input}
              placeholder="一句话目标（必填）"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={draftTitle}
              onChangeText={setDraftTitle}
            />
            <TextInput
              style={styles.input}
              placeholder="完成标准（可选）"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={draftGoal}
              onChangeText={setDraftGoal}
            />
            <Text style={styles.hint}>provider/model 由系统按目标自动选定，不手填。</Text>
            <Pressable accessibilityRole="button" onPress={() => setDispatchNow((v) => !v)}>
              <Text style={dispatchNow ? styles.chipOn : styles.chipOff}>
                {dispatchNow ? "☑ 创建后立即按选型派发" : "☐ 创建后只登记，稍后手动派发"}
              </Text>
            </Pressable>
            {saveError ? <Text style={styles.error}>{saveError}</Text> : null}
            <View style={styles.row}>
              <Pressable accessibilityRole="button" onPress={() => void createTask()}>
                <Text style={styles.action}>创建任务</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {relay ? (
          <View style={styles.card}>
            <Text style={styles.group}>自动接力</Text>
            <View style={styles.relayRow}>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="自动接力总开关"
                accessibilityState={{ checked: relay.enabled }}
                hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                onPress={() => void toggleRelay({ enabled: !relay.enabled })}
              >
                <Text style={relay.enabled ? styles.chipOn : styles.chipOff}>
                  {relay.enabled ? "●" : "○"} 接力总开关
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="接力空跑"
                accessibilityState={{ checked: relay.dryRun }}
                hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                onPress={() => void toggleRelay({ dryRun: !relay.dryRun })}
              >
                <Text style={relay.dryRun ? styles.chipOn : styles.chipOff}>
                  {relay.dryRun ? "●" : "○"} 接力空跑（只记不真换会话）
                </Text>
              </Pressable>
              <Text style={styles.meta}>累计 {relay.totalRelays} 次</Text>
            </View>
            {relay.lastRelay ? (
              <Text style={styles.meta}>
                最近：{clipText(relay.lastRelay.fromProvider, 12)} → {clipText(relay.lastRelay.provider, 12)}/
                {clipText(relay.lastRelay.model, 16)} · {relay.lastRelay.ok ? "成功" : "失败"} · {relative(relay.lastRelay.ts)}
              </Text>
            ) : (
              <Text style={styles.meta}>尚无接力记录</Text>
            )}
            <Text style={styles.hint}>点状态切换开关，即时生效（改 relay.json 的 enabled/dryRun）。</Text>
          </View>
        ) : null}

        {scheduler ? (
          <View style={styles.card}>
            <Text style={styles.group}>任务调度器</Text>
            <View style={styles.relayRow}>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="调度器总开关"
                accessibilityState={{ checked: scheduler.enabled }}
                hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                onPress={() => void toggleScheduler({ enabled: !scheduler.enabled })}
              >
                <Text style={scheduler.enabled ? styles.chipOn : styles.chipOff}>
                  {scheduler.enabled ? "●" : "○"} 调度器总开关
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="调度器空跑"
                accessibilityState={{ checked: scheduler.dryRun }}
                hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                onPress={() => void toggleScheduler({ dryRun: !scheduler.dryRun })}
              >
                <Text style={scheduler.dryRun ? styles.chipOn : styles.chipOff}>
                  {scheduler.dryRun ? "●" : "○"} 空跑（只排队不建会话）
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="自动派发"
                accessibilityState={{ checked: scheduler.autoDispatch }}
                hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                onPress={() => void toggleScheduler({ autoDispatch: !scheduler.autoDispatch })}
              >
                <Text style={scheduler.autoDispatch ? styles.chipOn : styles.chipOff}>
                  {scheduler.autoDispatch ? "●" : "○"} 自动派发
                </Text>
              </Pressable>
            </View>
            <Text style={styles.meta}>
              就绪 {scheduler.pending.length} · 进行中 {scheduler.doing} · 并发上限 {scheduler.maxConcurrent} · 重排上限 {scheduler.maxAttempts}
            </Text>
            <Text style={styles.hint}>
              默认空跑+手动派发：想让任务自动排队开工，先把「自动派发」打开观察事件日志，再关「空跑」实际执行。改完下次 tick 生效。
            </Text>
          </View>
        ) : null}

        {memory ? (
          <View style={styles.card}>
            <Text style={styles.group}>内存守护</Text>
            <View style={styles.relayRow}>
              <Text style={memory.pressure === "high" ? styles.error : memory.pressure === "warn" ? styles.badge : styles.chipOn}>
                压力 {PRESSURE_LABEL[memory.pressure]}
              </Text>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="内存门闸"
                accessibilityState={{ checked: memory.gateEnabled }}
                hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                onPress={() => void toggleMemoryGate()}
              >
                <Text style={memory.gateEnabled ? styles.chipOn : styles.chipOff}>
                  {memory.gateEnabled ? "●" : "○"} 内存门闸（高压时拦新派发）
                </Text>
              </Pressable>
              <Text style={styles.meta}>{relative(memory.ts)}</Text>
            </View>
            <Text style={styles.meta}>
              物理 {memory.physical.totalGB - memory.physical.freeGB} / {memory.physical.totalGB} GB（{memory.physical.usedPct}%）
              {memory.commit
                ? ` · 提交 ${memory.commit.usedGB} / ${memory.commit.limitGB} GB（${memory.commit.usedPct}%）`
                : " · 提交量未知（仅物理）"}
            </Text>
            {memory.top.slice(0, 3).map((p) => (
              <Text key={p.name} style={styles.meta}>
                {p.name} ×{p.count} · 私有 {p.privMB} MB · 工作集 {p.wsMB} MB
              </Text>
            ))}
            <Text style={styles.hint}>
              按进程名聚合（agent 无 pid，未做会话级归因）。门闸只拦新派发、不杀进程；阈值与开关在 memory.json / memory.set。
              {memory.error ? ` 查询降级：${memory.error}` : ""}
            </Text>
          </View>
        ) : null}

        {live.length === 0 ? (
          <View style={styles.card}>
            <Text style={styles.name}>这里会出现你登记的任务，以及各会话自动投影的进展</Text>
            <Pressable accessibilityRole="button" onPress={() => setCreating((v) => !v)} style={{ alignSelf: "flex-start" }}>
              <Text style={styles.primary}>+ 新建第一条任务</Text>
            </Pressable>
            <Text style={styles.hint}>
              任务板是给「多会话 / 多 agent 并行」用的：谁在做什么、依赖谁、做完交了什么回执，都落在这一张表上，会话断了也能接手。
            </Text>
            <Text style={styles.hint}>
              agent 在会话里可直接调 wf_task_create / claim / update / done；命令行用
              {" "}node ~/Tools/paseo-plugins/workflow/bin/wf.mjs task create --title "..."。
            </Text>
          </View>
        ) : null}

        {lines.length > 0 ? (
          <View>
            <Text style={styles.group}>工作线（{lines.length}）· 主线无前置，支线依赖它</Text>
            {lines.map((line) => {
              const pct = line.total ? Math.round((line.done / line.total) * 100) : 0;
              return (
                <PressCard key={line.id} agentId={line.agentId} jumpLabel={`打开工作线会话：${clipText(line.title, 40)}`}>
                  <View style={styles.lineHead}>
                    <Text style={styles.lineTitle} numberOfLines={1}>{line.title}</Text>
                    <Text style={styles.lineState}>
                      {LINE_STATE_LABEL[line.state]} · {line.done}/{line.total} ({pct}%)
                      {line.cost > 0 ? ` · $${line.cost.toFixed(4)}` : ""}
                      {line.reviewReady > 0 ? ` · ✓${line.reviewReady}` : ""}
                    </Text>
                  </View>
                  {line.tasks.map((t) => (
                    <Text key={t.id} style={[styles.lineTask, { paddingLeft: 8 + t.depth * 14 }]} numberOfLines={1}>
                      {t.depth > 0 ? "└ " : "■ "}[{t.status}] {t.title}{t.reviewReady ? " ✓" : ""}
                    </Text>
                  ))}
                </PressCard>
              );
            })}
          </View>
        ) : null}

        {reviewReady.length > 0 ? (
          <View>
            <Text style={styles.group}>可交付 · 待你 review（{reviewReady.length}）</Text>
            {reviewReady.map((task) => (
              <PressCard key={task.id} agentId={task.dispatchedAgentId ?? task.agentId} jumpLabel={`打开会话：${clipText(task.title, 40)}`}>
                <Text style={styles.cardTitle} numberOfLines={2}>{task.title}</Text>
                {task.pr ? <Text style={styles.meta}>PR：{task.pr}</Text> : null}
                {task.evidence ? <Text style={styles.receipt}>验证：{task.evidence}</Text> : null}
                {task.receipt ? <Text style={styles.meta}>回执：{task.receipt}</Text> : null}
                <View style={styles.actionRow}>
                  <View style={styles.actionGroup}>
                    {pill("确认已交付", () => run(task.id, "delivered"))}
                    {pill("打回重做", () => run(task.id, "reopen"))}
                  </View>
                </View>
              </PressCard>
            ))}
          </View>
        ) : null}

        <View style={styles.row}>
          <Text style={styles.group}>任务视图</Text>
          <Pressable accessibilityRole="button" onPress={() => setGroupBy("status")}>
            <Text style={groupBy === "status" ? styles.actionActive : styles.action}>按状态</Text>
          </Pressable>
          <Text style={styles.meta}>|</Text>
          <Pressable accessibilityRole="button" onPress={() => setGroupBy("workspace")}>
            <Text style={groupBy === "workspace" ? styles.actionActive : styles.action}>按工作区</Text>
          </Pressable>
        </View>

        {groupBy === "workspace" ? (
          <View>
            {byWorkspace.map((group) => {
              const key = `ws-${group.id}`;
              const open = expanded[key] ?? false;
              const limit = 6;
              const shown = open ? group.items : group.items.slice(0, limit);
              const label = group.id === "__none__" ? "未归属工作区" : clipText(group.id, 28);
              return (
                <View key={group.id}>
                  <Text style={styles.group}>{label}（{group.items.length}）</Text>
                  <Text style={styles.groupHint}>这个工作区里开的对话和登记的任务都归到这里。</Text>
                  {shown.map((task) => (
                    <TaskCardRow key={task.id} task={task} />
                  ))}
                  {group.items.length > limit ? (
                    <Pressable accessibilityRole="button" onPress={() => setExpanded((prev) => ({ ...prev, [key]: !open }))}>
                      <Text style={styles.action}>{open ? "收起" : `还有 ${group.items.length - limit} 条 · 展开`}</Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {groupBy === "status" ? GROUPS.map((group) => {
          const items = byStatus(group.status);
          // 已完成默认只露最近 5 条，其余分组 8 条；点「还有 N 条」展开
          const limit = group.status === "done" ? 5 : 8;
          const open = expanded[group.status] ?? false;
          const shown = open ? items : items.slice(0, limit);
          return (
            <View key={group.status}>
              <Text style={styles.group}>
                {group.label}（{items.length}）
              </Text>
              <Text style={styles.groupHint}>{group.hint}</Text>
              {items.length === 0 ? <Text style={styles.empty}>—</Text> : null}
              {shown.map((task) => (
                <TaskCardRow key={task.id} task={task} />
              ))}
              {items.length > limit ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setExpanded((prev) => ({ ...prev, [group.status]: !open }))}
                >
                  <Text style={styles.action}>
                    {open ? "收起" : `还有 ${items.length - limit} 条更早的 · 展开`}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        }) : null}

        <View style={styles.divider} />
        <Text style={styles.group}>最近活动（{activity.length}）</Text>
        {activity.length === 0 ? <Text style={styles.empty}>还没有事件。</Text> : null}
        {activity.map((item, index) => (
          <PressCard
            key={`${item.ts}-${index}`}
            agentId={item.agentId}
            jumpLabel={`打开会话：${clipText(item.text, 40)}`}
            shell={styles.feedShell}
          >
            <View style={styles.row}>
              <Text style={styles.kind}>{KIND_LABEL[item.kind]}</Text>
              <Text style={styles.feedText} numberOfLines={1}>
                {item.text}
                {item.count > 1 ? ` ×${item.count}` : ""}
              </Text>
              <Text style={styles.feedTime}>{relative(item.ts)}</Text>
            </View>
          </PressCard>
        ))}      </View>
    </ScrollView>
  );
}
