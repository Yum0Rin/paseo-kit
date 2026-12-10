import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { applySkin, attachClient, disposeSkin } from "./client/apply";
import { resolveImage } from "./client/resolve";
import { SkinScreen } from "./client/settings-screen";
import { skinImageRpc } from "./shared/rpc";
import { skinSettings } from "./shared/settings";

/** 上一次已经铺过的配置版本。相同就什么都不做——否则会和设置页的实时预览互相覆盖。 */
let syncedRevision: string | null = null;

/**
 * 侧栏里挂一个不可见的同步组件：应用启动时把已保存的皮肤铺上。
 * 只在「已保存的版本」变化时动手；用户在设置页里改草稿时它不插手。
 */
function SkinSync() {
  const state = useSettings(skinSettings);
  const getImage = useRpc(skinImageRpc);
  const getImageRef = useRef(getImage);
  getImageRef.current = getImage;

  const revision = state.status === "ready" ? state.revision : null;
  const values = state.status === "ready" ? state.values : null;

  useEffect(() => {
    if (!values || !revision || revision === syncedRevision) return;
    syncedRevision = revision;
    let alive = true;
    void (async () => {
      const uri = await resolveImage(values, (input) => getImageRef.current(input));
      if (alive) applySkin(values, uri);
    })();
    return () => {
      alive = false;
    };
  }, [revision, values]);

  return null;
}

export default function contribute(client: PluginClientContext) {
  attachClient(client);

  client.addScreen({ id: "skin", title: "皮肤工坊", Component: SkinScreen });
  client.addSettingsScreen({ id: "skin-settings", title: "皮肤工坊", icon: "Palette", Component: SkinScreen });
  client.addSidebarFooterItem({ id: "skin-sync", title: "皮肤", Component: SkinSync });

  client.addCommandCenterItem({
    id: "skin-open",
    title: "打开皮肤工坊",
    icon: "Palette",
    keywords: ["skin", "theme", "皮肤", "主题", "背景"],
    context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: "skin" }),
  });

  return () => {
    syncedRevision = null;
    disposeSkin();
  };
}
