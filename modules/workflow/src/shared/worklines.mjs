// 工作线投影：把任务按 deps 连通分量聚合成「线」。
// 无前置的根任务 = 主线，依赖它的下游 = 支线。纯函数，TS 与 CLI 共用同一份，避免两处投影漂移。
// 输入是 projectTasks() 的结果（含 status/deps/usage/reviewReady 等字段）。

/** 计算任务在依赖图里的深度（根=0），用于线内排序：父在前、子在后。 */
function depthOf(task, byId, memo) {
  if (memo.has(task.id)) return memo.get(task.id);
  const inner = task.deps.filter((d) => byId.has(d) && d !== task.id);
  const depth = inner.length === 0 ? 0 : 1 + Math.max(...inner.map((d) => depthOf(byId.get(d), byId, memo)));
  memo.set(task.id, depth);
  return depth;
}

/**
 * @param {Array} tasks projectTasks() 结果
 * @returns {Array} 工作线：{id,title,rootId,state,total,done,counts,cost,reviewReady,updatedAt,tasks:[{id,title,status,depth,reviewReady}]}
 */
export function projectWorklines(tasks) {
  const live = tasks.filter((t) => t.status !== "dropped");
  const byId = new Map(live.map((t) => [t.id, t]));
  // 无向邻接：deps 两端都存在才连边（悬空依赖不算连通）
  const adj = new Map(live.map((t) => [t.id, new Set()]));
  for (const t of live) {
    for (const d of t.deps) {
      if (byId.has(d) && d !== t.id) {
        adj.get(t.id).add(d);
        adj.get(d).add(t.id);
      }
    }
  }

  const seen = new Set();
  const memo = new Map();
  const lines = [];
  for (const t of live) {
    if (seen.has(t.id)) continue;
    const comp = [];
    const stack = [t.id];
    seen.add(t.id);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(byId.get(cur));
      for (const n of adj.get(cur)) {
        if (!seen.has(n)) {
          seen.add(n);
          stack.push(n);
        }
      }
    }
    // 根 = 组件内没有前置的任务；多根时取最早创建的当主线名
    const roots = comp.filter((x) => x.deps.filter((d) => byId.has(d)).length === 0);
    const root = (roots.length ? roots : comp).slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    const ordered = comp
      .map((x) => ({ task: x, depth: depthOf(x, byId, memo) }))
      .sort((a, b) => a.depth - b.depth || a.task.createdAt.localeCompare(b.task.createdAt));

    const counts = { open: 0, doing: 0, blocked: 0, needs_input: 0, done: 0 };
    let cost = 0;
    let reviewReady = 0;
    let updatedAt = "";
    for (const x of comp) {
      counts[x.status] = (counts[x.status] ?? 0) + 1;
      cost += x.usage?.cost ?? 0;
      if (x.reviewReady && !x.delivered) reviewReady += 1;
      if (x.updatedAt > updatedAt) updatedAt = x.updatedAt;
    }
    const total = comp.length;
    const done = counts.done;
    const state =
      counts.blocked > 0 ? "blocked"
      : counts.needs_input > 0 ? "needs_input"
      : counts.doing > 0 ? "doing"
      : done === total ? "done"
      : "open";
    // 线上深链接目标：主线派发过的会话优先，否则取线内最近更新且已派发的任务会话
    const jumpers = comp
      .filter((x) => x.dispatchedAgentId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const agentId = root.dispatchedAgentId ?? jumpers[0]?.dispatchedAgentId;
    lines.push({
      id: root.id,
      title: root.title,
      rootId: root.id,
      state,
      total,
      done,
      counts,
      cost,
      reviewReady,
      updatedAt,
      ...(agentId ? { agentId } : {}),
      tasks: ordered.map(({ task: x, depth }) => ({
        id: x.id,
        title: x.title,
        status: x.status,
        depth,
        reviewReady: Boolean(x.reviewReady && !x.delivered),
      })),
    });
  }

  // 活跃的线排前面（阻塞/等确认/进行中），其次待开工，最后已完成；同档按最近更新
  const rank = { blocked: 0, needs_input: 1, doing: 2, open: 3, done: 4 };
  lines.sort((a, b) => rank[a.state] - rank[b.state] || b.updatedAt.localeCompare(a.updatedAt));
  return lines;
}

/** CLI 用：把工作线渲染成缩进树。 */
export function formatWorklines(lines) {
  if (lines.length === 0) return "（空）";
  const STATE_LABEL = { blocked: "阻塞", needs_input: "等你确认", doing: "进行中", open: "待开工", done: "已完成" };
  const out = [];
  for (const line of lines) {
    const pct = line.total ? Math.round((line.done / line.total) * 100) : 0;
    const cost = line.cost > 0 ? ` · $${line.cost.toFixed(4)}` : "";
    const review = line.reviewReady > 0 ? ` · ${line.reviewReady} 可交付` : "";
    out.push(`■ ${line.title}  [${STATE_LABEL[line.state] ?? line.state}] ${line.done}/${line.total} (${pct}%)${cost}${review}`);
    for (const t of line.tasks) {
      const indent = "  ".repeat(t.depth + 1);
      const mark = t.reviewReady ? " ✓可交付" : "";
      out.push(`${indent}${t.id} [${t.status}] ${t.title}${mark}`);
    }
  }
  return out.join("\n");
}