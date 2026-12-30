"""Tests for the DPDP Indian data protection benchmark task family (10 tasks, 130 criteria)."""
import json
from pathlib import Path

from src.runner import _generation_metadata
from src.scoring import TaskResolver

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST = REPO_ROOT / "benchmarks" / "dpdp" / "manifest.json"


def test_manifest_resolves_ten_tasks_with_cited_criteria():
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    resolver = TaskResolver(manifest)
    tasks = manifest["tasks"]
    assert len(tasks) == 10
    total = 0
    for entry in tasks:
        resolved = resolver.resolve(entry)
        task_data = json.loads((resolved.task_dir / "task.json").read_text(encoding="utf-8"))
        docs = list((resolved.task_dir / "source_documents").glob("*"))
        assert len(docs) == 1, f"{entry['task_id']}: expected 1 source doc, got {len(docs)}"
        criteria = task_data["criteria"]
        assert len(criteria) == 13, f"{entry['task_id']}: expected 13 criteria, got {len(criteria)}"
        for c in criteria:
            assert c.get("cited_authority"), f"{entry['task_id']}: missing cited_authority on {c.get('title')}"
        total += len(criteria)
    assert total == 130


def test_generation_metadata_never_leaks_criteria():
    bench = REPO_ROOT / "benchmarks" / "dpdp"
    for tj in sorted(bench.glob("tasks/dpdp-notices/*/task.json")):
        data = json.loads(tj.read_text(encoding="utf-8"))
        meta = _generation_metadata(data, data.get("deliverables", {}))
        assert "criteria" not in meta
        assert data["scorer"] == "llm_judge"


def test_readme_documents_limits_and_disclaimer():
    readme = (REPO_ROOT / "benchmarks" / "dpdp" / "README.md").read_text(encoding="utf-8")
    assert "not lawyer-validated" in readme.lower()
    assert "not legal advice" in readme.lower()
    assert "130" in readme
