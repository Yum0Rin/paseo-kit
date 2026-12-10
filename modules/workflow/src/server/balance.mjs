// server-only：读 bailian-autopick.log 的最后一次成功快照（≥20000 tokens 可用模型）。
// 不放 shared/，因为插件 shared bundle 禁止 node:fs；此处 node 环境可用。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BALIAN_LOG = join(homedir(), ".paseo", "bailian-autopick.log");

/** 返回可用 T1 模型集合；快照不存在/读取失败返回 null（表示余额未知）。 */
export function availableT1Models() {
  try {
    if (!existsSync(BALIAN_LOG)) return null;
    const lines = readFileSync(BALIAN_LOG, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const match = lines[i].match(/可用\(≥20000\)\s*\d+\s*个：(.+)$/);
      if (match) {
        return new Set(match[1].split(/[，,]/).map((s) => s.trim()).filter(Boolean));
      }
    }
    return null;
  } catch {
    return null;
  }
}
