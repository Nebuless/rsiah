"""`sh` namespace: host shell execution via `bash` coding tool."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from pydantic import Field, model_validator

from harsi_kernel.namespaces import BaseNamespace, extract_payload, extract_text
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


@dataclass(slots=True)
class ShellResult:
    stdout: str
    stderr: str
    exit_code: int | None
    truncated: bool = False
    full_output_path: str | None = None
    backgrounded: bool = False
    pid: int | None = None
    log_path: str | None = None

    @property
    def ok(self) -> bool:
        return self.exit_code == 0

    def __bool__(self) -> bool:
        return self.exit_code == 0


class _ShRunArgs(StrictArgsModel):
    cmd: str = Field(min_length=1)
    cwd: str | None = None
    timeout: float = Field(default=120.0, gt=0, le=600.0)
    check: bool = False
    background_after_ms: int | None = Field(default=None, strict=True, ge=100, le=600_000)

    @model_validator(mode="after")
    def validate_background_timeout(self) -> _ShRunArgs:
        if self.background_after_ms is not None and self.background_after_ms > round(self.timeout * 1000):
            raise ValueError("background_after_ms must not exceed timeout")
        return self


class _ShSpawnBgArgs(StrictArgsModel):
    cmd: str = Field(min_length=1)
    cwd: str | None = None
    log_path: str | None = None


class ShNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "sh")

    @validate_tool_args(
        _ShRunArgs,
        "sh.run(cmd: str, cwd: str | None = None, timeout: float = 120.0, check: bool = False, background_after_ms: int | None = None) -> ShellResult",
        'sh.run("pytest -q", timeout=60.0, check=True)',
    )
    def run(
        self,
        cmd: str,
        cwd: str | None = None,
        timeout: float = 120.0,
        check: bool = False,
        background_after_ms: int | None = None,
    ) -> ShellResult:
        args: dict[str, Any] = {"command": cmd, "timeout": timeout}
        if cwd is not None:
            args["cwd"] = cwd
        if background_after_ms is not None:
            args["backgroundAfterMs"] = background_after_ms
        res = self._rpc.execute_tool("sh.run", "bash", args)
        payload = res if isinstance(res, dict) and ("exitCode" in res or "backgrounded" in res) else extract_payload(res)
        if isinstance(payload, dict):
            stdout = str(payload.get("output") or payload.get("stdout") or "")
            stderr = str(payload.get("stderr") or "")
            backgrounded = bool(payload.get("backgrounded", False))
            exit_code = None if backgrounded else int(payload.get("exitCode", payload.get("exit_code", 0)))
            pid = payload.get("pid")
            log_path = payload.get("logPath") or payload.get("log_path")
            truncated = bool(payload.get("truncated", False))
            full_path = payload.get("fullOutputPath") or payload.get("full_output_path")
        else:
            stdout = extract_text(res)
            stderr = ""
            exit_code = 0
            truncated = False
            full_path = None
            backgrounded = False
            pid = None
            log_path = None

        result = ShellResult(
            stdout=stdout,
            stderr=stderr,
            exit_code=exit_code,
            truncated=truncated,
            full_output_path=str(full_path) if full_path else None,
            backgrounded=backgrounded,
            pid=int(pid) if pid is not None else None,
            log_path=str(log_path) if log_path else None,
        )
        if check and result.exit_code is not None and result.exit_code != 0:
            detail = result.stderr.strip() or result.stdout.strip() or f"exit code {result.exit_code}"
            raise RuntimeError(f"sh.run failed ({result.exit_code}): {detail}")
        return result

    @validate_tool_args(
        _ShSpawnBgArgs,
        "sh.spawn_bg(cmd: str, cwd: str | None = None, log_path: str | None = None) -> dict",
        'sh.spawn_bg("python3 -m http.server 8000", log_path="/tmp/http.log")',
    )
    def spawn_bg(
        self,
        cmd: str,
        cwd: str | None = None,
        log_path: str | None = None,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"command": cmd, "background": True}
        if cwd is not None:
            args["cwd"] = cwd
        if log_path is not None:
            args["logPath"] = log_path
        res = self._rpc.execute_tool("sh.spawn_bg", "bash", args)
        payload = extract_payload(res)
        if not isinstance(payload, dict) or "pid" not in payload:
            raise RuntimeError(f"sh.spawn_bg returned unexpected payload: {payload!r}")
        resolved_log = payload.get("log_path") or payload.get("logPath") or ""
        return {
            "pid": int(payload["pid"]),
            "log_path": str(resolved_log),
            "cmd": str(payload.get("cmd") or cmd),
        }
