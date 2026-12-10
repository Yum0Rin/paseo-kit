import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { z } from "zod";
import { noteCardSchema } from "../shared/notes";

export * from "../shared/notes";

const TONE_KEY: Record<string, string> = { info: "foregroundMuted", good: "statusSuccess", warn: "accent", bad: "statusDanger" };

/** 提示条渲染：左侧色条 + 一行中文，tone 决定颜色 */
type NoteTheme = PluginTheme["colors"] & Record<string, string>;

export function NoteCard(props: { data: z.infer<typeof noteCardSchema>; theme: NoteTheme }) {
  const tone = props.data.tone ?? "info";
  const color = props.theme[TONE_KEY[tone] ?? "foregroundMuted"] ?? props.theme.foregroundMuted;
  return (
    <View style={{ borderLeftWidth: 3, borderLeftColor: color, paddingLeft: 10, paddingVertical: 4 }}>
      <Text style={{ color: props.theme.foreground, fontSize: 13 }}>
        {props.data.icon} {props.data.text}
      </Text>
      {props.data.meta ? <Text style={{ color, fontSize: 12 }}>{props.data.meta}</Text> : null}
    </View>
  );
}
