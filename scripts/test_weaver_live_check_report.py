"""Unit tests for scripts/weaver_live_check_report.py.

Run: python3 scripts/test_weaver_live_check_report.py (plain asserts, no network,
no pytest needed; pytest also collects the test_ functions).
"""

from __future__ import annotations

import io
import json
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import weaver_live_check_report as wlr  # noqa: E402


def _sample_data() -> dict:
    return {
        "statistics": {
            "advice_level_counts": {
                "violation": 1,
                "improvement": 3,
                "information": 0,
            },
            "advice_type_counts": {
                "not_stable": 2,
                "type_mismatch": 1,
            },
            "seen_registry_attributes": {
                "gen_ai.operation.name": 2,
                "gen_ai.tool.call.id": 1,
                "gen_ai.unused": 0,
            },
            "seen_non_registry_attributes": {
                "amund.retry.count": 1,
            },
        },
        "samples": [
            {
                "span": {
                    "name": "tool_call",
                    "attributes": [
                        {"name": "gen_ai.operation.name", "value": "execute_tool"},
                        {"name": "gen_ai.tool.call.id", "value": "call_123"},
                        {
                            "name": "amund.retry.count",
                            "value": 2,
                            "live_check_result": {
                                "all_advice": [
                                    {"id": "not_stable"},
                                    {"id": "type_mismatch"},
                                ]
                            },
                        },
                    ],
                }
            },
            {
                "span": {
                    "name": "empty_tool_id",
                    "attributes": [
                        {"name": "gen_ai.operation.name", "value": "execute_tool"},
                        {"name": "gen_ai.tool.call.id", "value": ""},
                        {"name": "error.type", "value": "TimeoutError"},
                    ],
                }
            },
        ],
    }


def test_build_report_valid_json() -> None:
    report = wlr.build_report(
        _sample_data(),
        weaver_version="v0.30.0",
        semconv_version="v1.41.0",
        label="amund-testbed SDK fixtures",
    )
    assert "## OTel Weaver Live-Check Report (amund-testbed SDK fixtures)" in report
    assert "### Registry Attributes Arrived" in report
    assert "`gen_ai.operation.name`, `gen_ai.tool.call.id`" in report
    assert "gen_ai.unused" not in report
    assert "### Non-Registry Attributes Arrived" in report
    assert "`amund.retry.count`" in report
    assert (
        "| Span | Tool-Call IDs | Errors | Retries | Flagged Advice (excl. not_stable) | Missing Expected |"
        in report
    )
    assert "Non-registry / Flagged" not in report
    assert "`amund.retry.count` (type_mismatch)" in report
    # empty_tool_id span has "" for gen_ai.tool.call.id -> treated as missing expected
    assert (
        "| `empty_tool_id` | — | `error.type` | — | — | `gen_ai.tool.call.id` |"
        in report
    )
    assert "### Next Steps" in report
    assert "weaver-live-check-report-*" in report
    assert "static" in report.lower() and "fixture" in report.lower()


def test_md_cell_escapes_special_chars() -> None:
    raw = "a|b\nc\r\nd`e<f>g"
    escaped = wlr._md_cell(raw)
    assert "\n" not in escaped
    assert "\r" not in escaped
    assert r"\|" in escaped
    assert r"\`" in escaped
    assert "&lt;f&gt;" in escaped
    assert "<" not in escaped
    assert ">" not in escaped


def test_build_report_escapes_dynamic_values() -> None:
    data = {
        "statistics": {
            "advice_type_counts": {"bad|id\n<x>`y": 1},
            "seen_registry_attributes": {"gen_ai.<attr>|name": 1},
            "seen_non_registry_attributes": {"custom`attr\n": 1},
        },
        "samples": [
            {
                "span": {
                    "name": "span|name\n<script>`",
                    "attributes": [
                        {
                            "name": "gen_ai.operation.name",
                            "value": "execute_tool",
                            "live_check_result": {
                                "all_advice": [{"id": "bad|<advice>\n`"}]
                            },
                        }
                    ],
                }
            }
        ],
    }
    report = wlr.build_report(
        data,
        weaver_version="v0.30.0|<w>",
        semconv_version="v1.41.0",
        label="lbl|line1\nline2<tag>`",
    )
    assert "<script>" not in report
    assert "<tag>" not in report
    assert "<w>" not in report
    assert "<advice>" not in report
    assert "lbl\\|line1 line2&lt;tag&gt;\\`" in report


def test_present_keys_filters_empty_tool_call_ids() -> None:
    attrs = [
        {"name": "gen_ai.tool.call.id", "value": ""},
        {"name": "tool_call_id", "value": None},
        {"name": "amund.metadata.tool_call_id"},  # missing value -> None
        {"name": "error.type", "value": ""},
        {"name": "amund.retry.count", "value": 0},
    ]
    assert wlr._present_keys(attrs, wlr.TOOL_CALL_ID_KEYS) == []
    assert wlr._present_keys(attrs, wlr.ERROR_KEYS) == ["error.type"]
    assert wlr._present_keys(attrs, wlr.RETRY_KEYS) == ["amund.retry.count"]

    attrs.append({"name": "gen_ai.tool.call.id", "value": "call_abc"})
    assert wlr._present_keys(attrs, wlr.TOOL_CALL_ID_KEYS) == ["gen_ai.tool.call.id"]


def test_main_valid_and_invalid_json() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)

        valid_file = tmp_path / "valid.json"
        out_file = tmp_path / "report.md"
        valid_file.write_text(json.dumps(_sample_data()), encoding="utf-8")
        stdout = io.StringIO()
        stderr = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            rc = wlr.main(
                [
                    str(valid_file),
                    "--weaver-version",
                    "v0.30.0",
                    "--semconv-version",
                    "v1.41.0",
                    "--out",
                    str(out_file),
                ]
            )
        assert rc == 0
        assert stderr.getvalue() == ""
        assert out_file.read_text(encoding="utf-8") == stdout.getvalue()

        for label, content in (
            ("empty", ""),
            ("malformed", "{not json"),
            ("non_dict", "[1, 2, 3]"),
        ):
            bad_file = tmp_path / f"{label}.json"
            bad_file.write_text(content, encoding="utf-8")
            stdout = io.StringIO()
            stderr = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(stderr):
                rc = wlr.main(
                    [
                        str(bad_file),
                        "--weaver-version",
                        "v0.30.0",
                        "--semconv-version",
                        "v1.41.0",
                    ]
                )
            assert rc != 0, label
            assert stderr.getvalue().strip(), f"expected stderr message for {label}"

        missing_file = tmp_path / "does_not_exist.json"
        stderr = io.StringIO()
        with redirect_stderr(stderr):
            rc = wlr.main(
                [
                    str(missing_file),
                    "--weaver-version",
                    "v0.30.0",
                    "--semconv-version",
                    "v1.41.0",
                ]
            )
        assert rc != 0
        assert stderr.getvalue().strip()


def test_main_invalid_utf8_exits_cleanly() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        bad_utf8 = Path(tmp) / "invalid_utf8.json"
        bad_utf8.write_bytes(b"\xff\xfe\x00\x80")
        stdout = io.StringIO()
        stderr = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            rc = wlr.main(
                [
                    str(bad_utf8),
                    "--weaver-version",
                    "v0.30.0",
                    "--semconv-version",
                    "v1.41.0",
                ]
            )
        assert rc == 1
        assert stdout.getvalue() == ""
        err = stderr.getvalue()
        assert "error:" in err
        assert "Traceback" not in err


if __name__ == "__main__":
    for n, f in sorted(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n)
