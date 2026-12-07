"""Workspace image attachments for the current REPL cell."""
from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _ViewArgs(StrictArgsModel):
    path: str = Field(min_length=1, strict=True)
    max_bytes: int | None = Field(default=None, gt=0, strict=True)


class MediaNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "media")

    @validate_tool_args(_ViewArgs, "media.view(path: str, max_bytes: int | None = None) -> dict", 'media.view("screenshot.png")')
    def view(self, path: str, max_bytes: int | None = None) -> dict[str, Any]:
        args: dict[str, Any] = {"path": path}
        if max_bytes is not None:
            args["maxBytes"] = max_bytes
        return extract_payload(self._rpc.execute_tool("media.view", "media.view", args))
