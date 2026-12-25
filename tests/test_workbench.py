"""End-to-end tests for the Verification Report, CLI verify, and Starlette Workbench."""
from __future__ import annotations

import json
import subprocess
import sys

import pytest

from src.loop.verification_report import (
    build_verification_report,
    render_verification_report_html,
)
from src.workbench import (
    DEFAULT_DEAL_PACK_DIR,
    create_workbench_app,
    load_deal_pack_documents,
    run_offline_deterministic_audit,
)


def test_deal_pack_ingestion_and_offline_audit_end_to_end():
    docs = load_deal_pack_documents(DEFAULT_DEAL_PACK_DIR)
    assert len(docs) == 4
    names = {d.name for d in docs}
    assert names == {
        "commitment-letter.txt",
        "credit-agreement.txt",
        "fee-schedule.txt",
        "financial-model.txt",
    }

    board, report = run_offline_deterministic_audit(DEFAULT_DEAL_PACK_DIR)
    assert report["mode"] == "offline_deterministic_demo"
    s = report["summary"]
    assert s["total_sources"] == 4
    assert s["audited_findings"] == 7
    # Offline mode never simulates LLM verified=True; 3 invalid claims are refuted,
    # 4 consistent/ambiguous claims remain unresolved pending Live LLM confirmation.
    assert s["verified"] == 0
    assert s["rejected"] == 3
    assert s["unresolved"] == 4
    assert s["deterministic_refutations"] == 3

    det_statuses = [f["deterministic_status"] for f in report["findings"]]
    sem_statuses = [f["semantic_status"] for f in report["findings"]]
    assert "det_validated" in det_statuses
    assert "det_discrepancy" in det_statuses
    assert "det_rejected_attribution" in det_statuses
    assert "det_rejected_arithmetic" in det_statuses
    assert "det_ambiguous" in det_statuses
    assert "pending_live_llm" in sem_statuses
    assert "skipped_after_det_rejection" in sem_statuses

    outcomes = [f["deterministic_outcome"] for f in report["findings"]]
    assert "cross_doc_verify_failed" in outcomes
    assert "calc_verify_failed" in outcomes
    assert "cross_doc_verify_unresolved" in outcomes
    assert "cross_doc_verify_passed" in outcomes

    for f in report["findings"]:
        assert len(f["evidence_trace"]) >= 2
        assert all(tr["source_doc"] and tr["evidence"] for tr in f["evidence_trace"])

    html_out = render_verification_report_html(report)
    assert "Financial Document Verification Report" in html_out
    assert "commitment-letter.txt" in html_out
    assert "cross_doc_verify_failed" in html_out
    assert len(board.events) >= 6


def test_workbench_asgi_endpoints_and_report_exports(monkeypatch):
    starlette_testclient = pytest.importorskip("starlette.testclient")
    TestClient = starlette_testclient.TestClient

    app = create_workbench_app(DEFAULT_DEAL_PACK_DIR)
    client = TestClient(app)

    home = client.get("/")
    assert home.status_code == 200
    assert "Financial Document Verification Workbench" in home.text
    assert "Documents Loaded" in home.text
    assert "Not run" in home.text
    assert "Findings Preview" in home.text
    assert "Overview" in home.text
    assert "Evidence review" in home.text
    assert "Audit report" in home.text

    css = client.get("/assets/styles.css")
    assert css.status_code == 200
    assert "--irys-mint" in css.text

    js = client.get("/assets/app.js")
    assert js.status_code == 200
    assert "translateFinding" in js.text

    pack = client.get("/api/deal-pack")
    assert pack.status_code == 200
    pack_data = pack.json()
    assert pack_data["transaction_name"] == "PROJECT TITAN"
    assert len(pack_data["documents"]) == 4
    assert all(d.get("doc_type") and d.get("text") for d in pack_data["documents"])

    assert client.get("/api/report.json").status_code == 404
    assert client.get("/api/report.html").status_code == 404

    res = client.post("/api/verify", json={"mode": "offline", "instruction": "Audit fees"})
    assert res.status_code == 200
    body = res.json()
    assert body["summary"]["rejected"] == 3
    assert body["summary"]["unresolved"] == 4

    rep_json = client.get("/api/report.json")
    assert rep_json.status_code == 200
    assert rep_json.json()["summary"]["audited_findings"] == 7

    rep_html = client.get("/api/report.html")
    assert rep_html.status_code == 200
    assert "Financial Document Verification Report" in rep_html.text

    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    live_err = client.post("/api/verify", json={"mode": "live"})
    assert live_err.status_code == 400
    assert "GEMINI_API_KEY" in live_err.json()["error"]


def test_cli_verify_writes_json_and_html_reports(tmp_path):
    out_dir = tmp_path / "verify_out"
    result = subprocess.run(
        [sys.executable, "-m", "src.cli", "verify", "--mode", "offline", "--output", str(out_dir)],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert "rejected=3" in result.stdout
    json_path = out_dir / "verification_report.json"
    html_path = out_dir / "verification_report.html"
    assert json_path.is_file()
    assert html_path.is_file()
    parsed = json.loads(json_path.read_text(encoding="utf-8"))
    assert parsed["summary"]["audited_findings"] == 7
    assert "Financial Document Verification Report" in html_path.read_text(encoding="utf-8")
