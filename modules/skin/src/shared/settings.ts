import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const hex = z.string().regex(/^#[0-9a-f]{6}$/i, "需要 #rrggbb");

export const skinSchema = z.object({
  // —— 主题层：走官方 addTheme，只影响颜色 token ——
  themeEnabled: z.boolean().default(false),
  themeName: z.string().default("皮肤工坊"),
  appearance: z.enum(["dark", "light"]).default("dark"),
  baseHue: z.number().min(0).max(360).default(232),
  chroma: z.number().min(0).max(0.16).default(0.025),
  accent: hex.default("#6ea8fe"),

  // —— 字体层：写 Paseo 自己的 app settings 后重载 ——
  uiFont: z.string().default(""),
  monoFont: z.string().default(""),
  contentSize: z.number().min(8).max(32).default(15),
  codeSize: z.number().min(8).max(32).default(12),

  // —— 背景层：DOM 图层 + 表面透明 + 蒙版 ——
  backgroundEnabled: z.boolean().default(false),
  imageSource: z.string().default(""),
  imageOpacity: z.number().min(0).max(1).default(0.55),
  blur: z.number().min(0).max(40).default(0),
  tintOpacity: z.number().min(0).max(1).default(0.62),
  /** 蒙版层的磨砂。和「图片模糊」不同：这个糊的是蒙版后面的东西，边缘不会被吃掉。 */
  glassBlur: z.number().min(0).max(40).default(0),
  fit: z.enum(["cover", "contain", "repeat"]).default("cover"),

  // —— 美化层：作用域 CSS ——
  polishEnabled: z.boolean().default(false),
  customCss: z.string().default(""),

  // —— 窗口层：整窗 alpha（走 daemon 上的 paseo-glass 工具，255 = 不透明）——
  windowAlpha: z.number().min(0).max(255).default(255),
});

export type SkinValues = z.output<typeof skinSchema>;

export const skinSettings = defineSettings({
  id: "skin",
  scope: "host",
  version: 1,
  schema: skinSchema,
});

/** 设置还没读出来时先用这套，保证首帧就有颜色。 */
export const SKIN_DEFAULTS: SkinValues = skinSchema.parse({});
