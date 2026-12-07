"""`compact` namespace: async conversation compaction triggers and status."""

from __future__ import annotations

from typing import Any

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _EmptyArgs(StrictArgsModel):
    pass


class _CompactRunArgs(StrictArgsModel):
    instructions: str | None = None


class CompactNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "compact")

    @validate_tool_args(
        _CompactRunArgs,
        "await compact.run(instructions: str | None = None) -> dict",
        'await compact.run("Keep modified file paths")',
    )
    async def run(self, instructions: str | None = None) -> dict[str, Any]:
        args: dict[str, Any] = {}
        if instructions is not None:
            args["instructions"] = instructions
        raw = await self._rpc.execute_tool_async("compact.run", "compact_run", args)
        payload = extract_payload(raw)
        return payload if isinstance(payload, dict) else {"compacted": True, "result": payload}

    @validate_tool_args(_EmptyArgs, "await compact.status() -> dict", "await compact.status()")
    async def status(self) -> dict[str, Any]:
        raw = await self._rpc.execute_tool_async("compact.status", "compact_status", {})
        payload = extract_payload(raw)
        return payload if isinstance(payload, dict) else {"status": payload}
