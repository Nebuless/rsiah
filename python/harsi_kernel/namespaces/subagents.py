"""`subagents` namespace: spawn, wait, inspect, diff, cleanup, steer, stop, and retry child agents."""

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
    model: str | None = None
    thinking_level: Literal["off", "minimal", "low", "medium", "high", "xhigh"] | None = None
    max_turns: int | None = Field(default=None, ge=1)
    max_cost_usd: float | None = Field(default=None, ge=0.0)
    timeout_ms: int | None = Field(default=None, ge=1)
    schema: dict[str, Any] | None = None
    wake_parent: bool = False


class _AgentIdArgs(StrictArgsModel):
    agent_id: str = Field(min_length=1)


class _WaitArgs(StrictArgsModel):
    agent_ids: list[str] = Field(min_length=1)
    mode: Literal["all", "any"] = "all"
    timeout_ms: int | None = Field(default=None, ge=1)


class _SteerArgs(StrictArgsModel):
    agent_id: str = Field(min_length=1)
    message: str = Field(min_length=1)


class SubagentsNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "subagents")

    @validate_tool_args(
        _RunArgs,
        'subagents.run(role: str, prompt: str, workspace: str = "inherit", model: str | None = None, thinking_level: str | None = None, max_turns: int | None = None, max_cost_usd: float | None = None, timeout_ms: int | None = None, schema: dict | None = None, wake_parent: bool = False) -> dict',
        'subagents.run("research", "Find all tool guards", workspace="inherit", max_turns=8)',
    )
    def run(
        self,
        role: str,
        prompt: str,
        workspace: str = "inherit",
        model: str | None = None,
        thinking_level: str | None = None,
        max_turns: int | None = None,
        max_cost_usd: float | None = None,
        timeout_ms: int | None = None,
        schema: dict[str, Any] | None = None,
        wake_parent: bool = False,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {
            "role": role,
            "prompt": prompt,
            "workspace": workspace,
        }
        if model is not None:
            args["model"] = model
        if thinking_level is not None:
            args["thinkingLevel"] = thinking_level
        if max_turns is not None:
            args["maxTurns"] = max_turns
        if max_cost_usd is not None:
            args["maxCostUsd"] = max_cost_usd
        if timeout_ms is not None:
            args["timeoutMs"] = timeout_ms
        if schema is not None:
            args["schema"] = schema
        if wake_parent:
            args["wakeParent"] = True
        payload = extract_payload(
            self._rpc.execute_tool("subagents.run", "subagents_run", args)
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
        _WaitArgs,
        'subagents.wait(agent_ids: list[str], mode: str = "all", timeout_ms: int | None = None) -> dict',
        'subagents.wait(["sub_1", "sub_2"], mode="all", timeout_ms=60000)',
    )
    def wait(
        self,
        agent_ids: list[str],
        mode: str = "all",
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"agentIds": list(agent_ids), "mode": mode}
        if timeout_ms is not None:
            args["timeoutMs"] = timeout_ms
        payload = extract_payload(
            self._rpc.execute_tool("subagents.wait", "subagents_wait", args)
        )
        return payload if isinstance(payload, dict) else {"results": payload}

    @validate_tool_args(_AgentIdArgs, "subagents.diff(agent_id: str) -> dict", 'subagents.diff("sub_1")')
    def diff(self, agent_id: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("subagents.diff", "subagents_diff", {"agentId": agent_id})
        )
        return payload if isinstance(payload, dict) else {"agentId": agent_id, "diff": payload}

    @validate_tool_args(_AgentIdArgs, "subagents.cleanup(agent_id: str) -> dict", 'subagents.cleanup("sub_1")')
    def cleanup(self, agent_id: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool("subagents.cleanup", "subagents_cleanup", {"agentId": agent_id})
        )
        return payload if isinstance(payload, dict) else {"agentId": agent_id, "cleaned": True}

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
