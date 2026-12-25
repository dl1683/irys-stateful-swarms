"""Financial Document Verification Workbench.

Provides both an offline deterministic audit path (using real document ingestion,
quote/digit admission, and deterministic verification on pre-extracted claims)
and a live Loop pipeline path (using Gemini extraction, analysis, and LLM
verification), plus a lightweight Starlette UI when `starlette`/`uvicorn` are
available.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from .ingestion import ingest_directory
from .loop.actions import _ingest_claims, _verify_claim_deterministically
from .loop.state import Board, Claim, Source, Target
from .loop.verification_report import (
    build_verification_report,
    render_verification_report_html,
)
from .swarm.models import Document, Task

DEFAULT_DEAL_PACK_DIR = (
    Path(__file__).resolve().parent.parent / "examples" / "financial-deal-pack"
)
DEFAULT_AUDIT_INSTRUCTION = (
    "Audit financial terms, fees, margins, and working capital adjustments across "
    "the Commitment Letter, Draft Credit Agreement, Fee Schedule, and Financial Model."
)

# Pre-extracted leaf claims grounded verbatim in examples/financial-deal-pack/*.txt
_DEAL_PACK_LEAF_CLAIMS: list[dict[str, str]] = [
    {
        "source_doc": "commitment-letter.txt",
        "section": "Section 1.1",
        "content": "commitment-letter.txt sets Revolving Facility Commitment at $1,500,000.",
        "evidence": "Revolving Facility Commitment: $1,500,000 aggregate principal amount.",
    },
    {
        "source_doc": "commitment-letter.txt",
        "section": "Section 1.2",
        "content": "commitment-letter.txt sets Applicable Margin at 2.50%.",
        "evidence": "Applicable Margin: 2.50% per annum over Term SOFR.",
    },
    {
        "source_doc": "commitment-letter.txt",
        "section": "Section 1.3",
        "content": "commitment-letter.txt states Facility Fee is $500,000.",
        "evidence": "Facility Fee: $500,000 payable on the Closing Date.",
    },
    {
        "source_doc": "commitment-letter.txt",
        "section": "Section 2.1",
        "content": "commitment-letter.txt states Net Working Capital Peg Adjustment is -$250,000.",
        "evidence": "Net Working Capital Peg Adjustment: -$250,000 (borrower credit).",
    },
    {
        "source_doc": "credit-agreement.txt",
        "section": "Section 2.1",
        "content": "credit-agreement.txt sets Aggregate Revolving Commitment at $1,200,000.",
        "evidence": "The Aggregate Revolving Commitment of all Lenders on the Closing Date is $1,200,000.",
    },
    {
        "source_doc": "credit-agreement.txt",
        "section": "Section 2.4(a)",
        "content": "credit-agreement.txt sets Applicable Margin at 3.00%.",
        "evidence": "Applicable Margin: 3.00% per annum.",
    },
    {
        "source_doc": "credit-agreement.txt",
        "section": "Section 2.4(b)",
        "content": "credit-agreement.txt states Facility Fee is $700,000.",
        "evidence": "Facility Fee: $700,000 due and payable at closing.",
    },
    {
        "source_doc": "credit-agreement.txt",
        "section": "Section 3.2",
        "content": "credit-agreement.txt states Net Working Capital Peg Adjustment is $250,000.",
        "evidence": "Net Working Capital Peg Adjustment at closing is $250,000.",
    },
    {
        "source_doc": "fee-schedule.txt",
        "section": "Line Item Summary",
        "content": "fee-schedule.txt lists Upfront Arrangement Fee of $500,000.",
        "evidence": "Upfront Arrangement Fee: $500,000",
    },
    {
        "source_doc": "fee-schedule.txt",
        "section": "Line Item Summary",
        "content": "fee-schedule.txt lists Ongoing Monitoring Fee of $10,000/month.",
        "evidence": "Ongoing Monitoring Fee: $10,000/month",
    },
    {
        "source_doc": "financial-model.txt",
        "section": "Key Assumptions",
        "content": "financial-model.txt budgets Annual Monitoring Fee Budget of $120,000/year.",
        "evidence": "Annual Monitoring Fee Budget: $120,000/year",
    },
    {
        "source_doc": "fee-schedule.txt",
        "section": "Line Item Summary",
        "content": "fee-schedule.txt lists Annual Administrative Agent Fee of $25,000.",
        "evidence": "Annual Administrative Agent Fee: $25,000",
    },
    {
        "source_doc": "financial-model.txt",
        "section": "Key Assumptions",
        "content": "financial-model.txt models Annual Administrative Agent Fee of $25,000.",
        "evidence": "Annual Administrative Agent Fee: $25,000",
    },
]

# Derived cross-document claims evaluated deterministically against the ingested leaves
_DEAL_PACK_DERIVED_CLAIMS: list[dict[str, Any]] = [
    {
        "kind": "calculation",
        "content": (
            "fee-schedule.txt lists $25,000; financial-model.txt lists $25,000; "
            "$25,000 - $25,000 = $0."
        ),
        "support_indices": [11, 12],
        "confidence": 0.90,
    },
    {
        "kind": "calculation",
        "content": (
            "commitment-letter.txt states $1,500,000; credit-agreement.txt states "
            "$1,200,000; $1,500,000 - $1,200,000 = $300,000."
        ),
        "support_indices": [0, 4],
        "confidence": 0.85,
    },
    {
        "kind": "contradiction",
        "content": (
            "commitment-letter.txt reports -$250,000 working capital adjustment, "
            "whereas credit-agreement.txt reports $250,000."
        ),
        "support_indices": [3, 7],
        "confidence": 0.85,
    },
    {
        "kind": "contradiction",
        "content": (
            "commitment-letter.txt reports $700,000 facility fee, while "
            "credit-agreement.txt reports $500,000."
        ),
        "support_indices": [2, 6],
        "confidence": 0.85,
    },
    {
        "kind": "comparison",
        "content": (
            "fee-schedule.txt lists an upfront fee of $900,000, matching "
            "commitment-letter.txt ($500,000)."
        ),
        "support_indices": [8, 2],
        "confidence": 0.85,
    },
    {
        "kind": "calculation",
        "content": (
            "credit-agreement.txt states 3.00% margin; commitment-letter.txt states "
            "2.50% margin; 3.00% - 2.50% = 1.00%."
        ),
        "support_indices": [5, 1],
        "confidence": 0.85,
    },
    {
        "kind": "comparison",
        "content": (
            "fee-schedule.txt charges $10,000/month whereas financial-model.txt "
            "budgets $120,000/year."
        ),
        "support_indices": [9, 10],
        "confidence": 0.85,
    },
]


def load_deal_pack_documents(docs_dir: Path = DEFAULT_DEAL_PACK_DIR) -> list[Document]:
    """Ingest deal-pack files using the repository's document ingestion pipeline."""
    return ingest_directory(docs_dir)


def run_offline_deterministic_audit(
    docs_dir: Path = DEFAULT_DEAL_PACK_DIR,
    instruction: str = DEFAULT_AUDIT_INSTRUCTION,
) -> tuple[Board, dict[str, Any]]:
    """Run real ingestion, admission, and deterministic verification on pre-extracted claims."""
    documents = load_deal_pack_documents(docs_dir)
    if not documents:
        raise FileNotFoundError(f"No supported documents found in {docs_dir}")

    board = Board(instruction=instruction, output_dir=str(docs_dir))
    board.add_target(Target(
        id="t1",
        need="Verify cross-document financial terms, fees, margins, and adjustments",
        materiality="critical",
    ))

    sources_by_name: dict[str, Source] = {}
    for doc in documents:
        src = Source(
            id=doc.id,
            name=doc.name,
            path=str(doc.metadata.get("path", "")),
            size_bytes=doc.size_bytes,
            _doc=doc,
        )
        board.add_source(src)
        sources_by_name[doc.name] = src

    admitted_leaf_ids: list[str] = []
    for item in _DEAL_PACK_LEAF_CLAIMS:
        src = sources_by_name.get(item["source_doc"])
        if src is None:
            raise ValueError(f"Deal-pack source missing on disk: {item['source_doc']}")
        res = _ingest_claims(
            {
                "claims": [
                    {
                        "kind": "observation",
                        "content": item["content"],
                        "section": item["section"],
                        "evidence": item["evidence"],
                        "confidence": 0.9,
                    }
                ]
            },
            board,
            source=src,
            created_by="pre_extracted_demo",
            bind_to=["t1"],
        )
        if res.get("claims", 0) < 1:
            raise RuntimeError(f"Pre-extracted leaf claim failed admission: {item['content']}")
        admitted_leaf_ids.append(board.claims[-1].id)

    for spec in _DEAL_PACK_DERIVED_CLAIMS:
        sup_refs = [admitted_leaf_ids[idx] for idx in spec["support_indices"]]
        claim = Claim(
            kind=spec["kind"],
            content=spec["content"],
            support_refs=sup_refs,
            confidence=spec["confidence"],
            created_by="pre_extracted_demo",
        )
        board.add_claim(claim)
        board.bind_claim(claim.id, ["t1"])
        _verify_claim_deterministically(claim, board)

    board.stop_reason = "offline_deterministic_audit_complete"
    report = build_verification_report(board, mode="offline_deterministic_demo")
    return board, report


def run_live_loop_audit(
    docs_dir: Path = DEFAULT_DEAL_PACK_DIR,
    instruction: str = DEFAULT_AUDIT_INSTRUCTION,
    *,
    worker_model: str | None = None,
    smart_model: str | None = None,
) -> tuple[Board, dict[str, Any]]:
    """Run the full Loop ingestion, LLM extraction, analysis, and verification pipeline."""
    if not (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")):
        raise RuntimeError(
            "GEMINI_API_KEY or GOOGLE_API_KEY is required for live document extraction and LLM verification."
        )
    documents = load_deal_pack_documents(docs_dir)
    if not documents:
        raise FileNotFoundError(f"No supported documents found in {docs_dir}")

    from .loop import run_loop
    from .providers.gemini import GeminiCaller

    w_model = worker_model or os.getenv("SWARM_WORKER_MODEL", "gemini-3.1-flash-lite")
    s_model = smart_model or os.getenv("SWARM_SMART_MODEL", "gemini-3.5-flash")
    worker_caller = GeminiCaller(model=w_model)
    smart_caller = GeminiCaller(model=s_model) if s_model != w_model else worker_caller

    task = Task(
        instruction=instruction,
        documents=documents,
        metadata={"source": "workbench-live"},
        output_dir=str(docs_dir / ".workbench_out"),
    )
    _, board = run_loop(
        task,
        worker_caller,
        smart_caller=smart_caller,
        synthesis_caller=smart_caller,
    )
    report = build_verification_report(board, mode="live_loop")
    return board, report


_ASSETS_DIR = Path(__file__).resolve().parent / "workbench_assets"


def _extract_doc_metadata(doc: Document) -> dict[str, str]:
    """Derive document type and header date/version strictly from actual text/filename."""
    name_lower = doc.name.lower()
    if "commitment" in name_lower:
        doc_type = "Commitment Letter"
    elif "credit" in name_lower:
        doc_type = "Credit Agreement"
    elif "fee" in name_lower:
        doc_type = "Fee Schedule"
    elif "model" in name_lower:
        doc_type = "Financial Model"
    else:
        doc_type = "Financial Document"

    version_or_date = ""
    for line in doc.text.splitlines()[:8]:
        m = re.match(r"^\s*(Date|Version|Prepared by)\s*:\s*(.+?)\s*$", line, re.IGNORECASE)
        if m:
            version_or_date = f"{m.group(1)}: {m.group(2)}"
            break

    tx_name = ""
    first_line = (doc.text.splitlines()[0] if doc.text.splitlines() else "").strip()
    if "—" in first_line:
        tx_name = first_line.split("—", 1)[0].strip()

    return {
        "doc_type": doc_type,
        "version_or_date": version_or_date,
        "transaction_name": tx_name,
    }


def _workbench_html() -> str:
    return (_ASSETS_DIR / "index.html").read_text(encoding="utf-8")


def create_workbench_app(docs_dir: Path = DEFAULT_DEAL_PACK_DIR):
    """Create the Starlette ASGI application for the verification workbench."""
    try:
        from starlette.applications import Starlette
        from starlette.responses import HTMLResponse, JSONResponse, Response
        from starlette.routing import Route
    except ImportError as exc:
        raise RuntimeError(
            "Starlette is required for the web workbench (install `mcp>=1.0.0,<2.0.0` or `starlette`)."
        ) from exc

    state: dict[str, Any] = {"latest_report": None}

    async def index(_request):
        return HTMLResponse(_workbench_html())

    async def asset_css(_request):
        return Response(
            (_ASSETS_DIR / "styles.css").read_text(encoding="utf-8"),
            media_type="text/css; charset=utf-8",
        )

    async def asset_js(_request):
        return Response(
            (_ASSETS_DIR / "app.js").read_text(encoding="utf-8"),
            media_type="application/javascript; charset=utf-8",
        )

    async def deal_pack(_request):
        docs = load_deal_pack_documents(docs_dir)
        tx_name = ""
        doc_items: list[dict[str, Any]] = []
        for d in docs:
            meta = _extract_doc_metadata(d)
            if not tx_name and meta["transaction_name"]:
                tx_name = meta["transaction_name"]
            doc_items.append({
                "id": d.id,
                "name": d.name,
                "size_bytes": d.size_bytes,
                "preview": d.text[:400],
                "text": d.text,
                "doc_type": meta["doc_type"],
                "version_or_date": meta["version_or_date"],
            })
        return JSONResponse({
            "docs_dir": str(docs_dir),
            "transaction_name": tx_name or "Financial Deal Pack",
            "documents": doc_items,
        })

    async def verify(request):
        try:
            body = await request.json()
        except Exception:
            body = {}
        mode = str(body.get("mode", "offline")).strip().lower()
        instruction = str(body.get("instruction") or DEFAULT_AUDIT_INSTRUCTION).strip()
        try:
            if mode == "live":
                _, report = run_live_loop_audit(docs_dir=docs_dir, instruction=instruction)
            else:
                _, report = run_offline_deterministic_audit(docs_dir=docs_dir, instruction=instruction)
        except Exception as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        state["latest_report"] = report
        return JSONResponse(report)

    async def report_json(_request):
        if state["latest_report"] is None:
            return JSONResponse({"error": "No verification report generated yet."}, status_code=404)
        return JSONResponse(state["latest_report"])

    async def report_html(_request):
        if state["latest_report"] is None:
            return HTMLResponse("<p>No verification report generated yet.</p>", status_code=404)
        return HTMLResponse(render_verification_report_html(state["latest_report"]))

    routes = [
        Route("/", index, methods=["GET"]),
        Route("/assets/styles.css", asset_css, methods=["GET"]),
        Route("/assets/app.js", asset_js, methods=["GET"]),
        Route("/api/deal-pack", deal_pack, methods=["GET"]),
        Route("/api/verify", verify, methods=["POST"]),
        Route("/api/report.json", report_json, methods=["GET"]),
        Route("/api/report.html", report_html, methods=["GET"]),
    ]
    return Starlette(routes=routes)


def serve_workbench(
    docs_dir: Path = DEFAULT_DEAL_PACK_DIR,
    host: str = "127.0.0.1",
    port: int = 8765,
) -> None:
    """Launch the local Financial Document Verification Workbench server."""
    try:
        import uvicorn
    except ImportError as exc:
        raise RuntimeError(
            "Uvicorn is required to serve the web workbench (install `mcp>=1.0.0,<2.0.0` or `uvicorn`)."
        ) from exc
    app = create_workbench_app(docs_dir=docs_dir)
    uvicorn.run(app, host=host, port=port)
