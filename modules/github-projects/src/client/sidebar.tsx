import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { projectsListRpc } from "../shared/projects";

/** 侧栏入口：显示项目数；点开进入 GitHub 项目屏幕 */
export function ProjectsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const list = useRpc(projectsListRpc);
  const query = useQuery({
    queryKey: ["github-projects", "list"],
    queryFn: () => list({}),
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
  const count = query.data?.projects.length ?? 0;
  return (
    <SidebarRow
      icon="FolderGit"
      label={count ? `GitHub 项目 ${count}` : "GitHub 项目"}
      active={currentScreen?.screenId === "github-projects"}
      onPress={() => openScreen({ screenId: "github-projects" })}
    />
  );
}
