"""`sh` namespace: host shell execution via `bash` coding tool."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload, extract_text
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


@dataclass(slots=True)
class ShellResult:
    stdout: str
    stderr: str
    exit_code: int
    truncated: bool = False
    full_output_path: str | None = None

    def __bool__(self) -> bool:
        return self.exit_code == 0


class _ShRunArgs(StrictArgsModel):
    cmd: str = Field(min_length=1)
    cwd: str | None = None
    timeout: float = Field(default=120.0, gt=0, le=600.0)
    check: bool = False


class _ShSpawnBgArgs(StrictArgsModel):
    cmd: str = Field(min_length=1)
    cwd: str | None = None
    log_path: str | None = None


class ShNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "sh")

    @validate_tool_args(
        _ShRunArgs,
        "sh.run(cmd: str, cwd: str | None = None, timeout: float = 120.0, check: bool = False) -> ShellResult",
        'sh.run("pytest -q", timeout=60.0, check=True)',
    )
    def run(
        self,
        cmd: str,
        cwd: str | None = None,
        timeout: float = 120.0,
        check: bool = False,
    ) -> ShellResult:
        args: dict[str, Any] = {"command": cmd, "timeout": timeout}
        if cwd is not None:
            args["cwd"] = cwd
        res = self._rpc.execute_tool("sh.run", "bash", args)
        payload = extract_payload(res)
        if isinstance(payload, dict):
            stdout = str(payload.get("output") or payload.get("stdout") or "")
            stderr = str(payload.get("stderr") or "")
            exit_code = int(payload.get("exitCode", payload.get("exit_code", 0)))
            truncated = bool(payload.get("truncated", False))
            full_path = payload.get("fullOutputPath") or payload.get("full_output_path")
        else:
            stdout = extract_text(res)
            stderr = ""
            exit_code = 0
            truncated = False
            full_path = None

        result = ShellResult(
            stdout=stdout,
            stderr=stderr,
            exit_code=exit_code,
            truncated=truncated,
            full_output_path=str(full_path) if full_path else None,
        )
        if check and result.exit_code != 0:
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
