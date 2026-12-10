import type { PluginServerContext } from "@getpaseo/plugin/server";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { skinImageRpc, skinWindowRpc } from "./shared/rpc";
import { skinSettings } from "./shared/settings";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
};

const MAX_BYTES = 12 * 1024 * 1024;

/** 整窗透明由本机独立工具 paseo-glass 负责，插件只负责转调，不碰 Paseo 安装包。 */
const GLASS_SCRIPT = "C:\\Users\\<user>\\Tools\\paseo-glass\\paseo-glass.py";
const PYTHONS = ["C:\\Python314\\python.exe", "C:\\Python312\\python.exe"];

function pythonPath(): string {
  return PYTHONS.find((path) => existsSync(path)) ?? "python";
}

function applyWindowAlpha(alpha: number): Promise<{ ok: boolean; message: string }> {
  if (!existsSync(GLASS_SCRIPT)) {
    return Promise.resolve({ ok: false, message: `没找到 ${GLASS_SCRIPT}` });
  }
  return new Promise((resolve) => {
    execFile(
      pythonPath(),
      [GLASS_SCRIPT, "--alpha", String(Math.round(alpha))],
      { timeout: 15000, windowsHide: true },
      (error, stdout, stderr) => {
        const text = `${stdout}${stderr}`.trim();
        if (error) {
          resolve({ ok: false, message: text || error.message });
          return;
        }
        resolve({ ok: true, message: text });
      },
    );
  });
}

export default function contribute(server: PluginServerContext) {
  server.registerSettings(skinSettings);

  server.handle(skinImageRpc, async ({ path }) => {
    const mime = MIME[extname(path).toLowerCase()];
    if (!mime) return { uri: "", error: `不支持的图片格式：${extname(path) || "无扩展名"}` };
    try {
      const bytes = await readFile(path);
      if (bytes.byteLength > MAX_BYTES) {
        return { uri: "", error: `图片超过 ${MAX_BYTES / 1024 / 1024}MB` };
      }
      return { uri: `data:${mime};base64,${bytes.toString("base64")}` };
    } catch (error) {
      return { uri: "", error: error instanceof Error ? error.message : "读取失败" };
    }
  });

  server.handle(skinWindowRpc, ({ alpha }) => applyWindowAlpha(alpha));

  return () => {};
}
