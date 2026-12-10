import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { BoardItem, BoardScreen } from "./client/board";
import { ParityItem, ParityScreen } from "./client/parity";
import { AnsweredCard, QuestionCard, answeredCardSchema, questionCardSchema } from "./client/cards";
import { MonitorPanel } from "./client/monitor";
import { copyText } from "@getpaseo/plugin/client/ui";
import { agentActRpc, goalListRpc, goalSetRpc, shareExportRpc } from "./shared/parity";
import { newActionId } from "./shared/actions";
import { NOTE_KIND, NoteCard, noteCardSchema, noteForCompaction, noteForCompactionSummary } from "./client/notes";
import { bindAudioClient } from "./client/ding";
import { registerMonitorPills } from "./client/pills";
import { emitPluginEvent, onWebKeydown } from "./client/web";

const noteProof = new Set<string>();
type ThemeColors = PluginTheme["colors"] & Record<string, string>;

function emit(name: string, detail?: unknown) {
  emitPluginEvent(name, detail);
}

export default function contribute(client: PluginClientContext) {
  bindAudioClient(client);
  const openAgentMonitor = async (agentId: string) => {
    const handle = client.paseo.agents.ref(agentId);
    await handle.refresh();
    if (!handle.workspaceId) throw new Error("刷新后仍读不到这个会话的工作区");
    client.openPanel("monitor", { agentId, workspaceId: handle.workspaceId });
  };
  client.addScreen({ id: "board", title: "任务板", Component: BoardScreen });
  client.addSidebarHeaderItem({ id: "board", title: "任务板", Component: BoardItem });
  client.addScreen({ id: "parity", title: "交互台", Component: ParityScreen });
  client.addSidebarHeaderItem({ id: "parity", title: "交互台", Component: ParityItem });
  client.addTimelineRenderer({ kind: "wf-question", version: 1, schema: questionCardSchema, Component: QuestionCard });
  client.addTimelineRenderer({ kind: "wf-question-answered", version: 1, schema: answeredCardSchema, Component: AnsweredCard });

  client.addAgentPanel({
    id: "monitor",
    title: "任务监控",
    icon: "Gauge",
    Component: ((props: { params?: { agentId?: string }; theme: { colors: ThemeColors }; layout: { compact: boolean } }) => (
      <MonitorPanel params={props.params ?? {}} theme={props.theme.colors} compact={props.layout.compact} />
    )) as never,
  });
  client.addWorkspacePanel({
    id: "monitor-board",
    title: "任务监控",
    icon: "Gauge",
    Component: ((props: { theme: { colors: ThemeColors }; layout: { compact: boolean } }) => (
      <MonitorPanel params={{ agentId: "" }} theme={props.theme.colors} compact={props.layout.compact} openAgentPanel={agentId => { void openAgentMonitor(agentId).catch(error => emit("workflow:notice", `打开会话监控失败：${(error as Error)?.message ?? error}`)); }} />
    )) as never,
  });

  client.addCommandCenterItem({
    id: "monitor",
    title: "打开任务监控",
    icon: "Gauge",
    keywords: ["task", "goal", "监控", "目标"],
    context: "agent",
    onSelect: ctx => ctx.openPanel("monitor"),
  });
  client.addCommandCenterItem({
    id: "new-terminal",
    title: "新建终端标签",
    icon: "SquareTerminal",
    keywords: ["terminal", "终端", "shell"],
    context: "workspace",
    onSelect: async ctx => {
      const terminal = await ctx.paseo.terminals.create({ workspaceId: ctx.workspace.id, name: "终端" });
      emit("workflow:notice", `已创建终端标签「${terminal.current()?.name ?? terminal.id}」。Paseo 0.17.3 的插件 SDK 不能自动切换宿主终端面板；请在宿主终端标签中打开它。`);
    },
  });
  client.addCommandCenterItem({
    id: "parity",
    title: "打开交互台（待批 / 待答 / 台账）",
    icon: "Inbox",
    keywords: ["approve", "permission", "审批", "提问"],
    context: "workspace",
    onSelect: ctx => ctx.openScreen({ screenId: "parity" }),
  });
  client.addCommandCenterItem({
    id: "retry-turn",
    title: "重试上一轮（错误卡主按钮）",
    icon: "RotateCcw",
    keywords: ["retry", "重试", "报错"],
    context: "agent",
    onSelect: async ctx => {
      if (ctx.agent.status === "running") {
        emit("workflow:notice", "会话正在运行；请先停止，或在任务监控里确认重试");
        return;
      }
      const res = await ctx.rpc(agentActRpc, { agentId: ctx.agent.id, action: "retry", requestId: newActionId() });
      emit("workflow:notice", res?.message ?? "重试已提交");
    },
  });
  client.addCommandCenterItem({
    id: "reload-agent",
    title: "重开会话并套用当前配置",
    icon: "RefreshCw",
    keywords: ["reload", "重载", "重开", "鉴权"],
    context: "agent",
    onSelect: async ctx => {
      if (ctx.agent.status === "running") {
        emit("workflow:notice", "会话正在运行；请先停止，或在任务监控里确认重载");
        return;
      }
      const res = await ctx.rpc(agentActRpc, { agentId: ctx.agent.id, action: "reload", requestId: newActionId() });
      emit("workflow:notice", res?.message ?? "重载已提交");
    },
  });
  client.addCommandCenterItem({
    id: "export-md",
    title: "导出本会话为 Markdown 并复制",
    icon: "Share2",
    keywords: ["share", "export", "分享", "导出"],
    context: "agent",
    onSelect: async ctx => {
      const res = await ctx.rpc(shareExportRpc, { agentId: ctx.agent.id, format: "md", limit: 400 });
      if (res?.text) await copyText(res.text);
    },
  });
  client.addSlashCommand({
    name: "wf-export",
    description: "导出当前会话（md / html / json），默认 md",
    argumentHint: "[md|html|json]",
    context: "agent",
    onSubmit: async ctx => {
      const raw = (ctx.args ?? "").trim().toLowerCase();
      const format = raw === "html" || raw === "json" ? raw : "md";
      const res = await ctx.rpc(shareExportRpc, { agentId: ctx.agent.id, format, limit: 400 });
      if (res?.message) emit("workflow:notice", res.message);
    },
  });
  client.addSlashCommand({
    name: "wf-goal",
    description: "目标命令族：status 看进度 / pause / resume / complete / clear / take <agentId> 接管 / milestone add|complete|check|remove / 直接写目标文本",
    argumentHint: "[status|pause|resume|complete|clear|take|milestone] [参数]",
    context: "agent",
    onSubmit: async ctx => {
      const text = (ctx.args ?? "").trim();
      if (!text) return;
      const agentId = ctx.agent.id;
      const [head, ...rest] = text.split(/\s+/);
      const arg = rest.join(" ").trim();
      let message = "";
      switch (head.toLowerCase()) {
        case "status": {
          const goals = await ctx.rpc(goalListRpc, {});
          const g = goals.goals.find(x => x.agentId === agentId);
          message = g
            ? `${g.objective}｜${g.status}｜${g.turnsUsed}/${g.maxTurns ?? "∞"} 轮 · ${Math.round(g.timeUsedSeconds)}s${g.etaSeconds != null ? ` · ETA ${g.etaSeconds}s` : ""}`
            : "当前没有目标";
          break;
        }
        case "pause": case "resume": case "complete": {
          const status = head === "pause" ? "paused" : head === "resume" ? "active" : "complete";
          const r = await ctx.rpc(goalSetRpc, { agentId, status });
          message = r.message;
          break;
        }
        case "clear": {
          const r = await ctx.rpc(goalSetRpc, { agentId, clear: true });
          message = r.message;
          break;
        }
        case "take": {
          if (!rest[0]) { message = "用法：/wf-goal take <源会话 agentId>"; break; }
          const r = await ctx.rpc(goalSetRpc, { agentId, take: true, targetAgentId: rest[0] });
          message = r.message;
          break;
        }
        case "autodrive": {
          const on = arg.toLowerCase() !== "off" && arg.toLowerCase() !== "关";
          const r = await ctx.rpc(goalSetRpc, { agentId, autoDrive: on });
          message = r.message;
          break;
        }
        case "automode": {
          const on = arg.toLowerCase() !== "off" && arg.toLowerCase() !== "关";
          const r = await ctx.rpc(goalSetRpc, { agentId, autoMode: on });
          message = r.message;
          break;
        }
        case "milestone": {
          const [op, ...more] = rest;
          if (!op) { message = "用法：/wf-goal milestone add|complete|check|remove ..."; break; }
          if (op === "add") {
            const r = await ctx.rpc(goalSetRpc, { agentId, milestoneOp: "add", milestoneTitle: more.join(" ") || "新里程碑" });
            message = r.message;
          } else if (op === "complete" || op === "remove") {
            const r = await ctx.rpc(goalSetRpc, { agentId, milestoneOp: op as "complete" | "remove", milestoneId: more[0] ?? "" });
            message = r.message;
          } else {
            message = "milestone 子操作：add <标题> / complete <id> / remove <id>；勾选请在 pill 里点";
          }
          break;
        }
        default: {
          const tail = text.match(/(\d{1,3})\s*$/);
          const objective = tail ? text.slice(0, tail.index).trim() : text;
          const maxTurns = tail ? Number(tail[1]) : undefined;
          const r = await ctx.rpc(goalSetRpc, { agentId, objective, ...(maxTurns ? { maxTurns } : {}) });
          message = r.message;
        }
      }
      emit("workflow:notice", message || `已提交：${text.slice(0, 30)}`);
    },
  });

  client.addTimelineRenderer({
    kind: NOTE_KIND,
    version: 1,
    schema: noteCardSchema,
    Component: ((props: { item?: { data?: unknown }; theme: { colors: ThemeColors } }) => (
      <NoteCard data={props.item?.data as React.ComponentProps<typeof NoteCard>["data"]} theme={props.theme.colors} />
    )) as never,
  });
  const noteTransformers: [string, (item: Record<string, unknown>) => { icon: string; text: string; tone?: "info" | "good" | "warn" | "bad"; meta?: string } | null][] = [
    ["compaction", noteForCompaction],
    ["assistant_message", noteForCompactionSummary],
  ];
  for (const [itemType, pick] of noteTransformers) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client.addTimelineTransformer({
      id: `note-${itemType.replaceAll("_", "-")}`,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: { itemType } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      transform: ({ item }: any) => {
        const note = pick(item as Record<string, unknown>);
        if (!note) return undefined;
        if (!noteProof.has(itemType)) {
          noteProof.add(itemType);
          console.log(`[notes] 时间线改写生效 ${itemType} → ${NOTE_KIND}：${note.text.slice(0, 40)}`);
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return { items: [{ type: "plugin", pluginId: "workflow", id: `wf-note-${item.id ?? item.messageId ?? itemType}`, kind: NOTE_KIND, version: 1, data: { ...note, tone: note.tone ?? "info" } }] as any };
      },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
  }

  const abort = new AbortController();
  const removePills = registerMonitorPills(client, abort);
  const removeKeydown = onWebKeydown(event => {
    if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === "s") {
      event.preventDefault();
      client.openScreen({ screenId: "board" });
    } else if (key === "e") {
      event.preventDefault();
      client.openScreen({ screenId: "parity" });
    }
  });
  return () => {
    removeKeydown();
    removePills();
  };
}

export { emit as emitPluginEvent };
