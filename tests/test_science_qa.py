"""Tests for the Science QA benchmark harness."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from benchmarks.science_qa.run_science_qa import (
    TASKS_PATH,
    compute_cost_usd,
    make_caller,
    run_baseline,
    run_irys_swarm,
    score_answer,
    summarize,
)


def test_tasks_jsonl_valid():
    rows = [json.loads(line) for line in TASKS_PATH.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(rows) >= 8
    for r in rows:
        assert "task_id" in r and "question" in r and "docs" in r and "expected_patterns" in r
        assert len(r["docs"]) >= 2


def test_score_answer_and_cost():
    assert score_answer("Carnot = 78.6%, Combined = 59.4%", ["78.6", "59.4"])
    assert not score_answer("Carnot = 78.6%", ["78.6", "59.4"])
    assert compute_cost_usd("gemini-3.1-flash-lite", 1_000_000, 1_000_000) == 1.75


def test_mock_baseline_and_swarm(tmp_path):
    row = json.loads(TASKS_PATH.read_text(encoding="utf-8").splitlines()[0])
    caller = make_caller("gemini-3.1-flash-lite", mock=True)
    b = run_baseline(row, caller, "gemini-3.1-flash-lite")
    s = run_irys_swarm(row, caller, "gemini-3.1-flash-lite", tmp_path)
    assert b["mode"] == "baseline" and s["mode"] == "swarm"
    assert s["tokens_in"] > 0 and s["cost_usd"] > 0
    summary = summarize([b, s])
    assert summary["n_tasks"] == 2
