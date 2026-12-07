"""`fs` namespace: workspace file read/write/edit/glob/grep/ls operations."""

from __future__ import annotations

from typing import Any

from pydantic import Field

from harsi_kernel.namespaces import BaseNamespace, extract_payload, extract_text
from harsi_kernel.rpc_client import HostRpcClient
from harsi_kernel.validators import StrictArgsModel, validate_tool_args


class _ReadArgs(StrictArgsModel):
    path: str = Field(min_length=1)
    offset: int | None = Field(default=None, ge=1)
    limit: int | None = Field(default=None, ge=1)


class _WriteArgs(StrictArgsModel):
    path: str = Field(min_length=1)
    content: str


class _EditArgs(StrictArgsModel):
    path: str = Field(min_length=1)
    old_text: str = Field(min_length=1)
    new_text: str


class _GlobArgs(StrictArgsModel):
    pattern: str = Field(min_length=1)
    path: str | None = None


class _GrepArgs(StrictArgsModel):
    pattern: str = Field(min_length=1)
    path: str | None = None
    glob: str | None = None
    ignore_case: bool = False


class _LsArgs(StrictArgsModel):
    path: str = "."


class FsNamespace(BaseNamespace):
    def __init__(self, rpc: HostRpcClient) -> None:
        super().__init__(rpc, "fs")

    @validate_tool_args(
        _ReadArgs,
        "fs.read(path: str, offset: int | None = None, limit: int | None = None) -> str",
        'fs.read("src/index.ts", offset=1, limit=50)',
    )
    def read(self, path: str, offset: int | None = None, limit: int | None = None) -> str:
        args: dict[str, Any] = {"path": path}
        if offset is not None:
            args["offset"] = offset
        if limit is not None:
            args["limit"] = limit
        res = self._rpc.execute_tool("fs.read", "read", args)
        return extract_text(res)

    @validate_tool_args(
        _WriteArgs,
        "fs.write(path: str, content: str) -> dict",
        'fs.write("notes.txt", "hello\\n")',
    )
    def write(self, path: str, content: str) -> dict[str, Any]:
        res = self._rpc.execute_tool("fs.write", "write", {"path": path, "content": content})
        payload = extract_payload(res)
        return payload if isinstance(payload, dict) else {"path": path, "message": str(payload)}

    @validate_tool_args(
        _EditArgs,
        "fs.edit(path: str, old_text: str, new_text: str) -> dict",
        'fs.edit("src/app.py", "old()", "new()")',
    )
    def edit(self, path: str, old_text: str, new_text: str) -> dict[str, Any]:
        res = self._rpc.execute_tool(
            "fs.edit",
            "edit",
            {"path": path, "oldText": old_text, "newText": new_text},
        )
        payload = extract_payload(res)
        return payload if isinstance(payload, dict) else {"path": path, "message": str(payload)}

    @validate_tool_args(
        _GlobArgs,
        "fs.glob(pattern: str, path: str | None = None) -> list[str]",
        'fs.glob("**/*.ts", path="src")',
    )
    def glob(self, pattern: str, path: str | None = None) -> list[str]:
        args: dict[str, Any] = {"pattern": pattern}
        if path is not None:
            args["path"] = path
        res = self._rpc.execute_tool("fs.glob", "glob", args)
        payload = extract_payload(res)
        if isinstance(payload, dict) and isinstance(payload.get("files"), list):
            return [str(item) for item in payload["files"]]
        if isinstance(payload, list):
            return [str(item) for item in payload]
        text = extract_text(res)
        return [line for line in text.splitlines() if line.strip()]

    @validate_tool_args(
        _GrepArgs,
        "fs.grep(pattern: str, path: str | None = None, glob: str | None = None, ignore_case: bool = False) -> list[dict]",
        'fs.grep("TODO", path="src", glob="*.ts")',
    )
    def grep(
        self,
        pattern: str,
        path: str | None = None,
        glob: str | None = None,
        ignore_case: bool = False,
    ) -> list[dict[str, Any]]:
        args: dict[str, Any] = {"pattern": pattern, "ignoreCase": ignore_case}
        if path is not None:
            args["path"] = path
        if glob is not None:
            args["glob"] = glob
        res = self._rpc.execute_tool("fs.grep", "grep", args)
        payload = extract_payload(res)
        if isinstance(payload, dict) and isinstance(payload.get("matches"), list):
            return list(payload["matches"])
        if isinstance(payload, list):
            return list(payload)
        return []

    @validate_tool_args(
        _LsArgs,
        'fs.ls(path: str = ".") -> list[dict]',
        'fs.ls("src")',
    )
    def ls(self, path: str = ".") -> list[dict[str, Any]]:
        res = self._rpc.execute_tool("fs.ls", "ls", {"path": path})
        payload = extract_payload(res)
        if isinstance(payload, dict) and isinstance(payload.get("entries"), list):
            return list(payload["entries"])
        if isinstance(payload, list):
            return list(payload)
        return []
