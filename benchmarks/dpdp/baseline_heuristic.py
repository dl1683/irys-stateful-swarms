"""Single-document keyword/regex heuristic baseline for headroom measurement.

Models the single-notice rule-based reader from PR #71: it inspects ONLY
``01_privacy_notice.md`` (never cross-referencing Terms of Service, consent
flow transcripts, vendor DPAs, or internal SOPs) and emits naive keyword-based
YES/NO compliance predictions across the 90 criteria.

Run standalone:
    python benchmarks/dpdp/baseline_heuristic.py
"""
from __future__ import annotations

import json
import re
from pathlib import Path

DPDP_ROOT = Path(__file__).resolve().parent
GOLD_PATH = DPDP_ROOT / "eval" / "gold_labels.json"


def _predict_single_doc(notice_text: str, check_family: str, title: str) -> str:
    """Predict YES/NO using only simple regex checks on ``01_privacy_notice.md``."""
    low = notice_text.lower()
    tlow = title.lower()

    if check_family == "notice_itemization":
        if "language" in tlow:
            return "YES" if any(lang in low for lang in ("hindi", "tamil", "marathi", "kannada", "telugu", "bengali")) else "NO"
        if "standalone" in tlow:
            return "YES" if ("independent" in low or "standalone" in low) else "NO"
        # Naive itemization check: looks for a markdown table with "purpose"
        return "YES" if ("| personal data item" in low and "purpose" in low) else "NO"

    if check_family == "consent_withdrawal":
        if "pre-consent" in tlow or "unchecked" in tlow or "deemed" in tlow or "unbundled" in tlow:
            return "YES" if ("opt-in" in low or "unchecked" in low or "affirmative" in low) else "NO"
        if "employment" in tlow:
            return "YES" if "s. 7(i)" in low else "NO"
        # Withdrawal parity check: looks for tap/toggle mention in notice
        return "YES" if ("1-tap" in low or "two taps" in low or "toggle" in low) else "NO"

    if check_family == "processor_dpa":
        return "YES" if ("contracted data processor" in low or "security" in low) else "NO"

    if check_family == "retention_erasure":
        if "log" in tlow and "1-year" in tlow:
            return "YES" if ("12 month" in low or "15 month" in low or "18 month" in low or "14 month" in low) else "NO"
        return "YES" if ("erased" in low or "delet" in low) else "NO"

    if check_family == "third_schedule_threshold":
        return "YES" if ("3-year" in low or "inactivity" in low) else "NO"

    if check_family == "breach_intimation":
        if "board" in tlow or "72-hour" in tlow:
            return "YES" if "72-hour" in low or "72 hours" in low else "NO"
        return "YES" if "without-delay" in low or "without delay" in low else "NO"

    if check_family == "contact_grievance":
        if "grievance" in tlow or "90-day" in tlow:
            m = re.search(r"(\d+)\s+calendar days", low)
            return "YES" if (m and int(m.group(1)) <= 90) else "NO"
        if "sdf" in tlow:
            return "YES"
        return "YES" if "@" in low and ".example" in low else "NO"

    if check_family == "rights_nomination":
        if "nomination" in tlow:
            return "YES" if "nominee" in low or "nomination" in low else "NO"
        if "processor" in tlow or "vendor" in tlow:
            return "YES" if "data processor" in low else "NO"
        return "YES" if "erasure" in low else "NO"

    if check_family == "children_crossborder":
        if "cross-border" in tlow or "singapore" in tlow:
            return "YES" if "zero offshore" in low or "s. 16" in low else "NO"
        return "YES" if "verifiable parental" in low or "strictly prohibits tracking" in low else "NO"

    return "NO"


def evaluate_baseline(root: Path = DPDP_ROOT) -> dict:
    """Run the single-document heuristic over all 90 criteria and return metrics."""
    gold = json.loads((root / "eval" / "gold_labels.json").read_text(encoding="utf-8"))
    correct = 0
    total = 0
    per_matter: dict[str, dict[str, int]] = {}
    for matter_id, info in gold["matters"].items():
        notice = (root / "tasks" / matter_id / "source_documents" / "01_privacy_notice.md").read_text(
            encoding="utf-8"
        )
        m_ok = 0
        for crit in info["criteria"]:
            pred = _predict_single_doc(notice, crit["check_family"], crit["title"])
            if pred == crit["gold_verdict"]:
                m_ok += 1
                correct += 1
            total += 1
        per_matter[matter_id] = {"correct": m_ok, "total": len(info["criteria"])}
    return {
        "correct": correct,
        "total": total,
        "accuracy": correct / total if total else 0.0,
        "per_matter": per_matter,
    }


def main() -> None:
    stats = evaluate_baseline()
    print(f"Single-doc heuristic baseline: {stats['correct']}/{stats['total']} ({stats['accuracy']:.1%})")
    for matter_id, row in stats["per_matter"].items():
        print(f"  {matter_id}: {row['correct']}/{row['total']}")


if __name__ == "__main__":
    main()
