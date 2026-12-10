/**
 * handoff 写入：turn.after 草稿 + close.after 定稿。
 * 不调 LLM：从最近一轮 assistant 文本按规则抽取；草稿按 turnId 幂等；乱序旧轮次由 hooks 的 lifecycle 门闸挡掉。
 */
import { appendEvent, newId, readEvents } from "./store";
import {
  buildSaveData, hasHandoffForTurn, latestHandoff,
  type HandoffBody, type HandoffData,
} from "./handoff";
import { collectContext } from "./relay";

/** 从文本按简单标点切片成条目；不做语义总结，只保留原文片段 */
function splitLines(text: string, max: number): string[] {
  return text
    .split(/[。；;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
    .slice(0, max);
}

/** 从 collectContext 抽取定稿 body：done=最近产出，left/next=最后用户消息里的待办线索 */
function extractBody(ctx: { lastAssistant: string; lastUser: string }, outcomeKind?: string, errorMessage?: string): HandoffBody {
  const done = splitLines(ctx.lastAssistant, 5);
  const blockers: string[] = [];
  if (outcomeKind === "failed" && errorMessage) blockers.push(errorMessage);
  const left = splitLines(ctx.lastUser, 3);
  return {
    done: done.length ? done : outcomeKind === "completed" ? ["本轮完成，详见会话正文"] : [],
    left,
    next: [],
    blockers,
    files: [],
  };
}

interface AgentRef {
  id: string;
  workspaceId: string;
  provider?: string | null;
  title?: string | null;
}

function persist(data: HandoffData, actor: string): void {
  appendEvent("handoff.save", data, actor);
}

/** turn.after 草稿：只写本轮 turnId 的首次；workspace 作用域（用户按工作区开对话） */
export function writeTurnDraft(input: {
  agent: AgentRef;
  turnId: string | null;
  outcomeKind: string;
  errorMessage?: string;
  paseo: unknown;
}): boolean {
  const events = readEvents();
  if (!input.turnId || hasHandoffForTurn(events, input.turnId)) return false;
  // 草稿不读时间线（turn.after 时正文可能还没落盘），只记本轮结果与错误
  const body: HandoffBody = {
    done: [input.outcomeKind === "completed" ? "本轮完成（草稿，关闭时定稿）" : `本轮 ${input.outcomeKind}`],
    left: [],
    next: [],
    blockers: input.errorMessage ? [input.errorMessage] : [],
    files: [],
  };
  const data = buildSaveData({
    scopeKind: "workspace",
    scopeId: input.agent.workspaceId || input.agent.id,
    agentId: input.agent.id,
    workspaceId: input.agent.workspaceId || undefined,
    turnId: input.turnId,
    source: "agent",
    body,
  });
  if (!data) return false;
  persist(data, `agent:${input.agent.id}`);
  return true;
}

/** close.after 定稿：读时间线末段抽取；复用同工作区最新版的 version 递增 */
export async function writeCloseHandoff(input: {
  agent: AgentRef;
  paseo: unknown;
}): Promise<boolean> {
  const events = readEvents();
  const scopeId = input.agent.workspaceId || input.agent.id;
  const prev = latestHandoff(events, "workspace", scopeId, input.agent.id);
  const ctx = await collectContext(input.paseo, input.agent.id);
  const body = extractBody(ctx);
  const data = buildSaveData({
    scopeKind: "workspace",
    scopeId,
    agentId: input.agent.id,
    workspaceId: input.agent.workspaceId || undefined,
    source: "fallback",
    body,
    version: (prev?.version ?? 0) + 1,
    supersedes: prev ? newId("h") : undefined,
  });
  if (!data) return false;
  persist(data, `agent:${input.agent.id}`);
  return true;
}
