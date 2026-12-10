/**
 * 预设色系。挑的是「色相 + 彩度 + 强调色」三件套，
 * 具体 8 个 token 仍由 palette.ts 按 OKLCH 明度阶梯派生，并做 WCAG 兜底。
 */

export interface SkinPreset {
  id: string;
  name: string;
  note: string;
  appearance: "dark" | "light";
  baseHue: number;
  chroma: number;
  accent: string;
}

export const SKIN_PRESETS: SkinPreset[] = [
  { id: "graphite", name: "石墨黑", note: "中性灰，久看不累", appearance: "dark", baseHue: 240, chroma: 0.006, accent: "#8fa1c7" },
  { id: "midnight", name: "午夜蓝", note: "冷蓝，最稳", appearance: "dark", baseHue: 245, chroma: 0.032, accent: "#6ea8fe" },
  { id: "forest", name: "森野绿", note: "偏暗的青绿", appearance: "dark", baseHue: 152, chroma: 0.028, accent: "#4ec9a5" },
  { id: "wine", name: "酒红", note: "低饱和暖红", appearance: "dark", baseHue: 14, chroma: 0.03, accent: "#f0807e" },
  { id: "paper", name: "米白", note: "最接近原版浅色", appearance: "light", baseHue: 240, chroma: 0.005, accent: "#2f6fed" },
  { id: "sand", name: "暖沙", note: "米黄纸感", appearance: "light", baseHue: 55, chroma: 0.022, accent: "#c2410c" },
  { id: "lilac", name: "雾紫", note: "淡紫灰", appearance: "light", baseHue: 300, chroma: 0.02, accent: "#7c3aed" },
  { id: "bamboo", name: "竹青", note: "清冷的浅青", appearance: "light", baseHue: 172, chroma: 0.018, accent: "#0f766e" },
];
