"""Persistent sandboxed IPython REPL worker communicating over Unix socket JSON-RPC 2.0."""

from __future__ import annotations

import argparse
import ast
import asyncio
import contextlib
import ctypes
import hashlib
import hmac
import inspect
import io
import os
import queue
import re
import secrets
import socket
import sys
import tempfile
import threading
import traceback
from dataclasses import is_dataclass, asdict
from pathlib import Path
from typing import Any

from IPython.core.interactiveshell import InteractiveShell
from traitlets.config import Config

from harsi_kernel.namespaces import build_namespaces
from harsi_kernel.rpc_client import HostRpcClient, recv_frame, send_frame
from harsi_kernel.snapshot import (
    DEFAULT_SPILL_THRESHOLD_BYTES,
    DEFAULT_SPILL_UNUSED_CELLS,
    create_snapshot,
    is_user_variable,
    restore_snapshot,
    spill_unused_variables,
    unspill_variable,
)
from harsi_kernel.validators import ToolArgumentError

_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_FENCE_START_RE = re.compile(r"^\s*```(?:python|py)?\s*\n", re.IGNORECASE)
_FENCE_END_RE = re.compile(r"\n\s*```\s*$")


def strip_markdown_fences(code: str) -> str:
    """Strip single or double-wrapped markdown code fences emitted by small models."""
    cleaned = code.strip()
    for _ in range(2):
        if _FENCE_START_RE.match(cleaned) and _FENCE_END_RE.search(cleaned):
            cleaned = _FENCE_START_RE.sub("", cleaned, count=1)
            cleaned = _FENCE_END_RE.sub("", cleaned, count=1).strip()
        else:
            break
    return cleaned


def truncate_stdout(stdout: str, cap: int, user_ns: dict[str, Any]) -> tuple[str, bool]:
    """Enforce stdout cap, preserving full output in `_last_out` with 60%/40% slicing."""
    if len(stdout) <= cap:
        return stdout, False
    user_ns["_last_out"] = stdout
    head_len = int(cap * 0.60)
    tail_len = max(0, cap - head_len)
    head = stdout[:head_len]
    tail = stdout[-tail_len:] if tail_len > 0 else ""
    omitted = len(stdout) - cap
    hint = (
        f"\n\n... [truncated {omitted} chars (60% head / 40% tail); full output ({len(stdout)} chars) "
        f"saved in _last_out — slice with _last_out[start:end]] ...\n\n"
    )
    return f"{head}{hint}{tail}", True


def _format_repr_value(val: Any) -> str | None:
    if val is None:
        return None
    if is_dataclass(val) and not isinstance(val, type):
        return repr(val)
    return repr(val)


def _extract_referenced_names(code: str) -> set[str]:
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return set()
    return {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}


class ReplWorker:
    """Manages IPython state, mutual HMAC auth, and concurrent RPC/exec threads."""

    def __init__(
        self,
        sock: socket.socket,
        model_profile: str = "frontier",
        guidance_dir: str | None = None,
        spill_dir: str | None = None,
        conv_id: str = "default",
        allowed_namespaces: set[str] | None = None,
        allowed_tools: set[str] | None = None,
    ) -> None:
        self._sock = sock
        self._write_lock = threading.Lock()
        self._model_profile = model_profile if model_profile in ("small", "frontier") else "frontier"
        self._guidance_dir = guidance_dir
        self._spill_dir = Path(spill_dir) if spill_dir else Path(tempfile.gettempdir()) / "harsi-spill"
        self._conv_id = conv_id
        self._allowed_namespaces = allowed_namespaces
        self._allowed_tools = allowed_tools

        self._rpc = HostRpcClient(sock, self._write_lock, permission_checker=self._assert_permitted)

        cfg = Config()
        cfg.InteractiveShell.colors = "NoColor"
        cfg.InteractiveShell.autoawait = True
        cfg.InteractiveShell.cache_size = 0
        cfg.HistoryManager.enabled = False
        self._shell = InteractiveShell(config=cfg)
        self._shell.showtraceback = self._custom_showtraceback  # type: ignore[method-assign]
        self._shell.showsyntaxerror = self._custom_showsyntaxerror  # type: ignore[method-assign]

        self._namespaces = build_namespaces(
            self._rpc,
            self._shell.user_ns,
            get_guidance_dir=lambda: self._guidance_dir,
            is_tool_permitted=self._is_tool_permitted,
        )
        self._namespace_names = set(self._namespaces.keys())
        self._preserved_objects: dict[str, Any] = dict(self._namespaces)
        for name, obj in self._namespaces.items():
            self._shell.user_ns[name] = obj
        self._shell.user_ns.setdefault("_wf_results", {})
        self._shell.user_ns.setdefault("_subagent_results", {})

        self._cell_counter = 0
        self._last_used_cell: dict[str, int] = {}
        self._exec_queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self._exec_thread: threading.Thread | None = None
        self._is_executing = threading.Event()
        self._last_formatted_error: dict[str, str] | None = None

    def _is_tool_permitted(self, qualified_name: str) -> bool:
        ns = qualified_name.split(".", 1)[0]
        if self._allowed_namespaces is not None and ns not in self._allowed_namespaces:
            return False
        if self._allowed_tools is not None:
            if qualified_name not in self._allowed_tools and f"{ns}.*" not in self._allowed_tools:
                return False
        return True

    def _assert_permitted(self, qualified_name: str) -> None:
        if not self._is_tool_permitted(qualified_name):
            raise PermissionError(f"Tool '{qualified_name}' is not permitted for the current role.")

    def _custom_showtraceback(self, exc_tuple: Any = None, *args: Any, **kwargs: Any) -> None:
        etype, evalue, etb = exc_tuple if exc_tuple is not None else sys.exc_info()
        if isinstance(evalue, ToolArgumentError):
            compact = evalue.format_compact()
            self._last_formatted_error = {
                "name": "ToolArgumentError",
                "message": compact,
                "traceback": compact,
            }
            print(compact, file=sys.stderr)
            return
        if etype is not None and evalue is not None:
            tb_text = _ANSI_ESCAPE_RE.sub("", "".join(traceback.format_exception(etype, evalue, etb)))
            self._last_formatted_error = {
                "name": etype.__name__,
                "message": str(evalue),
                "traceback": tb_text.rstrip(),
            }
            print(tb_text.rstrip(), file=sys.stderr)

    def _custom_showsyntaxerror(self, filename: str | None = None, *args: Any, **kwargs: Any) -> None:
        etype, evalue, etb = sys.exc_info()
        if etype is not None and evalue is not None:
            tb_text = _ANSI_ESCAPE_RE.sub("", "".join(traceback.format_exception(etype, evalue, etb)))
            self._last_formatted_error = {
                "name": etype.__name__,
                "message": str(evalue),
                "traceback": tb_text.rstrip(),
            }
            print(tb_text.rstrip(), file=sys.stderr)

    def _run_coroutine(self, coro: Any) -> Any:
        loop = asyncio.new_event_loop()
        try:
            return loop.run_until_complete(coro)
        finally:
            loop.close()

    def _handle_exec(self, params: dict[str, Any]) -> dict[str, Any]:
        raw_code = str(params.get("code", ""))
        code = strip_markdown_fences(raw_code) if self._model_profile == "small" else raw_code

        self._cell_counter += 1
        referenced = _extract_referenced_names(code)
        for name in referenced:
            if name not in self._shell.user_ns:
                unspill_variable(name, self._shell.user_ns)

        before_snapshot = {
            k: id(v) for k, v in self._shell.user_ns.items() if is_user_variable(k)
        }
        self._last_formatted_error = None
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()

        self._is_executing.set()
        exec_res = None
        try:
            with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                exec_res = self._shell.run_cell(code, store_history=True, silent=False)
        except KeyboardInterrupt:
            self._last_formatted_error = {
                "name": "KeyboardInterrupt",
                "message": "Execution interrupted",
                "traceback": "KeyboardInterrupt: Execution interrupted",
            }
        finally:
            self._is_executing.clear()
            # Ensure core namespaces remain bound even if user code shadowed/reassigned one.
            for name, obj in self._preserved_objects.items():
                self._shell.user_ns[name] = obj

        result_obj = exec_res.result if exec_res is not None else None
        extra_hint = ""
        if self._model_profile == "small" and result_obj is not None and inspect.iscoroutine(result_obj):
            try:
                result_obj = self._run_coroutine(result_obj)
                self._shell.user_ns["_"] = result_obj
                extra_hint = "[Hint: auto-executed unawaited coroutine; next time use `await <expr>`.]"
            except Exception as exc:
                self._last_formatted_error = {
                    "name": type(exc).__name__,
                    "message": str(exc),
                    "traceback": traceback.format_exc().rstrip(),
                }
                result_obj = None

        # Track usage recency for all referenced or newly created/updated user variables.
        for name in referenced:
            if name in self._shell.user_ns and is_user_variable(name):
                self._last_used_cell[name] = self._cell_counter
        for k, v in self._shell.user_ns.items():
            if not is_user_variable(k):
                continue
            if k not in before_snapshot or before_snapshot[k] != id(v):
                self._last_used_cell[k] = self._cell_counter

        raw_stdout = stdout_buf.getvalue()
        if extra_hint:
            raw_stdout = f"{raw_stdout}\n{extra_hint}".lstrip("\n") if raw_stdout else extra_hint

        cap = 3000 if self._model_profile == "small" else 4000
        stdout_text, truncated = truncate_stdout(raw_stdout, cap, self._shell.user_ns)
        stderr_text = _ANSI_ESCAPE_RE.sub("", stderr_buf.getvalue())

        error_payload: dict[str, str] | None = self._last_formatted_error
        if error_payload is None and exec_res is not None:
            exc = exec_res.error_before_exec or exec_res.error_in_exec
            if exc is not None:
                if isinstance(exc, ToolArgumentError):
                    compact = exc.format_compact()
                    error_payload = {
                        "name": "ToolArgumentError",
                        "message": compact,
                        "traceback": compact,
                    }
                else:
                    error_payload = {
                        "name": type(exc).__name__,
                        "message": str(exc),
                        "traceback": str(exc),
                    }

        result_repr = _format_repr_value(result_obj) if error_payload is None else None
        payload: dict[str, Any] = {
            "ok": error_payload is None,
            "stdout": stdout_text,
            "stderr": stderr_text,
            "result": result_repr,
            "resultRepr": result_repr,
            "truncated": truncated,
            "cell": self._cell_counter,
            "unawaitedHint": bool(extra_hint),
        }
        if error_payload is not None:
            payload["error"] = error_payload["message"]
            payload["formattedError"] = error_payload["traceback"]
        return payload

    def _handle_snapshot(self) -> dict[str, Any]:
        snap = create_snapshot(self._shell.user_ns, self._namespace_names)
        meta = {
            "saved": snap.saved,
            "skipped": snap.skipped,
            "oversized": snap.oversized,
            "totalUncompressedBytes": snap.total_uncompressed_bytes,
            "compressedBytes": snap.compressed_bytes,
        }
        return {
            "data": snap.snapshot_b64,
            "snapshotB64": snap.snapshot_b64,
            "byteSize": snap.compressed_bytes,
            "meta": meta,
            "metadata": meta,
        }

    def _handle_restore(self, params: dict[str, Any]) -> dict[str, Any]:
        snap_b64 = str(params.get("snapshotB64") or params.get("data") or "")
        restored, skipped = restore_snapshot(snap_b64, self._shell.user_ns, self._preserved_objects)
        for name in restored:
            self._last_used_cell[name] = self._cell_counter
        return {
            "restored": True,
            "variableCount": len(restored),
            "restoredNames": restored,
            "skipped": skipped,
        }

    def _handle_gc(self, params: dict[str, Any]) -> dict[str, Any]:
        spill_dir_str = params.get("spillDir")
        spill_dir = Path(spill_dir_str) if isinstance(spill_dir_str, str) and spill_dir_str else self._spill_dir
        max_bytes = int(params.get("maxBytes", params.get("min_bytes", DEFAULT_SPILL_THRESHOLD_BYTES)))
        unused_cells = int(params.get("unusedTurns", params.get("min_age_cells", DEFAULT_SPILL_UNUSED_CELLS)))
        return spill_unused_variables(
            user_ns=self._shell.user_ns,
            namespace_names=self._namespace_names,
            last_used_cell=self._last_used_cell,
            current_cell=self._cell_counter,
            spill_dir=spill_dir,
            conv_id=self._conv_id,
            max_bytes=max_bytes,
            unused_cells=unused_cells,
        )

    def _handle_configure(self, params: dict[str, Any]) -> dict[str, Any]:
        profile = params.get("modelProfile")
        if profile in ("small", "frontier"):
            self._model_profile = profile
        guidance_dir = params.get("guidanceDir")
        if isinstance(guidance_dir, str):
            self._guidance_dir = guidance_dir
        spill_dir = params.get("spillDir")
        if isinstance(spill_dir, str) and spill_dir:
            self._spill_dir = Path(spill_dir)
        conv_id = params.get("convId")
        if isinstance(conv_id, str) and conv_id:
            self._conv_id = conv_id
        if "allowedNamespaces" in params:
            raw_ns = params["allowedNamespaces"]
            self._allowed_namespaces = set(str(x) for x in raw_ns) if isinstance(raw_ns, list) else None
        if "allowedTools" in params:
            raw_tools = params["allowedTools"]
            self._allowed_tools = set(str(x) for x in raw_tools) if isinstance(raw_tools, list) else None
        if "wfResults" in params and isinstance(params["wfResults"], dict):
            wf_results = self._shell.user_ns.setdefault("_wf_results", {})
            if not isinstance(wf_results, dict):
                wf_results = {}
                self._shell.user_ns["_wf_results"] = wf_results
            wf_results.update(params["wfResults"])
        if "subagentResults" in params and isinstance(params["subagentResults"], dict):
            sa_results = self._shell.user_ns.setdefault("_subagent_results", {})
            if not isinstance(sa_results, dict):
                sa_results = {}
                self._shell.user_ns["_subagent_results"] = sa_results
            sa_results.update(params["subagentResults"])
        return {"ok": True, "modelProfile": self._model_profile}

    def _send_response(self, req_id: Any, result: Any = None, error: dict[str, Any] | None = None) -> None:
        if error is not None:
            send_frame(self._sock, self._write_lock, {"jsonrpc": "2.0", "id": req_id, "error": error})
        else:
            send_frame(self._sock, self._write_lock, {"jsonrpc": "2.0", "id": req_id, "result": result})

    def _exec_loop(self) -> None:
        while True:
            msg = self._exec_queue.get()
            if msg is None:
                return
            req_id = msg.get("id")
            method = msg.get("method")
            params = msg.get("params")
            if not isinstance(params, dict):
                params = {}
            try:
                if method == "exec":
                    res = self._handle_exec(params)
                elif method == "snapshot":
                    res = self._handle_snapshot()
                elif method == "restore":
                    res = self._handle_restore(params)
                elif method == "gc":
                    res = self._handle_gc(params)
                elif method == "configure":
                    res = self._handle_configure(params)
                else:
                    self._send_response(
                        req_id,
                        error={"code": -32601, "message": f"Unknown method: {method}"},
                    )
                    continue
                self._send_response(req_id, result=res)
            except Exception as exc:
                self._send_response(
                    req_id,
                    error={"code": -32000, "message": str(exc), "data": traceback.format_exc()},
                )

    def _interrupt_exec_thread(self) -> bool:
        if not self._is_executing.is_set() or self._exec_thread is None or self._exec_thread.ident is None:
            return False
        res = ctypes.pythonapi.PyThreadState_SetAsyncExc(
            ctypes.c_ulong(self._exec_thread.ident),
            ctypes.py_object(KeyboardInterrupt),
        )
        if res > 1:
            ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(self._exec_thread.ident), None)
            return False
        return res == 1

    def serve(self) -> None:
        self._exec_thread = threading.Thread(target=self._exec_loop, name="harsi-repl-exec", daemon=True)
        self._exec_thread.start()
        try:
            while True:
                msg = recv_frame(self._sock)
                if self._rpc.handle_response(msg):
                    continue
                method = msg.get("method")
                if method == "interrupt":
                    interrupted = self._interrupt_exec_thread()
                    if "id" in msg:
                        self._send_response(msg["id"], result={"interrupted": interrupted})
                    continue
                if method == "shutdown":
                    if "id" in msg:
                        self._send_response(msg["id"], result={"ok": True})
                    break
                self._exec_queue.put(msg)
        except (EOFError, OSError):
            pass
        finally:
            self._rpc.fail_all_pending(EOFError("Host connection closed"))
            self._exec_queue.put(None)
            self._exec_thread.join(timeout=2.0)


def perform_mutual_hmac_handshake(sock: socket.socket, session_token: bytes) -> None:
    """Authenticate worker<->host over Unix socket using challenge-response HMAC-SHA256."""
    write_lock = threading.Lock()
    hello = recv_frame(sock)
    if hello.get("type") != "hello" or not isinstance(hello.get("hostNonce"), str):
        raise PermissionError("Invalid handshake hello from host")
    host_nonce = hello["hostNonce"]
    worker_nonce = secrets.token_hex(32)
    worker_msg = f"harsi-repl-v1:worker:{host_nonce}:{worker_nonce}".encode("utf-8")
    worker_hmac = hmac.new(session_token, worker_msg, hashlib.sha256).hexdigest()

    send_frame(
        sock,
        write_lock,
        {"type": "auth", "workerNonce": worker_nonce, "hmac": worker_hmac},
    )

    auth_ok = recv_frame(sock)
    if auth_ok.get("type") != "auth_ok" or not isinstance(auth_ok.get("hmac"), str):
        raise PermissionError("Host rejected worker authentication")
    expected_host_msg = f"harsi-repl-v1:host:{host_nonce}:{worker_nonce}".encode("utf-8")
    expected_host_hmac = hmac.new(session_token, expected_host_msg, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected_host_hmac, auth_ok["hmac"]):
        raise PermissionError("Host HMAC verification failed")


def _parse_csv(raw: str | None) -> set[str] | None:
    if raw is None or not raw.strip():
        return None
    return {part.strip() for part in raw.split(",") if part.strip()}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="harsi sandboxed IPython REPL worker")
    parser.add_argument("--socket", required=True, help="Path to host-bound Unix domain socket")
    parser.add_argument("--guidance-dir", default=None, help="Path to tools/guidance JSON directory")
    parser.add_argument("--spill-dir", default=None, help="Path to compaction spill directory")
    parser.add_argument("--model-profile", default="frontier", choices=["small", "frontier"])
    parser.add_argument("--conv-id", default="default", help="Conversation ID")
    parser.add_argument("--allowed-namespaces", default=None, help="Comma-separated namespace allowlist")
    parser.add_argument("--allowed-tools", default=None, help="Comma-separated tool allowlist")
    args = parser.parse_args(argv)

    token_hex = sys.stdin.buffer.read().decode("utf-8").strip()
    if not token_hex:
        print("Missing sessionToken on stdin", file=sys.stderr)
        return 1
    try:
        session_token = bytes.fromhex(token_hex)
    except ValueError:
        print("Invalid hex sessionToken on stdin", file=sys.stderr)
        return 1

    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(args.socket)
        perform_mutual_hmac_handshake(sock, session_token)
        worker = ReplWorker(
            sock=sock,
            model_profile=args.model_profile,
            guidance_dir=args.guidance_dir,
            spill_dir=args.spill_dir,
            conv_id=args.conv_id,
            allowed_namespaces=_parse_csv(args.allowed_namespaces),
            allowed_tools=_parse_csv(args.allowed_tools),
        )
        worker.serve()
    except PermissionError as exc:
        print(f"Auth error: {exc}", file=sys.stderr)
        return 1
    finally:
        sock.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
