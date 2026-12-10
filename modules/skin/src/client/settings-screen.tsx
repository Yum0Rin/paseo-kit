import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { SkinValues } from "../shared/settings";
import { SKIN_DEFAULTS, skinSettings } from "../shared/settings";
import { applySkin } from "./apply";
import { resolveImage } from "./resolve";
import { activateTheme, deactivateTheme, isThemeActive } from "./web/appearance";
import { backgroundStatus } from "./web/background";
import { applyFonts, readHostAppearance } from "./web/fonts";
import { derivePalette } from "../shared/palette";
import { SKIN_PRESETS } from "../shared/presets";
import { skinImageRpc, skinWindowRpc } from "../shared/rpc";

type Colors = PluginSurfaceProps["theme"]["colors"];

function Field({
  label,
  hint,
  colors,
  children,
}: {
  label: string;
  hint?: string;
  colors: Colors;
  children: React.ReactNode;
}) {
  return (
    <View style={{ paddingVertical: 10, gap: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{label}</Text>
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>{hint}</Text> : null}
      {children}
    </View>
  );
}

function NumberBox({
  value,
  onChange,
  colors,
  min,
  max,
  step,
}: {
  value: number;
  onChange: (n: number) => void;
  colors: Colors;
  min: number;
  max: number;
  step: number;
}) {
  return (
    <TextInput
      value={String(value)}
      keyboardType="numeric"
      onChangeText={(text) => {
        const parsed = Number(text.replace(/[^0-9.-]/g, ""));
        if (Number.isFinite(parsed)) onChange(Math.max(min, Math.min(max, parsed)));
      }}
      style={{
        color: colors.foreground,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 13,
      }}
      placeholder={String(step)}
    />
  );
}

function TextBox({
  value,
  onChange,
  colors,
  placeholder,
  multiline,
}: {
  value: string;
  onChange: (v: string) => void;
  colors: Colors;
  placeholder?: string;
  multiline?: boolean;
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={colors.foregroundMuted}
      multiline={multiline}
      style={{
        color: colors.foreground,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 12,
        minHeight: multiline ? 84 : undefined,
        textAlignVertical: multiline ? "top" : "center",
      }}
    />
  );
}

function Choice<T extends string>({
  options,
  value,
  onChange,
  colors,
}: {
  options: { label: string; value: T }[];
  value: T;
  onChange: (v: T) => void;
  colors: Colors;
}) {
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            onPress={() => onChange(option.value)}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: active ? colors.accent : colors.border,
              backgroundColor: active ? `${colors.accent}22` : "transparent",
            }}
          >
            <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: 12 }}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function SkinScreen(props: PluginSurfaceProps) {
  const state = useSettings(skinSettings);
  const getImage = useRpc(skinImageRpc);
  const applyWindow = useRpc(skinWindowRpc);
  const [windowNote, setWindowNote] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [draft, setDraft] = useState<SkinValues | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const colors = props.theme.colors;

  const ready = state.status === "ready" ? state.values : null;
  const value = draft ?? ready ?? SKIN_DEFAULTS;

  // 设置读出来先应用一次，保证打开就是当前皮肤。
  useEffect(() => {
    if (ready && !draft) applySkin(ready);
  }, [ready, draft]);

  const update = (patch: Partial<SkinValues>) => {
    const next = { ...value, ...patch };
    setDraft(next);
    setNote(null);
    void (async () => {
      const uri = await resolveImage(next, getImage);
      applySkin(next, uri);
    })();
  };

  const save = async () => {
    if (state.status !== "ready") return;
    const ok = await state.save(value, state.revision);
    setNote(ok ? "已保存" : (state.saveError ?? "保存失败"));
    if (ok) setDraft(null);
  };

  const host = readHostAppearance();
  const bg = backgroundStatus();
  const themeActive = isThemeActive();

  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 4 }}>
      <Text style={{ color: colors.foreground, fontSize: 17, fontWeight: "700" }}>皮肤工坊</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginBottom: 8, lineHeight: 18 }}>
        主题走官方主题接口，背景与美化只在桌面端和 Web 生效。改完记得保存。
      </Text>

      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", marginTop: 12 }}>主题</Text>
      <Field label="启用主题" colors={colors} hint="关闭后回落到 Paseo 自带主题">
        <Choice
          colors={colors}
          value={value.themeEnabled ? "on" : "off"}
          onChange={(v) => update({ themeEnabled: v === "on" })}
          options={[
            { label: "开", value: "on" },
            { label: "关", value: "off" },
          ]}
        />
      </Field>
      <Field label="预设" colors={colors} hint="点一下直接套用，会自动打开主题层">
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {SKIN_PRESETS.map((preset) => {
            const palette = derivePalette({
              appearance: preset.appearance,
              baseHue: preset.baseHue,
              chroma: preset.chroma,
              accent: preset.accent,
            });
            const active =
              value.appearance === preset.appearance &&
              value.baseHue === preset.baseHue &&
              Math.abs(value.chroma - preset.chroma) < 0.001 &&
              value.accent.toLowerCase() === preset.accent.toLowerCase();
            return (
              <Pressable
                key={preset.id}
                onPress={() =>
                  update({
                    themeEnabled: true,
                    appearance: preset.appearance,
                    baseHue: preset.baseHue,
                    chroma: preset.chroma,
                    accent: preset.accent,
                  })
                }
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: active ? colors.accent : colors.border,
                  backgroundColor: palette.tokens.background,
                  minWidth: 134,
                }}
              >
                <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: palette.tokens.accent }} />
                <View>
                  <Text style={{ color: palette.tokens.foreground, fontSize: 12, fontWeight: "600" }}>{preset.name}</Text>
                  <Text style={{ color: palette.tokens.mutedForeground, fontSize: 10 }}>{preset.note}</Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      </Field>

      <Field
        label="当前主题"
        colors={colors}
        hint={
          themeActive
            ? "界面正在用本插件的主题；换预设会即时生效"
            : "预设只是预览。Paseo 只有在「当前主题」选中它之后才会换色"
        }
      >
        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
          <Pressable
            onPress={() => {
              const result = activateTheme();
              if (!result.ok) setNote(result.error ?? "切换失败");
            }}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: colors.accent,
            }}
          >
            <Text style={{ color: "#fff", fontSize: 13, fontWeight: "600" }}>
              {themeActive ? "重新应用（重载）" : "设为当前主题（重载）"}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              const result = deactivateTheme();
              if (!result.ok) setNote(result.error ?? "还原失败");
            }}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>还原 Paseo 默认</Text>
          </Pressable>
        </View>
      </Field>

      <Pressable
        onPress={() => setAdvanced(!advanced)}
        style={{ paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {advanced ? "▾ 收起高级参数" : "▸ 高级参数（明暗 / 色相 / 彩度 / 强调色）"}
        </Text>
      </Pressable>

      {advanced ? (
        <>
          <Field label="明暗" colors={colors}>
            <Choice
              colors={colors}
              value={value.appearance}
              onChange={(v) => update({ appearance: v })}
              options={[
                { label: "深色", value: "dark" },
                { label: "浅色", value: "light" },
              ]}
            />
          </Field>
          <Field label="色相" colors={colors} hint="0-360。220 偏蓝，280 偏紫，30 偏暖">
            <NumberBox colors={colors} value={value.baseHue} min={0} max={360} step={1} onChange={(n) => update({ baseHue: n })} />
          </Field>
          <Field label="彩度" colors={colors} hint="0 是纯灰，0.05 以上开始有颜色倾向">
            <NumberBox colors={colors} value={value.chroma} min={0} max={0.16} step={0.01} onChange={(n) => update({ chroma: n })} />
          </Field>
          <Field label="强调色" colors={colors} hint="#rrggbb。对比度不足 3:1 会自动调亮或调暗">
            <TextBox colors={colors} value={value.accent} onChange={(v) => update({ accent: v })} placeholder="#6ea8fe" />
          </Field>
        </>
      ) : null}

      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", marginTop: 16 }}>字体</Text>
      <Field
        label="界面字体"
        colors={colors}
        hint={`留空则沿用宿主设置（当前：${host.uiFont ?? "默认"}）`}
      >
        <TextBox
          colors={colors}
          value={value.uiFont}
          onChange={(v) => update({ uiFont: v })}
          placeholder="PingFang SC, Microsoft YaHei, sans-serif"
        />
      </Field>
      <Field label="等宽字体" colors={colors} hint={`留空则沿用宿主设置（当前：${host.monoFont ?? "默认"}）`}>
        <TextBox
          colors={colors}
          value={value.monoFont}
          onChange={(v) => update({ monoFont: v })}
          placeholder="JetBrains Mono, Consolas, monospace"
        />
      </Field>
      <Field label="正文字号" colors={colors}>
        <NumberBox colors={colors} value={value.contentSize} min={8} max={32} step={1} onChange={(n) => update({ contentSize: n })} />
      </Field>
      <Field label="代码字号" colors={colors}>
        <NumberBox colors={colors} value={value.codeSize} min={8} max={32} step={1} onChange={(n) => update({ codeSize: n })} />
      </Field>
      <Pressable
        onPress={() => {
          const result = applyFonts(value);
          setNote(result.ok ? "字体已写入，正在重载…" : (result.error ?? "失败"));
        }}
        style={{
          marginTop: 8,
          paddingVertical: 10,
          borderRadius: 8,
          alignItems: "center",
          backgroundColor: `${colors.accent}22`,
          borderWidth: 1,
          borderColor: colors.accent,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>应用字体（会重载界面）</Text>
      </Pressable>

      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", marginTop: 16 }}>背景</Text>
      <Field label="启用背景" colors={colors} hint="桌面端 / Web 有效，手机端不注册">
        <Choice
          colors={colors}
          value={value.backgroundEnabled ? "on" : "off"}
          onChange={(v) => update({ backgroundEnabled: v === "on" })}
          options={[
            { label: "开", value: "on" },
            { label: "关", value: "off" },
          ]}
        />
      </Field>
      <Text style={{ color: bg.surfaces > 0 ? colors.accent : colors.foregroundMuted, fontSize: 11, marginTop: 4 }}>
        {bg.surfaces > 0 ? `已接管 ${bg.surfaces} 个布局区域` : "尚未接管任何区域：填好图片地址后会自动生效"}
      </Text>
      <Field label="图片地址" colors={colors} hint="https 图片链接，或本地图片的绝对路径（由 daemon 读取）">        <TextBox
          colors={colors}
          value={value.imageSource}
          onChange={(v) => update({ imageSource: v })}
          placeholder="https://… 或 C:/Users/me/bg.jpg"
        />
      </Field>
      <Field label="图片不透明度" colors={colors}>
        <NumberBox colors={colors} value={value.imageOpacity} min={0} max={1} step={0.05} onChange={(n) => update({ imageOpacity: n })} />
      </Field>
      <Field label="模糊" colors={colors} hint="0-40px，越大越像磨砂">
        <NumberBox colors={colors} value={value.blur} min={0} max={40} step={1} onChange={(n) => update({ blur: n })} />
      </Field>
      <Field label="界面透明度" colors={colors} hint="0 = 界面完全不透明（只看得到图边缘），1 = 界面全透（图直接顶到脸上）。文字看不清就往下调">
        <NumberBox
          colors={colors}
          value={Math.round((1 - value.tintOpacity) * 100) / 100}
          min={0}
          max={1}
          step={0.05}
          onChange={(n) => update({ tintOpacity: Math.round((1 - n) * 100) / 100 })}
        />
      </Field>
      <Field label="磨砂（毛玻璃）" colors={colors} hint="糊的是蒙版后面的图，不是图本身；0-40px。和上面的「模糊」不重复">
        <NumberBox colors={colors} value={value.glassBlur} min={0} max={40} step={1} onChange={(n) => update({ glassBlur: n })} />
      </Field>
      <Field label="适配方式" colors={colors}>
        <Choice
          colors={colors}
          value={value.fit}
          onChange={(v) => update({ fit: v })}
          options={[
            { label: "铺满", value: "cover" },
            { label: "完整", value: "contain" },
            { label: "平铺", value: "repeat" },
          ]}
        />
      </Field>

      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", marginTop: 16 }}>窗口</Text>
      <Field
        label="窗口透明度"
        colors={colors}
        hint="0-255，255 完全不透明。整窗连文字一起透，建议 190-235。走本机 paseo-glass 工具，不改 Paseo 安装包"
      >
        <NumberBox
          colors={colors}
          value={value.windowAlpha}
          min={0}
          max={255}
          step={5}
          onChange={(n) => update({ windowAlpha: n })}
        />
      </Field>
      <Pressable
        onPress={() => {
          void (async () => {
            const result = await applyWindow({ alpha: value.windowAlpha });
            setWindowNote(result.ok ? `已应用 alpha=${value.windowAlpha}` : `失败：${result.message}`);
          })();
        }}
        style={{
          marginTop: 8,
          paddingVertical: 10,
          borderRadius: 8,
          alignItems: "center",
          backgroundColor: `${colors.accent}22`,
          borderWidth: 1,
          borderColor: colors.accent,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>应用到窗口</Text>
      </Pressable>
      {windowNote ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, marginTop: 6 }}>{windowNote}</Text>
      ) : null}

      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", marginTop: 16 }}>美化</Text>
      <Field label="启用美化" colors={colors} hint="选中色、滚动条、字体平滑">
        <Choice
          colors={colors}
          value={value.polishEnabled ? "on" : "off"}
          onChange={(v) => update({ polishEnabled: v === "on" })}
          options={[
            { label: "开", value: "on" },
            { label: "关", value: "off" },
          ]}
        />
      </Field>
      <Field label="自定义 CSS" colors={colors} hint="直接注入到页面，改完即时生效。宿主改版时靠它救场">
        <TextBox
          colors={colors}
          value={value.customCss}
          onChange={(v) => update({ customCss: v })}
          multiline
          placeholder={"/* 例：圆角拉大 */\n[data-testid=\"message-input-root\"] { border-radius: 18px !important; }"}
        />
      </Field>

      <View style={{ flexDirection: "row", gap: 10, marginTop: 20 }}>
        <Pressable
          onPress={save}
          style={{
            flex: 1,
            paddingVertical: 12,
            borderRadius: 8,
            alignItems: "center",
            backgroundColor: colors.accent,
          }}
        >
          <Text style={{ color: "#fff", fontSize: 13, fontWeight: "700" }}>{state.saving ? "保存中…" : "保存"}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setDraft(null);
            void state.reset();
          }}
          style={{
            paddingVertical: 12,
            paddingHorizontal: 16,
            borderRadius: 8,
            alignItems: "center",
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>重置</Text>
        </Pressable>
      </View>

      {note ? <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 10 }}>{note}</Text> : null}
      {state.status === "error" ? (
        <Text style={{ color: colors.statusDanger, fontSize: 12, marginTop: 10 }}>{state.error}</Text>
      ) : null}
      <View style={{ height: 40 }} />
    </ScrollView>
  );
}
