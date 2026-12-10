/**
 * 把四层串起来。主题走官方 addTheme（可热换），背景和美化走 DOM，字体走 app settings。
 * 任何一层都可以单独关掉。
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { derivePalette } from "../shared/palette";
import type { SkinValues } from "../shared/settings";
import { applyBackground, disposeBackground } from "./web/background";
import { THEME_ID } from "./web/appearance";
import { applyPolish, disposePolish } from "./web/polish";

let client: PluginClientContext | null = null;
let themeCleanup: (() => void) | null = null;
let lastKey = "";
let lastThemeKey = "";

export function attachClient(context: PluginClientContext): void {
  client = context;
}

/** 同一份配置只应用一次，避免设置订阅每次渲染都重注册主题。 */
export function applySkin(settings: SkinValues, imageUri?: string): void {
  const key = `${JSON.stringify(settings)}|${imageUri ?? ""}`;
  if (key === lastKey) return;
  lastKey = key;
  const palette = derivePalette(
    {
      appearance: settings.appearance,
      baseHue: settings.baseHue,
      chroma: settings.chroma,
      accent: settings.accent,
    },
    settings.tintOpacity,
  );

  if (client) {
    const themeKey = JSON.stringify(palette.tokens);
    if (!settings.themeEnabled) {
      themeCleanup?.();
      themeCleanup = null;
      lastThemeKey = "";
    } else if (themeKey !== lastThemeKey || !themeCleanup) {
      // 只有颜色真的变了才重新注册；否则每改一个滑杆都重建主题目录，会把界面拖死。
      themeCleanup?.();
      themeCleanup = client.addTheme({
        id: THEME_ID,
        name: settings.themeName || "皮肤工坊",
        appearance: settings.appearance,
        colors: palette.tokens,
      });
      lastThemeKey = themeKey;
    }
  }

  applyBackground(settings, palette.tint, imageUri);
  applyPolish(settings, palette.tokens.accent);
}

export function disposeSkin(): void {
  lastKey = "";
  lastThemeKey = "";
  themeCleanup?.();
  themeCleanup = null;
  disposeBackground();
  disposePolish();
}
