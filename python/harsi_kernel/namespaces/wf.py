"""`wf` namespace: non-blocking workflow orchestration returning WorkflowHandle."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


@dataclass(slots=True)
class WorkflowHandle:
    run_id: str
    status: str = "running"
    name: str | None = None
    result: Any = None
    error: str | None = None


class _WfRunArgs(StrictArgsModel):
    name: str = Field(min_length=1)
    inputs: dict[str, Any] | None = None


class _WfStatusArgs(StrictArgsModel):
    run_id: str = Field(min_length=1)


class _WfReviewLoopArgs(StrictArgsModel):
    target: str = Field(min_length=1)
    max_rounds: int = Field(default=3, ge=1, le=20)
    criteria: str | None = None


class _WfAgentArgs(StrictArgsModel):
    role: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    inputs: dict[str, Any] | None = None


class _WfParallelArgs(StrictArgsModel):
    tasks: list[dict[str, Any]] = Field(min_length=1)


class _WfPipelineArgs(StrictArgsModel):
    stages: list[dict[str, Any]] = Field(min_length=1)
    inputs: dict[str, Any] | None = None


class _WfWorktreeArgs(StrictArgsModel):
    branch: str = Field(min_length=1)
    command: str = Field(min_length=1)


class _WfCheckpointArgs(StrictArgsModel):
    run_id: str = Field(min_length=1)
    name: str | None = None
    label: str | None = None
    payload: dict[str, Any] | None = None


class WfNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient, user_ns: dict[str, Any]) -> None:
        super().__init__(rpc, "wf")
        self._user_ns = user_ns

    def _record_handle(self, payload: Any, default_name: str | None = None) -> WorkflowHandle:
        if isinstance(payload, dict):
            run_id = str(payload.get("run_id") or payload.get("runId") or "")
            status = str(payload.get("status") or "running")
            name = payload.get("name") or default_name
            handle = WorkflowHandle(
                run_id=run_id,
                status=status,
                name=str(name) if name else None,
                result=payload.get("result"),
                error=payload.get("error"),
            )
        else:
            handle = WorkflowHandle(run_id=str(payload), status="running", name=default_name)
        results = self._user_ns.setdefault("_wf_results", {})
        if isinstance(results, dict) and handle.run_id:
            results[handle.run_id] = {
                "run_id": handle.run_id,
                "status": handle.status,
                "name": handle.name,
                "result": handle.result,
                "error": handle.error,
            }
        return handle

    @validate_tool_args(
        _WfRunArgs,
        "wf.run(name: str, inputs: dict | None = None) -> WorkflowHandle",
        'wf.run("implement", inputs={"spec": "phase-2"})',
    )
    def run(self, name: str, inputs: dict[str, Any] | None = None) -> WorkflowHandle:
        args: dict[str, Any] = {"name": name}
        if inputs is not None:
            args["inputs"] = inputs
        payload = extract_payload(self._rpc.execute_tool("wf.run", "wf_run", args))
        return self._record_handle(payload, default_name=name)

    @validate_tool_args(
        _WfStatusArgs,
        "wf.status(run_id: str) -> dict",
        'wf.status("wf_01abc")',
    )
    def status(self, run_id: str) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("wf.status", "wf_status", {"runId": run_id}))
        if isinstance(payload, dict):
            results = self._user_ns.setdefault("_wf_results", {})
            if isinstance(results, dict):
                results[run_id] = payload
            return payload
        return {"run_id": run_id, "status": str(payload)}

    @validate_tool_args(
        _WfReviewLoopArgs,
        "wf.review_loop(target: str, max_rounds: int = 3, criteria: str | None = None) -> WorkflowHandle",
        'wf.review_loop("packages/repl", max_rounds=2)',
    )
    def review_loop(
        self,
        target: str,
        max_rounds: int = 3,
        criteria: str | None = None,
    ) -> WorkflowHandle:
        args: dict[str, Any] = {"target": target, "maxRounds": max_rounds}
        if criteria is not None:
            args["criteria"] = criteria
        payload = extract_payload(self._rpc.execute_tool("wf.review_loop", "wf_review_loop", args))
        return self._record_handle(payload, default_name="review_loop")

    @validate_tool_args(
        _WfAgentArgs,
        "wf.agent(role: str, prompt: str, inputs: dict | None = None) -> WorkflowHandle",
        'wf.agent("reviewer", "Audit auth handshake")',
    )
    def agent(
        self,
        role: str,
        prompt: str,
        inputs: dict[str, Any] | None = None,
    ) -> WorkflowHandle:
        args: dict[str, Any] = {"role": role, "prompt": prompt}
        if inputs is not None:
            args["inputs"] = inputs
        payload = extract_payload(self._rpc.execute_tool("wf.agent", "wf_agent", args))
        return self._record_handle(payload, default_name=f"agent:{role}")

    @validate_tool_args(
        _WfParallelArgs,
        "wf.parallel(tasks: list[dict]) -> list[WorkflowHandle]",
        'wf.parallel([{"role": "tester", "prompt": "Run unit tests"}])',
    )
    def parallel(self, tasks: list[dict[str, Any]]) -> list[WorkflowHandle]:
        payload = extract_payload(self._rpc.execute_tool("wf.parallel", "wf_parallel", {"tasks": tasks}))
        if isinstance(payload, dict) and isinstance(payload.get("handles"), list):
            return [self._record_handle(item) for item in payload["handles"]]
        if isinstance(payload, list):
            return [self._record_handle(item) for item in payload]
        return [self._record_handle(payload, default_name="parallel")]

    @validate_tool_args(
        _WfPipelineArgs,
        "wf.pipeline(stages: list[dict], inputs: dict | None = None) -> WorkflowHandle",
        'wf.pipeline([{"name": "build"}, {"name": "test"}])',
    )
    def pipeline(
        self,
        stages: list[dict[str, Any]],
        inputs: dict[str, Any] | None = None,
    ) -> WorkflowHandle:
        args: dict[str, Any] = {"stages": stages}
        if inputs is not None:
            args["inputs"] = inputs
        payload = extract_payload(self._rpc.execute_tool("wf.pipeline", "wf_pipeline", args))
        return self._record_handle(payload, default_name="pipeline")

    @validate_tool_args(
        _WfWorktreeArgs,
        "wf.with_worktree(branch: str, command: str) -> dict",
        'wf.with_worktree("feat/test", "npm test")',
    )
    def with_worktree(self, branch: str, command: str) -> dict[str, Any]:
        payload = extract_payload(
            self._rpc.execute_tool(
                "wf.with_worktree",
                "wf_with_worktree",
                {"branch": branch, "command": command},
            )
        )
        return payload if isinstance(payload, dict) else {"branch": branch, "result": payload}

    @validate_tool_args(
        _WfCheckpointArgs,
        "wf.checkpoint(run_id: str, name: str | None = None, *, label: str | None = None, payload: dict | None = None) -> dict",
        'wf.checkpoint("wf_01abc", name="after-build")',
    )
    def checkpoint(
        self,
        run_id: str,
        name: str | None = None,
        *,
        label: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        checkpoint_name = name if name is not None else label
        args: dict[str, Any] = {"runId": run_id}
        if checkpoint_name is not None:
            args["name"] = checkpoint_name
            args["label"] = checkpoint_name
        if payload is not None:
            args["payload"] = payload
        result = extract_payload(self._rpc.execute_tool("wf.checkpoint", "wf_checkpoint", args))
        return result if isinstance(result, dict) else {"run_id": run_id, "checkpoint": result}
