/**
 * 主题激活。addTheme 只是把主题登记进目录，Paseo 的「当前主题」仍是它自己那个；
 * 要真正生效必须改它自己的 app settings：theme = "plugin" + pluginThemeId = 目录 id。
 * 目录 id 的拼法是 `<插件 id>/theme/<主题 id>`（app 里 collectPluginThemes 就是这么拼的）。
 *
 * 这是宿主私有存储，键名或拼法变了就退回「只注册、让用户去 设置→外观 手动选」。
 */
import { Platform } from "react-native";

declare const localStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
declare const location: { reload(): void };

const KEY = "@paseo:app-settings";
const PLUGIN_PREFERENCE = "plugin";
const DEFAULT_PREFERENCE = "auto";

export const THEME_ID = "paseo-skin";
export const THEME_CATALOG_ID = `${THEME_ID}/theme/${THEME_ID}`;

function read(): Record<string, unknown> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

/** 当前 Paseo 用的就是本插件的主题。 */
export function isThemeActive(): boolean {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") return false;
  const settings = read();
  return settings.theme === PLUGIN_PREFERENCE && settings.pluginThemeId === THEME_CATALOG_ID;
}

function write(patch: Record<string, unknown>): { ok: boolean; error?: string } {
  if (Platform.OS !== "web" || typeof localStorage === "undefined") {
    return { ok: false, error: "主题切换只在桌面端和 Web 生效" };
  }
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...read(), ...patch }));
    location.reload();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "写入失败" };
  }
}

/** 切到本插件主题，然后重载让 AppearanceProvider 重新取目录。 */
export function activateTheme(): { ok: boolean; error?: string } {
  return write({ theme: PLUGIN_PREFERENCE, pluginThemeId: THEME_CATALOG_ID });
}

/** 交还给 Paseo 自己的主题（默认 auto）。 */
export function deactivateTheme(): { ok: boolean; error?: string } {
  return write({ theme: DEFAULT_PREFERENCE, pluginThemeId: null });
}
