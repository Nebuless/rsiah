"""`tools` namespace: permission-filtered catalog, namespace summaries, and <=8-line guidance cards."""

from __future__ import annotations

from difflib import get_close_matches
import json
from pathlib import Path
from typing import Any, Callable

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, ToolArgumentError, validate_tool_args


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
        "signature": "sh.run(cmd: str, cwd: str | None = None, timeout: float = 120.0, check: bool = False, background_after_ms: int | None = None) -> ShellResult",
        "description": "Execute a shell command on the host with guardrail validation.",
        "example": 'sh.run("npm test", timeout=60.0, check=True)',
        "notes": "background_after_ms promotes a running command; inspect backgrounded, pid and log_path. check=True raises on completed failure.",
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
        "description": "Return a <=8-line card for a 'ns.fn' tool or list all functions in a 'ns' namespace.",
        "example": 'tools.describe("fs.read")',
        "notes": "Pass 'fs' for namespace summary or 'fs.read' for a single tool card.",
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


_BUILTIN_NAMESPACE_SUMMARIES: dict[str, str] = {
    "fs": "Workspace file read, write, edit, glob, grep, and directory listing.",
    "sh": "Host shell command execution via guarded bash tool.",
    "mem": "Durable project memory search, timeline, and observation capture.",
    "wf": "Non-blocking workflow orchestration returning WorkflowHandle.",
    "roles": "Role listing, inspection, and active role switching.",
    "subagents": "Child subagent lifecycle management.",
    "harness": "Inspect and update Tier-1/Tier-2 harness documents.",
    "refine": "Asynchronous RSI self-refinement and rollback.",
    "tools": "Discover permitted REPL namespaces and concise tool usage cards.",
    "compact": "Asynchronous context compaction control.",
    "goal": "Active long-horizon goal tracking and completion.",
}

_TOOL_ALIAS_HINTS: dict[str, tuple[str, ...]] = {
    "fs.list": ("fs.ls", "fs.glob"),
    "fs.dir": ("fs.ls", "fs.glob"),
    "fs.listdir": ("fs.ls", "fs.glob"),
    "fs.lsdir": ("fs.ls", "fs.glob"),
    "fs.readdir": ("fs.ls", "fs.glob"),
    "fs.scandir": ("fs.ls", "fs.glob"),
    "fs.tree": ("fs.glob", "fs.ls"),
    "fs.mkdir": ("fs.write", "sh.run"),
    "fs.makedirs": ("fs.write", "sh.run"),
    "fs.touch": ("fs.write", "sh.run"),
    "fs.rm": ("sh.run",),
    "fs.remove": ("sh.run",),
    "fs.unlink": ("sh.run",),
    "fs.delete": ("sh.run",),
    "fs.rmdir": ("sh.run",),
    "fs.mv": ("sh.run",),
    "fs.move": ("sh.run",),
    "fs.cp": ("sh.run",),
    "fs.copy": ("sh.run",),
    "fs.chmod": ("sh.run",),
    "fs.stat": ("fs.ls", "fs.glob", "fs.read"),
    "fs.exists": ("fs.ls", "fs.glob", "fs.read"),
    "fs.isfile": ("fs.ls", "fs.read"),
    "fs.isdir": ("fs.ls",),
    "fs.cat": ("fs.read",),
    "fs.view": ("fs.read",),
    "fs.open": ("fs.read",),
    "fs.head": ("fs.read",),
    "fs.tail": ("fs.read",),
    "fs.read_file": ("fs.read",),
    "fs.readfile": ("fs.read",),
    "fs.save": ("fs.write", "fs.edit"),
    "fs.create": ("fs.write",),
    "fs.put": ("fs.write",),
    "fs.write_file": ("fs.write",),
    "fs.writefile": ("fs.write",),
    "fs.append": ("fs.edit", "fs.write"),
    "fs.replace": ("fs.edit",),
    "fs.patch": ("fs.edit",),
    "fs.update": ("fs.edit",),
    "fs.modify": ("fs.edit",),
    "fs.sed": ("fs.edit",),
    "fs.find": ("fs.grep", "fs.glob"),
    "fs.search": ("fs.grep", "fs.glob"),
    "fs.rg": ("fs.grep",),
    "fs.ripgrep": ("fs.grep",),
    "fs.files": ("fs.glob", "fs.ls"),
    "fs.walk": ("fs.glob", "fs.ls"),
    "sh.exec": ("sh.run",),
    "sh.execute": ("sh.run",),
    "sh.bash": ("sh.run",),
    "sh.cmd": ("sh.run",),
    "sh.command": ("sh.run",),
    "sh.shell": ("sh.run",),
    "sh.subprocess": ("sh.run",),
    "sh.popen": ("sh.run",),
    "mem.find": ("mem.search", "mem.get"),
    "mem.query": ("mem.search", "mem.get"),
    "mem.lookup": ("mem.search", "mem.get"),
    "mem.recall": ("mem.search", "mem.get"),
    "mem.add": ("mem.save",),
    "mem.write": ("mem.save",),
    "mem.store": ("mem.save",),
    "mem.remember": ("mem.save",),
    "mem.put": ("mem.save",),
    "mem.log": ("mem.save",),
    "mem.list": ("mem.summary", "mem.timeline"),
    "mem.recent": ("mem.summary", "mem.timeline"),
    "mem.history": ("mem.summary", "mem.timeline"),
    "mem.project": ("mem.current_project",),
    "mem.info": ("mem.current_project",),
    "wf.start": ("wf.run",),
    "wf.launch": ("wf.run",),
    "wf.exec": ("wf.run",),
    "wf.trigger": ("wf.run",),
    "wf.list": ("wf.status",),
    "wf.get": ("wf.status",),
    "wf.inspect": ("wf.status",),
    "wf.poll": ("wf.status",),
    "roles.get": ("roles.inspect",),
    "roles.show": ("roles.inspect",),
    "roles.describe": ("roles.inspect",),
    "roles.info": ("roles.inspect",),
    "roles.set": ("roles.use",),
    "roles.switch": ("roles.use",),
    "roles.select": ("roles.use",),
    "roles.activate": ("roles.use",),
    "subagents.spawn": ("subagents.run",),
    "subagents.start": ("subagents.run",),
    "subagents.launch": ("subagents.run",),
    "subagents.create": ("subagents.run",),
    "subagents.exec": ("subagents.run",),
    "subagents.kill": ("subagents.stop",),
    "subagents.cancel": ("subagents.stop",),
    "subagents.abort": ("subagents.stop",),
    "subagents.terminate": ("subagents.stop",),
    "subagents.status": ("subagents.inspect",),
    "subagents.get": ("subagents.inspect",),
    "subagents.info": ("subagents.inspect",),
    "subagents.result": ("subagents.inspect",),
    "subagents.send": ("subagents.steer",),
    "subagents.message": ("subagents.steer",),
    "subagents.msg": ("subagents.steer",),
    "harness.read": ("harness.get",),
    "harness.inspect": ("harness.get",),
    "harness.show": ("harness.get",),
    "harness.ls": ("harness.list",),
    "harness.dir": ("harness.list",),
    "harness.rm": ("harness.delete",),
    "harness.remove": ("harness.delete",),
    "harness.add_note": ("harness.upsert_prompt_note",),
    "harness.set_note": ("harness.upsert_prompt_note",),
    "harness.note": ("harness.upsert_prompt_note",),
    "harness.prompt_note": ("harness.upsert_prompt_note",),
    "harness.add_skill": ("harness.upsert_skill",),
    "harness.set_skill": ("harness.upsert_skill",),
    "harness.skill": ("harness.upsert_skill",),
    "refine.start": ("refine.run",),
    "refine.trigger": ("refine.run",),
    "refine.revert": ("refine.rollback",),
    "refine.undo": ("refine.rollback",),
    "tools.ls": ("tools.list",),
    "tools.all": ("tools.list",),
    "tools.dir": ("tools.list",),
    "tools.help": ("tools.describe",),
    "tools.info": ("tools.describe",),
    "tools.inspect": ("tools.describe",),
    "tools.show": ("tools.describe",),
    "tools.doc": ("tools.describe",),
    "tools.docs": ("tools.describe",),
    "compact.start": ("compact.run",),
    "compact.now": ("compact.run",),
    "compact.trigger": ("compact.run",),
    "goal.info": ("goal.status",),
    "goal.get": ("goal.status",),
    "goal.show": ("goal.status",),
    "goal.done": ("goal.complete",),
    "goal.finish": ("goal.complete",),
    "goal.save": ("goal.checkpoint",),
    "goal.update": ("goal.checkpoint",),
    "goal.progress": ("goal.checkpoint",),
}

_NAMESPACE_ALIAS_HINTS: dict[str, str] = {
    "file": "fs",
    "files": "fs",
    "filesystem": "fs",
    "dir": "fs",
    "directory": "fs",
    "path": "fs",
    "shell": "sh",
    "bash": "sh",
    "cmd": "sh",
    "command": "sh",
    "exec": "sh",
    "terminal": "sh",
    "memory": "mem",
    "memories": "mem",
    "obs": "mem",
    "observations": "mem",
    "workflow": "wf",
    "workflows": "wf",
    "role": "roles",
    "subagent": "subagents",
    "agent": "subagents",
    "agents": "subagents",
    "tool": "tools",
    "compaction": "compact",
    "goals": "goal",
    "rsi": "refine",
}

_TOOLS_DESCRIBE_SIGNATURE = "tools.describe(qualified_name: str) -> str"
_TOOLS_DESCRIBE_EXAMPLE = 'tools.describe("fs.read")'


class _ToolsListArgs(StrictArgsModel):
    ns: str | None = None


class _ToolsDescribeArgs(StrictArgsModel):
    qualified_name: str


def _append_unique(dst: list[str], items: list[str] | tuple[str, ...], limit: int = 4) -> None:
    for item in items:
        if item not in dst:
            dst.append(item)
            if len(dst) >= limit:
                return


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

    def _load_guidance_data(
        self, ns: str | None = None
    ) -> tuple[dict[str, dict[str, str]], dict[str, str]]:
        catalog: dict[str, dict[str, str]] = {}
        summaries: dict[str, str] = {}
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
                    if not isinstance(parsed, dict):
                        continue
                    ns_key = parsed.get("namespace") if isinstance(parsed.get("namespace"), str) else file.stem
                    summary = parsed.get("summary")
                    if isinstance(summary, str) and summary.strip():
                        summaries[ns_key] = summary.strip()
                    tools_map = parsed.get("tools")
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
        for ns_key, summary in _BUILTIN_NAMESPACE_SUMMARIES.items():
            if ns is not None and ns_key != ns:
                continue
            summaries.setdefault(ns_key, summary)
        return catalog, summaries

    def _load_guidance_catalog(self, ns: str | None = None) -> dict[str, dict[str, str]]:
        catalog, _ = self._load_guidance_data(ns)
        return catalog

    @staticmethod
    def _format_tool_card(entry: dict[str, str]) -> str:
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

    @staticmethod
    def _format_namespace_summary(
        ns: str,
        permitted_tools: dict[str, dict[str, str]],
        summary: str | None,
    ) -> str:
        header = f"{ns} — {summary}" if summary else f"{ns} namespace:"
        lines: list[str] = [header]
        for qname in sorted(permitted_tools):
            card = permitted_tools[qname]
            sig = " ".join((card.get("signature") or qname).split())
            desc = " ".join((card.get("description") or "").split())
            if not desc and card.get("card"):
                card_lines = [ln.strip() for ln in card["card"].splitlines() if ln.strip()]
                if len(card_lines) > 1:
                    desc = card_lines[1]
            lines.append(f"  - {sig} — {desc}" if desc else f"  - {sig}")
        lines.append('Call tools.describe("<ns>.<fn>") for full card + example.')
        return "\n".join(lines)

    def _suggest_for_unknown(
        self,
        target: str,
        all_catalog: dict[str, dict[str, str]],
    ) -> tuple[list[str], list[str], list[str]]:
        permitted_tools = sorted(q for q in all_catalog if self._is_tool_permitted(q))
        permitted_set = set(permitted_tools)
        permitted_ns = sorted({q.split(".", 1)[0] for q in permitted_tools})
        suggestions: list[str] = []

        if "." in target:
            ns, fn_part = target.split(".", 1)
            permitted_in_ns = [q for q in permitted_tools if q.split(".", 1)[0] == ns]
            alias_matches = [
                q for q in _TOOL_ALIAS_HINTS.get(target.lower(), ()) if q in permitted_set
            ]
            _append_unique(suggestions, alias_matches)

            if permitted_in_ns and fn_part:
                fn_map = {q.split(".", 1)[1]: q for q in permitted_in_ns}
                fn_close = get_close_matches(fn_part.lower(), list(fn_map), n=3, cutoff=0.45)
                _append_unique(suggestions, [fn_map[m] for m in fn_close])

            ns_alias = _NAMESPACE_ALIAS_HINTS.get(ns.lower())
            if ns_alias and ns_alias in permitted_ns and fn_part:
                remapped = f"{ns_alias}.{fn_part}"
                if remapped in permitted_set:
                    _append_unique(suggestions, [remapped])
                else:
                    remapped_aliases = [
                        q for q in _TOOL_ALIAS_HINTS.get(remapped.lower(), ()) if q in permitted_set
                    ]
                    _append_unique(suggestions, remapped_aliases)

            tool_close = get_close_matches(target.lower(), permitted_tools, n=3, cutoff=0.55)
            _append_unique(suggestions, tool_close)
            return suggestions, permitted_in_ns, permitted_ns

        ns_alias = _NAMESPACE_ALIAS_HINTS.get(target.lower())
        if ns_alias and ns_alias in permitted_ns:
            _append_unique(suggestions, [ns_alias])

        ns_close = get_close_matches(target.lower(), permitted_ns, n=3, cutoff=0.5)
        _append_unique(suggestions, ns_close)

        qualified_permitted = [q for q in permitted_tools if "." in q]
        exact_fn_matches = [
            q for q in qualified_permitted if q.split(".", 1)[1].lower() == target.lower()
        ]
        _append_unique(suggestions, exact_fn_matches)

        if len(suggestions) < 4:
            fn_names = sorted({q.split(".", 1)[1] for q in qualified_permitted})
            fn_close = get_close_matches(target.lower(), fn_names, n=3, cutoff=0.6)
            for fn_name in fn_close:
                _append_unique(
                    suggestions,
                    [q for q in qualified_permitted if q.split(".", 1)[1] == fn_name],
                )

        tool_close = get_close_matches(target.lower(), permitted_tools, n=3, cutoff=0.55)
        _append_unique(suggestions, tool_close)
        return suggestions, [], permitted_ns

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
        _TOOLS_DESCRIBE_SIGNATURE,
        _TOOLS_DESCRIBE_EXAMPLE,
    )
    def describe(self, qualified_name: str) -> str:
        self._rpc.check_permission("tools.describe")
        target = qualified_name.strip()
        if not target:
            all_catalog, _ = self._load_guidance_data()
            permitted_tools = [q for q in sorted(all_catalog) if self._is_tool_permitted(q)]
            permitted_ns = sorted({q.split(".", 1)[0] for q in permitted_tools if "." in q})
            if self._is_tool_permitted("fs.read"):
                example = _TOOLS_DESCRIBE_EXAMPLE
            elif permitted_tools:
                example = f'tools.describe("{permitted_tools[0]}")'
            elif permitted_ns:
                example = f'tools.describe("{permitted_ns[0]}")'
            else:
                example = 'tools.describe("tools.describe")'
            raise ToolArgumentError(
                signature=_TOOLS_DESCRIBE_SIGNATURE,
                issue="qualified_name must be a non-empty namespace or qualified tool name.",
                example=example,
            )

        if "." in target:
            ns = target.split(".", 1)[0]
            ns_catalog, _ = self._load_guidance_data(ns)
            entry = ns_catalog.get(target)
            if entry is not None:
                if not self._is_tool_permitted(target):
                    raise PermissionError(f"Tool '{target}' is not permitted for the current role.")
                return self._format_tool_card(entry)

        all_catalog, summaries = self._load_guidance_data()

        if "." not in target:
            ns_catalog, ns_summaries = self._load_guidance_data(target)
            ns_all = {
                q: entry for q, entry in all_catalog.items() if "." in q and q.split(".", 1)[0] == target
            }
            for q, entry in ns_catalog.items():
                if "." in q and q.split(".", 1)[0] == target:
                    ns_all[q] = entry
            if ns_all:
                ns_permitted = {
                    q: entry for q, entry in ns_all.items() if self._is_tool_permitted(q)
                }
                if not ns_permitted:
                    raise PermissionError(
                        f"Namespace '{target}' is not permitted for the current role."
                    )
                return self._format_namespace_summary(
                    target, ns_permitted, ns_summaries.get(target) or summaries.get(target)
                )

        entry = all_catalog.get(target)
        if entry is not None:
            if not self._is_tool_permitted(target):
                raise PermissionError(f"Tool '{target}' is not permitted for the current role.")
            return self._format_tool_card(entry)

        suggestions, available_in_ns, available_ns = self._suggest_for_unknown(
            target, all_catalog
        )
        if "." in target:
            ns = target.split(".", 1)[0]
            if any("." in q and q.split(".", 1)[0] == ns for q in all_catalog) and not available_in_ns:
                raise PermissionError(
                    f"Namespace '{ns}' is not permitted for the current role."
                )
            issue = f"Unknown tool '{target}'."
        else:
            issue = f"Unknown namespace or tool '{target}'."

        if suggestions:
            issue += f" Did you mean: {', '.join(suggestions)}?"
        if available_in_ns:
            issue += f" Available in '{target.split('.', 1)[0]}': {', '.join(available_in_ns)}."
        elif available_ns:
            issue += f" Available namespaces: {', '.join(available_ns)}."

        if suggestions:
            example = f'tools.describe("{suggestions[0]}")'
        elif available_in_ns:
            example = f'tools.describe("{available_in_ns[0]}")'
        elif available_ns:
            example = f'tools.describe("{available_ns[0]}")'
        elif self._is_tool_permitted("fs.read"):
            example = _TOOLS_DESCRIBE_EXAMPLE
        elif self._is_tool_permitted("tools.list"):
            example = "tools.list()"
        else:
            example = 'tools.describe("tools.describe")'
        raise ToolArgumentError(
            signature=_TOOLS_DESCRIBE_SIGNATURE,
            issue=issue,
            example=example,
        )
