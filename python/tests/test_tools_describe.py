"""Unit tests for tools.describe() namespace listing and fuzzy suggestions."""

from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from harsi_kernel.namespaces.tools import ToolsNamespace
from harsi_kernel.validators import ToolArgumentError


class _StubRpc:
    def check_permission(self, qualified_name: str) -> None:
        return None


def _make_tools(
    guidance_dir: str | None = None,
    allowed: set[str] | None = None,
) -> ToolsNamespace:
    def is_permitted(qname: str) -> bool:
        if allowed is None:
            return True
        ns = qname.split(".", 1)[0]
        return qname in allowed or f"{ns}.*" in allowed

    return ToolsNamespace(_StubRpc(), lambda: guidance_dir, is_permitted)  # type: ignore[arg-type]


class ToolsDescribeTests(unittest.TestCase):
    def test_describe_bare_namespace_lists_functions(self) -> None:
        tools = _make_tools()

        fs_out = tools.describe("fs")
        self.assertIn("fs —", fs_out)
        for fn in ("fs.read", "fs.write", "fs.edit", "fs.glob", "fs.grep", "fs.ls"):
            self.assertIn(fn, fs_out)
        self.assertIn('tools.describe("<ns>.<fn>")', fs_out)

        sh_out = tools.describe("sh")
        self.assertIn("sh.run", sh_out)

        harness_out = tools.describe("harness")
        for fn in (
            "harness.list",
            "harness.get",
            "harness.upsert_prompt_note",
            "harness.upsert_skill",
            "harness.delete",
        ):
            self.assertIn(fn, harness_out)

    def test_describe_existing_qualified_tool_intact(self) -> None:
        tools = _make_tools()
        card = tools.describe("fs.read")
        lines = card.splitlines()
        self.assertLessEqual(len(lines), 8)
        self.assertIn("fs.read(path: str", card)
        self.assertIn("Example:", card)

    def test_describe_unknown_qualified_tool_raises_fuzzy_suggestions(self) -> None:
        tools = _make_tools()

        with self.assertRaises(ToolArgumentError) as list_ctx:
            tools.describe("fs.list")
        msg_list = str(list_ctx.exception)
        self.assertIn("ToolArgumentError:", msg_list)
        self.assertIn("Did you mean:", msg_list)
        self.assertIn("fs.ls", msg_list)

        with self.assertRaises(ToolArgumentError) as mkdir_ctx:
            tools.describe("fs.mkdir")
        msg_mkdir = str(mkdir_ctx.exception)
        self.assertIn("ToolArgumentError:", msg_mkdir)
        self.assertIn("Did you mean:", msg_mkdir)
        self.assertIn("fs.write", msg_mkdir)
        self.assertIn("sh.run", msg_mkdir)

        with self.assertRaises(ToolArgumentError) as typo_ctx:
            tools.describe("fs.raed")
        msg_typo = str(typo_ctx.exception)
        self.assertIn("Did you mean:", msg_typo)
        self.assertIn("fs.read", msg_typo)

    def test_describe_unknown_bare_name_and_empty_input(self) -> None:
        tools = _make_tools()

        with self.assertRaises(ToolArgumentError) as alias_ctx:
            tools.describe("files")
        msg_alias = str(alias_ctx.exception)
        self.assertIn("Did you mean: fs", msg_alias)
        self.assertIn("Available namespaces:", msg_alias)

        with self.assertRaises(ToolArgumentError) as unknown_ctx:
            tools.describe("nonexistent_ns")
        self.assertIn("Available namespaces:", str(unknown_ctx.exception))

        with self.assertRaises(ToolArgumentError):
            tools.describe("")

        with self.assertRaises(ToolArgumentError):
            tools.describe("   ")

    def test_describe_respects_role_permissions(self) -> None:
        tools = _make_tools(allowed={"fs.read", "fs.ls", "tools.*"})

        fs_out = tools.describe("fs")
        self.assertIn("fs.read", fs_out)
        self.assertIn("fs.ls", fs_out)
        self.assertNotIn("fs.write", fs_out)
        self.assertNotIn("fs.edit", fs_out)

        with self.assertRaises(PermissionError):
            tools.describe("fs.write")

        with self.assertRaises(PermissionError):
            tools.describe("sh")

        with self.assertRaises(ToolArgumentError) as list_ctx:
            tools.describe("fs.list")
        msg = str(list_ctx.exception)
        self.assertIn("fs.ls", msg)
        self.assertNotIn("fs.write", msg)

        with self.assertRaises(ToolArgumentError) as mkdir_ctx:
            tools.describe("fs.mkdir")
        msg_mkdir = str(mkdir_ctx.exception)
        self.assertNotIn("fs.write", msg_mkdir)
        self.assertNotIn("sh.run", msg_mkdir)

    def test_describe_loads_custom_guidance_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            custom_file = Path(tmpdir) / "custom.json"
            custom_file.write_text(
                json.dumps(
                    {
                        "namespace": "custom",
                        "summary": "Custom test namespace.",
                        "tools": {
                            "custom.ping": {
                                "signature": "custom.ping() -> str",
                                "description": "Return pong.",
                                "example": "custom.ping()",
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            tools = _make_tools(guidance_dir=tmpdir)
            ns_summary = tools.describe("custom")
            self.assertIn("custom — Custom test namespace.", ns_summary)
            self.assertIn("custom.ping() -> str — Return pong.", ns_summary)

            card = tools.describe("custom.ping")
            self.assertIn("custom.ping() -> str", card)
            self.assertIn("Example: custom.ping()", card)

    def test_describe_handles_unqualified_guidance_key_without_index_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            (Path(tmpdir) / "misc.json").write_text(
                json.dumps(
                    {
                        "namespace": "misc",
                        "tools": {
                            "unqualified_helper": {
                                "signature": "unqualified_helper() -> None",
                                "description": "Edge-case unqualified key.",
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            tools = _make_tools(guidance_dir=tmpdir)
            with self.assertRaises(ToolArgumentError):
                tools.describe("definitely_unknown_bare_query")

    def test_describe_preserves_namespace_file_precedence_over_other_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            (Path(tmpdir) / "fs.json").write_text(
                json.dumps(
                    {
                        "namespace": "fs",
                        "tools": {
                            "fs.read": {
                                "signature": "fs.read(path) -> str",
                                "description": "Canonical fs.json description.",
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            (Path(tmpdir) / "zzz_other.json").write_text(
                json.dumps(
                    {
                        "namespace": "zzz_other",
                        "tools": {
                            "fs.read": {
                                "signature": "fs.read(hijacked) -> str",
                                "description": "Should not override fs.json.",
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            tools = _make_tools(guidance_dir=tmpdir)
            card = tools.describe("fs.read")
            self.assertIn("Canonical fs.json description.", card)
            self.assertNotIn("Should not override fs.json.", card)

    def test_describe_fallback_example_respects_role_permissions(self) -> None:
        tools = _make_tools(allowed={"sh.run", "tools.*"})
        with self.assertRaises(ToolArgumentError) as ctx:
            tools.describe("zzzzzz_no_match")
        msg = str(ctx.exception)
        self.assertNotIn('tools.describe("fs.read")', msg)
        self.assertIn('tools.describe("sh")', msg)

        describe_only = _make_tools(allowed={"tools.describe"})
        for bad_input in ("", "   "):
            with self.assertRaises(ToolArgumentError) as empty_ctx:
                describe_only.describe(bad_input)
            self.assertNotIn("fs.read", str(empty_ctx.exception))
            self.assertIn('tools.describe("tools.describe")', str(empty_ctx.exception))

        with self.assertRaises(ToolArgumentError) as none_ctx:
            describe_only.describe("zzzzzz_no_match")
        self.assertNotIn("fs.read", str(none_ctx.exception))
        self.assertNotIn("tools.list()", str(none_ctx.exception))


if __name__ == "__main__":
    unittest.main()
