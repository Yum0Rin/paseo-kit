/**
 * 调色板生成：借 DSH 主题生态的做法——不手写 8 个颜色，而是给一个基色（色相 + 彩度 + 明暗），
 * 由一条明度阶梯派生整套 token，再用 WCAG 对比度兜底修正。
 *
 * 色彩空间用 OKLCH：同一色相下改明度不会偏色，比 HSL 稳。
 */

export interface SkinPaletteInput {
  appearance: "dark" | "light";
  baseHue: number;
  chroma: number;
  accent: string;
}

export interface ThemeTokens {
  background: string;
  foreground: string;
  raised: string;
  control: string;
  border: string;
  mutedForeground: string;
  ring: string;
  accent: string;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

/** OKLCH → #rrggbb。超出 sRGB 色域的分量直接截断，不抛错。 */
export function oklchToHex(l: number, c: number, hDeg: number): string {
  const rad = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;

  const L = l_ * l_ * l_;
  const M = m_ * m_ * m_;
  const S = s_ * s_ * s_;

  const r = 4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S;
  const g = -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S;
  const bl = -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S;

  const hex = [r, g, bl]
    .map((v) => Math.round(clamp01(toSrgb(clamp01(v))) * 255).toString(16).padStart(2, "0"))
    .join("");
  return `#${hex}`;
}

/** 相对亮度（WCAG 2.x）。 */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG 对比度，1..21。 */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/**
 * 拿 L 值硬凑到目标对比度：同色相同彩度上下二分，最多 24 轮。
 * 够用且不会把颜色调歪到另一个色系。
 */
function ensureContrast(fg: { l: number; c: number; h: number }, bgHex: string, target: number): string {
  let hex = oklchToHex(fg.l, fg.c, fg.h);
  if (contrast(hex, bgHex) >= target) return hex;

  const brighter = luminance(bgHex) < 0.5;
  let lo = fg.l;
  let hi = brighter ? 1 : 0;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    hex = oklchToHex(mid, fg.c, fg.h);
    const ok = contrast(hex, bgHex) >= target;
    if (ok === brighter) hi = mid;
    else lo = mid;
    if (ok) return hex;
  }
  return oklchToHex(brighter ? 0.98 : 0.12, fg.c, fg.h);
}

export interface DerivedPalette {
  tokens: ThemeTokens;
  /** 背景图上盖的那层蒙版色，已带 alpha。 */
  tint: string;
}

/**
 * 明度阶梯。深色从 0.22 起跳、浅色从 0.975 起跳，
 * 相邻表面固定差 0.05 左右，保证卡片和输入框能分层又不刺眼。
 */
export function derivePalette(input: SkinPaletteInput, tintOpacity = 0.62): DerivedPalette {
  const dark = input.appearance === "dark";
  const h = input.baseHue;
  const c = Math.max(0, Math.min(0.16, input.chroma));
  const step = (l: number, chroma = c) => oklchToHex(l, chroma, h);

  const background = step(dark ? 0.22 : 0.975, c * 0.6);
  const raised = step(dark ? 0.27 : 0.995, c * 0.7);
  const control = step(dark ? 0.31 : 0.94, c * 0.9);
  const border = step(dark ? 0.37 : 0.885, c * 1.1);

  const foreground = ensureContrast({ l: dark ? 0.93 : 0.2, c: c * 0.5, h }, background, 7);
  const mutedForeground = ensureContrast({ l: dark ? 0.72 : 0.42, c: c * 0.6, h }, background, 4.5);
  const ring = ensureContrast({ l: dark ? 0.58 : 0.62, c: c * 0.8, h }, background, 2.2);

  const accent = contrast(input.accent, background) >= 3 ? input.accent : ensureContrast(
    { l: dark ? 0.72 : 0.5, c: 0.12, h },
    background,
    3,
  );

  return {
    tokens: { background, foreground, raised, control, border, mutedForeground, ring, accent },
    tint: withAlpha(background, tintOpacity),
  };
}

/** #rrggbb + alpha → rgba()，浏览器和 RN 都认。 */
export function withAlpha(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}
