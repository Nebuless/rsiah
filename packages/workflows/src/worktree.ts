import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type ExecutionEnv, NodeExecutionEnv } from "@harsi/core";

const execFileAsync = promisify(execFile);

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "wt";
}

export interface CreatedWorktree {
  readonly name: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly env: ExecutionEnv;
  readonly cleanup: () => Promise<void>;
}

/**
 * Create an isolated Git worktree at `<repoDir>/.pi/worktrees/<runId>/<name>`
 * paired with a dedicated `NodeExecutionEnv({ cwd: worktreePath })`.
 */
export async function createWorkflowWorktree(params: {
  readonly repoDir: string;
  readonly runId: string;
  readonly name: string;
  readonly baseRef?: string;
}): Promise<CreatedWorktree> {
  const repoDir = path.resolve(params.repoDir);
  const safeRunId = sanitizeSegment(params.runId);
  const safeName = sanitizeSegment(params.name);
  const worktreePath = path.join(repoDir, ".pi", "worktrees", safeRunId, safeName);
  const branch = `harsi-wf/${safeRunId}/${safeName}`;

  await mkdir(path.dirname(worktreePath), { recursive: true });

  const gitArgs = ["worktree", "add", "-B", branch, worktreePath];
  if (params.baseRef) {
    gitArgs.push(params.baseRef);
  } else {
    gitArgs.push("HEAD");
  }

  await execFileAsync("git", gitArgs, { cwd: repoDir });

  const env = new NodeExecutionEnv({ cwd: worktreePath });

  const cleanup = async (): Promise<void> => {
    try {
      await execFileAsync(
        "git",
        ["worktree", "remove", "--force", worktreePath],
        { cwd: repoDir },
      );
    } catch {
      // Fallback to direct rm + prune below
    }
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await execFileAsync("git", ["worktree", "prune"], { cwd: repoDir }).catch(
      () => undefined,
    );
    await execFileAsync("git", ["branch", "-D", branch], { cwd: repoDir }).catch(
      () => undefined,
    );
  };

  return {
    name: params.name,
    branch,
    worktreePath,
    env,
    cleanup,
  };
}
