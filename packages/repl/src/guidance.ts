import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface ToolGuidanceEntry {
  readonly signature: string;
  readonly description: string;
  readonly example: string;
  readonly notes?: string;
}

export interface ToolGuidanceFile {
  readonly namespace: string;
  readonly summary: string;
  readonly tools: Record<string, ToolGuidanceEntry>;
}

export const BUILTIN_TOOL_GUIDANCE: readonly ToolGuidanceFile[] = [
  {
    namespace: "mcp",
    summary: "Discover and call configured MCP server tools.",
    tools: {
      "mcp.list_servers": { signature: "mcp.list_servers() -> list[str]", description: "List configured MCP servers.", example: "mcp.list_servers()" },
      "mcp.list_tools": { signature: "mcp.list_tools(server: str | None = None)", description: "List server tools.", example: 'mcp.list_tools("demo")' },
      "mcp.describe": { signature: "mcp.describe(server: str, tool: str) -> dict", description: "Inspect an MCP tool.", example: 'mcp.describe("demo", "search")' },
      "mcp.call": { signature: "mcp.call(server: str, tool: str, **kwargs)", description: "Call a guarded MCP tool; mcp.server.tool(**kwargs) is equivalent.", example: 'mcp.demo.search(query="harsi")' },
    },
  },
  {
    namespace: "fs",
    summary: "Workspace file read, write, edit, glob, grep, and directory listing.",
    tools: {
      "fs.read": {
        signature: "fs.read(path: str, offset: int | None = None, limit: int | None = None) -> str",
        description: "Read a UTF-8 workspace file with optional 1-based line offset and line limit.",
        example: 'fs.read("src/index.ts", offset=1, limit=50)',
        notes: "Binary files are rejected; output is line-bounded.",
      },
      "fs.write": {
        signature: "fs.write(path: str, content: str) -> dict",
        description: "Write a workspace file with per-path serialization, path guards, and secret scanning.",
        example: 'fs.write("notes.md", "# Notes\\n")',
        notes: "Protected directories and leaked secrets are blocked.",
      },
      "fs.edit": {
        signature: "fs.edit(path: str, old_text: str, new_text: str) -> dict",
        description: "Replace exact text in a workspace file and return unified diff metadata.",
        example: 'fs.edit("src/app.py", "old()", "new()")',
        notes: "Fails if old_text is missing or matches multiple sites.",
      },
      "fs.glob": {
        signature: "fs.glob(pattern: str, path: str | None = None) -> list[str]",
        description: "Find workspace files matching a glob pattern without spawning a shell.",
        example: 'fs.glob("**/*.ts", path="packages")',
        notes: "Capped at 5,000 paths.",
      },
      "fs.grep": {
        signature: "fs.grep(pattern: str, path: str | None = None, glob: str | None = None, ignore_case: bool = False) -> list[dict]",
        description: "Search file contents with ripgrep without spawning a shell.",
        example: 'fs.grep("ToolArgumentError", path="python")',
        notes: "Capped at 200 matches.",
      },
      "fs.ls": {
        signature: 'fs.ls(path: str = ".") -> list[dict]',
        description: "List entries in a workspace directory.",
        example: 'fs.ls("packages")',
      },
    },
  },
  {
    namespace: "media",
    summary: "Attach workspace images to the current REPL result.",
    tools: {
      "media.view": {
        signature: "media.view(path: str, max_bytes: int | None = None) -> dict",
        description: "Attach a PNG, JPEG, WebP, or GIF image for visual inspection.",
        example: 'media.view("screenshot.png")',
        notes: "Defaults to 8 MiB per image; at most four images per cell.",
      },
    },
  },
  {
    namespace: "sh",
    summary: "Host shell command execution via guarded bash tool.",
    tools: {
      "sh.run": {
        signature: "sh.run(cmd: str, cwd: str | None = None, timeout: float = 120.0, check: bool = False, background_after_ms: int | None = None) -> ShellResult",
        description: "Run a shell command on the host and return ShellResult(stdout, stderr, exit_code).",
        example: 'sh.run("npm test", timeout=60.0, check=True)',
        notes: "background_after_ms (100–600000, at most timeout) promotes a running command; inspect backgrounded, pid and log_path. check=True raises on completed failure.",
      },
      "sh.spawn_bg": {
        signature: "sh.spawn_bg(cmd: str, cwd: str | None = None, log_path: str | None = None) -> dict",
        description: "Launch a detached background process on the host network namespace without blocking the cell.",
        example: 'sh.spawn_bg("python3 -m http.server 8000", log_path="/tmp/http.log")',
        notes: "Returns {'pid': int, 'log_path': str, 'cmd': str}. Output is redirected to log_path.",
      },
    },
  },
  {
    namespace: "mem",
    summary: "Durable project memory search, timeline, and observation capture.",
    tools: {
      "mem.current_project": {
        signature: "mem.current_project() -> dict",
        description: "Get the active workspace project metadata from durable memory.",
        example: "mem.current_project()",
      },
      "mem.search": {
        signature: "mem.search(query: str, limit: int = 10, project: str | None = None) -> list[dict]",
        description: "Search observations and session summaries.",
        example: 'mem.search("HMAC handshake", limit=5)',
      },
      "mem.timeline": {
        signature: "mem.timeline(anchor_id: str, before: int = 5, after: int = 5) -> list[dict]",
        description: "Retrieve chronological context around an anchor observation.",
        example: 'mem.timeline("obs_1", before=3, after=3)',
      },
      "mem.get": {
        signature: "mem.get(ids: list[str] | str) -> list[dict]",
        description: "Fetch full observation details by ID.",
        example: 'mem.get(["obs_1"])',
      },
      "mem.save": {
        signature: 'mem.save(content: str, title: str | None = None, tags: list[str] | None = None, kind: str = "note") -> dict',
        description: "Persist an observation or decision to project memory.",
        example: 'mem.save("Socket uses 4-byte uint32 prefix", title="IPC")',
      },
      "mem.summary": {
        signature: "mem.summary(limit: int = 10) -> dict",
        description: "Summarize recent project observations.",
        example: "mem.summary(limit=5)",
      },
    },
  },
  {
    namespace: "wf",
    summary: "Non-blocking workflow orchestration returning WorkflowHandle.",
    tools: {
      "wf.run": {
        signature: "wf.run(name: str, inputs: dict | None = None) -> WorkflowHandle",
        description: "Launch a named workflow and record its handle in _wf_results.",
        example: 'wf.run("review", inputs={"target": "packages/repl"})',
      },
      "wf.status": {
        signature: "wf.status(run_id: str) -> dict",
        description: "Check status of a workflow run.",
        example: 'wf.status("wf_01")',
      },
      "wf.review_loop": {
        signature: "wf.review_loop(target: str, max_rounds: int = 3, criteria: str | None = None) -> WorkflowHandle",
        description: "Start an iterative review/fix loop workflow.",
        example: 'wf.review_loop("packages/repl", max_rounds=2)',
      },
      "wf.agent": {
        signature: "wf.agent(role: str, prompt: str, inputs: dict | None = None) -> WorkflowHandle",
        description: "Run a single workflow agent step.",
        example: 'wf.agent("reviewer", "Check edge cases")',
      },
      "wf.parallel": {
        signature: "wf.parallel(tasks: list[dict]) -> list[WorkflowHandle]",
        description: "Launch parallel workflow tasks.",
        example: 'wf.parallel([{"role": "tester", "prompt": "Run tests"}])',
      },
      "wf.pipeline": {
        signature: "wf.pipeline(stages: list[dict], inputs: dict | None = None) -> WorkflowHandle",
        description: "Launch sequential workflow stages.",
        example: 'wf.pipeline([{"name": "build"}, {"name": "test"}])',
      },
      "wf.with_worktree": {
        signature: "wf.with_worktree(branch: str, command: str) -> dict",
        description: "Run a command inside an isolated git worktree.",
        example: 'wf.with_worktree("feat/test", "npm test")',
      },
      "wf.checkpoint": {
        signature:
          "wf.checkpoint(run_id: str, name: str | None = None, *, label: str | None = None, payload: dict | None = None) -> dict",
        description: "Create a checkpoint on a workflow run.",
        example: 'wf.checkpoint("wf_01", name="verified")',
      },
    },
  },
  {
    namespace: "roles",
    summary: "Role listing, inspection, and active role switching.",
    tools: {
      "roles.list": {
        signature: "roles.list() -> list[dict]",
        description: "List configured roles and tool restrictions.",
        example: "roles.list()",
      },
      "roles.inspect": {
        signature: "roles.inspect(name: str) -> dict",
        description: "Inspect a specific role definition.",
        example: 'roles.inspect("default")',
      },
      "roles.use": {
        signature: "roles.use(name: str) -> dict",
        description: "Switch the active conversation role.",
        example: 'roles.use("reviewer")',
      },
    },
  },
  {
    namespace: "subagents",
    summary: "Child subagent lifecycle management.",
    tools: {
      "subagents.run": {
        signature: 'subagents.run(role: str, prompt: str, workspace: str = "inherit", model: str | None = None, thinking_level: str | None = None, max_turns: int | None = None, max_cost_usd: float | None = None, timeout_ms: int | None = None, schema: dict | None = None, wake_parent: bool = False) -> dict',
        description: "Launch a durable child subagent with optional model, thinking level, turn/cost/timeout budgets, structured output schema, and parent wakeups into _subagent_results.",
        example: 'subagents.run("research", "Map packages/core", workspace="inherit", max_turns=8)',
      },
      "subagents.list": {
        signature: "subagents.list() -> list[dict]",
        description: "List active and completed subagents.",
        example: "subagents.list()",
      },
      "subagents.inspect": {
        signature: "subagents.inspect(agent_id: str) -> dict",
        description: "Inspect one subagent's status and result.",
        example: 'subagents.inspect("sub_1")',
      },
      "subagents.wait": {
        signature: 'subagents.wait(agent_ids: list[str], mode: str = "all", timeout_ms: int | None = None) -> dict',
        description: "Wait for all or any listed subagents to finish without polling.",
        example: 'subagents.wait(["sub_1", "sub_2"], mode="all", timeout_ms=60000)',
      },
      "subagents.diff": {
        signature: "subagents.diff(agent_id: str) -> dict",
        description: "Inspect git status and diff for a branch-isolated subagent worktree.",
        example: 'subagents.diff("sub_1")',
      },
      "subagents.cleanup": {
        signature: "subagents.cleanup(agent_id: str) -> dict",
        description: "Remove a branch-isolated subagent's worktree and temporary branch.",
        example: 'subagents.cleanup("sub_1")',
      },
      "subagents.steer": {
        signature: "subagents.steer(agent_id: str, message: str) -> dict",
        description: "Send guidance to a running subagent.",
        example: 'subagents.steer("sub_1", "Check tests only")',
      },
      "subagents.stop": {
        signature: "subagents.stop(agent_id: str) -> dict",
        description: "Terminate a running subagent.",
        example: 'subagents.stop("sub_1")',
      },
      "subagents.retry": {
        signature: "subagents.retry(agent_id: str) -> dict",
        description: "Retry a failed subagent run.",
        example: 'subagents.retry("sub_1")',
      },
    },
  },
  {
    namespace: "harness",
    summary: "Inspect and update Tier-1/Tier-2 harness documents.",
    tools: {
      "harness.list": {
        signature: "harness.list(kind: str | None = None) -> list[dict]",
        description: "List mutable harness prompt notes, skills, and roles.",
        example: 'harness.list("skills")',
      },
      "harness.get": {
        signature: "harness.get(path: str) -> dict",
        description: "Read a harness file by relative path.",
        example: 'harness.get("roles/default.md")',
      },
      "harness.upsert_prompt_note": {
        signature: 'harness.upsert_prompt_note(key: str, content: str, section: str = "prompt-addenda") -> dict',
        description: "Add or update a Tier-1 prompt note.",
        example: 'harness.upsert_prompt_note("build", "Verify tsc before commit")',
      },
      "harness.upsert_skill": {
        signature: "harness.upsert_skill(name: str, content: str, description: str | None = None) -> dict",
        description: "Create or update a skill markdown document.",
        example: 'harness.upsert_skill("vitest", "# Vitest\\nRun npm test")',
      },
      "harness.delete": {
        signature: "harness.delete(path: str) -> dict",
        description: "Delete a mutable Tier-1/Tier-2 harness file.",
        example: 'harness.delete("skills/obsolete.md")',
      },
    },
  },
  {
    namespace: "refine",
    summary: "Asynchronous RSI self-refinement and rollback.",
    tools: {
      "refine.run": {
        signature: "await refine.run(obs: str | dict) -> dict",
        description: "Run an async RSI refinement cycle from an observation.",
        example: 'await refine.run("Missing typecheck step")',
      },
      "refine.status": {
        signature: "await refine.status() -> dict",
        description: "Query RSI refinement status.",
        example: "await refine.status()",
      },
      "refine.rollback": {
        signature: "refine.rollback(snap_id: str) -> dict",
        description: "Roll back to an earlier harness snapshot.",
        example: 'refine.rollback("snap_01")',
      },
    },
  },
  {
    namespace: "tools",
    summary: "Discover permitted REPL namespaces and concise tool usage cards.",
    tools: {
      "tools.list": {
        signature: "tools.list(ns: str | None = None) -> list[dict]",
        description: "List permitted tools across all or one namespace.",
        example: 'tools.list("fs")',
      },
      "tools.describe": {
        signature: "tools.describe(qualified_name: str) -> str",
        description: "Return a <=8-line card for a 'ns.fn' tool or list all functions in a 'ns' namespace.",
        example: 'tools.describe("fs.read")',
        notes: "Pass 'fs' for namespace summary or 'fs.read' for a single tool card.",
      },
    },
  },
  {
    namespace: "compact",
    summary: "Asynchronous context compaction control.",
    tools: {
      "compact.run": {
        signature: "await compact.run(instructions: str | None = None) -> dict",
        description: "Trigger conversation compaction with optional focus guidance.",
        example: 'await compact.run("Keep modified file paths")',
      },
      "compact.status": {
        signature: "await compact.status() -> dict",
        description: "Check compaction eligibility and token status.",
        example: "await compact.status()",
      },
    },
  },
  {
    namespace: "goal",
    summary: "Active long-horizon goal tracking and completion.",
    tools: {
      "goal.status": {
        signature: "goal.status() -> dict",
        description: "Get the current active goal and checkpoint history.",
        example: "goal.status()",
      },
      "goal.checkpoint": {
        signature: "goal.checkpoint(note: str) -> dict",
        description: "Record a progress checkpoint on the active goal.",
        example: 'goal.checkpoint("Unit tests passing")',
      },
      "goal.complete": {
        signature: "goal.complete(summary: str) -> dict",
        description: "Mark the active goal as complete.",
        example: 'goal.complete("All acceptance criteria passed")',
      },
    },
  },
];

/**
 * Seed `<harnessDir>/tools/guidance/<ns>.json` files if missing and return the guidance dir path.
 */
export async function seedToolGuidance(harnessDir: string): Promise<string> {
  const guidanceDir = path.join(harnessDir, "tools", "guidance");
  await mkdir(guidanceDir, { recursive: true });
  await Promise.all(
    BUILTIN_TOOL_GUIDANCE.map(async (file) => {
      const target = path.join(guidanceDir, `${file.namespace}.json`);
      try {
        await readFile(target, "utf8");
      } catch {
        await writeFile(target, JSON.stringify(file, null, 2) + "\n", "utf8");
      }
    }),
  );
  return guidanceDir;
}
