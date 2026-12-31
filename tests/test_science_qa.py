"""Tests for the Science QA benchmark harness."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from benchmarks.science_qa.run_science_qa import (
    GOLD_PATH,
    TASKS_PATH,
    load_tasks_and_gold,
    make_caller,
    run_baseline,
    run_irys_swarm,
    score_answer,
    summarize,
)


def test_tasks_and_gold_custody():
    tasks, gold_by_id = load_tasks_and_gold(TASKS_PATH, GOLD_PATH)
    assert len(tasks) >= 8
    for r in tasks:
        assert "task_id" in r and "question" in r and "docs" in r
        assert "expected" not in r and "expected_patterns" not in r and "key_facts" not in r
        assert len(r["docs"]) >= 2
        assert r["task_id"] in gold_by_id
        assert len(gold_by_id[r["task_id"]]["expected"]) >= 1


def test_unit_aware_numeric_scoring():
    target = [{"value": 60.0, "unit": "umol/min", "tol": 0.1}]
    assert score_answer("The initial velocity is 60 umol/min.", target)
    assert score_answer("v0 = 60.0", target)
    assert not score_answer("The initial velocity is 160 umol/min.", target)
    assert not score_answer("60 nm", target)

    multi = [{"value": 78.6, "unit": "%", "tol": 0.1}, {"value": 59.4, "unit": "%", "tol": 0.1}]
    assert score_answer("Carnot = 78.6%, Combined = 59.4%", multi)
    assert not score_answer("Carnot = 78.6%", multi)


def test_mock_baseline_and_swarm(tmp_path):
    tasks, gold_by_id = load_tasks_and_gold(TASKS_PATH, GOLD_PATH)
    row = tasks[0]
    gold = gold_by_id[row["task_id"]]
    caller = make_caller(mock=True)
    b = run_baseline(row, gold, caller)
    s = run_irys_swarm(row, gold, caller, tmp_path)
    assert b["mode"] == "baseline" and s["mode"] == "swarm"
    assert s["tokens_in"] > 0 and s["tokens_total"] > 0
    summary = summarize([b, s])
    assert summary["n_tasks"] == 2
