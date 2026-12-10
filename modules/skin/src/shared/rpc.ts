import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 把本地图片读成 data URI。浏览器拿不到 daemon 机器上的文件路径，
 * 只能由 daemon 侧读盘再回传；超过上限就明确报错，不静默失败。
 */
export const skinImageRpc = defineRpc({
  name: "skin.image",
  input: z.object({ path: z.string() }),
  output: z.object({ uri: z.string(), error: z.string().optional() }),
});

/**
 * 整窗半透明。插件 API 碰不到 Electron 窗口参数，这里转调本机的 paseo-glass 工具
 * （WS_EX_LAYERED + SetLayeredWindowAttributes），由 daemon 侧执行。
 */
export const skinWindowRpc = defineRpc({
  name: "skin.window",
  input: z.object({ alpha: z.number().min(0).max(255) }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
