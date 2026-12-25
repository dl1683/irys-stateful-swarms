"""Reproducible multi-document cross-verification evaluator.

Evaluates `_run_verify` on a synthetic deal-pack corpus (Commitment Letters,
Credit Agreements, Fee Schedules, Financial Models) across any checkout
revision (`df49048`, `a0103d4`, or Phase 4) using identical inputs, warmups,
repetitions, and a deterministic mock caller (offline pre-check + hydration).
"""
from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import os
import platform
import statistics
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass
class _EvalDoc:
    text: str = ""


def _git_info(repo_root: Path) -> dict:
    try:
        sha = subprocess.check_output(
            ["git", "-C", str(repo_root), "rev-parse", "HEAD"],
            text=True, stderr=subprocess.DEVNULL,
        ).strip()
        dirty = bool(subprocess.check_output(
            ["git", "-C", str(repo_root), "status", "--short"],
            text=True, stderr=subprocess.DEVNULL,
        ).strip())
        return {"git_sha": sha, "git_dirty": dirty}
    except Exception:
        return {"git_sha": "unknown", "git_dirty": None}


def _load_cases(dataset_path: Path) -> tuple[list[dict], str]:
    raw = dataset_path.read_bytes()
    sha256 = hashlib.sha256(raw).hexdigest()
    cases = [
        json.loads(line)
        for line in raw.decode("utf-8").splitlines()
        if line.strip()
    ]
    return cases, sha256


def _run_case(case: dict, state_mod, actions_mod, models_mod) -> dict:
    Board = state_mod.Board
    Claim = state_mod.Claim
    Source = state_mod.Source
    ModelResult = models_mod.ModelResult
    _run_verify = actions_mod._run_verify

    seen_prompts: list[str] = []

    class CaptureCaller:
        def complete(self, prompt, *_args, **_kwargs):
            seen_prompts.append(prompt)
            return ModelResult(
                json.dumps({"verdicts": [{"claim_id": "c_target", "verified": True, "confidence": 0.9}]}),
                10, 5, 15, "mock-offline", 1,
            )

    board = Board(instruction="Cross-document financial verification", output_dir="/tmp")
    doc_texts: dict[str, str] = {}
    for sup in case.get("supports", []):
        sdoc = sup.get("source_doc")
        ev = sup.get("evidence", "")
        if sdoc and sdoc not in doc_texts:
            doc_texts[sdoc] = f"Section 1: {ev}" if ev else "Section 1: (empty)"
        elif sdoc and ev and ev not in doc_texts[sdoc]:
            doc_texts[sdoc] += f"\nSection 2: {ev}"

    for idx, (sdoc, text) in enumerate(doc_texts.items()):
        board.add_source(Source(
            id=f"s{idx}", name=sdoc, path=sdoc,
            kind="document", size_bytes=len(text),
            _doc=_EvalDoc(text=text),
        ))

    support_ids: list[str] = []
    for sup in case.get("supports", []):
        ev = sup.get("evidence", "")
        sdoc = sup.get("source_doc")
        span = None
        if sdoc and ev and sdoc in doc_texts:
            pos = doc_texts[sdoc].find(ev)
            if pos >= 0:
                span = (pos, pos + len(ev))
        c = Claim(
            id=sup["id"],
            kind=sup.get("kind", "observation"),
            source_doc=sdoc,
            evidence=ev,
            content=sup.get("content", ev),
            source_span=span,
            support_refs=list(sup.get("support_refs", [])),
            superseded=bool(sup.get("superseded", False)),
            confidence=0.85,
        )
        board.add_claim(c)
        support_ids.append(c.id)

    target_refs = list(case.get("target_support_refs", support_ids))
    target_refs.extend(case.get("extra_support_refs", []))
    target_claim = Claim(
        id="c_target",
        kind=case["claim_kind"],
        content=case["claim_text"],
        support_refs=target_refs,
        confidence=0.8,
    )
    board.add_claim(target_claim)

    _run_verify({"claim_ids": ["c_target"]}, board, CaptureCaller())

    det_rejected = target_claim.verified is False
    passed_to_llm = len(seen_prompts) > 0
    prompt_text = seen_prompts[0] if seen_prompts else ""

    expected_docs = sorted({
        sup["source_doc"]
        for sup in case.get("supports", [])
        if sup.get("source_doc") and not sup.get("superseded", False)
    })
    all_docs_hydrated = bool(
        passed_to_llm
        and expected_docs
        and all(
            (doc in prompt_text) or (
                next((s["evidence"] for s in case["supports"] if s.get("source_doc") == doc and s.get("evidence")), "") in prompt_text
            )
            for doc in expected_docs
        )
    )

    events = [
        e.kind for e in board.events
        if isinstance(e.detail, dict) and e.detail.get("claim_id") == "c_target"
    ]

    expected_reject = bool(case["expected_det_reject"])
    correct = det_rejected == expected_reject
    return {
        "id": case["id"],
        "category": case["category"],
        "expected_det_reject": expected_reject,
        "actual_det_reject": det_rejected,
        "correct": correct,
        "passed_to_llm": passed_to_llm,
        "expected_all_docs_hydrated": bool(case["expected_all_docs_hydrated"]),
        "actual_all_docs_hydrated": all_docs_hydrated,
        "events": events,
    }


def _compute_metrics(results: list[dict], lat_samples_ms: list[float]) -> dict:
    total = len(results)
    correct = sum(1 for r in results if r["correct"])
    # Binary confusion for deterministic gate:
    # Positive = valid/ambiguous claim passed to LLM (expected_det_reject == False)
    # Negative = invalid claim deterministically rejected (expected_det_reject == True)
    tp = sum(1 for r in results if not r["expected_det_reject"] and not r["actual_det_reject"])
    fn = sum(1 for r in results if not r["expected_det_reject"] and r["actual_det_reject"])
    tn = sum(1 for r in results if r["expected_det_reject"] and r["actual_det_reject"])
    fp = sum(1 for r in results if r["expected_det_reject"] and not r["actual_det_reject"])

    precision = round(tp / (tp + fp), 4) if (tp + fp) else 0.0
    recall = round(tp / (tp + fn), 4) if (tp + fn) else 0.0
    far = round(fp / (fp + tn), 4) if (fp + tn) else 0.0
    frr = round(fn / (fn + tp), 4) if (fn + tp) else 0.0

    by_category: dict[str, dict] = {}
    for r in results:
        cat = by_category.setdefault(r["category"], {"total": 0, "correct": 0})
        cat["total"] += 1
        if r["correct"]:
            cat["correct"] += 1
    for cat in by_category.values():
        cat["accuracy"] = round(cat["correct"] / cat["total"], 4)

    attr_cats = {"correct_attribution", "reversed_attribution", "signed_contradiction"}
    attr_rows = [r for r in results if r["category"] in attr_cats]
    attr_acc = round(sum(1 for r in attr_rows if r["correct"]) / len(attr_rows), 4) if attr_rows else 0.0

    amb_rows = [r for r in results if r["category"] == "ambiguous_units_periods"]
    amb_acc = round(sum(1 for r in amb_rows if r["correct"]) / len(amb_rows), 4) if amb_rows else 0.0

    hyd_rows = [r for r in results if r["expected_all_docs_hydrated"]]
    hyd_acc = round(sum(1 for r in hyd_rows if r["actual_all_docs_hydrated"]) / len(hyd_rows), 4) if hyd_rows else 0.0

    return {
        "total_cases": total,
        "correct_classifications": correct,
        "accuracy": round(correct / total, 4) if total else 0.0,
        "binary_confusion": {"tp": tp, "fp": fp, "tn": tn, "fn": fn},
        "precision": precision,
        "recall": recall,
        "false_acceptance_rate": far,
        "false_rejection_rate": frr,
        "attribution_accuracy": attr_acc,
        "ambiguity_handling_accuracy": amb_acc,
        "multi_doc_hydration_accuracy": hyd_acc,
        "by_category": by_category,
        "latency_stats": {
            "suite_mean_ms": round(statistics.mean(lat_samples_ms), 4),
            "suite_median_ms": round(statistics.median(lat_samples_ms), 4),
            "suite_stdev_ms": round(statistics.stdev(lat_samples_ms), 4) if len(lat_samples_ms) > 1 else 0.0,
            "suite_min_ms": round(min(lat_samples_ms), 4),
            "suite_max_ms": round(max(lat_samples_ms), 4),
            "per_case_mean_ms": round(statistics.mean(lat_samples_ms) / max(total, 1), 4),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-root", type=Path, required=True)
    parser.add_argument(
        "--dataset",
        type=Path,
        default=Path(__file__).resolve().parent / "data" / "cross_doc_cases.jsonl",
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--warmups", type=int, default=2)
    parser.add_argument("--reps", type=int, default=10)
    args = parser.parse_args()

    repo_root = args.repo_root.resolve()
    sys.path.insert(0, str(repo_root))
    os.environ.setdefault("SWARM_ARCH", "loop")

    state_mod = importlib.import_module("src.loop.state")
    actions_mod = importlib.import_module("src.loop.actions")
    models_mod = importlib.import_module("src.swarm.models")

    cases, sha256 = _load_cases(args.dataset)

    for _ in range(args.warmups):
        for c in cases:
            _run_case(c, state_mod, actions_mod, models_mod)

    lat_samples_ms: list[float] = []
    last_results: list[dict] = []
    for _ in range(args.reps):
        t0 = time.perf_counter()
        rep_results = [_run_case(c, state_mod, actions_mod, models_mod) for c in cases]
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        lat_samples_ms.append(elapsed_ms)
        last_results = rep_results

    metrics = _compute_metrics(last_results, lat_samples_ms)
    payload = {
        "repo": _git_info(repo_root),
        "environment": {
            "python_version": platform.python_version(),
            "platform": platform.platform(),
            "warmups": args.warmups,
            "reps": args.reps,
            "mode": "offline_deterministic_mock_llm",
        },
        "dataset": {
            "path": str(args.dataset.name),
            "sha256": sha256,
            "count": len(cases),
        },
        "metrics": metrics,
        "cases": last_results,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
