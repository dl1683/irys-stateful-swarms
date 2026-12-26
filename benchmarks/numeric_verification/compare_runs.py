"""Compare baseline and modified numeric verification benchmark outputs."""
from __future__ import annotations

import argparse
import json
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--modified", type=Path, required=True)
    args = parser.parse_args()

    base = json.loads(args.baseline.read_text(encoding="utf-8"))
    mod = json.loads(args.modified.read_text(encoding="utf-8"))

    base_cases = {c["id"]: c for c in base["cases"]}
    mod_cases = {c["id"]: c for c in mod["cases"]}

    regressions = []
    improvements = []
    still_failing = []
    for cid, bc in base_cases.items():
        mc = mod_cases[cid]
        if bc["correct"] and not mc["correct"]:
            regressions.append({"id": cid, "category": bc["category"], "expected": bc["expected"], "base": bc["actual"], "mod": mc["actual"]})
        elif not bc["correct"] and mc["correct"]:
            improvements.append({"id": cid, "category": bc["category"], "expected": bc["expected"], "base": bc["actual"], "mod": mc["actual"]})
        elif not mc["correct"]:
            still_failing.append({"id": cid, "category": bc["category"], "expected": bc["expected"], "base": bc["actual"], "mod": mc["actual"]})

    report = {
        "baseline_sha": base["metadata"]["git_sha"],
        "baseline_dirty": base["metadata"]["git_dirty"],
        "modified_sha": mod["metadata"]["git_sha"],
        "modified_dirty": mod["metadata"]["git_dirty"],
        "dataset_sha256_match": base["metadata"]["dataset_sha256"] == mod["metadata"]["dataset_sha256"],
        "baseline_metrics": base["metrics"],
        "modified_metrics": mod["metrics"],
        "regression_count": len(regressions),
        "improvement_count": len(improvements),
        "still_failing_count": len(still_failing),
        "regressions": regressions,
        "improvements": improvements,
        "still_failing": still_failing,
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
