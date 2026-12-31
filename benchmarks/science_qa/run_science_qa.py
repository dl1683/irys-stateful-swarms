#!/usr/bin/env python3
"""Science QA benchmark harness for irys stateful swarms.

Evaluates a single-pass baseline vs. Irys stateful swarm on multi-document
scientific reasoning tasks using the repo's configured model caller, reporting:
  - Accuracy (% of tasks matching unit-aware exact numeric targets)
  - Token usage and wall-clock latency per task

Usage:
  SWARM_WORKER_MODEL=<model> python benchmarks/science_qa/run_science_qa.py --mode both
  python benchmarks/science_qa/run_science_qa.py --mock   # offline smoke test
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO_ROOT = ROOT.parent.parent
sys.path.insert(0, str(REPO_ROOT))

from src.swarm import run_swarm
from src.swarm.models import Document, ModelResult, Task

TASKS_PATH = ROOT / "data" / "tasks.jsonl"
GOLD_PATH = ROOT / "data" / "gold.jsonl"

# Match standalone numeric quantities with optional adjacent unit token.
# Prevents substring false positives (e.g. 60 matching 160).
_NUM_UNIT_RE = re.compile(
    r"(?<![A-Za-z0-9_.])(-?\d+(?:\.\d+)?)\s*(%|umol/min|ppm|nm|x|K)?(?![A-Za-z0-9_.])",
    re.IGNORECASE,
)


def make_caller(model: str | None = None, mock: bool = False):
    if mock:
        return _MockCaller()
    target = model or os.getenv("SWARM_WORKER_MODEL", "")
    if not target:
        raise RuntimeError("Set --model or SWARM_WORKER_MODEL when running without --mock")
    if target.startswith("claude-"):
        from src.providers.anthropic import AnthropicCaller
        return AnthropicCaller(model=target)
    if target.startswith("gpt-") or target.startswith("o3") or target.startswith("o4"):
        from src.providers.openai import OpenAICaller
        return OpenAICaller(model=target)
    from src.providers.gemini import GeminiCaller
    return GeminiCaller(model=target)


class _MockCaller:
    """Deterministic offline caller for harness CI/smoke testing."""

    def complete(self, prompt: str, *, max_tokens: int = 2048,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        text = json.dumps({"answer": "mock", "entries": [], "signals": []}) if json_mode else "mock"
        return ModelResult(
            text=text,
            tokens_input=120,
            tokens_output=30,
            tokens_total=150,
            model="mock",
            latency_ms=1.0,
        )


def extract_quantities(answer: str) -> list[tuple[float, str]]:
    """Extract (numeric_value, normalized_unit) pairs from model output."""
    norm = answer.replace(",", "")
    out: list[tuple[float, str]] = []
    for num_str, unit in _NUM_UNIT_RE.findall(norm):
        try:
            out.append((float(num_str), (unit or "").lower()))
        except ValueError:
            continue
    return out


def score_answer(answer: str, expected: list[dict]) -> bool:
    """Check that every expected (value, unit, tol) target appears accurately."""
    quantities = extract_quantities(answer)
    for target in expected:
        val = float(target["value"])
        tol = float(target.get("tol", 0.01))
        req_unit = str(target.get("unit", "")).lower()
        matched = False
        for q_val, q_unit in quantities:
            if abs(q_val - val) <= tol:
                # If a unit is present on the extracted quantity, it must match req_unit.
                if not req_unit or not q_unit or q_unit == req_unit:
                    matched = True
                    break
        if not matched:
            return False
    return True


def run_baseline(task_row: dict, gold_row: dict, caller) -> dict:
    docs_blob = "\n\n".join(f"### {d['name']}\n{d['text']}" for d in task_row["docs"])
    prompt = (
        "Answer the scientific question accurately using ONLY the provided documents. "
        "State your final numerical values with units clearly.\n\n"
        f"Documents:\n{docs_blob}\n\nQuestion: {task_row['question']}"
    )
    t0 = time.time()
    res = caller.complete(prompt, max_tokens=1024, temperature=0.05, json_mode=False)
    elapsed = time.time() - t0
    passed = score_answer(res.text, gold_row["expected"])
    return {
        "task_id": task_row["task_id"],
        "mode": "baseline",
        "passed": passed,
        "tokens_in": res.tokens_input,
        "tokens_out": res.tokens_output,
        "tokens_total": res.tokens_total,
        "wall_clock_s": elapsed,
        "answer": res.text,
    }


def run_irys_swarm(task_row: dict, gold_row: dict, caller, out_dir: Path) -> dict:
    docs = [
        Document(
            id=f"doc_{i+1}",
            name=d["name"],
            text=d["text"],
        )
        for i, d in enumerate(task_row["docs"])
    ]
    task_out = out_dir / task_row["task_id"]
    task_out.mkdir(parents=True, exist_ok=True)
    task = Task(
        instruction=f"{task_row['question']}\nState final numerical values with units clearly.",
        documents=docs,
        metadata={"title": task_row["title"], "domain": task_row["domain"]},
        output_dir=str(task_out),
    )
    t0 = time.time()
    deliverable, bb = run_swarm(task, caller, synthesis_caller=caller, reviewer_caller=None)
    elapsed = time.time() - t0
    passed = score_answer(deliverable, gold_row["expected"])
    return {
        "task_id": task_row["task_id"],
        "mode": "swarm",
        "passed": passed,
        "tokens_in": bb.tokens_input,
        "tokens_out": bb.tokens_output,
        "tokens_total": bb.total_tokens_used,
        "wall_clock_s": elapsed,
        "answer": deliverable,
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


def load_tasks_and_gold(tasks_path: Path, gold_path: Path) -> tuple[list[dict], dict[str, dict]]:
    tasks = [json.loads(line) for line in tasks_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    gold_rows = [json.loads(line) for line in gold_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    gold_by_id = {g["task_id"]: g for g in gold_rows}
    return tasks, gold_by_id


def main() -> None:
    p = argparse.ArgumentParser(description="Run Science QA benchmark on baseline vs Irys swarm.")
    p.add_argument("--tasks", type=Path, default=TASKS_PATH)
    p.add_argument("--gold", type=Path, default=GOLD_PATH)
    p.add_argument("--mode", choices=("baseline", "swarm", "both"), default="both")
    p.add_argument("--model", default=None, help="Override SWARM_WORKER_MODEL")
    p.add_argument("--out", type=Path, default=ROOT / "results")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--mock", action="store_true", help="Run offline smoke test with mock caller")
    args = p.parse_args()

    tasks, gold_by_id = load_tasks_and_gold(args.tasks, args.gold)
    if args.limit > 0:
        tasks = tasks[: args.limit]

    args.out.mkdir(parents=True, exist_ok=True)
    caller = make_caller(args.model, mock=args.mock)

    all_rows: list[dict] = []
    summary: dict[str, dict] = {}
    modes = ["baseline", "swarm"] if args.mode == "both" else [args.mode]
    for m in modes:
        mode_rows: list[dict] = []
        for row in tasks:
            gold_row = gold_by_id[row["task_id"]]
            res = (
                run_baseline(row, gold_row, caller)
                if m == "baseline"
                else run_irys_swarm(row, gold_row, caller, args.out / "swarm_runs")
            )
            mode_rows.append(res)
            all_rows.append(res)
            summary[m] = summarize(mode_rows)
            (args.out / "science_qa_answers.jsonl").write_text(
                "\n".join(json.dumps(r) for r in all_rows) + "\n", encoding="utf-8"
            )
            (args.out / "science_qa_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
            print(
                f"[{m}] {row['task_id']}: pass={res['passed']} tokens={res['tokens_total']} ({res['wall_clock_s']:.1f}s)",
                flush=True,
            )

    print("\nSummary:", json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
