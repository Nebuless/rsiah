"""Guarded access to configured MCP servers through host RPC."""
from __future__ import annotations

from typing import Any
from harsi_kernel.namespaces import BaseNamespace, extract_payload
from harsi_kernel.rpc_client import HostRpcClient


class _Server:
    def __init__(self, parent: McpNamespace, name: str) -> None:
        self._parent, self._name = parent, name

    def __getattr__(self, tool: str) -> Any:
        if tool.startswith("_"):
            raise AttributeError(tool)
        return lambda **kwargs: self._parent.call(self._name, tool, **kwargs)


class McpNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "mcp")

    def _request(self, operation: str, args: dict[str, Any]) -> Any:
        payload = extract_payload(self._rpc.execute_tool(f"mcp.{operation}", f"mcp_{operation}", args))
        return payload["value"]

    def list_servers(self) -> Any:
        return self._request("list_servers", {})

    def list_tools(self, server: str | None = None) -> Any:
        return self._request("list_tools", {} if server is None else {"server": server})

    def describe(self, server: str, tool: str) -> Any:
        return self._request("describe", {"server": server, "tool": tool})

    def call(self, server: str, tool: str, **kwargs: Any) -> Any:
        return self._request("call", {"server": server, "tool": tool, "args": kwargs})

    def __getattr__(self, server: str) -> Any:
        if server.startswith("_"):
            raise AttributeError(server)
        return _Server(self, server)
