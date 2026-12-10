import React from "react";
import type { z } from "zod";
import { Pressable, Text, View } from "react-native";
import type { archiveRpc } from "../shared/projects";

type Archive = z.infer<typeof archiveRpc.output>;
type Colors = Record<string, string>;

function Section({ title, hint, children, colors }: { title: string; hint?: string; children: React.ReactNode; colors: Colors }) {
  return (
    <View style={{ backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 8, padding: 12, gap: 6 }}>
      <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 14 }}>{title}</Text>
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
      {children}
    </View>
  );
}

const dot = (text: string, colors: Colors, tone: "pro" | "con" | "plan") => (
  <Text key={text} style={{ color: colors.foreground, fontSize: 12, marginTop: 2 }}>
    {tone === "pro" ? "＋ " : tone === "con" ? "－ " : "▸ "}
    <Text style={{ color: tone === "pro" ? colors.statusSuccess ?? colors.accent : tone === "con" ? colors.statusDanger ?? colors.error : colors.accent }}>{text}</Text>
  </Text>
);

export function ArchiveView({ data, colors, compact, onBack }: { data: Archive; colors: Colors; compact: boolean; onBack: () => void }) {
  const [openSection, setOpenSection] = React.useState<string>("overview");
  const toggle = (k: string) => setOpenSection(prev => prev === k ? "" : k);
  const block = (k: string, title: string, child: React.ReactNode) => (
    <View key={k}>
      <Pressable accessibilityRole="button" onPress={() => toggle(k)}>
        <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "700", marginTop: 6 }}>{openSection === k ? "▾" : "▸"} {title}</Text>
      </Pressable>
      {openSection === k ? child : null}
    </View>
  );

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable accessibilityRole="button" onPress={onBack}><Text style={{ color: colors.accent, fontSize: 13 }}>← 返回列表</Text></Pressable>
        <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "700" }}>{data.name}</Text>
      </View>
      {data.oneLiner ? <Text style={{ color: colors.foreground, fontSize: 13 }}>{data.oneLiner}</Text> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{data.cwd}{data.repo ? `  ·  ${data.repo}` : ""}</Text>
      {data.warnings.length ? <Text style={{ color: colors.statusDanger ?? colors.error, fontSize: 11 }}>{data.warnings.join("；")}</Text> : null}

      {block("overview", `① 能干什么 / 简介（${data.pros.length} 项功能）`, (
        <Section title="功能与简介" hint={`来源：${data.sources.join(" / ") || "—"}`} colors={colors}>
          {data.pros.slice(0, compact ? 8 : 20).map(p => dot(p, colors, "pro"))}
          {!data.pros.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>README 里没有可提取的功能列表；下面是原文摘要：</Text> : null}
          {!data.pros.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={compact ? 12 : 30}>{data.overview}</Text> : null}
        </Section>
      ))}

      {block("cons", `② 优缺点 / 已知限制（${data.cons.length}）`, (
        <Section title="限制与取舍" hint="来自 README「已知限制」+ CHANGELOG「已知取舍」，非推断" colors={colors}>
          {data.cons.slice(0, compact ? 8 : 20).map(c => dot(c, colors, "con"))}
          {!data.cons.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>没有记录的限制。</Text> : null}
        </Section>
      ))}

      {block("plan", `③ 优化规划（${data.planning.length}）`, (
        <Section title="规划 / 下一步" hint="显式的计划优先；标「从限制推断」的是从已知限制推出来的候选，不是明确承诺" colors={colors}>
          {data.planning.slice(0, 12).map(p => dot(p, colors, "plan"))}
          {!data.planning.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>没有明确规划；建议从上面「限制」里挑。</Text> : null}
        </Section>
      ))}

      {block("changes", `④ 迭代记录（${data.changes.length} 个版本）`, (
        <Section title="版本时间线" hint="来自 CHANGELOG.md，按版本倒序" colors={colors}>
          {data.changes.slice(0, compact ? 6 : 15).map(c => (
            <View key={c.version + c.date} style={{ marginTop: 6 }}>
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "700" }}>{c.version} · {c.date}</Text>
              {c.sections.map(s => (
                <View key={s.title}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{s.title}</Text>
                  {s.items.slice(0, 3).map(i => <Text key={i} style={{ color: colors.foreground, fontSize: 11 }} numberOfLines={2}>· {i}</Text>)}
                </View>
              ))}
            </View>
          ))}
        </Section>
      ))}

      {block("sessions", `⑤ Agent 联动（${data.sessions.length} 个对话）`, (
        <Section title="哪个对话哪天改了哪里" hint="来自 codebuddy 系会话的工具调用；标题取 aiTitle；其他 provider 未覆盖" colors={colors}>
          {data.sessions.map(s => (
            <View key={s.id} style={{ marginTop: 8, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{s.date} · {s.title} · {s.provider}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>会话 {s.id} · {s.calls} 次工具调用 · {s.files.length} 个文件</Text>
              {s.files.slice(0, compact ? 5 : 12).map(f => <Text key={f} style={{ color: colors.accent, fontSize: 11 }} numberOfLines={1}>  ↳ {f}</Text>)}
            </View>
          ))}
          {!data.sessions.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>没有找到这个项目的 agent 会话记录。</Text> : null}
        </Section>
      ))}

      {block("arch", `⑥ 架构（${data.architecture.tree.length} 项）`, (
        <Section title="目录结构 + 依赖" hint="从项目根目录读取，不进子目录深层" colors={colors}>
          {data.architecture.tree.slice(0, compact ? 12 : 30).map(t => <Text key={t} style={{ color: colors.foreground, fontSize: 11 }} numberOfLines={1}>{t}</Text>)}
          {data.architecture.deps.map(d => (
            <View key={d.file}>
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "700", marginTop: 6 }}>{d.file}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }} numberOfLines={compact ? 6 : 16}>{d.content}</Text>
            </View>
          ))}
        </Section>
      ))}
    </View>
  );
}
