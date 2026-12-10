import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { z } from "zod";
import { askAnswerRpc } from "../shared/parity";

export const questionCardSchema = z.object({
  id: z.string(),
  question: z.string(),
  header: z.string().default(""),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).default([]),
  multiSelect: z.boolean().default(false),
  deadlineAt: z.string().default(""),
});

export const answeredCardSchema = z.object({
  id: z.string(),
  answer: z.string().default(""),
  kind: z.enum(["answered", "timeout", "dismissed", "expired", "asked"]).default("answered"),
});

const KIND_TEXT: Record<z.infer<typeof answeredCardSchema>["kind"], string> = {
  answered: "已回答",
  timeout: "超时无人答（沉默不算许可）",
  dismissed: "已忽略（沉默不算许可）",
  expired: "提问卡已失效",
  asked: "待回答",
};

/** 会话内联提问卡：Qoder 把提问做成会话里的一类交互，而不是只躺在收件箱。 */
export function QuestionCard({ item, theme, layout }: PluginTimelineItemProps<z.infer<typeof questionCardSchema>>) {
  const answer = useRpc(askAnswerRpc);
  const [done, setDone] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const data = item.data;
  const styles = useMemo(
    () => ({
      card: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.accent,
        borderWidth: 1,
        borderRadius: 8,
        padding: layout.compact ? 10 : 12,
        gap: 6,
      },
      head: { flexDirection: "row" as const, gap: 6, alignItems: "center" as const, flexWrap: "wrap" as const },
      chip: { color: theme.colors.accent, fontSize: 11, fontWeight: "700" as const },
      q: { color: theme.colors.foreground, fontSize: 13, lineHeight: 20 },
      opt: { color: theme.colors.accent, fontSize: 12, padding: 5, borderRadius: 5 },
      selected: { color: theme.colors.foreground, backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent, borderWidth: 1 },
      desc: { color: theme.colors.foregroundMuted, fontSize: 11 },
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 6,
        fontSize: 12,
      },
      muted: { color: theme.colors.foregroundMuted, fontSize: 11 },
      danger: { color: theme.colors.statusDanger, fontSize: 11 },
    }),
    [theme, layout],
  );

  const send = async (patch: { label?: string; text?: string; append?: boolean; dismiss?: boolean }) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await answer({ id: data.id, ...patch });
      setPicked(result.picked);
      setNote(result.message);
      if (result.ok && !patch.append) setDone(patch.dismiss ? "（已忽略）" : result.message.replace(/^已回答：/, ""));
    } catch (error) {
      setNote(`回答失败：${(error as Error)?.message ?? error}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        {data.header ? <Text style={styles.chip}>❓ {data.header}</Text> : <Text style={styles.chip}>❓ 等你拍板</Text>}
        {data.multiSelect ? <Text style={styles.muted}>可多选，点完记得提交</Text> : null}
      </View>
      <Text style={styles.q}>{data.question}</Text>
      {done ? (
        <Text style={styles.muted}>已发送回答：{done}{note ? ` · ${note}` : ""}</Text>
      ) : (
        <>
          {data.options.map((opt) => {
            const selected = picked.includes(opt.label);
            return (
              <Pressable
                key={opt.label}
                disabled={busy}
                accessibilityRole={data.multiSelect ? "checkbox" : "radio"}
                accessibilityState={{ checked: selected, disabled: busy }}
                onPress={() => void send({ label: opt.label, append: data.multiSelect })}
              >
                <Text style={[styles.opt, selected ? styles.selected : null]}>
                  {selected ? "●" : "○"} {opt.label}
                  {opt.description ? <Text style={styles.desc}>　{opt.description}</Text> : null}
                </Text>
              </Pressable>
            );
          })}
          <View style={styles.head}>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="其他（自由输入）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.input, { flex: 1, minWidth: 180 }]}
              onSubmitEditing={() => void send({ text: draft })}
              returnKeyType="send"
            />
            {data.multiSelect ? (
              <Pressable disabled={busy} accessibilityRole="button" onPress={() => void send({ text: draft })}>
                <Text style={styles.opt}>提交多选</Text>
              </Pressable>
            ) : null}
            <Pressable accessibilityRole="button" onPress={() => void send({ dismiss: true })}>
              <Text style={styles.danger}>忽略</Text>
            </Pressable>
          </View>
          {note && !done ? <Text style={styles.muted}>{note}</Text> : null}
        </>
      )}
    </View>
  );
}

export function AnsweredCard({ item, theme }: PluginTimelineItemProps<z.infer<typeof answeredCardSchema>>) {
  const ok = item.data.kind === "answered";
  return (
    <View style={{ padding: 8, borderRadius: 8, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, gap: 2 }}>
      <Text style={{ color: ok ? theme.colors.statusSuccess : theme.colors.statusDanger, fontSize: 12 }}>
        {ok ? "✓" : "⚠"} {KIND_TEXT[item.data.kind]}
        {item.data.answer ? `：${item.data.answer}` : ""}
      </Text>
    </View>
  );
}
