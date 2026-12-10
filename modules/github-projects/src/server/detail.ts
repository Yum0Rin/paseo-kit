/** 项目详情：README（本机优先，gh API 兜底）+ 最近提交 + 分支列表 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface DetailResult {
  readme: string;
  recentCommits: Array<{ sha: string; message: string; date: string; author: string }>;
  branches: string[];
  error?: string;
}

function run(cmd: string, args: string[], timeout = 15000): string {
  return execFileSync(cmd, args, { encoding: "utf8", timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
}

function localReadme(localPath: string): string {
  for (const name of ["README.md", "readme.md", "README.MD", "README.rst", "README.txt"]) {
    const p = join(localPath, name);
    if (existsSync(p)) {
      try {
        return readFileSync(p, "utf8").slice(0, 20000);
      } catch {
        // 继续找下一个
      }
    }
  }
  return "";
}

function ghReadme(fullName: string): string {
  try {
    // raw+json 返回纯文本，避免 base64 解码
    return run("gh", ["api", `repos/${fullName}/readme`, "-H", "Accept: application/vnd.github.raw+json"], 15000).slice(0, 20000);
  } catch {
    return "";
  }
}

export function getDetail(fullName: string, localPath?: string): DetailResult {
  const result: DetailResult = { readme: "", recentCommits: [], branches: [] };
  if (localPath && existsSync(localPath)) {
    result.readme = localReadme(localPath);
    try {
      const log = run("git", ["-C", localPath, "log", "-8", "--pretty=format:%h%x1f%s%x1f%cI%x1f%an"], 8000);
      result.recentCommits = log.split("\n").filter(Boolean).map((line) => {
        const [sha, message, date, author] = line.split("\x1f");
        return { sha: sha ?? "", message: message ?? "", date: date ?? "", author: author ?? "" };
      });
    } catch {
      // 本地 git 读不到就走 gh
    }
    try {
      result.branches = run("git", ["-C", localPath, "branch", "--format=%(refname:short)"], 8000)
        .split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 30);
    } catch {
      // ignore
    }
  }
  if (!result.readme && fullName.includes("/")) result.readme = ghReadme(fullName);
  if (result.recentCommits.length === 0 && fullName.includes("/")) {
    try {
      const raw = run("gh", ["api", `repos/${fullName}/commits?per_page=8`, "--jq", ".[] | [.sha[0:7], .commit.message, .commit.committer.date, .commit.author.name] | @tsv"], 15000);
      result.recentCommits = raw.split("\n").filter(Boolean).map((line) => {
        const [sha, message, date, author] = line.split("\t");
        return { sha: sha ?? "", message: (message ?? "").split("\n")[0], date: date ?? "", author: author ?? "" };
      });
    } catch {
      // ignore
    }
  }
  if (!result.readme && result.recentCommits.length === 0) result.error = "取不到详情：本地路径无效且 gh API 无结果";
  return result;
}
