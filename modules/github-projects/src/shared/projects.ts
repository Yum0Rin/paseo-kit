import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  description: z.string().optional(),
  language: z.string().optional(),
  stars: z.number(),
  url: z.string(),
  updatedAt: z.string(),
  /** github = 账号仓库；local = 本机 clone（可能同名，以 fullName 去重） */
  source: z.enum(["github", "local"]),
  localPath: z.string().optional(),
  private: z.boolean().optional(),
  fork: z.boolean().optional(),
});

export type Project = z.infer<typeof projectSchema>;

export const projectsListRpc = defineRpc({
  name: "projects.list",
  input: z.object({ refresh: z.boolean().optional() }),
  output: z.object({
    projects: z.array(projectSchema),
    fetchedAt: z.string(),
    account: z.string(),
    error: z.string().optional(),
  }),
});

export const archiveRpc = defineRpc({
  name: "projects.archive",
  input: z.object({ cwd: z.string() }),
  output: z.object({
    cwd: z.string(),
    name: z.string(),
    oneLiner: z.string(),
    repo: z.string(),
    overview: z.string(),
    pros: z.array(z.string()),
    cons: z.array(z.string()),
    planning: z.array(z.string()),
    changes: z.array(z.object({
      version: z.string(),
      date: z.string(),
      sections: z.array(z.object({ title: z.string(), items: z.array(z.string()) })),
    })),
    sessions: z.array(z.object({
      id: z.string(), date: z.string(), title: z.string(), provider: z.string(),
      calls: z.number(), files: z.array(z.string()), covered: z.boolean(),
    })),
    architecture: z.object({
      tree: z.array(z.string()),
      deps: z.array(z.object({ file: z.string(), content: z.string() })),
    }),
    sources: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
});

export const projectDetailRpc = defineRpc({
  name: "projects.detail",
  input: z.object({ fullName: z.string(), localPath: z.string().optional() }),
  output: z.object({
    readme: z.string(),
    recentCommits: z.array(z.object({ sha: z.string(), message: z.string(), date: z.string(), author: z.string() })),
    branches: z.array(z.string()),
    error: z.string().optional(),
  }),
});
