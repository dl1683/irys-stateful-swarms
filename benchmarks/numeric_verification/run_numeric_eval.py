"""Reproducible numerical and calculation verification benchmark runner.

Evaluates a target checkout of irys-stateful-swarms against the ground-truth
corpus in `benchmarks/numeric_verification/data/cases.jsonl` without LLM calls.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import platform
import statistics
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path


def _git_sha(repo_root: Path) -> str:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=repo_root, text=True,
        )
        return out.strip()
    except Exception:
        return "unknown"


def _git_dirty(repo_root: Path) -> bool:
    try:
        out = subprocess.check_output(
            ["git", "status", "--porcelain"], cwd=repo_root, text=True,
        )
        return bool(out.strip())
    except Exception:
        return False


def _eval_case(case: dict, modules: dict) -> tuple[object, str | None]:
    surface = case["surface"]
    inp = case["input"]
    try:
        if surface == "verify_deterministic":
            verified, _ = modules["verify_deterministic"](
                inp["draft"], [{"summary": inp["summary"]}],
            )
            return (0 in verified), None

        if surface == "value_survives_in_text":
            return bool(modules["value_survives_in_text"](
                inp["value"], inp["text"], inp.get("context", []),
            )), None

        if surface == "verify_calculation_expression":
            res = modules["verify_calculation_expression"](
                inp["expression"], inp["expected_val"],
            )
            return res.get("verified"), None

        if surface == "normalize_expression":
            return modules["_normalize_expression"](inp["expression"]), None

        if surface == "digits_conserved":
            return bool(modules["_digits_conserved"](
                inp["content"], inp["evidence"], inp["slice_text"],
            )), None

        if surface == "run_verify":
            Board = modules["Board"]
            Claim = modules["Claim"]
            ModelResult = modules["ModelResult"]
            _run_verify = modules["_run_verify"]

            class FakeCaller:
                def complete(self, *_args, **_kwargs):
                    verdict = bool(inp.get("llm_verdict", True))
                    return ModelResult(
                        json.dumps({
                            "verdicts": [{
                                "claim_id": "c1",
                                "verified": verdict,
                                "confidence": 0.9 if verdict else 0.1,
                            }],
                        }),
                        10, 5, 15, "fake", 1,
                    )

            board = Board(instruction="numeric verification benchmark")
            claim = Claim(
                id="c1",
                kind=inp.get("kind", "calculation"),
                content=inp["content"],
                confidence=0.85,
            )
            board.add_claim(claim)
            _run_verify({"claim_ids": ["c1"]}, board, FakeCaller())
            return bool(claim.verified), None

        return None, f"unknown surface: {surface}"
    except Exception as exc:
        return None, f"{type(exc).__name__}: {exc}"


def _compute_metrics(records: list[dict]) -> dict:
    total = len(records)
    correct = sum(1 for r in records if r["correct"])

    # Binary classification metrics over boolean-expected cases (expected is True/False)
    tp = fp = tn = fn = 0
    for r in records:
        exp = r["expected"]
        got = r["actual"]
        if isinstance(exp, bool):
            if exp is True and got is True:
                tp += 1
            elif exp is False and got is True:
                fp += 1
            elif exp is False and got is False:
                tn += 1
            elif exp is True and got is False:
                fn += 1
            elif exp is True:
                fn += 1

    precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
    recall = tp / (tp + fn) if (tp + fn) > 0 else 0.0
    far = fp / (fp + tn) if (fp + tn) > 0 else 0.0  # False Acceptance Rate (FPR)
    frr = fn / (fn + tp) if (fn + tp) > 0 else 0.0  # False Rejection Rate (FNR)

    by_cat: dict[str, dict] = defaultdict(lambda: {"total": 0, "correct": 0, "errors": 0})
    for r in records:
        c = by_cat[r["category"]]
        c["total"] += 1
        if r["correct"]:
            c["correct"] += 1
        if r["error"]:
            c["errors"] += 1

    cat_summary = {
        cat: {
            **stats,
            "accuracy": round(stats["correct"] / stats["total"], 4) if stats["total"] else 0.0,
        }
        for cat, stats in sorted(by_cat.items())
    }

    total_ms = sum(r["latency_ms"] for r in records)
    return {
        "total_cases": total,
        "correct_classifications": correct,
        "accuracy": round(correct / total, 4) if total else 0.0,
        "binary_confusion": {"tp": tp, "fp": fp, "tn": tn, "fn": fn},
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "false_acceptance_rate": round(far, 4),
        "false_rejection_rate": round(frr, 4),
        "total_latency_ms": round(total_ms, 3),
        "mean_latency_ms": round(total_ms / total, 4) if total else 0.0,
        "by_category": cat_summary,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run numeric verification benchmark.")
    parser.add_argument("--repo-root", type=Path, required=True)
    parser.add_argument(
        "--dataset", type=Path,
        default=Path(__file__).resolve().parent / "data" / "cases.jsonl",
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--warmups", type=int, default=2)
    parser.add_argument("--reps", type=int, default=20)
    args = parser.parse_args()

    repo_root = args.repo_root.resolve()
    sys.path.insert(0, str(repo_root))

    from src.swarm.verification import (
        _normalize_expression,
        value_survives_in_text,
        verify_calculation_expression,
        verify_deterministic,
    )
    from src.loop.actions import _digits_conserved, _run_verify
    from src.loop.state import Board, Claim
    from src.swarm.models import ModelResult

    modules = {
        "verify_deterministic": verify_deterministic,
        "value_survives_in_text": value_survives_in_text,
        "verify_calculation_expression": verify_calculation_expression,
        "_normalize_expression": _normalize_expression,
        "_digits_conserved": _digits_conserved,
        "_run_verify": _run_verify,
        "Board": Board,
        "Claim": Claim,
        "ModelResult": ModelResult,
    }

    raw_bytes = args.dataset.read_bytes()
    dataset_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    cases = [
        json.loads(line)
        for line in raw_bytes.decode("utf-8").splitlines()
        if line.strip()
    ]

    for _ in range(max(0, args.warmups)):
        for case in cases:
            _eval_case(case, modules)

    rep_totals_ms: list[float] = []
    per_case_times: dict[str, list[float]] = defaultdict(list)
    final_records: list[dict] = []

    reps = max(1, args.reps)
    for rep_idx in range(reps):
        rep_start = time.perf_counter()
        records = []
        for case in cases:
            t0 = time.perf_counter()
            actual, err = _eval_case(case, modules)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            per_case_times[case["id"]].append(elapsed_ms)
            records.append({
                "id": case["id"],
                "category": case["category"],
                "surface": case["surface"],
                "expected": case["expected"],
                "actual": actual,
                "correct": (actual == case["expected"]) and err is None,
                "error": err,
                "latency_ms": round(elapsed_ms, 4),
            })
        rep_totals_ms.append((time.perf_counter() - rep_start) * 1000.0)
        if rep_idx == reps - 1:
            final_records = records

    for r in final_records:
        r["latency_ms"] = round(statistics.mean(per_case_times[r["id"]]), 4)

    metrics = _compute_metrics(final_records)
    metrics["latency_stats"] = {
        "warmups": args.warmups,
        "reps": reps,
        "suite_mean_ms": round(statistics.mean(rep_totals_ms), 4),
        "suite_median_ms": round(statistics.median(rep_totals_ms), 4),
        "suite_stdev_ms": round(statistics.stdev(rep_totals_ms), 4) if reps > 1 else 0.0,
        "suite_min_ms": round(min(rep_totals_ms), 4),
        "suite_max_ms": round(max(rep_totals_ms), 4),
        "per_case_mean_ms": round(statistics.mean(rep_totals_ms) / len(cases), 4) if cases else 0.0,
    }

    output = {
        "metadata": {
            "repo_root": str(repo_root),
            "git_sha": _git_sha(repo_root),
            "git_dirty": _git_dirty(repo_root),
            "python_version": platform.python_version(),
            "platform": platform.platform(),
            "dataset_path": str(args.dataset),
            "dataset_sha256": dataset_sha256,
        },
        "metrics": metrics,
        "cases": final_records,
    }

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(output, indent=2), encoding="utf-8")
    print(json.dumps(output["metrics"], indent=2))


if __name__ == "__main__":
    main()
