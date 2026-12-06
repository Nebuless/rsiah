"""`harness` namespace: inspect and manage Tier-1/Tier-2 harness documents."""

from __future__ import annotations

from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _ListArgs(StrictArgsModel):
    kind: str | None = None


class _PathArgs(StrictArgsModel):
    path: str = Field(min_length=1)


class _UpsertNoteArgs(StrictArgsModel):
    key: str = Field(min_length=1)
    content: str = Field(min_length=1)
    section: str = "prompt-addenda"


class _UpsertSkillArgs(StrictArgsModel):
    name: str = Field(min_length=1)
    content: str = Field(min_length=1)
    description: str | None = None


class HarnessNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "harness")

    @validate_tool_args(_ListArgs, "harness.list(kind: str | None = None) -> list[dict]", 'harness.list("roles")')
    def list(self, kind: str | None = None) -> list[dict[str, Any]]:
        args: dict[str, Any] = {}
        if kind is not None:
            args["kind"] = kind
        payload = extract_payload(self._rpc.execute_tool("harness.list", "harness_list", args))
        if isinstance(payload, dict) and isinstance(payload.get("items"), list):
            return list(payload["items"])
        return list(payload) if isinstance(payload, list) else []

    @validate_tool_args(_PathArgs, "harness.get(path: str) -> dict", 'harness.get("roles/default.md")')
    def get(self, path: str) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("harness.get", "harness_get", {"path": path}))
        return payload if isinstance(payload, dict) else {"path": path, "content": payload}

    @validate_tool_args(
        _UpsertNoteArgs,
        'harness.upsert_prompt_note(key: str, content: str, section: str = "prompt-addenda") -> dict',
        'harness.upsert_prompt_note("lint-rule", "Run npm run typecheck after edits")',
    )
    def upsert_prompt_note(
        self,
        key: str,
        content: str,
        section: str = "prompt-addenda",
    ) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool(
                "harness.upsert_prompt_note",
                "harness_upsert_prompt_note",
                {"key": key, "content": content, "section": section},
            )
        )
        return payload if isinstance(payload, dict) else {"key": key, "updated": True}

    @validate_tool_args(
        _UpsertSkillArgs,
        "harness.upsert_skill(name: str, content: str, description: str | None = None) -> dict",
        'harness.upsert_skill("testing", "# Testing\\nRun vitest")',
    )
    def upsert_skill(
        self,
        name: str,
        content: str,
        description: str | None = None,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"name": name, "content": content}
        if description is not None:
            args["description"] = description
        payload = extract_payload(
            self._rpc.execute_tool("harness.upsert_skill", "harness_upsert_skill", args)
        )
        return payload if isinstance(payload, dict) else {"name": name, "updated": True}

    @validate_tool_args(_PathArgs, "harness.delete(path: str) -> dict", 'harness.delete("skills/obsolete.md")')
    def delete(self, path: str) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("harness.delete", "harness_delete", {"path": path}))
        return payload if isinstance(payload, dict) else {"path": path, "deleted": True}
