/**
 * 字体层。Paseo 把外观设置存在 localStorage 的 `@paseo:app-settings` 里，
 * 插件 API 没有读写入口，所以直接改这份文档再重载——chat-polish 用的也是这条路。
 * 风险：这是宿主的私有存储，键名可能变；变了就退回「只改主题」。
 */
import { Platform } from "react-native";
import type { SkinValues } from "../../shared/settings";

declare const localStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
declare const location: { reload(): void };

const KEY = "@paseo:app-settings";

export interface HostAppearance {
  uiFont?: string;
  monoFont?: string;
  contentSize: number;
  codeSize: number;
}

export function readHostAppearance(): HostAppearance {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") {
    return { contentSize: 15, codeSize: 12 };
  }
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") ?? {};
    return {
      uiFont: typeof s.uiFontFamily === "string" ? s.uiFontFamily : undefined,
      monoFont: typeof s.monoFontFamily === "string" ? s.monoFontFamily : undefined,
      contentSize: typeof s.contentFontSize === "number" ? s.contentFontSize : 15,
      codeSize: typeof s.codeFontSize === "number" ? s.codeFontSize : 12,
    };
  } catch {
    return { contentSize: 15, codeSize: 12 };
  }
}

/** 写入字体与字号，然后重载让 Paseo 重新计算。空字符串表示保持宿主原值。 */
export function applyFonts(settings: SkinValues): { ok: boolean; error?: string } {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") {
    return { ok: false, error: "字体设置只在桌面端和 Web 生效" };
  }
  try {
    const current = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
    const next: Record<string, unknown> = {
      ...current,
      contentFontSize: settings.contentSize,
      codeFontSize: settings.codeSize,
    };
    if (settings.uiFont.trim()) next.uiFontFamily = settings.uiFont.trim();
    if (settings.monoFont.trim()) next.monoFontFamily = settings.monoFont.trim();
    localStorage.setItem(KEY, JSON.stringify(next));
    location.reload();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "写入失败" };
  }
}
