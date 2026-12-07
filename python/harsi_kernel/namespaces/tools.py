"""`tools` namespace: permission-filtered catalog and <=8-line guidance cards."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


_BUILTIN_CARDS: dict[str, dict[str, str]] = {
    "fs.read": {
        "signature": "fs.read(path: str, offset: int | None = None, limit: int | None = None) -> str",
        "description": "Read a workspace file as UTF-8 text with optional 1-based line offset and limit.",
        "example": 'fs.read("src/index.ts", offset=1, limit=50)',
        "notes": "Binary files are rejected; output is bounded.",
    },
    "fs.write": {
        "signature": "fs.write(path: str, content: str) -> dict",
        "description": "Write or overwrite a file in the workspace with per-path serialization and guardrails.",
        "example": 'fs.write("notes.md", "# Notes\\n")',
        "notes": "Protected paths and leaked secrets are blocked.",
    },
    "fs.edit": {
        "signature": "fs.edit(path: str, old_text: str, new_text: str) -> dict",
        "description": "Replace exact text in a workspace file and return unified diff metadata.",
        "example": 'fs.edit("src/app.py", "old()", "new()")',
        "notes": "Fails if old_text is missing or ambiguous unless unique.",
    },
    "fs.glob": {
        "signature": "fs.glob(pattern: str, path: str | None = None) -> list[str]",
        "description": "Find files matching a glob pattern without spawning a shell.",
        "example": 'fs.glob("**/*.py", path="python")',
        "notes": "Result list capped at 5000 entries.",
    },
    "fs.grep": {
        "signature": "fs.grep(pattern: str, path: str | None = None, glob: str | None = None, ignore_case: bool = False) -> list[dict]",
        "description": "Search file contents using ripgrep without spawning a shell.",
        "example": 'fs.grep("ToolArgumentError", path="python")',
        "notes": "Returns up to 200 matches with path, line, and text.",
    },
    "fs.ls": {
        "signature": 'fs.ls(path: str = ".") -> list[dict]',
        "description": "List entries in a workspace directory.",
        "example": 'fs.ls("packages")',
        "notes": "Returns name and kind (file/dir/symlink).",
    },
    "sh.run": {
        "signature": "sh.run(cmd: str, cwd: str | None = None, timeout: float = 120.0, check: bool = False) -> ShellResult",
        "description": "Execute a shell command on the host with guardrail validation.",
        "example": 'sh.run("npm test", timeout=60.0, check=True)',
        "notes": "Raises RuntimeError when check=True and exit_code != 0.",
    },
    "sh.spawn_bg": {
        "signature": "sh.spawn_bg(cmd: str, cwd: str | None = None, log_path: str | None = None) -> dict",
        "description": "Launch a detached background process on the host network namespace without blocking the cell.",
        "example": 'sh.spawn_bg("python3 -m http.server 8000", log_path="/tmp/http.log")',
        "notes": "Returns {'pid': int, 'log_path': str, 'cmd': str}. Output is redirected to log_path.",
    },
    "mem.current_project": {
        "signature": "mem.current_project() -> dict",
        "description": "Return metadata for the active workspace project in durable memory.",
        "example": "mem.current_project()",
    },
    "mem.search": {
        "signature": "mem.search(query: str, limit: int = 10, project: str | None = None) -> list[dict]",
        "description": "Search durable observations and session summaries.",
        "example": 'mem.search("auth handshake", limit=5)',
    },
    "mem.timeline": {
        "signature": "mem.timeline(anchor_id: str, before: int = 5, after: int = 5) -> list[dict]",
        "description": "Fetch surrounding observations around an anchor observation ID.",
        "example": 'mem.timeline("obs_123", before=3, after=3)',
    },
    "mem.get": {
        "signature": "mem.get(ids: list[str] | str) -> list[dict]",
        "description": "Fetch full observation records by ID.",
        "example": 'mem.get(["obs_1"])',
    },
    "mem.save": {
        "signature": 'mem.save(content: str, title: str | None = None, tags: list[str] | None = None, kind: str = "note") -> dict',
        "description": "Persist a new observation into durable memory.",
        "example": 'mem.save("Use HMAC-SHA256", title="Auth")',
    },
    "mem.summary": {
        "signature": "mem.summary(limit: int = 10) -> dict",
        "description": "Summarize recent durable memory activity.",
        "example": "mem.summary(limit=5)",
    },
    "wf.run": {
        "signature": "wf.run(name: str, inputs: dict | None = None) -> WorkflowHandle",
        "description": "Start a named workflow non-blockingly and record its handle in _wf_results.",
        "example": 'wf.run("review", inputs={"target": "packages/repl"})',
    },
    "wf.status": {
        "signature": "wf.status(run_id: str) -> dict",
        "description": "Query the current state of a running or completed workflow.",
        "example": 'wf.status("wf_01")',
    },
    "wf.review_loop": {
        "signature": "wf.review_loop(target: str, max_rounds: int = 3, criteria: str | None = None) -> WorkflowHandle",
        "description": "Launch an iterative implementation/review loop workflow.",
        "example": 'wf.review_loop("packages/repl", max_rounds=2)',
    },
    "wf.agent": {
        "signature": "wf.agent(role: str, prompt: str, inputs: dict | None = None) -> WorkflowHandle",
        "description": "Launch a role-configured workflow agent run.",
        "example": 'wf.agent("reviewer", "Audit auth")',
    },
    "wf.parallel": {
        "signature": "wf.parallel(tasks: list[dict]) -> list[WorkflowHandle]",
        "description": "Fan out independent workflow tasks in parallel.",
        "example": 'wf.parallel([{"role": "tester", "prompt": "Run unit tests"}])',
    },
    "wf.pipeline": {
        "signature": "wf.pipeline(stages: list[dict], inputs: dict | None = None) -> WorkflowHandle",
        "description": "Run staged sequential workflow steps.",
        "example": 'wf.pipeline([{"name": "build"}, {"name": "test"}])',
    },
    "wf.with_worktree": {
        "signature": "wf.with_worktree(branch: str, command: str) -> dict",
        "description": "Execute a command inside an isolated git worktree.",
        "example": 'wf.with_worktree("feat/check", "npm test")',
    },
    "wf.checkpoint": {
        "signature": "wf.checkpoint(run_id: str, name: str | None = None, *, label: str | None = None, payload: dict | None = None) -> dict",
        "description": "Record a named checkpoint for an active workflow run.",
        "example": 'wf.checkpoint("wf_01", name="verified")',
    },
    "roles.list": {
        "signature": "roles.list() -> list[dict]",
        "description": "List available agent roles and their tool policies.",
        "example": "roles.list()",
    },
    "roles.inspect": {
        "signature": "roles.inspect(name: str) -> dict",
        "description": "Inspect the full prompt and policy definition of a role.",
        "example": 'roles.inspect("default")',
    },
    "roles.use": {
        "signature": "roles.use(name: str) -> dict",
        "description": "Switch the active conversation role.",
        "example": 'roles.use("reviewer")',
    },
    "subagents.run": {
        "signature": 'subagents.run(role: str, prompt: str, workspace: str = "inherit") -> dict',
        "description": "Spawn a delegated subagent with a specific role and workspace mode.",
        "example": 'subagents.run("research", "Survey packages/core")',
    },
    "subagents.list": {
        "signature": "subagents.list() -> list[dict]",
        "description": "List active and recent subagents for this conversation.",
        "example": "subagents.list()",
    },
    "subagents.inspect": {
        "signature": "subagents.inspect(agent_id: str) -> dict",
        "description": "Inspect status and output of a subagent.",
        "example": 'subagents.inspect("sub_1")',
    },
    "subagents.steer": {
        "signature": "subagents.steer(agent_id: str, message: str) -> dict",
        "description": "Send steering instructions to a running subagent.",
        "example": 'subagents.steer("sub_1", "Focus on tests/")',
    },
    "subagents.stop": {
        "signature": "subagents.stop(agent_id: str) -> dict",
        "description": "Stop a running subagent.",
        "example": 'subagents.stop("sub_1")',
    },
    "subagents.retry": {
        "signature": "subagents.retry(agent_id: str) -> dict",
        "description": "Retry a failed or stopped subagent.",
        "example": 'subagents.retry("sub_1")',
    },
    "harness.list": {
        "signature": "harness.list(kind: str | None = None) -> list[dict]",
        "description": "List Tier-1/Tier-2 harness prompt notes, skills, and roles.",
        "example": 'harness.list("skills")',
    },
    "harness.get": {
        "signature": "harness.get(path: str) -> dict",
        "description": "Read a harness artifact by relative path.",
        "example": 'harness.get("roles/default.md")',
    },
    "harness.upsert_prompt_note": {
        "signature": 'harness.upsert_prompt_note(key: str, content: str, section: str = "prompt-addenda") -> dict',
        "description": "Create or update a Tier-1 prompt note in the harness.",
        "example": 'harness.upsert_prompt_note("ts-check", "Always run typecheck")',
    },
    "harness.upsert_skill": {
        "signature": "harness.upsert_skill(name: str, content: str, description: str | None = None) -> dict",
        "description": "Create or update a harness skill document.",
        "example": 'harness.upsert_skill("debugging", "# Debugging\\n...")',
    },
    "harness.delete": {
        "signature": "harness.delete(path: str) -> dict",
        "description": "Delete a mutable Tier-1/Tier-2 harness document.",
        "example": 'harness.delete("skills/old.md")',
    },
    "refine.run": {
        "signature": "await refine.run(obs: str | dict) -> dict",
        "description": "Trigger an asynchronous RSI self-refinement cycle from an observation.",
        "example": 'await refine.run("Missing test coverage")',
    },
    "refine.status": {
        "signature": "await refine.status() -> dict",
        "description": "Fetch current RSI refinement status and latest snapshot ID.",
        "example": "await refine.status()",
    },
    "refine.rollback": {
        "signature": "refine.rollback(snap_id: str) -> dict",
        "description": "Roll back the harness to a previous RSI snapshot.",
        "example": 'refine.rollback("snap_01")',
    },
    "tools.list": {
        "signature": "tools.list(ns: str | None = None) -> list[dict]",
        "description": "List permitted tools across all namespaces or one namespace.",
        "example": 'tools.list("fs")',
    },
    "tools.describe": {
        "signature": "tools.describe(qualified_name: str) -> str",
        "description": "Return a concise <=8-line usage card for a qualified tool name.",
        "example": 'tools.describe("fs.read")',
    },
    "compact.run": {
        "signature": "await compact.run(instructions: str | None = None) -> dict",
        "description": "Trigger conversation compaction with optional focus instructions.",
        "example": 'await compact.run("Preserve file paths")',
    },
    "compact.status": {
        "signature": "await compact.status() -> dict",
        "description": "Inspect current context usage and compaction status.",
        "example": "await compact.status()",
    },
    "goal.status": {
        "signature": "goal.status() -> dict",
        "description": "Return the active long-horizon goal and checkpoint progress.",
        "example": "goal.status()",
    },
    "goal.checkpoint": {
        "signature": "goal.checkpoint(note: str) -> dict",
        "description": "Record a milestone checkpoint for the active goal.",
        "example": 'goal.checkpoint("Phase 2 kernel passing")',
    },
    "goal.complete": {
        "signature": "goal.complete(summary: str) -> dict",
        "description": "Mark the active goal complete with a final summary.",
        "example": 'goal.complete("All ACs green")',
    },
}


class _ToolsListArgs(StrictArgsModel):
    ns: str | None = None


class _ToolsDescribeArgs(StrictArgsModel):
    qualified_name: str = Field(min_length=3, pattern=r"^[a-z_]+\.[a-z_]+$")


class ToolsNamespace(BaseNamespace):
    def __init__(
        self,
        rpc: HostRpcClient,
        get_guidance_dir: Callable[[], str | None],
        is_tool_permitted: Callable[[str], bool],
    ) -> None:
        super().__init__(rpc, "tools")
        self._get_guidance_dir = get_guidance_dir
        self._is_tool_permitted = is_tool_permitted

    def _load_guidance_catalog(self, ns: str | None = None) -> dict[str, dict[str, str]]:
        catalog: dict[str, dict[str, str]] = {}
        guidance_dir = self._get_guidance_dir()
        if guidance_dir:
            gpath = Path(guidance_dir)
            if gpath.is_dir():
                files = [gpath / f"{ns}.json"] if ns else sorted(gpath.glob("*.json"))
                for file in files:
                    if not file.is_file():
                        continue
                    try:
                        parsed = json.loads(file.read_text(encoding="utf-8"))
                    except Exception:
                        continue
                    tools_map = parsed.get("tools") if isinstance(parsed, dict) else None
                    if isinstance(tools_map, dict):
                        for key, entry in tools_map.items():
                            if isinstance(key, str) and isinstance(entry, dict):
                                catalog[key] = {
                                    str(k): str(v)
                                    for k, v in entry.items()
                                    if isinstance(k, str) and isinstance(v, str)
                                }
        for key, entry in _BUILTIN_CARDS.items():
            if ns is not None and not key.startswith(f"{ns}."):
                continue
            catalog.setdefault(key, entry)
        return catalog

    @validate_tool_args(_ToolsListArgs, "tools.list(ns: str | None = None) -> list[dict]", 'tools.list("fs")')
    def list(self, ns: str | None = None) -> list[dict[str, Any]]:
        self._rpc.check_permission("tools.list")
        catalog = self._load_guidance_catalog(ns)
        items: list[dict[str, Any]] = []
        for qname in sorted(catalog):
            if not self._is_tool_permitted(qname):
                continue
            card = catalog[qname]
            namespace = qname.split(".", 1)[0]
            items.append(
                {
                    "name": qname,
                    "namespace": namespace,
                    "signature": card.get("signature", qname),
                    "description": card.get("description", ""),
                }
            )
        return items

    @validate_tool_args(
        _ToolsDescribeArgs,
        "tools.describe(qualified_name: str) -> str",
        'tools.describe("fs.read")',
    )
    def describe(self, qualified_name: str) -> str:
        self._rpc.check_permission("tools.describe")
        if not self._is_tool_permitted(qualified_name):
            raise PermissionError(f"Tool '{qualified_name}' is not permitted for the current role.")
        ns = qualified_name.split(".", 1)[0]
        catalog = self._load_guidance_catalog(ns)
        entry = catalog.get(qualified_name)
        if entry is None:
            raise KeyError(f"Unknown tool: {qualified_name}")

        if "card" in entry and entry["card"].strip():
            lines = [line for line in entry["card"].strip().splitlines()[:8]]
            return "\n".join(lines)

        lines: list[str] = []
        if entry.get("signature"):
            lines.append(entry["signature"])
        if entry.get("description"):
            lines.append(entry["description"])
        if entry.get("example"):
            lines.append(f"Example: {entry['example']}")
        if entry.get("notes"):
            lines.append(f"Notes: {entry['notes']}")
        return "\n".join(lines[:8])
