/**
 * 美化层。只做「全局、低风险」的规则：选中色、滚动条、字体渲染、光标色。
 * 不改布局和尺寸，避免和宿主版本打架；想进一步折腾就用自定义 CSS 兜底。
 */
import type { SkinValues } from "../../shared/settings";
import { isWeb, removeStyle, setStyle } from "./dom";

const CSS_ID = "paseo-skin-polish";

export function applyPolish(settings: SkinValues | null, accent: string): void {
  if (!isWeb() || !settings?.polishEnabled) {
    removeStyle(CSS_ID);
    return;
  }

  const css = `
::selection { background: ${accent}59; }
* { caret-color: ${accent}; }
html { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; scroll-behavior: smooth; }

/* 滚动条：细、悬停才显形 */
*::-webkit-scrollbar { width: 8px; height: 8px; }
*::-webkit-scrollbar-track { background: transparent; }
*::-webkit-scrollbar-thumb {
  background: ${accent}33;
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: padding-box;
}
*::-webkit-scrollbar-thumb:hover { background: ${accent}66; background-clip: padding-box; }

${settings.customCss}
`;

  setStyle(CSS_ID, css);
}

export function disposePolish(): void {
  removeStyle(CSS_ID);
}
