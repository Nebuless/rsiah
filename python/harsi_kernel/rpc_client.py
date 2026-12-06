"""Thread-bridged synchronous & asynchronous JSON-RPC 2.0 client over Unix socket."""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
import socket
import struct
import threading
import uuid
from typing import Any, Callable

MAX_FRAME_BYTES = 64 * 1024 * 1024  # 64 MiB


class RpcError(RuntimeError):
    """Error returned by the host supervisor over JSON-RPC 2.0."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        self.code = code
        self.message = message
        self.data = data
        super().__init__(message)


def send_frame(sock: socket.socket, write_lock: threading.Lock, payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_FRAME_BYTES:
        raise ValueError(f"Frame size {len(encoded)} exceeds {MAX_FRAME_BYTES} bytes")
    header = struct.pack(">I", len(encoded))
    with write_lock:
        sock.sendall(header + encoded)


def recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("Unix socket closed")
        buf.extend(chunk)
    return bytes(buf)


def recv_frame(sock: socket.socket) -> dict[str, Any]:
    header = recv_exact(sock, 4)
    (length,) = struct.unpack(">I", header)
    if length == 0 or length > MAX_FRAME_BYTES:
        raise ValueError(f"Invalid frame length: {length}")
    raw = recv_exact(sock, length)
    parsed = json.loads(raw.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("JSON-RPC frame must be an object")
    return parsed


class HostRpcClient:
    """Thread-safe RPC client bridging exec thread calls to the daemon socket I/O thread."""

    def __init__(
        self,
        sock: socket.socket,
        write_lock: threading.Lock,
        permission_checker: Callable[[str], None] | None = None,
    ) -> None:
        self._sock = sock
        self._write_lock = write_lock
        self._permission_checker = permission_checker
        self._pending_lock = threading.Lock()
        self._pending: dict[str, concurrent.futures.Future[Any]] = {}

    def check_permission(self, qualified_name: str) -> None:
        if self._permission_checker is not None:
            self._permission_checker(qualified_name)

    def handle_response(self, msg: dict[str, Any]) -> bool:
        req_id = msg.get("id")
        if not isinstance(req_id, str):
            return False
        if "result" not in msg and "error" not in msg:
            return False
        with self._pending_lock:
            fut = self._pending.pop(req_id, None)
        if fut is None:
            return False
        if not fut.done():
            if "error" in msg and msg["error"] is not None:
                err = msg["error"]
                if isinstance(err, dict):
                    fut.set_exception(
                        RpcError(
                            int(err.get("code", -32000)),
                            str(err.get("message", "Host tool error")),
                            err.get("data"),
                        )
                    )
                else:
                    fut.set_exception(RpcError(-32000, str(err)))
            else:
                fut.set_result(msg.get("result"))
        return True

    def fail_all_pending(self, exc: BaseException) -> None:
        with self._pending_lock:
            pending = list(self._pending.values())
            self._pending.clear()
        for fut in pending:
            if not fut.done():
                fut.set_exception(exc)

    def send_notification(self, method: str, params: dict[str, Any]) -> None:
        send_frame(
            self._sock,
            self._write_lock,
            {"jsonrpc": "2.0", "method": method, "params": params},
        )

    def call_raw(self, method: str, params: dict[str, Any], timeout: float | None = None) -> Any:
        req_id = uuid.uuid4().hex
        fut: concurrent.futures.Future[Any] = concurrent.futures.Future()
        with self._pending_lock:
            self._pending[req_id] = fut
        try:
            send_frame(
                self._sock,
                self._write_lock,
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": method,
                    "params": params,
                },
            )
            return fut.result(timeout=timeout)
        except BaseException:
            with self._pending_lock:
                self._pending.pop(req_id, None)
            raise

    def execute_tool(
        self,
        qualified_name: str,
        host_tool_name: str,
        args: dict[str, Any],
        timeout: float | None = None,
    ) -> Any:
        self.check_permission(qualified_name)
        return self.call_raw(
            "tool_call",
            {"tool": host_tool_name, "qualifiedName": qualified_name, "args": args},
            timeout=timeout,
        )

    async def execute_tool_async(
        self,
        qualified_name: str,
        host_tool_name: str,
        args: dict[str, Any],
    ) -> Any:
        self.check_permission(qualified_name)
        req_id = uuid.uuid4().hex
        fut: concurrent.futures.Future[Any] = concurrent.futures.Future()
        with self._pending_lock:
            self._pending[req_id] = fut
        try:
            send_frame(
                self._sock,
                self._write_lock,
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tool_call",
                    "params": {
                        "tool": host_tool_name,
                        "qualifiedName": qualified_name,
                        "args": args,
                    },
                },
            )
            return await asyncio.wrap_future(fut)
        except BaseException:
            with self._pending_lock:
                self._pending.pop(req_id, None)
            raise
