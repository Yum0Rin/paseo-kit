/**
 * 中央密钥库：`~/.paseo/secrets.json`（ACL 只授权当前用户）。
 * 与 usage-widget/server/secrets.ts 同一份协议；两个插件各自持有一份读取器，避免跨插件 import。
 * 结构：{ "version": 1, "keys": { "deepseek": "...", "kimi": "...", "glm": "..." } }
 * 读失败/不存在返回空对象，不抛。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const secretsPath = join(homedir(), ".paseo", "secrets.json");

let cache = null;
let cacheMtime = 0;

export function readSecrets(force = false) {
  try {
    if (!existsSync(secretsPath)) return {};
    const mtime = statSync(secretsPath).mtimeMs;
    if (!force && cache && mtime === cacheMtime) return cache;
    const raw = JSON.parse(readFileSync(secretsPath, "utf8"));
    const keys = raw?.keys && typeof raw.keys === "object" ? raw.keys : {};
    const clean = {};
    for (const [name, value] of Object.entries(keys)) {
      if (typeof value === "string" && value.trim()) clean[name] = value.trim();
    }
    cache = clean;
    cacheMtime = mtime;
    return clean;
  } catch {
    return {};
  }
}

export function secret(name) {
  return readSecrets()[name];
}
