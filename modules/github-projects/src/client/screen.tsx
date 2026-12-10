import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { projectsListRpc, archiveRpc, type Project } from "../shared/projects";
import { ArchiveView } from "./archive";

type Theme = PluginScreenProps["theme"] & { colors: Record<string, string> };

function relative(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d} 天前` : new Date(ms).toLocaleDateString();
}

export function ProjectsScreen({ theme, layout }: PluginScreenProps) {
  const colors = (theme as Theme).colors;
  const list = useRpc(projectsListRpc);
  const archiveRpcCall = useRpc(archiveRpc);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "github" | "local">("all");
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<Project | null>(null);

  const query = useQuery({
    queryKey: ["github-projects", "list"],
    queryFn: () => list({}),
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
  const archive = useQuery({
    queryKey: ["github-projects", "archive", selected?.localPath ?? ""],
    queryFn: () => archiveRpcCall({ cwd: selected!.localPath! }),
    enabled: Boolean(selected?.localPath),
  });

  const projects = query.data?.projects ?? [];
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (filter !== "all" && p.source !== filter) return false;
      if (!q) return true;
      return [p.name, p.fullName, p.description ?? "", p.language ?? ""].some((v) => v.toLowerCase().includes(q));
    });
  }, [projects, filter, search]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await list({ refresh: true });
      await query.refetch();
    } finally {
      setRefreshing(false);
    }
  };

  if (selected) {
    return (
      <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 10 : 16, gap: 10, paddingBottom: 40 }}>
        {selected.localPath ? (
          archive.isError ? (
            <View style={{ backgroundColor: colors.surface1, borderColor: colors.statusDanger ?? colors.error, borderWidth: 1, borderRadius: 8, padding: 12 }}>
              <Pressable accessibilityRole="button" onPress={() => setSelected(null)}><Text style={{ color: colors.accent, fontSize: 13 }}>← 返回列表</Text></Pressable>
              <Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 12, marginTop: 8 }}>档案加载失败：{(archive.error as Error)?.message ?? archive.error}</Text>
            </View>
          ) : archive.data ? (
            <ArchiveView data={archive.data} colors={colors} compact={layout.compact} onBack={() => setSelected(null)} />
          ) : (
            <Text style={{ color: colors.foregroundMuted }}>正在生成项目档案…</Text>
          )
        ) : (
          <View style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 8, padding: 12, gap: 6 }}>
            <Pressable accessibilityRole="button" onPress={() => setSelected(null)}><Text style={{ color: colors.accent, fontSize: 13 }}>← 返回列表</Text></Pressable>
            <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>{selected.fullName}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>这个项目没有本机 clone 路径，档案需要本地文件（README / CHANGELOG / AGENTS.md / 会话记录）。</Text>
            {selected.url ? <Text style={{ color: colors.accent, fontSize: 12 }}>{selected.url}</Text> : null}
          </View>
        )}
      </ScrollView>
    );
  }

  const card = (p: Project) => (
    <Pressable
      key={p.id}
      accessibilityRole="button"
      onPress={() => setSelected(p)}
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 12,
        gap: 4,
        marginBottom: 8,
      }}
    >
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>{p.name}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{p.fullName}</Text>
      {p.description ? <Text style={{ color: colors.foreground, fontSize: 12 }} numberOfLines={2}>{p.description}</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
        <Text style={{ color: colors.accent, fontSize: 11 }}>{p.localPath ? "📁 可看档案" : "GitHub"}</Text>
        {p.language ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>◉ {p.language}</Text> : null}
        {p.stars > 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>★ {p.stars}</Text> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{relative(p.updatedAt)}</Text>
      </View>
    </Pressable>
  );

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 10 : 16, gap: 10, paddingBottom: 40 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>项目档案</Text>
        {query.data?.account ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>@{query.data.account}</Text> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{projects.length} 个</Text>
        <Pressable accessibilityRole="button" onPress={() => void refresh()} disabled={refreshing}>
          <Text style={{ color: colors.accent, fontSize: 13 }}>{refreshing ? "刷新中…" : "⟳ 刷新"}</Text>
        </Pressable>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>点开本机项目，看它能干什么 / 优缺点 / 优化规划 / 迭代记录 / 哪个对话改了哪里。</Text>
      {query.data?.error ? <Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 12 }}>{query.data.error}</Text> : null}
      {query.isError ? <Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 12 }}>加载失败：{(query.error as Error)?.message ?? query.error}</Text> : null}

      <TextInput
        style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 8, padding: 10, color: colors.foreground }}
        placeholder="搜索项目名 / 描述 / 语言…"
        placeholderTextColor={colors.foregroundMuted}
        value={search}
        onChangeText={setSearch}
      />
      <View style={{ flexDirection: "row", gap: 8 }}>
        {(["all", "github", "local"] as const).map((f) => (
          <Pressable key={f} accessibilityRole="button" onPress={() => setFilter(f)}>
            <Text style={{ color: filter === f ? colors.accent : colors.foregroundMuted, fontSize: 13, fontWeight: filter === f ? "700" : "400" }}>
              {f === "all" ? "全部" : f === "github" ? "GitHub" : "本机"}
            </Text>
          </Pressable>
        ))}
      </View>

      <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 13 }}>项目列表（{shown.length}）</Text>
      {shown.length === 0 ? <Text style={{ color: colors.foregroundMuted }}>{query.isLoading ? "加载中…" : "没有匹配的项目。"}</Text> : null}
      {shown.map(card)}
    </ScrollView>
  );
}
