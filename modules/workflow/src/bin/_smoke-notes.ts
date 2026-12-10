/**
 * 提示条与提示音的进程内自检：`npx tsx bin/_smoke-notes.ts`
 */
import { noteForCompaction, noteForCompactionSummary, noteForMode, noteForModel, noteForThinking, noteForUsage } from "../shared/notes";
import { beepWavBase64, bindAudioClient, ding, __setCooldown } from "../client/ding";

let pass = 0;
let fail = 0;
function check(name: string, ok: unknown, detail = "") {
  if (ok === true) pass++; else fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` → ${detail}` : ""}`);
}

main();
async function main() {
  const usage = noteForUsage({ usage: { contextWindowMaxTokens: 200000, contextWindowUsedTokens: 171000, inputTokens: 12345, outputTokens: 6789, totalCostUsd: 0.4234 } });
check("用量条含水位百分比与成本", usage?.text.includes("85.5%") && usage!.text.includes("$0.4234"), usage?.text);
check("超过 85% 判危险并建议压缩", usage?.tone === "bad" && (usage?.meta ?? "").includes("压缩上下文"), usage?.tone);
const mid = noteForUsage({ usage: { contextWindowMaxTokens: 200000, contextWindowUsedTokens: 150000 } });
check("70%~85% 为提醒色", mid?.tone === "warn", mid?.tone);
check("空用量不硬编一条", noteForUsage({ usage: {} }) === null);

check("压缩中/已压缩两条文案", noteForCompaction({ status: "loading" })?.text.includes("正在压缩") && noteForCompaction({ status: "completed", preTokens: 171000, trigger: "auto" })?.text.includes("171k"), "");
const summary = "<conversation_history_summary>\n<summary>合成压缩摘要</summary>\n</conversation_history_summary>";
check("CodeBuddy 压缩摘要改成中文提示", noteForCompactionSummary({ type: "assistant_message", text: summary })?.text === "已压缩上下文", "");
check("普通助手消息保持原生渲染", noteForCompactionSummary({ type: "assistant_message", text: "普通回复" }) === null);
check("普通 XML 不被误判为压缩", noteForCompactionSummary({ type: "assistant_message", text: "<summary>普通内容</summary>" }) === null);
check("非助手条目不改写", noteForCompactionSummary({ type: "user_message", text: summary }) === null);
const mode = noteForMode({ currentModeId: "plan" });
check("模式行中文解释 plan", mode?.text.includes("计划模式") && mode?.text.includes("只读"), mode?.text);
check("未知模式原样显示不编造", noteForMode({ currentModeId: "weird" })?.text === "切到 weird");
check("空模式不产条目", noteForMode({ currentModeId: null }) === null);
check("模型行读 runtimeInfo", noteForModel({ runtimeInfo: { modelId: "deepseek-v4.1-flash" } })?.text.includes("deepseek-v4.1-flash"));
check("思考档行", noteForThinking({ thinkingOptionId: "high" })?.text.includes("high"));

const wav = beepWavBase64(880, 170);
const raw = Buffer.from(wav, "base64");
check("WAV 头合法", raw.slice(0, 4).toString() === "RIFF" && raw.slice(8, 12).toString() === "WAVE", raw.slice(0, 12).toString("latin1"));
check("采样率与时长对得上", raw.readUInt32LE(24) === 8000 && raw.length === 44 + 8000 * 2 * 0.17, `${raw.length} 字节 / ${raw.readUInt32LE(4)}`);
check("data 块长度与实际一致", raw.readUInt32LE(40) === raw.length - 44);

const played: string[] = [];
bindAudioClient({ playAudio: async (src) => { played.push(`${src.mimeType}:${src.base64.length}`); } });
__setCooldown(99_000);
check("首次 ding 发声", (await ding("two")) === true && played.length === 2, played.join(","));
check("8 秒冷却内静音", (await ding("one")) === false && played.length === 2);
__setCooldown(99_000);
check("冷却过后恢复", (await ding("one")) === true && played.length === 3);
bindAudioClient(null);
check("宿主没给 playAudio 时安全返回", (await ding("one")) === false);

console.log(`\n合计 ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
}
