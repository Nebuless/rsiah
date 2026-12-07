"""`subagents` namespace: spawn, inspect, steer, stop, and retry child agents."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _EmptyArgs(StrictArgsModel):
    pass


class _RunArgs(StrictArgsModel):
    role: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    workspace: Literal["inherit", "share", "branch"] = "inherit"


class _AgentIdArgs(StrictArgsModel):
    agent_id: str = Field(min_length=1)


class _SteerArgs(StrictArgsModel):
    agent_id: str = Field(min_length=1)
    message: str = Field(min_length=1)


class SubagentsNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "subagents")

    @validate_tool_args(
        _RunArgs,
        'subagents.run(role: str, prompt: str, workspace: str = "inherit") -> dict',
        'subagents.run("research", "Find all tool guards", workspace="inherit")',
    )
    def run(self, role: str, prompt: str, workspace: str = "inherit") -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool(
                "subagents.run",
                "subagents_run",
                {"role": role, "prompt": prompt, "workspace": workspace},
            )
        )
        return payload if isinstance(payload, dict) else {"result": payload}

    @validate_tool_args(_EmptyArgs, "subagents.list() -> list[dict]", "subagents.list()")
    def list(self) -> list[dict[str, Any]]:
        payload = extract_payload(self._rpc.execute_tool("subagents.list", "subagents_list", {}))
        if isinstance(payload, dict) and isinstance(payload.get("subagents"), list):
            return list(payload["subagents"])
        return list(payload) if isinstance(payload, list) else []

    @validate_tool_args(_AgentIdArgs, "subagents.inspect(agent_id: str) -> dict", 'subagents.inspect("sub_1")')
    def inspect(self, agent_id: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("subagents.inspect", "subagents_inspect", {"agentId": agent_id})
        )
        return payload if isinstance(payload, dict) else {"agentId": agent_id, "state": payload}

    @validate_tool_args(
        _SteerArgs,
        "subagents.steer(agent_id: str, message: str) -> dict",
        'subagents.steer("sub_1", "Focus on tests/ only")',
    )
    def steer(self, agent_id: str, message: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool(
                "subagents.steer",
                "subagents_steer",
                {"agentId": agent_id, "message": message},
            )
        )
        return payload if isinstance(payload, dict) else {"agentId": agent_id, "steered": True}

    @validate_tool_args(_AgentIdArgs, "subagents.stop(agent_id: str) -> dict", 'subagents.stop("sub_1")')
    def stop(self, agent_id: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("subagents.stop", "subagents_stop", {"agentId": agent_id})
        )
        return payload if isinstance(payload, dict) else {"agentId": agent_id, "stopped": True}

    @validate_tool_args(_AgentIdArgs, "subagents.retry(agent_id: str) -> dict", 'subagents.retry("sub_1")')
    def retry(self, agent_id: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("subagents.retry", "subagents_retry", {"agentId": agent_id})
        )
        return payload if isinstance(payload, dict) else {"agentId": agent_id, "retried": True}
