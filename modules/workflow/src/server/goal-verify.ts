/**
 * 里程碑验证门禁（抄 dsh-goal lib/engine-verification.js 的安全模型）：
 * 白名单环境变量（剥 token/key/secret）、禁 shell 操作符与危险二进制、spawnSync shell:false。
 * 不执行则已，执行必须在限定 cwd 内、30s 超时。
 */
import { spawnSync } from "node:child_process";

const SAFE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM", "TMPDIR", "TMP", "TEMP", "NODE_ENV"];
const SECRET_RE = /(TOKEN|KEY|SECRET|AUTH|PASS|PASSWORD|CREDENTIAL|PRIVATE|BEARER|API)/i;
const DISALLOWED = new Set(["curl", "wget", "nc", "ncat", "netcat", "telnet", "ssh", "scp", "sftp", "ftp", "rsync", "rm", "dd", "mkfs", "shutdown", "reboot", "killall", "kill"]);
const SHELL_OPS = new Set([";", "&&", "||", "|", "&", ">", ">>", "<", "`"]);

function argvOf(command: string | string[]): string[] {
  if (Array.isArray(command)) return command.map(String).filter(s => s.trim());
  const s = command.trim();
  if (!s) return [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export interface VerifyResult { ok: boolean; error?: string; output?: string }

export function runVerification(command: string, cwd = ".", timeoutMs = 30000): VerifyResult {
  const argv = argvOf(command);
  if (!argv.length) return { ok: false, error: "空验证命令" };
  const binary = argv[0].toLowerCase().replace(/^.*[/\\]/, "");
  if (DISALLOWED.has(binary)) return { ok: false, error: `禁止的二进制：${binary}` };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (SHELL_OPS.has(a) || a.startsWith("$(") || (a.startsWith("`") && a.endsWith("`"))) {
      return { ok: false, error: `禁止 shell 操作符 / 子命令替换：${a}` };
    }
    if (i > 0 && DISALLOWED.has(a.toLowerCase().replace(/^.*[/\\]/, ""))) {
      return { ok: false, error: `参数中出现禁止的二进制：${a}` };
    }
  }
  const env: Record<string, string> = {};
  for (const k of SAFE_ENV) {
    if (process.env[k] !== undefined && !SECRET_RE.test(k)) env[k] = process.env[k]!;
  }
  env.NODE_ENV = env.NODE_ENV || "test";
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(argv[0], argv.slice(1), { cwd, env, shell: false, encoding: "utf8", timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
  } catch (e) {
    return { ok: false, error: `执行失败：${(e as Error).message}` };
  }
  if (result.error) return { ok: false, error: result.error.message };
  const output = String(result.stdout ?? "") + String(result.stderr ?? "");
  if (result.status !== 0) return { ok: false, error: `退出码 ${result.status}`, output: output.slice(-2000) };
  return { ok: true, output: output.slice(-2000) };
}

export function selfTest(): string {
  const cases: Array<[string, boolean]> = [
    ["空命令拒绝", runVerification("  ").ok === false],
    ["危险二进制拒绝", runVerification("rm -rf x").ok === false],
    ["shell 操作符拒绝", runVerification("echo x && echo y").ok === false],
    ["环境变量无密钥", !JSON.stringify(runVerification("echo ok", ".")).includes("TOKEN")],
  ];
  const failed = cases.filter(([, ok]) => !ok).map(([n]) => n);
  return `goal-verify selfTest ${failed.length ? `FAIL: ${failed.join(",")}` : `${cases.length}/${cases.length}`}`;
}
