"""Deliverable writing: each declared file gets its own content."""
import json

import openpyxl
import pytest
from docx import Document as DocxDocument

from src.loop import LoopConfig, run_loop
from src.models import Document, ModelResult, Task
from src.runner import _content_for_file, _deliverables_for_task, _write_deliverables

WORKBOOK = "# Sheet: Calculations\n| Item | Value |\n| --- | --- |\n| EBITDA | 58.2 |"


def test_write_deliverables_uses_file_specific_content(tmp_path):
    texts = {"memo.docx": "memo specific text", "model.xlsx": WORKBOOK}
    files = _write_deliverables(texts, {"memo": "memo.docx", "model": "model.xlsx"}, tmp_path)

    assert sorted(files) == ["memo.docx", "model.xlsx"]
    assert _content_for_file(texts, "memo.docx") == "memo specific text"
    ws = openpyxl.load_workbook(tmp_path / "model.xlsx")["Calculations"]
    assert ws["A1"].value == "Item"
    assert ws["B2"].value == "58.2"


def test_content_for_file_missing_key_raises_instead_of_concatenating():
    with pytest.raises(KeyError) as exc:
        _content_for_file({"memo.docx": "MEMO_ONLY", "model.xlsx": "MODEL_ONLY"}, "missing.xlsx")
    assert "missing.xlsx" in str(exc.value) and "memo.docx" in str(exc.value)


def test_criteria_only_deliverables_are_not_used_for_generation():
    task_data = {"criteria": [{"deliverables": ["memo.docx"]},
                              {"deliverables": ["model.xlsx", "memo.docx"]}]}
    assert _deliverables_for_task(task_data) == {}


class LoopCaller:
    """Answers every step of a whole run: one read, one analysis, two files."""

    supports_max_tokens = True
    supports_usage_accounting = True

    def __init__(self):
        self.controller_calls = 0

    def complete(self, prompt, *, max_tokens=8192, temperature=0.05, json_mode=True):
        return ModelResult(text=self._answer(prompt, json_mode), tokens_input=10, tokens_output=5,
                           tokens_total=15, usage_known=True, model="fake")

    def _answer(self, prompt, json_mode):
        if not json_mode:
            name = "memo" if "memo.docx" in prompt else "table"
            if name == "memo":
                return "Fees are 40 dollars (Source: a/terms.txt, 1)."
            return "## Sheet: Fees\n| Item | Fee |\n|---|---|\n| Base | 40 |"
        if "controller of an investigation" in prompt:
            self.controller_calls += 1
            if self.controller_calls == 1:
                source = next(line.split()[0] for line in prompt.splitlines() if "a/terms.txt" in line
                              and line.startswith("doc_"))
                return json.dumps({"actions": [{"kind": "read", "source_id": source, "target_ids": ["t1"]}]})
            return json.dumps({"target_updates": [{"target_id": "t1", "status": "closed", "reason": "found"}],
                               "converge": True, "converge_reason": "answered"})
        if "extracting evidence" in prompt:
            return json.dumps({"claims": [{"kind": "observation", "content": "The fee is 40 dollars",
                                           "evidence": "The fee is 40 dollars", "section": "1"}]})
        if '"bindings"' in prompt:
            return json.dumps({"bindings": [{"claim_id": "c1", "target_ids": ["t1"]}]})
        if '"sections"' in prompt:
            section = {"title": "Fees", "target_ids": ["t1"], "guidance": "short"}
            return json.dumps({"files": [
                {"filename": "memo.docx", "form": "memo", "sections": [section]},
                {"filename": "data/fees.xlsx", "form": "workbook", "sections": [section]}]})
        if '"targets"' in prompt:
            return json.dumps({"targets": [{"need": "What is the fee?", "materiality": "critical"}]})
        return "{}"


def test_whole_run_writes_every_declared_file(tmp_path):
    documents = [Document(id="doc_a", name="a/terms.txt", text="1. The fee is 40 dollars.", size_bytes=25),
                 Document(id="doc_b", name="b/terms.txt", text="1. Nothing here.", size_bytes=16)]
    task = Task(id="t", instruction="Report the fee.", documents=documents,
                deliverables={"memo": "memo.docx", "table": "data/fees.xlsx"})
    result = run_loop(task, LoopCaller(), config=LoopConfig(max_iterations=4), output_dir=tmp_path)

    assert result["files"] == {"memo.docx": str(tmp_path / "memo.docx"),
                               "data/fees.xlsx": str(tmp_path / "data/fees.xlsx")}
    memo = "\n".join(p.text for p in DocxDocument(result["files"]["memo.docx"]).paragraphs)
    assert "Fees are 40 dollars" in memo and "Sheet:" not in memo
    sheet = openpyxl.load_workbook(result["files"]["data/fees.xlsx"])["Fees"]
    assert sheet["B2"].value == "40"
    assert "# memo.docx" in result["answer"] and "# data/fees.xlsx" in result["answer"]

    board = result["board"]
    claim = board.claims[0]
    assert (claim.source_id, claim.source_doc) == ("doc_a", "a/terms.txt")
    assert board.stop_reason.startswith("converged")
    metrics = result["metrics"]
    assert metrics["usage_known"] and metrics["tokens_total"] == metrics["tokens_input"] + metrics["tokens_output"] > 0
    assert metrics["cost_usd"] is None  # no price was given
    assert (tmp_path / "loop" / "final_state.json").exists()
