"""Turn-boundary cloudpickle+zstd snapshots and compaction spill GC."""

from __future__ import annotations

import _thread
import base64
import hashlib
import io
import os
import re
import socket
import threading
import types
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import cloudpickle

try:
    import zstandard as _zstd  # type: ignore[import-not-found]

    def zstd_compress(data: bytes) -> bytes:
        return _zstd.ZstdCompressor(level=3).compress(data)

    def zstd_decompress(data: bytes) -> bytes:
        return _zstd.ZstdDecompressor().decompress(data)
except ImportError:  # Python 3.14+ stdlib compression.zstd
    from compression import zstd as _stdlib_zstd  # type: ignore[import-not-found]

    def zstd_compress(data: bytes) -> bytes:
        return _stdlib_zstd.compress(data, level=3)

    def zstd_decompress(data: bytes) -> bytes:
        return _stdlib_zstd.decompress(data)


MAX_VAR_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 32 * 1024 * 1024
DEFAULT_SPILL_THRESHOLD_BYTES = 256 * 1024
DEFAULT_SPILL_UNUSED_CELLS = 5

_IPYTHON_INTERNAL_RE = re.compile(r"^(_+|_i+|_i\d+|_oh|_ih|_dh)$")
_RESERVED_NS_KEYS = frozenset(
    {
        "In",
        "Out",
        "exit",
        "quit",
        "get_ipython",
        "open",
        "__builtins__",
        "__name__",
        "__doc__",
        "__package__",
        "__loader__",
        "__spec__",
    }
)


@dataclass(slots=True)
class SnapshotResult:
    snapshot_b64: str
    saved: list[str] = field(default_factory=list)
    skipped: dict[str, str] = field(default_factory=dict)
    oversized: dict[str, int] = field(default_factory=dict)
    total_uncompressed_bytes: int = 0
    compressed_bytes: int = 0


_LOCK_TYPES = (_thread.LockType, type(threading.RLock()))


def _is_unpicklable_runtime_object(val: Any, namespace_names: set[str], name: str) -> str | None:
    if name in namespace_names:
        return "namespace"
    if isinstance(val, types.ModuleType):
        return "module"
    if isinstance(val, (socket.socket, io.IOBase)):
        return "io_handle"
    if isinstance(val, (threading.Thread, threading.Event, *_LOCK_TYPES)):
        return "concurrency_handle"
    if getattr(val, "__harsi_namespace__", False):
        return "namespace"
    if getattr(val, "__harsi_non_snapshot__", False):
        return "runtime_object"
    return None


def is_user_variable(name: str) -> bool:
    if name in _RESERVED_NS_KEYS:
        return False
    if _IPYTHON_INTERNAL_RE.match(name):
        return False
    if name.startswith("__") and name.endswith("__"):
        return False
    return True


def create_snapshot(
    user_ns: dict[str, Any],
    namespace_names: set[str],
    max_var_bytes: int = MAX_VAR_BYTES,
    max_total_bytes: int = MAX_TOTAL_BYTES,
) -> SnapshotResult:
    """Serialize eligible IPython `user_ns` variables via cloudpickle + zstd."""
    entries: list[tuple[str, bytes]] = []
    saved: list[str] = []
    skipped: dict[str, str] = {}
    oversized: dict[str, int] = {}
    total_bytes = 0

    for name, val in list(user_ns.items()):
        if not is_user_variable(name):
            continue
        reason = _is_unpicklable_runtime_object(val, namespace_names, name)
        if reason is not None:
            skipped[name] = reason
            continue
        try:
            raw = cloudpickle.dumps(val)
        except Exception as exc:
            skipped[name] = f"unpicklable:{type(exc).__name__}"
            continue

        if len(raw) > max_var_bytes:
            oversized[name] = len(raw)
            skipped[name] = "exceeds_max_var_bytes"
            continue

        if total_bytes + len(raw) > max_total_bytes:
            oversized[name] = len(raw)
            skipped[name] = "exceeds_max_total_bytes"
            continue

        entries.append((name, raw))
        saved.append(name)
        total_bytes += len(raw)

    payload = cloudpickle.dumps(
        {
            "version": 1,
            "entries": dict(entries),
            "skipped": skipped,
            "oversized": oversized,
        }
    )
    compressed = zstd_compress(payload)
    return SnapshotResult(
        snapshot_b64=base64.b64encode(compressed).decode("ascii"),
        saved=saved,
        skipped=skipped,
        oversized=oversized,
        total_uncompressed_bytes=total_bytes,
        compressed_bytes=len(compressed),
    )


def restore_snapshot(
    snapshot_b64: str,
    user_ns: dict[str, Any],
    preserved_objects: dict[str, Any],
) -> tuple[list[str], list[str]]:
    """Restore a previously serialized snapshot into IPython `user_ns`."""
    compressed = base64.b64decode(snapshot_b64.encode("ascii"))
    payload = cloudpickle.loads(zstd_decompress(compressed))
    entries: dict[str, bytes] = payload.get("entries", {})

    # Clear previous user variables while preserving IPython internals and namespaces.
    for key in list(user_ns.keys()):
        if is_user_variable(key) and key not in preserved_objects:
            del user_ns[key]

    restored: list[str] = []
    skipped: list[str] = []
    for name, raw in entries.items():
        if name in preserved_objects:
            continue
        try:
            user_ns[name] = cloudpickle.loads(raw)
            restored.append(name)
        except Exception:
            skipped.append(name)

    for name, obj in preserved_objects.items():
        user_ns[name] = obj

    return restored, skipped


def spill_unused_variables(
    user_ns: dict[str, Any],
    namespace_names: set[str],
    last_used_cell: dict[str, int],
    current_cell: int,
    spill_dir: Path,
    conv_id: str = "default",
    max_bytes: int = DEFAULT_SPILL_THRESHOLD_BYTES,
    unused_cells: int = DEFAULT_SPILL_UNUSED_CELLS,
) -> dict[str, Any]:
    """Spill variables > `max_bytes` unused for >= `unused_cells` cells to `spill_dir`."""
    spill_dir.mkdir(parents=True, exist_ok=True)
    spilled_meta = user_ns.setdefault("_spilled_vars", {})
    if not isinstance(spilled_meta, dict):
        spilled_meta = {}
        user_ns["_spilled_vars"] = spilled_meta

    spilled: list[dict[str, Any]] = []
    spilled_files: list[str] = []
    kept: list[str] = []

    safe_conv = re.sub(r"[^a-zA-Z0-9._-]+", "_", conv_id or "default")

    for name in list(user_ns.keys()):
        if name == "_spilled_vars" or not is_user_variable(name):
            continue
        val = user_ns[name]
        if _is_unpicklable_runtime_object(val, namespace_names, name) is not None:
            continue

        last_used = last_used_cell.get(name, current_cell)
        age = current_cell - last_used
        if age < unused_cells:
            kept.append(name)
            continue

        try:
            raw = cloudpickle.dumps(val)
        except Exception:
            kept.append(name)
            continue

        if len(raw) <= max_bytes:
            kept.append(name)
            continue

        digest = hashlib.sha256(f"{safe_conv}:{name}:{current_cell}".encode("utf-8")).hexdigest()[:12]
        safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", name)
        file_path = spill_dir / f"{safe_conv}-{safe_name}-{digest}.pkl.zst"
        file_path.write_bytes(zstd_compress(raw))

        spilled_meta[name] = {
            "path": str(file_path),
            "sizeBytes": len(raw),
            "cell": current_cell,
            "type": type(val).__name__,
        }
        del user_ns[name]
        spilled.append(
            {
                "name": name,
                "bytes": len(raw),
                "path": str(file_path),
                "unusedCells": age,
            }
        )
        spilled_files.append(str(file_path))

    return {
        "spilled": spilled,
        "spilledCount": len(spilled),
        "cell": current_cell,
        "spilledFiles": spilled_files,
        "kept": kept,
        "spillDir": str(spill_dir),
    }


def unspill_variable(name: str, user_ns: dict[str, Any]) -> bool:
    """Reload a previously spilled variable back into `user_ns` if referenced."""
    spilled_meta = user_ns.get("_spilled_vars")
    if not isinstance(spilled_meta, dict) or name not in spilled_meta:
        return False
    entry = spilled_meta.get(name)
    if not isinstance(entry, dict):
        return False
    path_str = entry.get("path")
    if not isinstance(path_str, str) or not os.path.exists(path_str):
        return False
    raw = zstd_decompress(Path(path_str).read_bytes())
    user_ns[name] = cloudpickle.loads(raw)
    del spilled_meta[name]
    return True
