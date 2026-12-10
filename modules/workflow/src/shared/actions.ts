/**
 * Qoder 桌面端「错误卡」的对齐逻辑：出错时不止贴一行红字，而是给出归因 + 可点的主按钮。
 * 这里只放纯分类与出卡规则（不碰 node:fs、不碰 react-native），server/actions.ts 负责真正执行。
 */
import { z } from "zod";

export type ActKind = "retry" | "goal_extend" | "goal_complete" | "switch" | "archive" | "reload";

export interface ActionSpec {
  kind: ActKind;
  label: string;
  hint?: string;
  primary?: boolean;
}

export interface ErrorCardSpec {
  key: string;
  tone: "bad" | "warn";
  title: string;
  detail: string;
  actions: ActionSpec[];
}

export interface ErrorCardInput {
  lastError?: string | null;
  status?: string | null;
  attention?: string | null;
  activeTurn?: boolean;
  goal?: { status: string; turnsUsed: number; maxTurns: number | null; overLimit: boolean } | null;
  quota?: { exhausted: boolean; detail?: string } | null;
}

/** 归因特征表：顺序即优先级，先命中先出卡。文案照 Qoder 的「说清原因 + 给一条出路」。 */
const PATTERNS: { re: RegExp; key: string; title: string; actions: ActionSpec[] }[] = [
  {
    re: /turn\s*limit|maxTurns|轮次|预算|force-?pause|exceeded.*turn/i,
    key: "turn_limit",
    title: "轮次已达预算，请先决定是否继续",
    actions: [
      { kind: "goal_extend", label: "追加 5 轮继续", hint: "把 maxTurns 抬高并恢复目标", primary: true },
      { kind: "goal_complete", label: "标记目标完成" },
    ],
  },
  {
    re: /quota|credit|额度|余额|insufficient|rate.?limit|429|exhausted|add funds|free tier/i,
    key: "quota",
    title: "模型额度不足或被限流",
    actions: [
      { kind: "switch", label: "换免费模型新开会话续跑", hint: "按 routing.json 的降级链接力", primary: true },
      { kind: "retry", label: "原样重试这一轮" },
    ],
  },
  {
    re: /auth|login|token|api[_ -]?key|unauthorized|401|403|鉴权|未授权|登录/i,
    key: "auth",
    title: "鉴权失败，这个 provider 没登录或 key 失效",
    actions: [
      { kind: "reload", label: "重开会话套用配置", hint: "reload 会重跑 session-open 钩子", primary: true },
      { kind: "switch", label: "换供应商续跑" },
    ],
  },
  {
    re: /econn|fetch failed|timed?.?out|timeout|socket|network|dns|unreachable|代理|proxy/i,
    key: "network",
    title: "网络或代理不通",
    actions: [
      { kind: "retry", label: "重试这一轮", primary: true },
      { kind: "switch", label: "换供应商续跑" },
    ],
  },
  {
    re: /model|not found|deprecat|unknown|不支持|模型/i,
    key: "model",
    title: "模型名不可用（拼错、下架或该账号无权限）",
    actions: [
      { kind: "switch", label: "换可用模型新开会话", primary: true },
      { kind: "retry", label: "重试确认不是偶发" },
    ],
  },
];

export function classifyError(message: string | null | undefined): { key: string; title: string; actions: ActionSpec[] } | null {
  if (!message) return null;
  return PATTERNS.find(p => p.re.test(message)) ?? null;
}

const GENERIC: Omit<ErrorCardSpec, "detail"> = {
  key: "generic",
  tone: "bad",
  title: "这一轮报错",
  actions: [
    { kind: "retry", label: "重试这一轮", primary: true },
    { kind: "archive", label: "归档本会话" },
  ],
};

function clip(s: string) {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 180 ? `${one.slice(0, 180)}…` : one;
}

/** 出卡：一个会话最多两张（错误优先，额度水位单独提醒），避免面板刷屏。 */
export function buildErrorCards(input: ErrorCardInput): ErrorCardSpec[] {
  const cards: ErrorCardSpec[] = [];
  if (input.goal?.overLimit) {
    const hit = PATTERNS[0];
    cards.push({
      key: hit.key,
      tone: "warn",
      title: input.goal.status === "blocked" ? "目标已阻塞，等你拍板" : hit.title,
      detail: `已执行 ${input.goal.turnsUsed} 轮${input.goal.maxTurns ? ` / 最多 ${input.goal.maxTurns} 轮` : " / 不限"}`,
      actions: hit.actions,
    });
  }
  if (input.lastError) {
    const hit = classifyError(input.lastError);
    cards.push({
      key: hit?.key ?? GENERIC.key,
      tone: "bad",
      title: hit?.title ?? GENERIC.title,
      detail: clip(String(input.lastError)),
      actions: hit?.actions ?? GENERIC.actions,
    });
  } else if (!input.activeTurn && input.status === "idle" && input.quota?.exhausted) {
    cards.push({
      key: "quota_water",
      tone: "warn",
      title: "每日免费额度已用完，任务不会自己动",
      detail: input.quota.detail ?? "额度缓存显示已耗尽",
      actions: [
        { kind: "switch", label: "换低倍率模型续跑", primary: true },
        { kind: "retry", label: "仍用原模型重试" },
      ],
    });
  }
  return cards.slice(0, 2);
}

export const actionKindSchema = z.enum(["retry", "goal_extend", "goal_complete", "switch", "archive", "reload"]);

let actionSequence = 0;
export function newActionId(): string {
  actionSequence += 1;
  return `wf-action-${Date.now().toString(36)}-${actionSequence.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
