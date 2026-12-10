#!/usr/bin/env node
/**
 * 交付自检总入口（R7）：一条命令跑完 typecheck、全部离线自检与真实状态检查。
 *
 *   npm run verify            # 全量
 *   node bin/verify.mjs       # 同上
 *
 * 约定：
 *   - .mjs 自检用当前 node 直接跑；
 *   - .ts 自检需要 tsx（npx --no-install tsx），本机不可用时标 SKIP 并提示，不算失败；
 *   - 真实状态检查用 `wf state check --deep`，有 error 即失败；
 *   - 任何一步失败，最后以退出码 1 结束，可直接接到提交前检查/定时任务。
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = join(root, "bin");
const node = process.execPath;
const isWin = process.platform === "win32";

const results = [];
const startedAll = Date.now();

function quoteArg(value) {
  const text = String(value);
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function spawn(command, args, useShell = false) {
  if (isWin && useShell) {
    // 用 cmd.exe 显式执行 npx.cmd，避免 spawn 的 shell:true 弃用警告；参数均来自本文件的固定值。
    const line = [command, ...args].map(quoteArg).join(" ");
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], {
      cwd: root,
      encoding: "utf8",
      timeout: 180000,
    });
  }
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 180000,
  });
}

function run(label, command, args, useShell = false) {
  const started = Date.now();
  const r = spawn(command, args, useShell);
  const ms = Date.now() - started;
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
  const ok = r.status === 0;
  results.push({ label, ok, ms, out });
  console.log(`${ok ? "PASS" : "FAIL"} ${label}  (${(ms / 1000).toFixed(1)}s)`);
  if (!ok) {
    const tail = out.split(/\r?\n/).slice(-10).join("\n");
    if (tail) console.log(tail.split("\n").map((line) => `   ${line}`).join("\n"));
  }
  return ok;
}

function skip(label, reason) {
  results.push({ label, ok: true, skipped: true, ms: 0, out: reason });
  console.log(`SKIP ${label}  (${reason})`);
}

/* 1) typecheck */
run("typecheck", "npx" + (isWin ? ".cmd" : ""), ["--no-install", "tsc", "--noEmit"], true);

/* 2) 离线自检：先 .mjs，再 .ts */
const smokeFiles = readdirSync(bin)
  .filter((name) => /^_smoke-.*\.(mjs|ts)$/.test(name))
  .sort((a, b) => {
    const ea = a.endsWith(".mjs") ? 0 : 1;
    const eb = b.endsWith(".mjs") ? 0 : 1;
    return ea - eb || a.localeCompare(b);
  });

const tsxProbe = spawn("npx" + (isWin ? ".cmd" : ""), ["--no-install", "tsx", "--version"], true);
const hasTsx = tsxProbe.status === 0;

for (const file of smokeFiles) {
  const label = `smoke ${file}`;
  if (file.endsWith(".mjs")) {
    run(label, node, [join(bin, file)]);
  } else if (hasTsx && file !== "_smoke-parity.ts") {
    // parity 是人工对照输出，不在自动门禁里重复跑；需要时单独 npx tsx bin/_smoke-parity.ts
    run(label, "npx" + (isWin ? ".cmd" : ""), ["--no-install", "tsx", join(bin, file)], true);
  } else if (file === "_smoke-parity.ts") {
    skip(label, "人工对照脚本，单独运行");
  } else {
    skip(label, "tsx 不可用");
  }
}

/* 3) 真实状态检查 */
run("state check --deep", node, [join(bin, "wf.mjs"), "state", "check", "--deep"]);

/* 汇总 */
const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped);
const total = ((Date.now() - startedAll) / 1000).toFixed(1);
console.log("");
console.log(`交付自检：${results.length} 步，失败 ${failed.length}，跳过 ${skipped.length}，用时 ${total}s`);
if (failed.length) {
  for (const r of failed) console.log(`  FAIL ${r.label}`);
  process.exitCode = 1;
} else {
  console.log("全部通过。");
}
