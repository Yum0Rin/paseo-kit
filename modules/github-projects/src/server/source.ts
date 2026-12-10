/**
 * GitHub 项目数据源：gh CLI 拉账号仓库 + 扫描本机 git 仓库（remote 关联 GitHub）。
 * 缓存 ~/.paseo/github-projects.json，TTL 30 分钟；refresh=true 强制重拉。
 * 所有外部命令走 execFileSync（无 shell），参数不拼接进命令串。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Project } from "../shared/projects";

const CACHE_PATH = join(homedir(), ".paseo", "github-projects.json");
const TTL_MS = 30 * 60 * 1000;
const HOME = homedir();

export interface ProjectsResult {
  projects: Project[];
  fetchedAt: string;
  account: string;
  error?: string;
}

function run(cmd: string, args: string[], timeout = 20000): string {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"], // git/gh 的 stderr（如 No such remote origin）不污染日志
  });
}

/** 当前 gh 登录账号 */
export function ghAccount(): string {
  try {
    return run("gh", ["api", "user", "--jq", ".login"]).trim();
  } catch {
    return "";
  }
}

interface GhRepo {
  name: string;
  nameWithOwner: string;
  description?: string | null;
  primaryLanguage?: { name: string } | null;
  stargazerCount: number;
  url: string;
  updatedAt: string;
  isPrivate: boolean;
  isFork: boolean;
}

function githubRepos(account: string): Project[] {
  if (!account) return [];
  try {
    const raw = run("gh", [
      "repo", "list", account,
      "--limit", "300",
      "--json", "name,nameWithOwner,description,primaryLanguage,stargazerCount,url,updatedAt,isPrivate,isFork",
    ], 30000);
    const repos = JSON.parse(raw) as GhRepo[];
    return repos.map((r) => ({
      id: `gh:${r.nameWithOwner}`,
      name: r.name,
      fullName: r.nameWithOwner,
      description: r.description ?? undefined,
      language: r.primaryLanguage?.name ?? undefined,
      stars: r.stargazerCount ?? 0,
      url: r.url,
      updatedAt: r.updatedAt,
      source: "github" as const,
      private: r.isPrivate,
      fork: r.isFork,
    }));
  } catch (error) {
    console.log(`[github-projects] gh repo list 失败: ${(error as Error)?.message ?? error}`);
    return [];
  }
}

/** 递归扫描 .git 目录；跳过 node_modules / .cache / AppData 等噪音目录 */
function scanGitDirs(root: string, depth: number, out: string[], visited: Set<string>): void {
  if (depth > 4 || out.length > 200) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  if (entries.includes(".git")) {
    if (!visited.has(root)) {
      visited.add(root);
      out.push(root);
    }
    return; // 仓库内部不再深入
  }
  const skip = new Set(["node_modules", ".cache", "AppData", ".local", ".npm", ".nvm", ".cargo", ".gradle", ".git", "venv", ".venv", "dist", "build"]);
  for (const e of entries) {
    if (skip.has(e)) continue;
    const p = join(root, e);
    try {
      if (statSync(p).isDirectory()) scanGitDirs(p, depth + 1, out, visited);
    } catch {
      // 权限/符号链接跳过
    }
  }
}

function localRepos(): Project[] {
  const dirs: string[] = [];
  scanGitDirs(HOME, 0, dirs, new Set());
  const projects: Project[] = [];
  for (const dir of dirs) {
    try {
      const remote = run("git", ["-C", dir, "remote", "get-url", "origin"], 5000).trim();
      // git@github.com:owner/repo.git 或 https://github.com/owner/repo.git
      const m = remote.match(/(?:github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
      const fullName = m ? `${m[1]}/${m[2]}` : "";
      const updated = run("git", ["-C", dir, "log", "-1", "--format=%cI"], 5000).trim();
      const branch = run("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], 5000).trim();
      projects.push({
        id: fullName ? `local:${fullName}` : `local:${basename(dir)}`,
        name: basename(dir),
        fullName: fullName || basename(dir),
        language: undefined,
        stars: 0,
        url: fullName ? `https://github.com/${fullName}` : remote,
        updatedAt: updated ? new Date(updated).toISOString() : new Date(0).toISOString(),
        source: "local",
        localPath: dir,
        description: branch ? `本地分支 ${branch} · ${dir}` : dir,
      });
    } catch {
      // 没有 origin 的仓库也收录（fullName=目录名）
      try {
        const updated = run("git", ["-C", dir, "log", "-1", "--format=%cI"], 5000).trim();
        projects.push({
          id: `local:${basename(dir)}`,
          name: basename(dir),
          fullName: basename(dir),
          stars: 0,
          url: "",
          updatedAt: updated ? new Date(updated).toISOString() : new Date(0).toISOString(),
          source: "local",
          localPath: dir,
          description: dir,
        });
      } catch {
        // 跳过损坏仓库
      }
    }
  }
  return projects;
}

/** 合并：GitHub 仓库优先，本地 clone 补 localPath；同名（fullName）合并成一条 */
function merge(github: Project[], local: Project[]): Project[] {
  const byName = new Map<string, Project>();
  for (const p of github) byName.set(p.fullName.toLowerCase(), p);
  for (const p of local) {
    const key = p.fullName.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      byName.set(key, { ...existing, localPath: p.localPath, source: existing.source });
    } else if (!byName.has(key)) {
      byName.set(key, p);
    }
  }
  return [...byName.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getProjects(refresh = false): ProjectsResult {
  if (!refresh && existsSync(CACHE_PATH)) {
    try {
      const cached = JSON.parse(readFileSync(CACHE_PATH, "utf8")) as ProjectsResult;
      if (Date.now() - Date.parse(cached.fetchedAt) < TTL_MS) return cached;
    } catch {
      // 缓存损坏，重拉
    }
  }
  const account = ghAccount();
  const github = githubRepos(account);
  const local = localRepos();
  const projects = merge(github, local);
  const result: ProjectsResult = {
    projects,
    fetchedAt: new Date().toISOString(),
    account,
    error: !account && github.length === 0 ? "gh 未登录，只显示本机仓库" : undefined,
  };
  try {
    writeFileSync(CACHE_PATH, JSON.stringify(result, null, 2), "utf8");
  } catch {
    // 缓存写失败不影响结果
  }
  return result;
}
