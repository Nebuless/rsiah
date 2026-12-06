"""`mem` namespace: durable project memory queries and writes."""

from __future__ import annotations

from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _EmptyArgs(StrictArgsModel):
    pass


class _SearchArgs(StrictArgsModel):
    query: str = Field(min_length=1)
    limit: int = Field(default=10, ge=1, le=100)
    project: str | None = None


class _TimelineArgs(StrictArgsModel):
    anchor_id: str = Field(min_length=1)
    before: int = Field(default=5, ge=0, le=50)
    after: int = Field(default=5, ge=0, le=50)


class _GetArgs(StrictArgsModel):
    ids: list[str] | str


class _SaveArgs(StrictArgsModel):
    content: str = Field(min_length=1)
    title: str | None = None
    tags: list[str] | None = None
    kind: str = "note"


class _SummaryArgs(StrictArgsModel):
    limit: int = Field(default=10, ge=1, le=100)


class MemNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "mem")

    @validate_tool_args(_EmptyArgs, "mem.current_project() -> dict", "mem.current_project()")
    def current_project(self) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("mem.current_project", "mem_current_project", {}))
        return payload if isinstance(payload, dict) else {"value": payload}

    @validate_tool_args(
        _SearchArgs,
        "mem.search(query: str, limit: int = 10, project: str | None = None) -> list[dict]",
        'mem.search("auth token", limit=5)',
    )
    def search(self, query: str, limit: int = 10, project: str | None = None) -> list[dict[str, Any]]:
        args: dict[str, Any] = {"query": query, "limit": limit}
        if project is not None:
            args["project"] = project
        payload = extract_payload(self._rpc.execute_tool("mem.search", "mem_search", args))
        if isinstance(payload, dict) and isinstance(payload.get("items"), list):
            return list(payload["items"])
        return list(payload) if isinstance(payload, list) else []

    @validate_tool_args(
        _TimelineArgs,
        "mem.timeline(anchor_id: str, before: int = 5, after: int = 5) -> list[dict]",
        'mem.timeline("obs_123", before=3, after=3)',
    )
    def timeline(self, anchor_id: str, before: int = 5, after: int = 5) -> list[dict[str, Any]]:
        payload = extract_payload(
            self._rpc.execute_tool(
                "mem.timeline",
                "mem_timeline",
                {"anchorId": anchor_id, "before": before, "after": after},
            )
        )
        if isinstance(payload, dict) and isinstance(payload.get("items"), list):
            return list(payload["items"])
        return list(payload) if isinstance(payload, list) else []

    @validate_tool_args(
        _GetArgs,
        "mem.get(ids: list[str] | str) -> list[dict]",
        'mem.get(["obs_1", "obs_2"])',
    )
    def get(self, ids: list[str] | str) -> list[dict[str, Any]]:
        id_list = [ids] if isinstance(ids, str) else list(ids)
        payload = extract_payload(self._rpc.execute_tool("mem.get", "mem_get", {"ids": id_list}))
        if isinstance(payload, dict) and isinstance(payload.get("items"), list):
            return list(payload["items"])
        return list(payload) if isinstance(payload, list) else []

    @validate_tool_args(
        _SaveArgs,
        'mem.save(content: str, title: str | None = None, tags: list[str] | None = None, kind: str = "note") -> dict',
        'mem.save("API uses HMAC-SHA256", title="Auth", tags=["security"])',
    )
    def save(
        self,
        content: str,
        title: str | None = None,
        tags: list[str] | None = None,
        kind: str = "note",
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"content": content, "kind": kind}
        if title is not None:
            args["title"] = title
        if tags is not None:
            args["tags"] = tags
        payload = extract_payload(self._rpc.execute_tool("mem.save", "mem_save", args))
        return payload if isinstance(payload, dict) else {"saved": True, "value": payload}

    @validate_tool_args(
        _SummaryArgs,
        "mem.summary(limit: int = 10) -> dict",
        "mem.summary(limit=5)",
    )
    def summary(self, limit: int = 10) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("mem.summary", "mem_summary", {"limit": limit}))
        return payload if isinstance(payload, dict) else {"summary": payload}
