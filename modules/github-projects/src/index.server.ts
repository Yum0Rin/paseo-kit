import type { PluginServerContext } from "@getpaseo/plugin/server";
import { projectsListRpc, projectDetailRpc, archiveRpc } from "./shared/projects";
import { getProjects } from "./server/source";
import { getDetail } from "./server/detail";
import { buildArchive, apiSessionsFor } from "./server/archive";

export default function activate(server: PluginServerContext) {
  server.handle(projectsListRpc, (input) => getProjects(Boolean(input.refresh)));
  server.handle(projectDetailRpc, (input) => getDetail(input.fullName, input.localPath));
  server.handle(archiveRpc, async (input, context) => {
    const apiSessions = await apiSessionsFor(context.paseo, input.cwd);
    const archive = buildArchive(input.cwd, apiSessions);
    console.log(`[github-projects] 档案 ${archive.name}: ${archive.sessions.length} 个会话（jsonl + API 回退 ${apiSessions.length}）/ ${archive.changes.length} 版本`);
    return archive;
  });
  return () => {};
}
