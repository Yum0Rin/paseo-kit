/**
 * 工具调用计数：观察 wf_task_* 的真实调用分布，为「工具收敛」提供证据（不靠猜）。
 * 落盘 ~/.paseo/workflow/tool-usage.json，格式仿 skill-usage.json：{"name": {count, lastUsedAt, agents:[...]}}。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { workflowRoot } from "./store";

interface Usage {
  count: number;
  lastUsedAt: string;
  agents: string[];
}

function path(): string {
  return join(workflowRoot, "tool-usage.json");
}

function read(): Record<string, Usage> {
  if (!existsSync(path())) return {};
  try {
    return JSON.parse(readFileSync(path(), "utf8")) as Record<string, Usage>;
  } catch {
    return {};
  }
}

export function recordToolCall(name: string, agentId?: string): void {
  try {
    mkdirSync(workflowRoot, { recursive: true });
    const all = read();
    const cur = all[name] ?? { count: 0, lastUsedAt: "", agents: [] };
    cur.count += 1;
    cur.lastUsedAt = new Date().toISOString();
    if (agentId && !cur.agents.includes(agentId)) {
      cur.agents.push(agentId);
      if (cur.agents.length > 50) cur.agents.shift();
    }
    all[name] = cur;
    writeFileSync(path(), JSON.stringify(all, null, 2), "utf8");
  } catch {
    // 计数失败不影响工具主流程
  }
}

export function readToolUsage(): Record<string, Usage> {
  return read();
}
