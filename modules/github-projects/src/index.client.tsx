import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ProjectsScreen } from "./client/screen";
import { ProjectsItem } from "./client/sidebar";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "github-projects", title: "GitHub 项目", Component: ProjectsScreen });
  client.addSidebarHeaderItem({ id: "github-projects", title: "GitHub 项目", Component: ProjectsItem });
  return () => {};
}
