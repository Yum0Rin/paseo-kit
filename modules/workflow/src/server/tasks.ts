import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { appendEvent, blockedDeps, claimLeaseUntil, formatTasks, newId, projectTasks, workflowRoot } from "./store";
import { unlockDependents } from "./scheduler";
import { routeTask } from "../shared/routing.mjs";
import { availableT1Models } from "./balance.mjs";
import { readQuotaState } from "./quota.mjs";
import { healthGate } from "./provider-health.mjs";
import { recordToolCall } from "./tool-usage";

const deps = z.array(z.string()).optional();
export function buildTaskTools(cwd: string) {
  const withWorkspace = <T extends object>(input: T) => ({ ...input, cwd });

  const create = defineAgentTool({
    name: "wf_task_create",
    title: "创建任务",
    description:
      "在共享任务板上登记任务。系统按目标自动选 provider/model（不能手填），开工前先建任务再认领；deps 填前置任务 id。",
    input: z.object({
      title: z.string().describe("一句话目标"),
      goal: z.string().optional().describe("完成标准"),
      owner: z.string().optional().describe("负责人；留空表示待认领"),
      deps,
      workspaceId: z.string().optional().describe("关联的 workspace id"),
    }),
    execute: (input, context) => {
      recordToolCall("wf_task_create", context.agent.id);
      const id = newId("t");
      // 强制自动选型：agent 不能自己指定模型，选型由 routeTask 决定
      const routing = routeTask({ title: input.title, goal: input.goal }, availableT1Models(), readQuotaState(), healthGate(workflowRoot));
      appendEvent(
        "task.created",
        { ...withWorkspace(input), id, deps: input.deps ?? [], routing },
        `agent:${context.agent.id}`,
      );
      return {
        text: `已创建任务 ${id}：${input.title}｜自动选型 ${routing.provider}/${routing.model}（${routing.tier}）· ${routing.reason}`,
      };
    },
  });

  const list = defineAgentTool({
    name: "wf_task_list",
    title: "列出任务",
    description: "查看共享任务板。开工前先查一遍，确认没人已经在做。",
    input: z.object({
      status: z.enum(["open", "doing", "blocked", "needs_input", "done", "dropped"]).optional(),
      owner: z.string().optional(),
    }),
    execute: (input, context) => {
      recordToolCall("wf_task_list", context?.agent?.id);
      let tasks = projectTasks();
      if (input.status) tasks = tasks.filter((task) => task.status === input.status);
      if (input.owner) tasks = tasks.filter((task) => task.owner === input.owner);
      return { text: formatTasks(tasks) || "（空）" };
    },
  });

  const claim = defineAgentTool({
    name: "wf_task_claim",
    title: "认领任务",
    description: "把任务标成 doing 并记下负责人。",
    input: z.object({ id: z.string(), owner: z.string().optional() }),
    execute: (input, context) => {
      recordToolCall("wf_task_claim", context.agent.id);
      const allTasks = projectTasks();
      const task = allTasks.find((candidate) => candidate.id === input.id);
      if (!task) return { text: `没有这个任务：${input.id}`, isError: true };
      const waiting = blockedDeps(task, allTasks);
      if (waiting.length > 0) {
        const reason = `前置任务还没完成：${waiting.join(", ")}`;
        appendEvent("task.blocked", { id: input.id, reason }, `agent:${context.agent.id}`);
        return { text: `不能认领 ${input.id}（${task.title}）：${reason}`, isError: true };
      }
      const owner = input.owner ?? context.agent.id;
      appendEvent("task.claimed", { id: input.id, owner, leaseUntil: claimLeaseUntil(), agentId: context.agent.id }, `agent:${context.agent.id}`);
      return { text: `已认领 ${input.id}（${task.title}）` };
    },
  });

  const update = defineAgentTool({
    name: "wf_task_update",
    title: "更新任务",
    description: "改任务状态或加一句进展备注。",
    input: z.object({
      id: z.string(),
      status: z.enum(["open", "doing", "blocked", "needs_input", "done", "dropped"]).optional(),
      note: z.string().optional(),
    }),
    execute: (input, context) => {
      recordToolCall("wf_task_update", context.agent.id);
      const task = projectTasks().find((candidate) => candidate.id === input.id);
      if (!task) return { text: `没有这个任务：${input.id}`, isError: true };
      appendEvent("task.updated", input, `agent:${context.agent.id}`);
      return { text: `已更新 ${input.id}` };
    },
  });

  const done = defineAgentTool({
    name: "wf_task_done",
    title: "完成任务",
    description:
      "收工必须写回执：改了什么、怎么验证的、还剩什么。带 evidence（验证证据，如测试/typecheck 通过摘要）才会被标为可交付(review-ready)；光 done 不算可交付。",
    input: z.object({
      id: z.string(),
      receipt: z.string().describe("回执：改动 / 验证证据 / 遗留"),
      evidence: z.string().optional().describe("验证证据摘要（测试/typecheck 通过等），填了才进可交付队列"),
      pr: z.string().optional().describe("PR 或分支链接，供导出交付清单"),
    }),
    execute: (input, context) => {
      recordToolCall("wf_task_done", context.agent.id);
      const task = projectTasks().find((candidate) => candidate.id === input.id);
      if (!task) return { text: `没有这个任务：${input.id}`, isError: true };
      appendEvent("task.done", { ...input, agentId: context.agent.id }, `agent:${context.agent.id}`);
      const unlocked = unlockDependents(input.id);
      const tail = unlocked.length ? ` · 已解锁下游 ${unlocked.join(", ")}` : "";
      const ready = input.evidence?.trim() ? " · 已标可交付" : " · 缺验证证据，未进可交付队列";
      return { text: `已完成 ${input.id}（${task.title}）${tail}${ready}` };
    },
  });

  const deliver = defineAgentTool({
    name: "wf_task_deliver",
    title: "标记可交付",
    description: "把已完成的任务标为可交付(review-ready)，必须带验证证据。用于 done 时没填 evidence、事后补证的情况。",
    input: z.object({
      id: z.string(),
      evidence: z.string().describe("验证证据摘要，必填"),
      pr: z.string().optional().describe("PR 或分支链接"),
    }),
    execute: (input, context) => {
      recordToolCall("wf_task_deliver", context.agent.id);
      const task = projectTasks().find((candidate) => candidate.id === input.id);
      if (!task) return { text: `没有这个任务：${input.id}`, isError: true };
      if (!input.evidence.trim()) return { text: "标可交付必须带验证证据（evidence）", isError: true };
      appendEvent("task.review_ready", { id: input.id, evidence: input.evidence, pr: input.pr, agentId: context.agent.id }, `agent:${context.agent.id}`);
      return { text: `已标可交付 ${input.id}（${task.title}）` };
    },
  });

  const message = defineAgentTool({
    name: "wf_task_message",
    title: "给任务留言",
    description: "给另一条任务/工作线的 agent 留言或交接，不用用户当中转站。留言会进事件日志，对方认领/被派发时自动看到，也可用 wf_task_inbox 主动拉取。",
    input: z.object({
      id: z.string().describe("目标任务 id"),
      text: z.string().describe("留言正文"),
    }),
    execute: (input, context) => {
      recordToolCall("wf_task_message", context.agent.id);
      const task = projectTasks().find((candidate) => candidate.id === input.id);
      if (!task) return { text: `没有这个任务：${input.id}`, isError: true };
      if (!input.text.trim()) return { text: "留言不能为空", isError: true };
      const msgId = newId("m");
      appendEvent("task.message", { id: input.id, msgId, from: context.agent.id, text: input.text }, `agent:${context.agent.id}`);
      return { text: `已留言到 ${input.id}（${task.title}）· ${msgId}` };
    },
  });

  const inbox = defineAgentTool({
    name: "wf_task_inbox",
    title: "读任务留言",
    description: "读取留言并标记已投递。不填 id 则读当前 agent 负责/被派发的所有任务的留言。",
    input: z.object({ id: z.string().optional().describe("目标任务 id；留空读自己相关的") }),
    execute: (input, context) => {
      recordToolCall("wf_task_inbox", context.agent.id);
      const agentId = context.agent.id;
      const all = projectTasks();
      const targets = input.id
        ? all.filter((t) => t.id === input.id)
        : all.filter((t) => t.dispatchedAgentId === agentId || t.owner === agentId);
      if (targets.length === 0) return { text: input.id ? `没有这个任务：${input.id}` : "没有与你相关的任务留言" };
      const lines: string[] = [];
      for (const task of targets) {
        const msgs = task.messages ?? [];
        if (msgs.length === 0) continue;
        const unread = msgs.filter((m) => !m.deliveredTo.includes(agentId));
        lines.push(`【${task.id} ${task.title}】`);
        for (const m of msgs) lines.push(`  [${m.from}] ${m.text}${m.deliveredTo.includes(agentId) ? "" : "（新）"}`);
        if (unread.length) {
          appendEvent("task.message_delivered", { id: task.id, agentId, msgIds: unread.map((m) => m.msgId) }, `agent:${agentId}`);
        }
      }
      return { text: lines.length ? lines.join("\n") : "（暂无留言）" };
    },
  });

  return [create, list, claim, update, done, deliver, message, inbox];
}
