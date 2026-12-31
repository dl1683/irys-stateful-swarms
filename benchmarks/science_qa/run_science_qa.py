#!/usr/bin/env python3
"""Science QA benchmark runner wired through `ScienceQAEvalAdapter` and `src/loop/`.

Evaluates a single-pass baseline vs. the unified `LoopEvalAdapter` (`src/loop/`)
on multi-document scientific reasoning tasks, reporting:
  - Accuracy (% of tasks passing unit-aware exact numeric scoring)
  - Token usage and wall-clock latency per task

Usage:
  SWARM_WORKER_MODEL=<model> python benchmarks/science_qa/run_science_qa.py --mode both
  python benchmarks/science_qa/run_science_qa.py --mock   # offline smoke test
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO_ROOT = ROOT.parent.parent
sys.path.insert(0, str(REPO_ROOT))

from src.evals import EvalTask, ScienceQAEvalAdapter
from src.evals.adapters import extract_science_quantities, match_science_target
from src.models import ModelResult
from src.providers import make_caller

TASKS_PATH = ROOT / "data" / "tasks.jsonl"
GOLD_PATH = ROOT / "data" / "gold.jsonl"


class _MockCaller:
    """Deterministic offline caller for harness CI/smoke testing."""

    def complete(self, prompt: str, *, max_tokens: int = 2048,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        text = (
            json.dumps({
                "answer": "mock",
                "entries": [],
                "signals": [],
                "observations": [],
                "sections": [{"title": "Answer", "content": "mock output"}],
                "done": True,
            })
            if json_mode
            else "mock output"
        )
        return ModelResult(
            text=text,
            tokens_input=120,
            tokens_output=30,
            tokens_total=150,
            model="mock",
            latency_ms=1.0,
        )


def score_answer(answer: str, expected: list[dict]) -> bool:
    """Check that every expected (value, unit, tol) target appears accurately."""
    quantities = extract_science_quantities(answer)
    return all(match_science_target(quantities, target) for target in expected)


def run_baseline(eval_task: EvalTask, adapter: ScienceQAEvalAdapter, caller, run_dir: Path) -> dict:
    docs_blob = "\n\n".join(
        f"### {d.name}\n{d.text}" for d in eval_task.generation.documents
    )
    prompt = (
        "Answer the scientific question accurately using ONLY the provided documents.\n\n"
        f"Documents:\n{docs_blob}\n\nQuestion: {eval_task.generation.instruction}"
    )
    t0 = time.time()
    res = caller.complete(prompt, max_tokens=1024, temperature=0.05, json_mode=False)
    elapsed = time.time() - t0
    score_res = adapter.score_task(eval_task, run_dir, result={"answer": res.text})
    return {
        "task_id": eval_task.id,
        "mode": "baseline",
        "passed": score_res["all_pass"],
        "score": score_res,
        "tokens_in": res.tokens_input,
        "tokens_out": res.tokens_output,
        "tokens_total": res.tokens_total,
        "wall_clock_s": elapsed,
        "answer": res.text,
    }


def run_loop_eval(
    eval_task: EvalTask,
    adapter: ScienceQAEvalAdapter,
    model_spec: str,
    caller,
    run_dir: Path,
) -> dict:
    run_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    generated = adapter.run_task(
        eval_task.generation,
        run_dir,
        worker_model=model_spec,
        worker_caller=caller,
        smart_caller=caller,
    )
    elapsed = time.time() - t0
    score_res = adapter.score_task(eval_task, run_dir, result=generated)
    metrics = generated.get("metrics") or {}
    tokens_in = int(metrics.get("tokens_input", 0))
    tokens_out = int(metrics.get("tokens_output", 0))
    tokens_total = int(metrics.get("tokens_total", tokens_in + tokens_out))
    return {
        "task_id": eval_task.id,
        "mode": "loop",
        "passed": score_res["all_pass"],
        "score": score_res,
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "tokens_total": tokens_total,
        "wall_clock_s": elapsed,
        "answer": generated.get("answer", ""),
    }


def summarize(rows: list[dict]) -> dict:
    n = max(1, len(rows))
    acc = sum(1 for r in rows if r["passed"]) / n
    total_tok = sum(r["tokens_total"] for r in rows)
    return {
        "n_tasks": len(rows),
        "accuracy": round(acc, 4),
        "tokens_per_task": round(total_tok / n, 1),
        "avg_wall_clock_s": round(sum(r["wall_clock_s"] for r in rows) / n, 2),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Run Science QA benchmark via ScienceQAEvalAdapter.")
    p.add_argument("--mode", choices=("baseline", "loop", "both"), default="both")
    p.add_argument("--model", default=None, help="Override SWARM_WORKER_MODEL")
    p.add_argument("--out", type=Path, default=ROOT / "results")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--mock", action="store_true", help="Run offline smoke test with mock caller")
    args = p.parse_args()

    adapter = ScienceQAEvalAdapter(ROOT)
    eval_tasks = adapter.load_tasks()
    if args.limit > 0:
        eval_tasks = eval_tasks[: args.limit]

    if args.mock:
        from src.evals import adapters as eval_adapters

        model_spec = "mock"
        caller = _MockCaller()
        eval_adapters.run_loop = lambda task, worker, smart_caller=None, config=None, output_dir=None: {
            "answer": "mock output",
            "metrics": {"tokens_input": 400, "tokens_output": 100, "tokens_total": 500},
        }
    else:
        model_spec = args.model or os.getenv("SWARM_WORKER_MODEL", "")
        if not model_spec:
            raise RuntimeError("Set --model or SWARM_WORKER_MODEL when running without --mock")
        caller = make_caller(model_spec)

    args.out.mkdir(parents=True, exist_ok=True)
    all_rows: list[dict] = []
    summary: dict[str, dict] = {}
    modes = ["baseline", "loop"] if args.mode == "both" else [args.mode]
    for mode in modes:
        mode_rows: list[dict] = []
        for eval_task in eval_tasks:
            run_dir = args.out / mode / eval_task.id
            res = (
                run_baseline(eval_task, adapter, caller, run_dir)
                if mode == "baseline"
                else run_loop_eval(eval_task, adapter, model_spec, caller, run_dir)
            )
            mode_rows.append(res)
            all_rows.append(res)
            summary[mode] = summarize(mode_rows)
            (args.out / "science_qa_answers.jsonl").write_text(
                "\n".join(json.dumps(r) for r in all_rows) + "\n", encoding="utf-8"
            )
            (args.out / "science_qa_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
            print(
                f"[{mode}] {eval_task.id}: pass={res['passed']} tokens={res['tokens_total']} ({res['wall_clock_s']:.1f}s)",
                flush=True,
            )

    print("\nSummary:", json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
