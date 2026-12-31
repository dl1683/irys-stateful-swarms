"""Deterministic verification suite for the multi-document DPDP EvalAdapter benchmark."""
from __future__ import annotations

import importlib.util
import json
import re
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import pytest

from src.evals import EvalAdapter, LocalEvalAdapter
from src.scoring import LLMJudgeScorer

REPO_ROOT = Path(__file__).resolve().parents[1]
DPDP_ROOT = REPO_ROOT / "benchmarks" / "dpdp"

ALLOWED_ANCHOR_TOKENS = {
    "s. 5(1)", "s. 5(3)", "r. 3",
    "s. 6(1)", "s. 6(4)", "s. 6(6)",
    "s. 7(i)",
    "s. 8(1)", "s. 8(2)", "r. 6(1)(f)",
    "s. 8(5)", "r. 6(1)(a)-(e)", "r. 6(1)(e)",
    "s. 8(6)", "r. 7(1)", "r. 7(2)",
    "s. 8(7)", "r. 8(1)", "Third Schedule", "r. 8(3)",
    "s. 8(9)", "r. 9", "s. 10(2)(a)",
    "s. 8(10)", "s. 13", "s. 13(3)", "r. 14(3)",
    "s. 11(1)", "s. 12", "s. 14", "r. 14(4)", "r. 14(1)",
    "s. 9", "r. 10",
    "s. 16", "r. 15",
}


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def test_dpdp_adapter_contract_and_corpus_scale():
    mod = _load_module("dpdp_adapter", DPDP_ROOT / "adapter.py")
    adapter = mod.load_dpdp_adapter()
    assert isinstance(adapter, EvalAdapter)
    assert isinstance(adapter, LocalEvalAdapter)

    tasks = adapter.load_tasks()
    assert len(tasks) == 6
    total_criteria = 0
    for eval_task in tasks:
        docs = eval_task.generation.documents
        assert len(docs) == 5, f"{eval_task.id} expected 5 docs, got {len(docs)}"
        matter_words = 0
        for doc in docs:
            wc = len(doc.text.split())
            assert wc >= 300, f"{eval_task.id}/{doc.name} too short: {wc} words"
            matter_words += wc
        assert matter_words >= 2400, f"{eval_task.id} total words {matter_words} < 2400"
        criteria = eval_task.judge_data["task_data"]["criteria"]
        assert len(criteria) == 15
        total_criteria += len(criteria)
    assert total_criteria == 90


def test_dpdp_custody_isolation():
    tasks = LocalEvalAdapter(DPDP_ROOT).load_tasks()
    forbidden_meta = {
        "criteria", "gold_verdict", "evidence_anchors", "statutory_anchor",
        "check_family", "required_docs", "scorer", "rubric",
    }
    expected_docs = {
        "01_privacy_notice.md",
        "02_terms_of_service.md",
        "03_consent_flow_transcript.md",
        "04_vendor_dpa_schedule.md",
        "05_retention_rights_sop.md",
    }
    for eval_task in tasks:
        gen = eval_task.generation
        assert {d.name for d in gen.documents} == expected_docs
        assert forbidden_meta.isdisjoint(gen.metadata.keys())
        for d in gen.documents:
            assert "gold_labels" not in d.name
            assert "rubric" not in d.name
            assert "Expected verdict:" not in d.text
            assert "gold_verdict" not in d.text
            assert "evidence_anchors" not in d.text


def test_dpdp_verbatim_quote_anchors_and_statutory_whitelist():
    gold = json.loads((DPDP_ROOT / "eval" / "gold_labels.json").read_text(encoding="utf-8"))
    assert len(gold["matters"]) == 6
    seen_ids: set[str] = set()
    for matter_id, info in gold["matters"].items():
        docs_dir = DPDP_ROOT / "tasks" / matter_id / "source_documents"
        doc_texts = {
            p.name: _norm_ws(p.read_text(encoding="utf-8"))
            for p in docs_dir.glob("*.md")
        }
        for crit in info["criteria"]:
            cid = crit["id"]
            assert cid not in seen_ids
            seen_ids.add(cid)
            assert crit["evidence_anchors"], f"{cid} missing evidence anchors"
            for anchor in crit["evidence_anchors"]:
                if anchor.get("absent_verified"):
                    continue
                doc_name = anchor["doc"]
                assert doc_name in doc_texts, f"{cid} unknown doc {doc_name}"
                assert _norm_ws(anchor["quote"]) in doc_texts[doc_name], (
                    f"Verbatim anchor mismatch in {cid} ({doc_name}): {anchor['quote']!r}"
                )
            tokens = re.findall(
                r"(?:s\.\s*\d+(?:\(\d+\)|\([a-z]+\))*|r\.\s*\d+(?:\(\d+\))*(?:\([a-z0-9-]+\))*|Third Schedule)",
                crit["statutory_anchor"],
            )
            assert tokens, f"No statutory anchor tokens parsed for {cid}"
            for tok in tokens:
                norm_tok = re.sub(r"\s+", " ", tok).strip()
                assert norm_tok in ALLOWED_ANCHOR_TOKENS, (
                    f"Unverified statutory anchor {norm_tok!r} in {cid}"
                )
    assert len(seen_ids) == 90


def test_dpdp_class_balance_multidoc_and_grounding_clauses():
    gold = json.loads((DPDP_ROOT / "eval" / "gold_labels.json").read_text(encoding="utf-8"))
    overall: Counter[str] = Counter()
    by_family: dict[str, Counter[str]] = {}
    multidoc = 0
    total = 0

    for matter_id, info in gold["matters"].items():
        task_data = json.loads(
            (DPDP_ROOT / "tasks" / matter_id / "task.json").read_text(encoding="utf-8")
        )
        desc_by_id = {
            c["title"].split(":", 1)[0]: c["description"]
            for c in task_data["criteria"]
        }
        for crit in info["criteria"]:
            verdict = crit["gold_verdict"]
            assert verdict in {"YES", "NO"}
            overall[verdict] += 1
            by_family.setdefault(crit["check_family"], Counter())[verdict] += 1
            if len(crit["required_docs"]) >= 2:
                multidoc += 1
            total += 1
            desc = desc_by_id[crit["id"]]
            assert "PASS ONLY if" in desc
            assert "verbatim" in desc.lower()
            assert "DPDP" in desc

    yes_ratio = overall["YES"] / total
    assert 0.42 <= yes_ratio <= 0.58, f"Unbalanced YES ratio: {yes_ratio:.3f}"
    for family, counts in by_family.items():
        assert counts["YES"] > 0 and counts["NO"] > 0, (
            f"Check family {family!r} is skewed to one class: {dict(counts)}"
        )
    assert multidoc / total >= 0.65, f"Multi-doc ratio too low: {multidoc}/{total}"


def test_dpdp_no_swarm_refs_or_placeholders():
    banned_tokens = ("src/swarm", "src.swarm", "TODO", "TBD", "<PASTE")
    for path in DPDP_ROOT.rglob("*"):
        if not path.is_file() or path.suffix not in {".md", ".json", ".py"}:
            continue
        text = path.read_text(encoding="utf-8")
        for token in banned_tokens:
            assert token not in text, f"Forbidden token {token!r} found in {path}"


def test_dpdp_llm_judge_fails_loud_on_caller_error(tmp_path, monkeypatch):
    run_dir = tmp_path / "run"
    (run_dir / "output").mkdir(parents=True)
    (run_dir / "output" / "report.md").write_text("COMPLIANT (YES)", encoding="utf-8")

    task_data = json.loads(
        (DPDP_ROOT / "tasks" / "M01-quickkart-retail" / "task.json").read_text(encoding="utf-8")
    )

    class BoomCaller:
        def complete(self, *args, **kwargs):
            raise RuntimeError("upstream judge exploded")

    monkeypatch.setattr("src.providers.make_caller", lambda spec: BoomCaller())
    with pytest.raises(RuntimeError, match="upstream judge exploded"):
        LLMJudgeScorer("offline-judge").score_task(task_data, run_dir)


def test_dpdp_llm_judge_happy_path_uses_complete(tmp_path, monkeypatch):
    run_dir = tmp_path / "run"
    (run_dir / "output").mkdir(parents=True)
    (run_dir / "output" / "report.md").write_text("Sample report.", encoding="utf-8")
    seen = []

    class OKCaller:
        def complete(self, prompt, **kwargs):
            seen.append(prompt)
            return SimpleNamespace(text="PASS\nVerified verbatim quote and citation.")

    monkeypatch.setattr("src.providers.make_caller", lambda spec: OKCaller())
    task_data = {
        "criteria": [
            {"title": "M01-C02: lang", "description": "PASS ONLY if verbatim + DPDP Act, 2023 s. 5(3)"}
        ]
    }
    res = LLMJudgeScorer("offline-judge").score_task(task_data, run_dir)
    assert res.all_pass and res.score == 1 and len(seen) == 1


def test_dpdp_single_doc_heuristic_has_substantial_headroom():
    baseline = _load_module("dpdp_baseline", DPDP_ROOT / "baseline_heuristic.py")
    stats = baseline.evaluate_baseline(DPDP_ROOT)
    assert stats["total"] == 90
    assert stats["accuracy"] < 0.65, (
        f"Single-doc heuristic saturated benchmark: {stats['correct']}/{stats['total']} ({stats['accuracy']:.1%})"
    )
