"""`goal` namespace: active long-horizon goal tracking."""

from __future__ import annotations

from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _EmptyArgs(StrictArgsModel):
    pass


class _CheckpointArgs(StrictArgsModel):
    note: str = Field(min_length=1)


class _CompleteArgs(StrictArgsModel):
    summary: str = Field(min_length=1)


class GoalNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "goal")

    @validate_tool_args(_EmptyArgs, "goal.status() -> dict", "goal.status()")
    def status(self) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("goal.status", "goal_status", {}))
        return payload if isinstance(payload, dict) else {"status": payload}

    @validate_tool_args(_CheckpointArgs, "goal.checkpoint(note: str) -> dict", 'goal.checkpoint("Unit tests passing")')
    def checkpoint(self, note: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("goal.checkpoint", "goal_checkpoint", {"note": note})
        )
        return payload if isinstance(payload, dict) else {"checkpoint": note}

    @validate_tool_args(_CompleteArgs, "goal.complete(summary: str) -> dict", 'goal.complete("All ACs verified")')
    def complete(self, summary: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("goal.complete", "goal_complete", {"summary": summary})
        )
        return payload if isinstance(payload, dict) else {"completed": True, "summary": summary}
