import type { SkinValues } from "../shared/settings";

type GetImage = (input: { path: string }) => Promise<{ uri: string; error?: string }>;

/**
 * https 链接和 data URI 直接交给 CSS；其余当成 daemon 机器上的本地路径，读成 data URI。
 * 读失败返回 undefined，背景层会退回「没设置图片」，不炸整个界面。
 */
export async function resolveImage(settings: SkinValues, getImage: GetImage): Promise<string | undefined> {
  const source = settings.imageSource.trim();
  if (!source || /^(https?:|data:)/i.test(source)) return undefined;
  try {
    const result = await getImage({ path: source });
    return result.uri || undefined;
  } catch {
    return undefined;
  }
}
