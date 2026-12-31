from __future__ import annotations

import json
from hashlib import sha256
from pathlib import Path

import pytest

from src.evals import (
    EvalBatchIncomplete, EvalTask, LocalEvalAdapter, LoopEvalAdapter, run_eval_batch,
)
from src.models import Task


def _load_benchmark_module(relative_path: str):
    import importlib.util

    path = Path(__file__).resolve().parents[1] / "benchmarks" / relative_path
    spec = importlib.util.spec_from_file_location(f"builder_b_{path.stem}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class OfflineAdapter:
    name = "offline"

    def __init__(self, incomplete=False):
        self.incomplete = incomplete
        self.generation_seen = []
        self.judge_seen = []

    def load_tasks(self):
        return [
            EvalTask(
                f"task-{index}",
                Task(
                    id=f"task-{index}", instruction=f"answer {index}",
                    metadata={"title": f"Task {index}"},
                ),
                {"gold_answer": f"secret-{index}", "criteria": ["judge-only"]},
            )
            for index in range(2)
        ]

    def run_task(self, task: Task, output_dir: Path, **kwargs):
        self.generation_seen.append(task)
        assert "gold_answer" not in task.metadata
        assert "criteria" not in task.metadata
        if self.incomplete and task.id == "task-1":
            return {}
        (output_dir / "output").mkdir(exist_ok=True)
        (output_dir / "output" / "report.md").write_text(f"answer for {task.id}")
        return {"answer": f"answer for {task.id}"}

    def score_task(self, task: EvalTask, run_dir: Path, **kwargs):
        self.judge_seen.append(task.judge_data)
        return {
            "task_id": task.id, "score": 1, "max_score": 1, "all_pass": True,
            "n_criteria": 1, "n_passed": 1,
            "criteria_results": [{"verdict": "pass"}], "scorer_type": "offline",
        }


def test_offline_adapter_and_generation_judge_custody(tmp_path):
    adapter = OfflineAdapter()
    results = run_eval_batch(adapter, tmp_path / "batch", score=True)
    assert len(results) == 2
    assert len(adapter.generation_seen) == 2
    assert adapter.judge_seen == [
        {"gold_answer": "secret-0", "criteria": ["judge-only"]},
        {"gold_answer": "secret-1", "criteria": ["judge-only"]},
    ]
    assert (tmp_path / "batch" / "batch.json").is_file()


def test_incomplete_batch_replaces_stale_success_summary(tmp_path):
    batch = tmp_path / "batch"
    batch.mkdir()
    (batch / "batch.json").write_text(json.dumps({"status": "complete", "tasks": [{}]}))
    adapter = OfflineAdapter(incomplete=True)
    with pytest.raises(EvalBatchIncomplete, match="task-1"):
        run_eval_batch(adapter, batch)
    payload = json.loads((batch / "batch.json").read_text())
    assert payload["status"] == "incomplete"
    assert "task-1" in payload["errors"]
    assert len(list(batch.glob("task-1_*/error.json"))) == 1


def test_empty_batch_is_rejected(tmp_path):
    class EmptyAdapter(OfflineAdapter):
        def load_tasks(self):
            return []

    with pytest.raises(EvalBatchIncomplete, match="no tasks"):
        run_eval_batch(EmptyAdapter(), tmp_path / "empty")


@pytest.mark.parametrize("empty_score", [None, {}])
def test_empty_score_results_are_incomplete(tmp_path, empty_score):
    class EmptyScoreAdapter(OfflineAdapter):
        def score_task(self, task, run_dir, **kwargs):
            return empty_score

    batch = tmp_path / "batch"
    with pytest.raises(EvalBatchIncomplete, match="incomplete score"):
        run_eval_batch(EmptyScoreAdapter(), batch, score=True)
    assert json.loads((batch / "batch.json").read_text())["status"] == "incomplete"


def test_local_adapter_excludes_judge_files_and_metadata(tmp_path):
    root = tmp_path / "bench"
    task_dir = root / "tasks" / "t1"
    task_dir.mkdir(parents=True)
    (task_dir / "task.json").write_text(json.dumps({
        "instructions": "analyze",
        "criteria": [{"title": "judge only"}],
        "gold_answer": "secret",
    }))
    (task_dir / "source.txt").write_text("generation evidence")
    for name in ("rubric.json", "gold_answer.md", "judge_notes.json", "evaluation.json"):
        (task_dir / name).write_text("judge-only secret")
    tasks = LocalEvalAdapter(root).load_tasks()
    assert [document.name for document in tasks[0].generation.documents] == ["source.txt"]
    assert "criteria" not in tasks[0].generation.metadata
    assert "gold_answer" not in tasks[0].generation.metadata


def test_local_adapter_rejects_external_docs_unless_explicitly_allowed(tmp_path):
    root = tmp_path / "bench"
    task_dir = root / "tasks" / "t1"
    task_dir.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "source.txt").write_text("external evidence")
    task_json = task_dir / "task.json"
    task_json.write_text(json.dumps({
        "instructions": "analyze", "docs_path": str(outside),
    }))
    with pytest.raises(ValueError, match="escapes task_dir"):
        LocalEvalAdapter(root).load_tasks()
    task_json.write_text(json.dumps({
        "instructions": "analyze", "docs_path": str(outside),
        "allow_external_docs": True,
    }))
    tasks = LocalEvalAdapter(root).load_tasks()
    assert [document.name for document in tasks[0].generation.documents] == ["source.txt"]


@pytest.mark.parametrize("writes_receipt", [True, False])
def test_loop_adapter_separates_state_and_deliverables(tmp_path, monkeypatch, writes_receipt):
    captured = {}

    def fake_loop(task, worker, smart_caller=None, **kwargs):
        state_dir = kwargs["output_dir"]
        captured["state_dir"] = state_dir
        (state_dir / "loop").mkdir(parents=True)
        (state_dir / "loop" / "board_snapshot.json").write_text("internal")
        if writes_receipt:
            (state_dir / "loop" / "receipt.json").write_text('{"stop_reason": "complete"}')
            (state_dir / "loop" / "receipt.md").write_text("# Run receipt\n")
        report = state_dir / "report.md"
        report.write_text("submitted report")
        return {
            "answer": "submitted report", "files": {"report.md": str(report)},
            "receipt": {"stop_reason": "complete"}, "metrics": {},
        }

    monkeypatch.setattr("src.evals.adapters.run_loop", fake_loop)
    run_dir = tmp_path / "run"
    (run_dir / "output" / "stale").mkdir(parents=True)
    (run_dir / "output" / "stale.md").write_text("previous deliverable")
    (run_dir / "output" / "stale" / "nested.md").write_text("previous nested deliverable")
    result = LoopEvalAdapter().run_task(
        Task(id="generation-test", instruction="analyze", deliverables={"report": "report.md"}),
        run_dir,
        worker_model="offline",
        worker_caller=object(),
        smart_caller=object(),
    )
    assert captured["state_dir"] == run_dir / "state"
    assert (run_dir / "output" / "report.md").read_text() == "submitted report"
    assert result["files"] == {"report.md": str(run_dir / "output" / "report.md")}
    assert (run_dir / "state" / "loop" / "board_snapshot.json").is_file()
    # The loop is the one writer of receipts: the adapter neither adds nor changes one.
    receipts = {p.name: p.read_text() for p in (run_dir / "state" / "loop").glob("receipt.*")}
    assert receipts == ({"receipt.json": '{"stop_reason": "complete"}', "receipt.md": "# Run receipt\n"}
                        if writes_receipt else {})
    assert result["receipt"] == {"stop_reason": "complete"}
    assert not (run_dir / "state" / "receipt.json").exists()
    assert not (run_dir / "output" / "loop").exists()
    assert not (run_dir / "output" / "stale.md").exists()
    assert not (run_dir / "output" / "stale").exists()


def test_eval_task_output_directories_do_not_collide(tmp_path):
    class CollisionAdapter(OfflineAdapter):
        def load_tasks(self):
            return [
                EvalTask(task_id, Task(id=f"generation-{index}", instruction="answer"))
                for index, task_id in enumerate(("a/b", "a__b"))
            ]

    batch = tmp_path / "batch"
    run_eval_batch(CollisionAdapter(), batch)
    expected = {
        f"{task_id.replace('/', '__')}_{sha256(task_id.encode('utf-8')).hexdigest()[:8]}"
        for task_id in ("a/b", "a__b")
    }
    assert len(expected) == 2
    assert {path.name for path in batch.iterdir() if path.is_dir()} == expected


def test_eval_batch_rejects_error_score_payload(tmp_path):
    class ErrorScoreAdapter(OfflineAdapter):
        def score_task(self, task, run_dir, **kwargs):
            return {"error": "no score"}

    with pytest.raises(EvalBatchIncomplete, match="contains an error"):
        run_eval_batch(ErrorScoreAdapter(), tmp_path / "batch", score=True)


def test_deepresearch_never_publishes_partial_submission(tmp_path):
    drb = _load_benchmark_module("deepresearch/run_drb.py")

    tasks = [
        {"key": 1, "prompt": "one", "language": "en"},
        {"key": 2, "prompt": "two", "language": "en"},
    ]
    work = tmp_path / "work"
    done = work / "1"
    done.mkdir(parents=True)
    (done / "report.md").write_text("complete")
    (done / "metrics.json").write_text(json.dumps({"prompt_sha": drb._prompt_sha("one")}))
    bench = tmp_path / "bench"
    assert drb.emit_submission("drb1", bench, "candidate", tasks, work) == 1
    assert not (bench / "data/test_data/raw_data/candidate.jsonl").exists()


def test_deepresearch_incomplete_batch_exits_nonzero(tmp_path, monkeypatch):
    drb = _load_benchmark_module("deepresearch/run_drb.py")

    task = {"key": 1, "prompt": "one", "language": "en"}
    monkeypatch.setattr(drb, "load_tasks", lambda *args: [task])
    monkeypatch.setattr(drb, "is_done", lambda *args: False)
    monkeypatch.setattr(drb, "run_task", lambda *args: None)
    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    monkeypatch.setattr("sys.argv", [
        "run_drb.py", "--bench", "drb1", "--bench-root", str(tmp_path),
        "--name", "candidate", "--work-dir", str(tmp_path / "work"),
    ])
    with pytest.raises(SystemExit) as exit_info:
        drb.main()
    assert exit_info.value.code == 1


def test_delta_rejects_empty_and_incomplete_answer_sets():
    delta = _load_benchmark_module("delta/judge_delta.py")

    tasks = {"t1": {"task_id": "t1"}, "t2": {"task_id": "t2"}}
    with pytest.raises(ValueError, match="No DELTA answers"):
        delta.validate_answer_completeness([], tasks)
    with pytest.raises(ValueError, match="missing tasks: t2"):
        delta.validate_answer_completeness([{"task_id": "t1"}], tasks)
    delta.validate_answer_completeness([{"task_id": "t1"}], tasks, "t1")


def test_delta_resume_rejects_corrupt_score_entries(tmp_path):
    delta = _load_benchmark_module("delta/judge_delta.py")
    valid = {
        "task_id": "t1", "criteria_met": 1, "criteria_total": 1,
        "criteria_results": [{"criterion_id": "c1", "verdict": "PASS"}],
        "task_pass": True,
    }
    scores = tmp_path / "scores.jsonl"
    scores.write_text(json.dumps(valid) + "\n")
    assert delta.load_existing_scores(scores) == {"t1"}

    corrupt = {
        **valid, "task_id": "t2", "criteria_met": 0,
        "criteria_results": [{"criterion_id": "c1", "verdict": "FAIL"}],
        "task_pass": True,
    }
    scores.write_text(json.dumps(valid) + "\n" + json.dumps(corrupt) + "\n")
    with pytest.raises(ValueError, match="line 2.*task_pass"):
        delta.load_existing_scores(scores)

    scores.write_text(json.dumps({"task_id": "t1", "error": "no score"}) + "\n")
    with pytest.raises(ValueError, match="contains an error"):
        delta.load_existing_scores(scores)


def test_delta_rejects_zero_selected_criteria():
    delta = _load_benchmark_module("delta/judge_delta.py")

    with pytest.raises(ValueError, match="No criteria selected"):
        delta.score_answer(
            object(), {"task_id": "t1", "answer": "answer"},
            {"task_id": "t1", "criteria": []}, "offline-judge",
        )


def test_delta_resume_rejects_filtered_subset_on_full_run(tmp_path):
    delta = _load_benchmark_module("delta/judge_delta.py")
    tasks = {
        "t1": {
            "task_id": "t1",
            "criteria": [
                {"id": "c1", "type": "legal"},
                {"id": "c2", "type": "citation"},
            ],
        }
    }
    subset_score = {
        "task_id": "t1", "criteria_met": 1, "criteria_total": 1,
        "criteria_results": [{"criterion_id": "c1", "type": "legal", "verdict": "PASS"}],
        "task_pass": True,
    }
    scores = tmp_path / "scores.jsonl"
    scores.write_text(json.dumps(subset_score) + "\n")
    assert delta.load_existing_scores(scores, tasks, criteria_type="legal") == {"t1"}
    with pytest.raises(ValueError, match="expected criteria set"):
        delta.load_existing_scores(scores, tasks, criteria_type=None)


def test_runner_rerun_clears_stale_scores_json(tmp_path, monkeypatch):
    from src import runner
    from src.models import ModelResult

    task_dir = tmp_path / "suite" / "t1"
    docs_dir = task_dir / "documents"
    docs_dir.mkdir(parents=True)
    (docs_dir / "memo.txt").write_text("Fact: balance is 42.", encoding="utf-8")
    (task_dir / "task.json").write_text(
        json.dumps({"instructions": "Summarize.", "deliverables": {"main": "report.md"}}),
        encoding="utf-8",
    )
    out_root = tmp_path / "runs"
    stale_scores = out_root / "suite" / "t1" / "scores.json"
    stale_scores.parent.mkdir(parents=True)
    stale_scores.write_text(json.dumps({"score": 1, "max_score": 1}), encoding="utf-8")

    class _DummyCaller:
        supports_max_tokens = True
        supports_usage_accounting = True
        def complete(self, prompt, **kw):
            return ModelResult(text="{}", tokens_input=1, tokens_output=1, tokens_total=2, usage_known=True)

    monkeypatch.setattr(runner, "make_caller", lambda spec: _DummyCaller())
    monkeypatch.setattr(
        runner, "run_loop",
        lambda task, worker, **kw: {
            "answer": "Updated deliverable.",
            "files": {},
            "board": None,
            "citations": [],
            "metrics": {"iterations": 1, "tokens_input": 1, "tokens_output": 1, "tokens_total": 2, "usage_known": True, "cost_usd": None, "wall_seconds": 0.1},
            "receipt": {},
        },
    )
    res = runner.run_single_task(task_dir, out_root, worker_model="dummy")
    assert res.error is None
    assert not stale_scores.exists()

