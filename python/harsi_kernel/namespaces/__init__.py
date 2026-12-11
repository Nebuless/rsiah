"""Typed Python namespace proxies exposed inside the sandboxed IPython shell."""

from __future__ import annotations

import json
from typing import Any, Callable

from harsi_kernel.rpc_client import HostRpcClient


def extract_payload(raw: Any) -> Any:
    """Normalize a host ToolExecutionResult or raw JSON payload into Python values."""
    if isinstance(raw, dict):
        if raw.get("isError") is True:
            text = _extract_content_text(raw)
            raise RuntimeError(text or "Host tool returned an error")
        if "details" in raw and raw["details"] is not None:
            return raw["details"]
        if "output" in raw and raw["output"] is not None:
            return raw["output"]
        if "content" in raw:
            text = _extract_content_text(raw)
            if text:
                try:
                    return json.loads(text)
                except Exception:
                    return text
            return ""
    return raw


def extract_text(raw: Any) -> str:
    """Extract primary text from a host ToolExecutionResult or raw string."""
    if isinstance(raw, str):
        return raw
    if isinstance(raw, dict):
        if raw.get("isError") is True:
            text = _extract_content_text(raw)
            raise RuntimeError(text or "Host tool returned an error")
        text = _extract_content_text(raw)
        if text:
            return text
        if isinstance(raw.get("output"), str):
            return raw["output"]
        if isinstance(raw.get("details"), str):
            return raw["details"]
        if "details" in raw and raw["details"] is not None:
            return json.dumps(raw["details"])
    return "" if raw is None else str(raw)


def _extract_content_text(raw: dict[str, Any]) -> str:
    content = raw.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                text = block.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(parts)
    return ""


class BaseNamespace:
    """Marker base class for all harsi kernel namespaces."""

    __harsi_namespace__ = True

    def __init__(self, rpc: HostRpcClient, namespace_name: str) -> None:
        self._rpc = rpc
        self._namespace_name = namespace_name


NAMESPACE_NAMES: tuple[str, ...] = (
    "fs",
    "media",
    "mcp",
    "sh",
    "mem",
    "wf",
    "roles",
    "subagents",
    "harness",
    "refine",
    "tools",
    "compact",
    "goal",
)


def build_namespaces(
    rpc: HostRpcClient,
    user_ns: dict[str, Any],
    get_guidance_dir: Callable[[], str | None],
    is_tool_permitted: Callable[[str], bool],
) -> dict[str, BaseNamespace]:
    """Instantiate all 11 typed namespaces bound to `rpc` and `user_ns`."""
    from harsi_kernel.namespaces.compact import CompactNamespace
    from harsi_kernel.namespaces.mcp import McpNamespace
    from harsi_kernel.namespaces.media import MediaNamespace
    from harsi_kernel.namespaces.fs import FsNamespace
    from harsi_kernel.namespaces.goal import GoalNamespace
    from harsi_kernel.namespaces.harness import HarnessNamespace
    from harsi_kernel.namespaces.mem import MemNamespace
    from harsi_kernel.namespaces.refine import RefineNamespace
    from harsi_kernel.namespaces.roles import RolesNamespace
    from harsi_kernel.namespaces.sh import ShNamespace
    from harsi_kernel.namespaces.subagents import SubagentsNamespace
    from harsi_kernel.namespaces.tools import ToolsNamespace
    from harsi_kernel.namespaces.wf import WfNamespace

    user_ns.setdefault("_wf_results", {})
    user_ns.setdefault("_subagent_results", {})

    return {
        "fs": FsNamespace(rpc),
        "media": MediaNamespace(rpc),
        "mcp": McpNamespace(rpc),
        "sh": ShNamespace(rpc),
        "mem": MemNamespace(rpc),
        "wf": WfNamespace(rpc, user_ns),
        "roles": RolesNamespace(rpc),
        "subagents": SubagentsNamespace(rpc),
        "harness": HarnessNamespace(rpc),
        "refine": RefineNamespace(rpc),
        "tools": ToolsNamespace(rpc, get_guidance_dir, is_tool_permitted),
        "compact": CompactNamespace(rpc),
        "goal": GoalNamespace(rpc),
    }
