export interface WorklineTask {
  id: string;
  title: string;
  status: "open" | "doing" | "blocked" | "needs_input" | "done" | "dropped";
  deps: string[];
  createdAt: string;
  updatedAt: string;
  usage?: { input: number; output: number; cost: number };
  reviewReady?: boolean;
  delivered?: boolean;
  dispatchedAgentId?: string;
}

export interface Workline {
  id: string;
  title: string;
  rootId: string;
  state: "open" | "doing" | "blocked" | "needs_input" | "done";
  total: number;
  done: number;
  counts: { open: number; doing: number; blocked: number; needs_input: number; done: number };
  cost: number;
  reviewReady: number;
  updatedAt: string;
  tasks: Array<{
    id: string;
    title: string;
    status: WorklineTask["status"];
    depth: number;
    reviewReady: boolean;
  }>;
}

export function projectWorklines(tasks: WorklineTask[]): Workline[];
export function formatWorklines(lines: Workline[]): string;