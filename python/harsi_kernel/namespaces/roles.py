"""`roles` namespace: role discovery, inspection, and switching."""

from __future__ import annotations

from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _EmptyArgs(StrictArgsModel):
    pass


class _RoleNameArgs(StrictArgsModel):
    name: str = Field(min_length=1)


class RolesNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "roles")

    @validate_tool_args(_EmptyArgs, "roles.list() -> list[dict]", "roles.list()")
    def list(self) -> list[dict[str, Any]]:
        payload = extract_payload(self._rpc.execute_tool("roles.list", "roles_list", {}))
        if isinstance(payload, dict) and isinstance(payload.get("roles"), list):
            return list(payload["roles"])
        return list(payload) if isinstance(payload, list) else []

    @validate_tool_args(_RoleNameArgs, "roles.inspect(name: str) -> dict", 'roles.inspect("reviewer")')
    def inspect(self, name: str) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("roles.inspect", "roles_inspect", {"name": name}))
        return payload if isinstance(payload, dict) else {"name": name, "details": payload}

    @validate_tool_args(_RoleNameArgs, "roles.use(name: str) -> dict", 'roles.use("coder")')
    def use(self, name: str) -> dict[str, Any]:
        payload = extract_payload(self._rpc.execute_tool("roles.use", "roles_use", {"name": name}))
        return payload if isinstance(payload, dict) else {"activeRole": name, "details": payload}
