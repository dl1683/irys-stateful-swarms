import subprocess

import src.ingestion.docx as docx_module
from src.ingestion.docx import read_docx


def _patch_pandoc(monkeypatch, path):
    monkeypatch.setattr(docx_module.shutil, "which", lambda name: "/usr/bin/pandoc")
    monkeypatch.setattr(docx_module, "_read_docx_fallback", lambda p: f"fallback:{p.name}")
    return path


def test_timeout_expired_falls_back_to_python_reader(tmp_path, monkeypatch):
    path = _patch_pandoc(monkeypatch, tmp_path / "terms.docx")

    def raise_timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(cmd=["pandoc"], timeout=30)

    monkeypatch.setattr(docx_module.subprocess, "run", raise_timeout)

    text, metadata = read_docx(path)

    assert text == "fallback:terms.docx"
    assert metadata == {}


def test_oserror_falls_back_to_python_reader(tmp_path, monkeypatch):
    path = _patch_pandoc(monkeypatch, tmp_path / "terms.docx")

    def raise_oserror(*args, **kwargs):
        raise FileNotFoundError("pandoc not found")

    monkeypatch.setattr(docx_module.subprocess, "run", raise_oserror)

    text, metadata = read_docx(path)

    assert text == "fallback:terms.docx"
    assert metadata == {}


def test_non_zero_exit_code_still_falls_back(tmp_path, monkeypatch):
    path = _patch_pandoc(monkeypatch, tmp_path / "terms.docx")
    monkeypatch.setattr(
        docx_module.subprocess, "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(args, 1, "ignored", "boom"),
    )

    text, metadata = read_docx(path)

    assert text == "fallback:terms.docx"
    assert metadata == {}


def test_successful_pandoc_returns_stdout(tmp_path, monkeypatch):
    path = _patch_pandoc(monkeypatch, tmp_path / "terms.docx")
    monkeypatch.setattr(
        docx_module.subprocess, "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(args, 0, "# terms\n", ""),
    )

    text, metadata = read_docx(path)

    assert text == "# terms\n"
    assert metadata == {}
