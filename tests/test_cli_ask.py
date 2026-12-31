from __future__ import annotations

import subprocess
import sys


def _clean_env():
    import os

    env = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "PATHEXT", "COMSPEC", "PYTHONPATH")
        if key in os.environ
    }
    env["IRYS_NO_DOTENV"] = "1"
    return env


def test_ask_help_output():
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "ask", "--help"],
        capture_output=True, text=True, env=_clean_env(),
    )
    assert result.returncode == 0
    assert "question" in result.stdout
    assert "--docs" in result.stdout
    assert "--format" in result.stdout
    assert "--verbose" in result.stdout


def test_ask_missing_docs_flag():
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "ask", "test question"],
        capture_output=True, text=True, env=_clean_env(),
    )
    assert result.returncode != 0
    assert "required" in result.stderr.lower() or "docs" in result.stderr.lower()


def test_ask_nonexistent_path(tmp_path):
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "ask", "test", "--docs", str(tmp_path / "missing")],
        capture_output=True, text=True, env=_clean_env(),
    )
    assert result.returncode != 0
    assert "does not exist" in result.stderr


def test_ask_empty_directory(tmp_path):
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "ask", "test", "--docs", str(tmp_path)],
        capture_output=True, text=True, env=_clean_env(),
    )
    assert result.returncode != 0
    assert "no supported documents" in result.stderr.lower()


def test_ask_unsupported_file(tmp_path):
    bad_file = tmp_path / "test.xyz"
    bad_file.write_text("test")
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "ask", "test", "--docs", str(bad_file)],
        capture_output=True, text=True, env=_clean_env(),
    )
    assert result.returncode != 0
    assert "unsupported" in result.stderr.lower()


def test_ask_requires_explicit_model_spec(tmp_path):
    doc = tmp_path / "test.txt"
    doc.write_text("Some content.")
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "ask", "summarize", "--docs", str(doc)],
        capture_output=True, text=True, timeout=10, env=_clean_env(),
    )
    assert result.returncode != 0
    assert "worker-model" in result.stderr


def test_cli_login_spec_has_no_api_key_preflight(tmp_path, monkeypatch):
    from src.cli import main

    doc = tmp_path / "test.txt"
    doc.write_text("Some content.")
    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr("src.providers.make_caller", lambda spec: object(), raising=False)
    monkeypatch.setattr(
        "src.loop.run_loop",
        lambda *args, **kwargs: {"answer": "offline answer", "metrics": {}},
        raising=False,
    )
    assert main([
        "ask", "summarize", "--docs", str(doc), "--worker-model", "codex-cli",
        "--output", str(tmp_path / "out"),
    ]) == 0


def test_setuptools_discovery_exposes_src_package():
    import tomllib
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    config = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    discovery = config["tool"]["setuptools"]["packages"]["find"]
    assert discovery["where"] == ["."]
    assert discovery["include"] == ["src*"]
    assert config["project"]["scripts"]["irys"] == "src.cli:main"
