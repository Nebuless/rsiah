"""`refine` namespace: async RSI self-refinement and snapshot rollback."""

from __future__ import annotations

from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _EmptyArgs(StrictArgsModel):
    pass


class _RefineRunArgs(StrictArgsModel):
    obs: str | dict[str, Any]


class _RollbackArgs(StrictArgsModel):
    snap_id: str = Field(min_length=1)


class RefineNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "refine")

    @validate_tool_args(
        _RefineRunArgs,
        "await refine.run(obs: str | dict) -> dict",
        'await refine.run("Test suite failed on missing import")',
    )
    async def run(self, obs: str | dict[str, Any]) -> dict[str, Any]:
        raw = await self._rpc.execute_tool_async("refine.run", "refine_run", {"observation": obs})
        payload = extract_payload(raw)
        return payload if isinstance(payload, dict) else {"result": payload}

    @validate_tool_args(_EmptyArgs, "await refine.status() -> dict", "await refine.status()")
    async def status(self) -> dict[str, Any]:
        raw = await self._rpc.execute_tool_async("refine.status", "refine_status", {})
        payload = extract_payload(raw)
        return payload if isinstance(payload, dict) else {"status": payload}

    @validate_tool_args(_RollbackArgs, "refine.rollback(snap_id: str) -> dict", 'refine.rollback("snap_01")')
    def rollback(self, snap_id: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("refine.rollback", "refine_rollback", {"snapId": snap_id})
        )
        return payload if isinstance(payload, dict) else {"rolledBack": snap_id}
