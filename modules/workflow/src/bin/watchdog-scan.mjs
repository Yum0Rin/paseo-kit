/**
 * 手动巡检一次 watchdog（只观测，不做干预）。
 * 用法：node bin/watchdog-scan.mjs [--json]
 * 状态与事件都落在 ~/.paseo/workflow 下，与插件运行时共用同一份。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { getWatchdogStatus, readWatchdogConfig, runWatchdogScan } from "../server/watchdog.mjs";

const root = process.env.PASEO_WORKFLOW_ROOT || join(homedir(), ".paseo", "workflow");
const json = process.argv.includes("--json");
const cfg = { ...readWatchdogConfig(root), enabled: true };
const startedAt = Date.now();
const result = await runWatchdogScan({ root, cfg });
const status = getWatchdogStatus(root);

if (json) {
  console.log(JSON.stringify({ root, stats: result.stats, events: result.events, lastScan: status.lastScan }, null, 2));
} else {
  console.log(`[watchdog-scan] ${root}`);
  console.log(
    `files=${result.stats.files} parsed=${result.stats.parsed} running=${result.stats.running} stale=${result.stats.stale} recovered=${result.stats.recovered} gone=${result.stats.gone} legacy=${result.stats.legacy} jobs=${result.stats.jobs} 用时=${Date.now() - startedAt}ms`,
  );
  for (const event of result.events) {
    console.log(`  ${event.type} ${JSON.stringify(event.data)}`);
  }
  console.log(`跟踪中=${status.tracked} dryRun=${status.dryRun}`);
}
