from __future__ import annotations

from types import SimpleNamespace

import pytest

from src.scoring import LLMJudgeScorer, extract_artifact_text, parse_judge_verdict


def test_docx_extraction_includes_paragraphs_and_tables(tmp_path):
    from docx import Document

    path = tmp_path / "report.docx"
    document = Document()
    document.add_paragraph("before table")
    table = document.add_table(rows=1, cols=2)
    table.cell(0, 0).text = "table left"
    table.cell(0, 1).text = "table right"
    nested = table.cell(0, 0).add_table(rows=1, cols=1)
    nested.cell(0, 0).text = "nested table evidence"
    document.add_paragraph("after table")
    document.save(path)
    text = extract_artifact_text(path)
    assert "table left" in text
    assert "table right" in text
    assert "nested table evidence" in text
    assert text.index("before table") < text.index("Table 1") < text.index("after table")


def test_xlsx_extraction_includes_every_sheet_and_untruncated_text(tmp_path):
    from openpyxl import Workbook

    path = tmp_path / "report.xlsx"
    workbook = Workbook()
    workbook.active.title = "First"
    workbook.active["A1"] = "first sheet evidence"
    second = workbook.create_sheet("Second")
    second["B2"] = "second sheet evidence"
    workbook.save(path)
    text = extract_artifact_text(path)
    assert "first sheet evidence" in text
    assert "second sheet evidence" in text


def test_text_extraction_is_not_truncated(tmp_path):
    path = tmp_path / "report.md"
    path.write_text("start" + "x" * 60_000 + "tail-marker")
    text = extract_artifact_text(path)
    assert len(text) > 60_000
    assert text.endswith("tail-marker")


def test_judge_uses_complete_and_extracts_all_artifacts(tmp_path, monkeypatch):
    from docx import Document

    output = tmp_path / "output"
    output.mkdir()
    document = Document()
    document.add_paragraph("body text")
    table = document.add_table(rows=1, cols=1)
    table.cell(0, 0).text = "cell evidence"
    document.save(output / "report.docx")
    (output / "notes.md").write_text("y" * 55_000 + "full-text-tail")
    prompts = []

    class Caller:
        def complete(self, prompt, **kwargs):
            prompts.append((prompt, kwargs))
            return SimpleNamespace(text="PASS\ncomplete evidence")

    monkeypatch.setattr("src.providers.make_caller", lambda spec: Caller(), raising=False)
    result = LLMJudgeScorer("offline-judge").score_task(
        {"criteria": [{"title": "complete", "description": "all evidence"}]}, tmp_path
    )
    assert result.all_pass
    prompt, kwargs = prompts[0]
    assert "cell evidence" in prompt
    assert "full-text-tail" in prompt
    assert kwargs["json_mode"] is False


def test_judge_api_error_propagates(tmp_path, monkeypatch):
    output = tmp_path / "output"
    output.mkdir()
    (output / "report.md").write_text("answer")

    class Caller:
        def complete(self, *args, **kwargs):
            raise RuntimeError("judge unavailable")

    monkeypatch.setattr("src.providers.make_caller", lambda spec: Caller(), raising=False)
    with pytest.raises(RuntimeError, match="judge unavailable"):
        LLMJudgeScorer("offline-judge").score_task(
            {"criteria": [{"title": "criterion"}]}, tmp_path
        )


def test_verdict_requires_exact_first_line():
    assert parse_judge_verdict("PASS\nreason") == ("pass", "reason")
    assert parse_judge_verdict("FAIL") == ("fail", "")
    with pytest.raises(ValueError):
        parse_judge_verdict("PASS because the answer is adequate")
    with pytest.raises(ValueError):
        parse_judge_verdict("pass")


def test_score_command_returns_nonzero_on_judge_error(tmp_path, monkeypatch):
    import json
    from src.cli import main

    bench = tmp_path / "bench"
    task_dir = bench / "tasks" / "t1"
    task_dir.mkdir(parents=True)
    (task_dir / "task.json").write_text(json.dumps({"scorer": "llm_judge"}))
    results = tmp_path / "results"
    run_dir = results / "t1"
    (run_dir / "output").mkdir(parents=True)
    (run_dir / "output" / "answer.md").write_text("answer")
    (run_dir / "status.json").write_text(json.dumps({"task_id": "t1", "status": "completed"}))
    (results / "manifest.json").write_text(json.dumps({
        "sources": [{"name": "local", "type": "local", "root": str(bench)}],
        "tasks": [{"task_id": "t1", "source": "local"}],
    }))

    class BrokenScorer:
        def score_task(self, *args, **kwargs):
            raise RuntimeError("judge failed")

    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    monkeypatch.setattr("src.scoring.create_scorer", lambda *args, **kwargs: BrokenScorer())
    assert main(["score", str(results)]) == 1
    assert not (run_dir / "scores.json").exists()


def test_score_command_rejects_invalid_fresh_score(tmp_path, monkeypatch):
    import json
    from src.cli import main
    from src.scoring import ScoreResult

    bench = tmp_path / "bench"
    task_dir = bench / "tasks" / "t1"
    task_dir.mkdir(parents=True)
    (task_dir / "task.json").write_text(json.dumps({"scorer": "llm_judge"}))
    results = tmp_path / "results"
    run_dir = results / "t1"
    (run_dir / "output").mkdir(parents=True)
    (run_dir / "status.json").write_text(json.dumps({
        "task_id": "t1", "status": "completed",
    }))
    (results / "manifest.json").write_text(json.dumps({
        "sources": [{"name": "local", "type": "local", "root": str(bench)}],
        "tasks": [{"task_id": "t1", "source": "local"}],
    }))

    class InvalidScorer:
        def score_task(self, *args, **kwargs):
            return ScoreResult(
                score=0, max_score=1, all_pass=True, n_criteria=1, n_passed=0,
                criteria_results=[{"verdict": "fail"}], scorer_type="test",
            )

    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    monkeypatch.setattr("src.scoring.create_scorer", lambda *args, **kwargs: InvalidScorer())
    assert main(["score", str(results)]) == 1
    assert not (run_dir / "scores.json").exists()


def test_score_command_rejects_zero_tasks(tmp_path, monkeypatch, capsys):
    import json
    from src.cli import main

    results = tmp_path / "results"
    results.mkdir()
    (results / "manifest.json").write_text(json.dumps({"sources": [], "tasks": []}))
    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    assert main(["score", str(results)]) == 1
    assert "no completed tasks" in capsys.readouterr().err


def test_judge_never_ingests_internal_state(tmp_path, monkeypatch):
    output = tmp_path / "output"
    (output / "loop").mkdir(parents=True)
    (output / "state").mkdir()
    (output / "report.md").write_text("submitted deliverable")
    (output / "loop" / "snapshot.json").write_text("loop-secret")
    (output / "state" / "board.json").write_text("state-secret")
    (output / "blackboard_final.json").write_text("blackboard-secret")
    (output / "board_snapshot_1.json").write_text("snapshot-secret")
    (output / "synthesis_packet_1.json").write_text("packet-secret")
    (tmp_path / "state").mkdir()
    (tmp_path / "state" / "board_iter_1.json").write_text("external-state-secret")
    prompts = []

    class Caller:
        def complete(self, prompt, **kwargs):
            prompts.append(prompt)
            return SimpleNamespace(text="PASS\nsubmitted only")

    monkeypatch.setattr("src.providers.make_caller", lambda spec: Caller(), raising=False)
    result = LLMJudgeScorer("offline-judge").score_task(
        {"criteria": [{"title": "custody"}]}, tmp_path
    )
    assert result.all_pass
    assert "submitted deliverable" in prompts[0]
    for secret in (
        "loop-secret", "state-secret", "blackboard-secret", "snapshot-secret",
        "packet-secret", "external-state-secret",
    ):
        assert secret not in prompts[0]


@pytest.mark.parametrize(
    "contents", ["not json", "{}", "null", "[]", "{\"error\": \"no score\"}"]
)
def test_score_command_rejects_malformed_existing_scores(
    tmp_path, monkeypatch, contents
):
    import json
    from src.cli import main

    bench = tmp_path / "bench"
    task_dir = bench / "tasks" / "t1"
    task_dir.mkdir(parents=True)
    (task_dir / "task.json").write_text(json.dumps({"scorer": "llm_judge"}))
    results = tmp_path / "results"
    run_dir = results / "t1"
    (run_dir / "output").mkdir(parents=True)
    (run_dir / "output" / "answer.md").write_text("answer")
    (run_dir / "status.json").write_text(json.dumps({"task_id": "t1", "status": "completed"}))
    (run_dir / "scores.json").write_text(contents)
    (results / "manifest.json").write_text(json.dumps({
        "sources": [{"name": "local", "type": "local", "root": str(bench)}],
        "tasks": [{"task_id": "t1", "source": "local"}],
    }))
    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    assert main(["score", str(results)]) == 1
    assert (run_dir / "scores.json").read_text() == contents
