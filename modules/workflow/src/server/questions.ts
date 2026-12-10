import { defineAgentTool } from "@getpaseo/plugin/server";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendEvent, newId, workflowRoot } from "./store";
import type { questionAnswerViewSchema, questionViewSchema } from "../shared/parity";
import { agentDisplayNames } from "./names";

type QuestionView = z.infer<typeof questionViewSchema>;
type AnswerView = z.infer<typeof questionAnswerViewSchema>;

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
/** 已回答记录在内存里留多少条，够面板显示历史即可 */
const HISTORY_KEEP = 60;

interface Pending {
  id: string;
  agentId: string;
  provider: string;
  agentTitle?: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
  askedAt: number;
  deadlineAt: number;
  resolve: (result: AnswerView & { text: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  picked: string[];
  paseo?: unknown;
}

const pending = new Map<string, Pending>();
const history: Array<AnswerView & { text: string }> = [];
let historyLoaded = false;

function logPath(): string {
  return join(workflowRoot, "questions.jsonl");
}

/** 追加一份提问/回答流水，插件重载后历史不丢（等待中的 Promise 丢，面板会显示超时）。 */
function logEvent(record: Record<string, unknown>): void {
  try {
    mkdirSync(workflowRoot, { recursive: true });
    appendFileSync(logPath(), `${JSON.stringify(record)}\n`, "utf8");
  } catch (error) {
    console.log(`[ask] 写 questions.jsonl 失败：${(error as Error)?.message ?? error}`);
  }
}

function loadHistory(): void {
  if (historyLoaded) return;
  historyLoaded = true;
  try {
    if (!existsSync(logPath())) return;
    const lines = readFileSync(logPath(), "utf8").split("\n").filter(Boolean);
    for (const line of lines.slice(-400)) {
      try {
        const rec = JSON.parse(line) as AnswerView & { text: string };
        if (rec?.id && rec.kind) history.unshift({ ...rec, question: rec.question?.slice(0, 120) ?? "" });
      } catch {
        // 半行，忽略
      }
    }
    history.splice(HISTORY_KEEP);
  } catch (error) {
    console.log(`[ask] 读 questions.jsonl 失败：${(error as Error)?.message ?? error}`);
  }
}

function settle(id: string, kind: AnswerView["kind"], text: string, actor: string): boolean {
  const item = pending.get(id);
  if (!item) return false;
  clearTimeout(item.timer);
  pending.delete(id);
  const record: AnswerView & { text: string } = {
    id,
    agentId: item.agentId,
    question: item.question,
    answer: text,
    kind,
    ts: new Date().toISOString(),
    text,
  };
  history.unshift(record);
  history.splice(HISTORY_KEEP);
  logEvent(record);
  appendEvent(`question.${kind}`, { agentId: item.agentId, id, question: item.question, answer: text }, actor);
  if (item.paseo) void appendCard(item.paseo, item.agentId, "wf-question-answered", { id, answer: text, kind });
  item.resolve(record);
  return true;
}

export function listQuestions(): QuestionView[] {
  const now = Date.now();
  const names = agentDisplayNames();
  return [...pending.values()]
    .sort((a, b) => a.askedAt - b.askedAt)
    .map((item) => ({
      id: item.id,
      agentId: item.agentId,
      provider: item.provider,
      agentTitle: names[item.agentId] ?? item.agentTitle ?? undefined,
      question: item.question,
      header: item.header,
      options: item.options,
      multiSelect: item.multiSelect,
      picked: [...item.picked],
      askedAt: new Date(item.askedAt).toISOString(),
      deadlineAt: new Date(item.deadlineAt).toISOString(),
      secondsLeft: Math.max(0, Math.round((item.deadlineAt - now) / 1000)),
    }));
}

export function listAnswers(): AnswerView[] {
  loadHistory();
  return history.map(({ text, ...rest }) => ({ ...rest, answer: rest.answer || text }));
}

/**
 * 面板作答：点选项走 label，自由输入走 text；append=true 时先攒着（多选），
 * 攒够由调用方再发一次不带 append 的请求收尾。
 */
export function answerQuestion(
  id: string,
  input: { label?: string; text?: string; append?: boolean; dismiss?: boolean },
): { ok: boolean; message: string; picked: string[] } {
  const item = pending.get(id);
  if (!item) return { ok: false, message: "这个问题已经没有人等了（会话或插件已重启），去原会话直接回它", picked: [] };
  if (input.dismiss) {
    settle(id, "dismissed", "（用户点了忽略，未给出答案——不要当成许可）", "user:parity");
    return { ok: true, message: "已忽略该提问", picked: [] };
  }
  const piece = (input.label ?? input.text ?? "").trim();
  if (item.multiSelect && input.append) {
    if (!piece) return { ok: false, message: "选项不能为空", picked: [...item.picked] };
    if (!item.picked.includes(piece)) item.picked.push(piece);
    return { ok: true, message: `已选 ${item.picked.length} 项，点「提交多选」结束`, picked: [...item.picked] };
  }
  if (item.multiSelect && !input.label) {
    if (piece && !item.picked.includes(piece)) item.picked.push(piece);
    if (!item.picked.length) return { ok: false, message: "请至少选择一项，或填写其他答案", picked: [] };
    const answer = item.picked.join("；");
    settle(id, "answered", answer, "user:parity");
    return { ok: true, message: `已回答：${answer.slice(0, 40)}`, picked: [...item.picked] };
  }
  if (!piece) return { ok: false, message: "回答为空", picked: [...item.picked] };
  const answer = item.picked.length ? [...item.picked, piece].filter((v, i, a) => a.indexOf(v) === i).join("；") : piece;
  settle(id, "answered", answer, "user:parity");
  return { ok: true, message: `已回答：${answer.slice(0, 40)}`, picked: [...item.picked] };
}

/** 卡片同时内联进会话时间线（Qoder 把提问当成会话里的一类交互，不只在收件箱里）。 */
async function appendCard(paseo: unknown, agentId: string, kind: string, data: Record<string, unknown>): Promise<void> {
  try {
    const handle = (paseo as { agents: { ref: (id: string) => { timeline: { append: (item: unknown) => Promise<unknown> } } } }).agents.ref(agentId);
    await handle.timeline.append({ type: "plugin", id: newId("ti"), kind, version: 1, data });
  } catch (error) {
    console.log(`[ask] 内联卡片投递失败 ${agentId.slice(0, 8)}：${(error as Error)?.message ?? error}（面板里的提问卡仍可用）`);
  }
}

export function ask(input: {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  timeoutMin?: number;
  agentId: string;
  provider: string;
  agentTitle?: string;
  paseo?: unknown;
}): Promise<AnswerView & { text: string }> {
  const id = newId("q");
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(60_000, (input.timeoutMin ?? 15) * 60_000));
  const askedAt = Date.now();
  return new Promise((resolve) => {
    const item: Pending = {
      id,
      agentId: input.agentId,
      provider: input.provider,
      agentTitle: input.agentTitle,
      question: input.question,
      header: input.header,
      options: input.options ?? [],
      multiSelect: input.multiSelect ?? false,
      askedAt,
      deadlineAt: askedAt + timeoutMs,
      picked: [],
      paseo: input.paseo,
      resolve,
      timer: setTimeout(() => settle(id, "timeout", "", "timeout"), timeoutMs),
    };
    item.timer.unref?.();
    pending.set(id, item);
    if (input.paseo) {
      void appendCard(input.paseo, input.agentId, "wf-question", {
        id,
        question: input.question,
        header: input.header ?? "",
        options: item.options,
        multiSelect: item.multiSelect,
        deadlineAt: new Date(item.deadlineAt).toISOString(),
      });
    }
    logEvent({
      id,
      agentId: input.agentId,
      question: input.question,
      answer: "",
      kind: "asked",
      ts: new Date(askedAt).toISOString(),
      text: "",
    } as unknown as AnswerView);
    appendEvent(
      "question.asked",
      { agentId: input.agentId, id, question: input.question, header: input.header, options: item.options.length },
      `agent:${input.agentId}`,
    );
  });
}

export function disposeQuestions(): void {
  for (const id of [...pending.keys()]) settle(id, "expired", "", "plugin:unload");
}

/** 注入给所有 provider 会话的结构化提问工具（Qoder AskUserQuestion 的 Paseo 版）。 */
export function buildAskTool() {
  return defineAgentTool({
    name: "wf_ask",
    title: "向用户提问",
    description:
      "需要用户拍板、补信息或验收口径时调用，会在 Paseo 面板里渲染成带选项的提问卡（等价 Qoder 的 AskUserQuestion）。" +
      "选项 2-4 个、互斥，推荐项放第一个并在 label 末尾加「(推荐)」；需要自由文本时只给 2 个选项，用户可选「其他」。" +
      "本工具会阻塞等待回答，默认最多 15 分钟；没有回答 ≠ 同意，超时后必须换假设继续并在交付里标注。",
    input: z.object({
      question: z.string().describe("完整问题，一句话讲清要用户决定什么"),
      header: z.string().max(12).optional().describe("卡片上的短标签，如「部署方式」"),
      options: z
        .array(z.object({ label: z.string(), description: z.string().optional() }))
        .min(2)
        .max(4)
        .optional()
        .describe("候选项；每项 label 简短、description 说代价"),
      multiSelect: z.boolean().optional().describe("允许多选；用户要点「提交多选」才算回答完"),
      timeoutMin: z.number().int().positive().max(60).optional().describe("等待上限（分钟），缺省 15"),
    }),
    execute: async (input, context) => {
      const result = await ask({
        question: input.question,
        header: input.header,
        options: input.options,
        multiSelect: input.multiSelect,
        timeoutMin: input.timeoutMin,
        agentId: context.agent.id,
        provider: context.agent.provider,
        agentTitle: context.agent.title ?? undefined,
        paseo: context.paseo,
      });
      if (result.kind === "answered") return { text: `用户回答：${result.answer}` };
      if (result.kind === "dismissed") return { text: `用户忽略了问题「${input.question}」。沉默不是许可：说明你打算采用的默认假设再继续。`, isError: true };
      if (result.kind === "timeout") {
        return {
          text: `等待回答超时（${input.timeoutMin ?? 15} 分钟无人应答）。不要把沉默当许可，选一个最稳妥默认值继续，并在最终交付里标注「此项未经确认」。`,
          isError: true,
        };
      }
      return { text: "提问卡已失效（插件重载），请按默认假设继续并标注未确认。", isError: true };
    },
  });
}
