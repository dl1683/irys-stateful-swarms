#!/usr/bin/env python3
"""Science QA benchmark harness for irys stateful swarms.

Evaluates single-pass baseline vs. Irys stateful swarm on multi-document
scientific reasoning tasks, reporting:
  - Accuracy (% of tasks matching expected ground-truth patterns)
  - Total tokens and cost per task ($)

Usage:
  python benchmarks/science_qa/run_science_qa.py --mode both --model gemini-3.1-flash-lite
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

# Per-1M-token USD pricing (matches src/runner.py)
PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "gemini-2.5-flash-lite": (0.10, 0.40),
    "gemini-2.5-flash": (0.30, 2.50),
    "gemini-3.1-flash-lite": (0.25, 1.50),
    "gemini-3.5-flash-lite": (0.30, 2.50),
    "gemini-3-flash-preview": (0.50, 3.00),
    "gemini-3.5-flash": (1.50, 9.00),
    "gemini-3.7-flash": (0.75, 3.75),
    "gemini-4-hydrogen": (0.50, 2.00),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-5.4": (1.50, 8.00),
    "claude-haiku-4-5-20251001": (0.80, 4.00),
    "claude-sonnet-4-6": (3.00, 15.00),
}


def compute_cost_usd(model: str, tokens_in: int, tokens_out: int) -> float:
    pin, pout = PRICING_PER_1M.get(model, (0.50, 2.00))
    return (tokens_in * pin + tokens_out * pout) / 1_000_000.0


def make_caller(model: str, mock: bool = False):
    if mock:
        return _MockCaller()
    if model.startswith("claude-"):
        from src.providers.anthropic import AnthropicCaller
        return AnthropicCaller(model=model)
    if model.startswith("gpt-") or model.startswith("o3") or model.startswith("o4"):
        from src.providers.openai import OpenAICaller
        return OpenAICaller(model=model)
    from src.providers.gemini import GeminiCaller
    return GeminiCaller(model=model)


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


def score_answer(answer: str, expected_patterns: list[str]) -> bool:
    norm = answer.replace(",", "")
    return all(re.search(re.escape(pat), norm, re.IGNORECASE) for pat in expected_patterns)


def run_baseline(task_row: dict, caller, model: str) -> dict:
    docs_blob = "\n\n".join(f"### {d['name']}\n{d['text']}" for d in task_row["docs"])
    prompt = (
        f"Answer the scientific question accurately using ONLY the provided documents. "
        f"Show your final numerical values clearly.\n\n"
        f"Documents:\n{docs_blob}\n\nQuestion: {task_row['question']}"
    )
    t0 = time.time()
    res = caller.complete(prompt, max_tokens=1024, temperature=0.05, json_mode=False)
    elapsed = time.time() - t0
    passed = score_answer(res.text, task_row["expected_patterns"])
    cost = compute_cost_usd(model, res.tokens_input, res.tokens_output)
    return {
        "task_id": task_row["task_id"],
        "mode": "baseline",
        "passed": passed,
        "tokens_in": res.tokens_input,
        "tokens_out": res.tokens_output,
        "cost_usd": cost,
        "wall_clock_s": elapsed,
        "answer": res.text,
    }


def run_irys_swarm(task_row: dict, caller, model: str, out_dir: Path) -> dict:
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
        instruction=f"{task_row['question']}\nReturn the final numerical values clearly.",
        documents=docs,
        metadata={"title": task_row["title"], "domain": task_row["domain"]},
        output_dir=str(task_out),
    )
    t0 = time.time()
    deliverable, bb = run_swarm(task, caller, synthesis_caller=caller, reviewer_caller=None)
    elapsed = time.time() - t0
    passed = score_answer(deliverable, task_row["expected_patterns"])
    cost = compute_cost_usd(model, bb.tokens_input, bb.tokens_output)
    return {
        "task_id": task_row["task_id"],
        "mode": "swarm",
        "passed": passed,
        "tokens_in": bb.tokens_input,
        "tokens_out": bb.tokens_output,
        "cost_usd": cost,
        "wall_clock_s": elapsed,
        "answer": deliverable,
    }


def summarize(rows: list[dict]) -> dict:
    n = max(1, len(rows))
    acc = sum(1 for r in rows if r["passed"]) / n
    total_cost = sum(r["cost_usd"] for r in rows)
    total_tok = sum(r["tokens_in"] + r["tokens_out"] for r in rows)
    return {
        "n_tasks": len(rows),
        "accuracy": round(acc, 4),
        "total_cost_usd": round(total_cost, 6),
        "cost_per_task_usd": round(total_cost / n, 6),
        "tokens_per_task": round(total_tok / n, 1),
        "avg_wall_clock_s": round(sum(r["wall_clock_s"] for r in rows) / n, 2),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Run Science QA benchmark on baseline vs Irys swarm.")
    p.add_argument("--tasks", type=Path, default=TASKS_PATH)
    p.add_argument("--mode", choices=("baseline", "swarm", "both"), default="both")
    p.add_argument("--model", default=os.getenv("SWARM_WORKER_MODEL", "gemini-3.1-flash-lite"))
    p.add_argument("--out", type=Path, default=ROOT / "results")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--mock", action="store_true", help="Run offline smoke test with mock caller")
    args = p.parse_args()

    tasks = [json.loads(line) for line in args.tasks.read_text(encoding="utf-8").splitlines() if line.strip()]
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
            res = run_baseline(row, caller, args.model) if m == "baseline" else run_irys_swarm(row, caller, args.model, args.out / "swarm_runs")
            mode_rows.append(res)
            all_rows.append(res)
            summary[m] = summarize(mode_rows)
            (args.out / "science_qa_answers.jsonl").write_text(
                "\n".join(json.dumps(r) for r in all_rows) + "\n", encoding="utf-8"
            )
            (args.out / "science_qa_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
            print(f"[{m}] {row['task_id']}: pass={res['passed']} cost=${res['cost_usd']:.5f} ({res['wall_clock_s']:.1f}s)", flush=True)

    (args.out / "science_qa_answers.jsonl").write_text(
        "\n".join(json.dumps(r) for r in all_rows) + "\n", encoding="utf-8"
    )
    (args.out / "science_qa_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("\nSummary:", json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
