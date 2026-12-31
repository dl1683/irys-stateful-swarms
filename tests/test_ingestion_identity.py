"""Documents are identified by their corpus-relative path."""
import hashlib
import os
from pathlib import Path

import pytest

import src.ingestion as ingestion
from src.ingestion import discover_documents, ingest_directory
from src.loop.actions import _ingest_claims, _run_verify
from src.loop.hydration import build_evidence_context
from src.loop.state import Board, Source


def _corpus(root):
    for folder, text in (("a", "Alpha fee is 40 dollars."), ("b", "Beta fee is 70 dollars.")):
        (root / folder).mkdir(parents=True)
        (root / folder / "terms.txt").write_text(text, encoding="utf-8")
    return root


@pytest.mark.parametrize("lazy", [False, True])
def test_same_file_name_in_two_folders_stays_two_documents(tmp_path, lazy):
    docs = ingest_directory(_corpus(tmp_path), lazy=lazy)
    assert [d.name for d in docs] == ["a/terms.txt", "b/terms.txt"]
    assert [d.id for d in docs] == [
        f"doc_{hashlib.sha256(d.name.encode()).hexdigest()[:12]}" for d in docs]
    assert [d.text for d in docs] == ["Alpha fee is 40 dollars.", "Beta fee is 70 dollars."]


def test_eager_and_lazy_agree_and_do_not_depend_on_the_mount_point(tmp_path):
    first = ingest_directory(_corpus(tmp_path / "x"), lazy=False)
    second = ingest_directory(_corpus(tmp_path / "elsewhere" / "y"), lazy=True)
    assert [(d.id, d.name) for d in first] == [(d.id, d.name) for d in second]


def test_lazy_documents_are_not_read_until_needed(tmp_path, monkeypatch):
    reads = []
    real = ingestion.read_text
    monkeypatch.setattr(ingestion, "read_text", lambda p: reads.append(p.name) or real(p))
    docs = ingest_directory(_corpus(tmp_path), lazy=True)
    assert reads == []
    docs[0].text, docs[0].text
    assert reads == ["terms.txt"]


def test_task_folder_documents_use_paths_relative_to_the_corpus(tmp_path):
    _corpus(tmp_path / "documents")
    assert [d.name for d in discover_documents(tmp_path)] == ["a/terms.txt", "b/terms.txt"]


def test_claims_hydration_and_verification_use_the_right_twin(tmp_path):
    board = Board(instruction="x")
    for d in ingest_directory(_corpus(tmp_path)):
        # Same visible name on purpose: only the id tells them apart.
        board.add_source(Source(id=d.id, name="terms.txt", path=d.name, _doc=d))
    beta = board.sources[1]
    _ingest_claims({"claims": [{"content": "Beta fee is 70 dollars", "evidence": "Beta fee is 70 dollars",
                                "section": "whole document"}]},
                   board, source=beta, created_by="read", span_text=beta.text())
    claim = board.claims[0]
    assert claim.source_id == beta.id and board.source_of(claim) is beta

    context, _ = build_evidence_context(board, [claim])
    assert "Beta fee" in context and "Alpha fee" not in context

    prompts = []

    class Caller:
        def complete(self, prompt, **kwargs):
            prompts.append(prompt)
            raise RuntimeError("the prompt is all this test needs")

    with pytest.raises(RuntimeError):
        _run_verify({"claim_ids": [claim.id]}, board, Caller())
    assert "Beta fee" in prompts[0] and "Alpha fee" not in prompts[0]

    restored = Board.from_dict(board.to_dict(), strict=True)
    assert restored.source_of(restored.claims[0]).path == "b/terms.txt"


# --- what a judge uses never reaches generation ---------------------------------

EVAL_FILES = ("task.json", "instruction.md", "status.json", "scores.json", "batch.json", "rubric.json", "Rubric_v2.md",
              "gold.md", "my-gold-answers.json", "criteria.json", "judge_notes.md", "score_report.json",
              "eval_set.json", "evaluation.json", "ground_truth.json", "Ground Truth.md", "answer-key.txt")


def _write(folder, *names):
    folder.mkdir(parents=True, exist_ok=True)
    for name in names:
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(f"text of {name}", encoding="utf-8")


def _names(documents):
    return [d.name for d in documents]


@pytest.mark.parametrize("subdir", ["", "documents", "docs"])
def test_evaluation_files_are_never_ingested(tmp_path, subdir, caplog):
    _write(tmp_path / subdir, "terms.txt", *EVAL_FILES)
    if subdir:
        _write(tmp_path, "rubric.json")
        _write(tmp_path / subdir, "gold/a.txt", "deep/rubric.json", "deep/ok.txt")
    assert _names(discover_documents(tmp_path)) == (["deep/ok.txt", "terms.txt"] if subdir else ["terms.txt"])
    assert "rubric.json" in caplog.text  # never silently


def test_evaluation_files_are_excluded_from_a_declared_path(tmp_path):
    _write(tmp_path, "terms.txt", "rubric.json", "gold.md", "files/rubric.md", "files/ok.md", "gold/ok.txt")
    assert _names(discover_documents(tmp_path, ".")) == ["files/ok.md", "terms.txt"]
    assert _names(discover_documents(tmp_path, "files")) == ["ok.md"]
    for path in ("rubric.json", "gold.md", "gold", "files/rubric.md"):
        with pytest.raises(ValueError, match="evaluation material"):
            discover_documents(tmp_path, path)


def test_source_documents_that_only_mention_such_a_word_are_kept(tmp_path, monkeypatch):
    kept = ["golden-gate-lease.docx", "judge-smith-order.pdf", "rafi-goldstein.eml", "selection-criteria.xlsx"]
    _write(tmp_path / "documents", *kept, "rubric.docx", "gold_answer.pdf")
    monkeypatch.setattr(ingestion, "_READERS", {})
    assert _names(discover_documents(tmp_path)) == kept


@pytest.mark.parametrize("subdir", ["", "documents"])
@pytest.mark.parametrize("name", [
    "scoring_report.json", "reference_answer.md", "rubric_v2/notes.md", "gold_answers_v2/a.json", "rubric.docx",
    "match_criteria.json", "ground_truth.txt", "answer_key.md", "judge_only.json", "goldAnswers.json",
    "my_golden_set.json", "scores2.json"])
def test_judge_only_names_are_blocked(tmp_path, monkeypatch, subdir, name):
    monkeypatch.setattr(ingestion, "_READERS", {})
    _write(tmp_path / subdir, name, "terms.txt")
    assert ingestion._is_eval_file(Path(name), declared=True) and ingestion._is_eval_file(Path(name), declared=False)
    assert _names(discover_documents(tmp_path)) == ["terms.txt"]


@pytest.mark.parametrize("subdir", ["", "documents"])
@pytest.mark.parametrize("name", [
    "Goldstein.md", "rafi-goldstein-memo.docx", "judge-volkova-standing-order.docx", "selection-criteria.docx"])
def test_names_that_only_resemble_judge_material_are_ingested(tmp_path, monkeypatch, subdir, name):
    monkeypatch.setattr(ingestion, "_READERS", {})
    _write(tmp_path / subdir, name)
    assert _names(discover_documents(tmp_path)) == [name]


def test_documents_outside_the_task_folder_need_permission(tmp_path):
    task, outside = tmp_path / "task", tmp_path / "outside"
    _write(task, "terms.txt")
    _write(outside, "a.txt", "rubric.json")
    for path in (str(outside), "../outside", "../outside/a.txt"):
        with pytest.raises(ValueError, match="escapes task_dir"):
            discover_documents(task, path)
    assert _names(discover_documents(task, "../outside", allow_external_docs=True)) == ["a.txt"]
    with pytest.raises(ValueError, match="evaluation material"):
        discover_documents(task, "../outside/rubric.json", allow_external_docs=True)


def test_links_do_not_lead_to_hidden_material(tmp_path):
    task = tmp_path / "task"
    _write(task, "rubric.json", "documents/ok.txt")
    _write(tmp_path, "secret.txt")
    try:
        (task / "documents" / "harmless.txt").symlink_to(task / "rubric.json")
        (task / "documents" / "notes.txt").symlink_to(tmp_path / "secret.txt")
    except OSError:
        pytest.skip("this account may not create links")
    assert _names(discover_documents(task)) == ["ok.txt"]


@pytest.mark.skipif(os.name != "nt", reason="junctions exist on Windows only")
def test_junctions_do_not_lead_to_hidden_material(tmp_path):
    from _winapi import CreateJunction  # needs no privilege, unlike a symbolic link
    task = tmp_path / "task"
    _write(task, "documents/ok.txt", "gold/a.txt")
    _write(tmp_path / "outside", "b.txt")
    CreateJunction(str(tmp_path / "outside"), str(task / "documents" / "more"))
    CreateJunction(str(task / "gold"), str(task / "documents" / "harmless"))
    assert _names(discover_documents(task)) == ["ok.txt"]
    CreateJunction(str(tmp_path / "outside"), str(task / "linked"))
    with pytest.raises(ValueError, match="escapes task_dir"):
        discover_documents(task, "linked")
    CreateJunction(str(tmp_path / "outside"), str(task / "source_documents"))
    with pytest.raises(ValueError, match="leads out of the task folder"):
        discover_documents(task)
