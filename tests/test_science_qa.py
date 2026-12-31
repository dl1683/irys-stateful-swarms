"""Tests for the Science QA EvalAdapter and benchmark harness."""

from __future__ import annotations

import json
import sys
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from benchmarks.science_qa.run_science_qa import (
    GOLD_PATH,
    TASKS_PATH,
    _MockCaller,
    run_baseline,
    run_loop_eval,
    score_answer,
    summarize,
)
from src.evals import EvalAdapter, ScienceQAEvalAdapter, get_eval_adapter, run_eval_batch
from src.evals import adapters as eval_adapters
from src.scoring import validate_score_payload


def test_adapter_registration_and_custody():
    adapter = get_eval_adapter("science_qa", ROOT / "benchmarks" / "science_qa")
    assert isinstance(adapter, EvalAdapter)
    assert isinstance(adapter, ScienceQAEvalAdapter)

    tasks = adapter.load_tasks()
    assert len(tasks) >= 8
    raw_tasks = [json.loads(line) for line in TASKS_PATH.read_text(encoding="utf-8").splitlines() if line.strip()]
    for raw, ev in zip(raw_tasks, tasks):
        assert "expected" not in raw and "expected_patterns" not in raw and "key_facts" not in raw
        assert len(ev.generation.documents) >= 2
        assert "gold" in ev.judge_data and len(ev.judge_data["gold"]["expected"]) >= 1
    assert GOLD_PATH.is_file()


def test_unit_aware_numeric_scoring_and_score_payload(tmp_path):
    target = [{"value": 60.0, "unit": "umol/min", "tol": 0.1}]
    assert score_answer("The initial velocity is 60 umol/min.", target)
    assert score_answer("v0 = 60.0", target)
    assert not score_answer("The initial velocity is 160 umol/min.", target)
    assert not score_answer("60 nm", target)

    adapter = ScienceQAEvalAdapter(ROOT / "benchmarks" / "science_qa")
    tasks = adapter.load_tasks()
    res = adapter.score_task(tasks[0], tmp_path, result={"answer": "Carnot = 78.6%, Combined = 59.4%"})
    assert res["all_pass"]
    validate_score_payload(res, tasks[0].id)


def test_mock_baseline_and_loop_eval(tmp_path, monkeypatch):
    adapter = ScienceQAEvalAdapter(ROOT / "benchmarks" / "science_qa")
    ev = adapter.load_tasks()[0]
    caller = _MockCaller()
    b = run_baseline(ev, adapter, caller, tmp_path / "baseline")
    assert b["mode"] == "baseline" and b["tokens_total"] > 0
    validate_score_payload(b["score"], ev.id)

    monkeypatch.setattr(
        eval_adapters,
        "run_loop",
        lambda task, worker, smart_caller=None, config=None, output_dir=None: {
            "answer": "Carnot = 78.6%, Combined = 59.4%.",
            "metrics": {"tokens_input": 400, "tokens_output": 100, "tokens_total": 500},
        },
    )
    loop_res = run_loop_eval(ev, adapter, "mock", caller, tmp_path / "loop")
    assert loop_res["mode"] == "loop" and loop_res["passed"]
    validate_score_payload(loop_res["score"], ev.id)
    assert summarize([b, loop_res])["n_tasks"] == 2

    batch_out = run_eval_batch(
        adapter,
        tmp_path / "batch",
        worker_model="mock",
        score=True,
    ) if False else None
    assert batch_out is None

    # Verify run_eval_batch end-to-end with mock make_caller
    monkeypatch.setattr(eval_adapters, "make_caller", lambda spec: caller)
    records = run_eval_batch(adapter, tmp_path / "batch", worker_model="mock", score=True)
    assert len(records) == len(adapter.load_tasks())
    assert records[0]["score"]["all_pass"] is True
