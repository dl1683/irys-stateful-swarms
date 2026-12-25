"""Auditable verification report builder from Board, Claim, Source, and Event state."""
from __future__ import annotations

import html
import json
from datetime import datetime, timezone
from typing import Any

from ..swarm.verification import extract_typed_numeric_values
from .state import Board, Claim

_VERIFY_EVENT_KINDS = frozenset({
    "calc_verify_failed",
    "calc_verify_passed",
    "cross_doc_invalid_refs",
    "cross_doc_missing_evidence",
    "cross_doc_verify_failed",
    "cross_doc_verify_passed",
    "cross_doc_verify_unresolved",
})


def _collect_evidence_trace(claim: Claim, board: Board) -> list[dict[str, Any]]:
    """Trace a claim's support_refs (and direct source) to original document evidence."""
    trace: list[dict[str, Any]] = []
    seen: set[str] = set()

    def _visit(c: Claim) -> None:
        if c.id in seen:
            return
        seen.add(c.id)
        if not c.is_derived or c.source_doc:
            trace.append({
                "claim_id": c.id,
                "kind": c.kind,
                "source_doc": c.source_doc,
                "source_section": c.source_section,
                "evidence": c.evidence,
                "source_span": list(c.source_span) if c.source_span is not None else None,
                "active": c.active,
            })
        for ref_id in c.support_refs:
            ref_key = str(ref_id)
            sub = board.find_claim(ref_key)
            if sub is None:
                if ref_key not in seen:
                    seen.add(ref_key)
                    trace.append({
                        "claim_id": ref_key,
                        "kind": "missing",
                        "source_doc": None,
                        "source_section": None,
                        "evidence": "",
                        "source_span": None,
                        "active": False,
                    })
            else:
                _visit(sub)

    for ref_id in claim.support_refs:
        ref_key = str(ref_id)
        sub = board.find_claim(ref_key)
        if sub is None:
            if ref_key not in seen:
                seen.add(ref_key)
                trace.append({
                    "claim_id": ref_key,
                    "kind": "missing",
                    "source_doc": None,
                    "source_section": None,
                    "evidence": "",
                    "source_span": None,
                    "active": False,
                })
        else:
            _visit(sub)

    if not claim.support_refs and (claim.source_doc or claim.evidence):
        trace.append({
            "claim_id": claim.id,
            "kind": claim.kind,
            "source_doc": claim.source_doc,
            "source_section": claim.source_section,
            "evidence": claim.evidence,
            "source_span": list(claim.source_span) if claim.source_span is not None else None,
            "active": claim.active,
        })
    return trace


def build_verification_report(board: Board, *, mode: str = "live_loop") -> dict[str, Any]:
    """Build a structured verification audit report from actual Board state."""
    events_by_claim: dict[str, list[dict[str, Any]]] = {}
    audit_events: list[dict[str, Any]] = []

    for ev in board.events:
        if ev.kind in _VERIFY_EVENT_KINDS or ev.kind in ("blackboard_audit", "verify"):
            ev_dict = {
                "iteration": ev.iteration,
                "kind": ev.kind,
                "message": ev.summary,
                "detail": ev.detail,
            }
            audit_events.append(ev_dict)
            if isinstance(ev.detail, dict) and ev.detail.get("claim_id"):
                cid = str(ev.detail["claim_id"])
                events_by_claim.setdefault(cid, []).append(ev_dict)

    findings: list[dict[str, Any]] = []
    verified_count = 0
    rejected_count = 0
    unresolved_count = 0
    det_refuted_count = 0

    for c in board.claims:
        if not c.active:
            continue
        c_events = events_by_claim.get(c.id, [])
        include = (
            c.kind in ("calculation", "comparison", "contradiction")
            or c.verified is not None
            or bool(c_events)
        )
        if not include:
            continue

        if c.verified is True:
            status = "verified"
            semantic_status = "verified"
            verified_count += 1
        elif c.verified is False:
            status = "rejected"
            semantic_status = "skipped_after_det_rejection"
            rejected_count += 1
        else:
            status = "unresolved"
            semantic_status = (
                "pending_live_llm"
                if mode == "offline_deterministic_demo"
                else "unresolved"
            )
            unresolved_count += 1

        det_reason = ""
        det_category = ""
        by_source: dict[str, list[str]] = {}
        for ev in c_events:
            detail = ev.get("detail") or {}
            if ev["kind"] in (
                "calc_verify_failed",
                "cross_doc_invalid_refs",
                "cross_doc_missing_evidence",
                "cross_doc_verify_failed",
            ):
                det_refuted_count += 1
                det_category = ev["kind"]
                det_reason = str(detail.get("reason") or ev["summary"])
            elif ev["kind"] in ("cross_doc_verify_unresolved", "cross_doc_verify_passed", "calc_verify_passed"):
                if not det_category:
                    det_category = ev["kind"]
                if not det_reason:
                    det_reason = str(detail.get("reason") or ev["summary"])
            if isinstance(detail.get("by_source"), dict) and detail["by_source"]:
                by_source = detail["by_source"]

        det_status_label = {
            "cross_doc_verify_passed": "det_validated",
            "calc_verify_passed": "det_validated",
            "cross_doc_verify_unresolved": "det_ambiguous",
            "calc_verify_failed": "det_rejected_arithmetic",
            "cross_doc_verify_failed": "det_rejected_attribution",
            "cross_doc_invalid_refs": "det_rejected_invalid_refs",
            "cross_doc_missing_evidence": "det_rejected_missing_evidence",
        }.get(det_category, "not_run")

        if det_status_label == "det_validated":
            if c.kind == "contradiction":
                det_status_label = "det_discrepancy"
            elif len(by_source) >= 2:
                per_src_vals = [
                    frozenset(
                        (t["kind"], round(t["value"], 6))
                        for raw_val in vals
                        for t in extract_typed_numeric_values(str(raw_val))
                    )
                    for vals in by_source.values()
                ]
                if len({s for s in per_src_vals if s}) > 1:
                    det_status_label = "det_discrepancy"

        findings.append({
            "id": c.id,
            "kind": c.kind,
            "content": c.content,
            "status": status,
            "deterministic_status": det_status_label,
            "semantic_status": semantic_status,
            "deterministic_outcome": det_category or "not_run",
            "reason": det_reason or ("Verified against source text" if c.verified is True else "Pending semantic verification"),
            "verified": c.verified,
            "confidence": round(c.confidence, 4),
            "created_by": c.created_by,
            "support_refs": list(c.support_refs),
            "by_source_values": by_source,
            "evidence_trace": _collect_evidence_trace(c, board),
            "events": c_events,
        })

    sources_info = [
        {
            "id": s.id,
            "name": s.name,
            "size_bytes": s.size_bytes,
            "read_status": s.read_status,
        }
        for s in board.sources
    ]

    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "mode": mode,
        "instruction": board.instruction,
        "stop_reason": board.stop_reason,
        "summary": {
            "total_sources": len(board.sources),
            "total_active_claims": sum(1 for c in board.claims if c.active),
            "audited_findings": len(findings),
            "verified": verified_count,
            "rejected": rejected_count,
            "unresolved": unresolved_count,
            "deterministic_refutations": det_refuted_count,
        },
        "sources": sources_info,
        "findings": findings,
        "audit_events": audit_events,
    }


def render_verification_report_html(report: dict[str, Any]) -> str:
    """Render a self-contained HTML audit report from build_verification_report output."""
    esc = html.escape
    summary = report.get("summary", {})
    mode = str(report.get("mode", ""))
    mode_label = (
        "Offline Deterministic Audit (Pre-Extracted Claims)"
        if mode == "offline_deterministic_demo"
        else "Live Document Extraction & Verification"
    )

    rows_html: list[str] = []
    for f in report.get("findings", []):
        st = f["status"]
        badge_cls = {
            "verified": "badge-ok",
            "rejected": "badge-bad",
            "unresolved": "badge-warn",
        }.get(st, "badge-warn")

        trace_items: list[str] = []
        for tr in f.get("evidence_trace", []):
            doc_name = esc(str(tr.get("source_doc") or "(missing source)"))
            ev_text = esc(str(tr.get("evidence") or "(no verbatim quote)"))
            cid = esc(str(tr.get("claim_id", "")))
            trace_items.append(
                f"<li><strong>{cid}</strong> · <code>{doc_name}</code>: “{ev_text}”</li>"
            )
        trace_html = (
            f"<ul class='trace-list'>{''.join(trace_items)}</ul>"
            if trace_items
            else "<span class='muted'>No source references</span>"
        )

        det_st = f.get("deterministic_status", "not_run")
        det_badge_cls = (
            "badge-ok" if det_st == "det_validated"
            else ("badge-bad" if det_st.startswith("det_rejected") else "badge-warn")
        )
        sem_st = f.get("semantic_status", st)
        sem_badge_cls = {
            "verified": "badge-ok",
            "skipped_after_det_rejection": "badge-bad",
        }.get(sem_st, "badge-warn")

        claim_prefix = (
            "<span class='rejected-tag'>Rejected Generated Claim:</span> "
            if st == "rejected" else ""
        )
        by_src = f.get("by_source_values") or {}
        by_src_html = ""
        if by_src:
            pairs = "; ".join(
                f"<code>{esc(k)}</code>: {', '.join(esc(v) for v in vals) or '(none)'}"
                for k, vals in by_src.items()
            )
            by_src_html = f"<div class='reason'><strong>Actual source values:</strong> {pairs}</div>"

        rows_html.append(
            f"<tr data-status='{esc(st)}'>"
            f"<td><code>{esc(f['id'])}</code><div class='muted'>{esc(f['kind'])}</div></td>"
            f"<td><span class='badge {det_badge_cls}'>{esc(det_st)}</span></td>"
            f"<td><span class='badge {sem_badge_cls}'>{esc(sem_st)}</span></td>"
            f"<td><div class='claim-text'>{claim_prefix}{esc(f['content'])}</div>"
            f"<div class='reason'>{esc(f['reason'])}</div>{by_src_html}</td>"
            f"<td>{trace_html}</td>"
            f"<td class='num'>{f['confidence']:.2f}</td>"
            f"</tr>"
        )

    sources_pills = "".join(
        f"<span class='doc-pill'>{esc(s['name'])} ({s['size_bytes']:,} B)</span>"
        for s in report.get("sources", [])
    )

    events_rows = "".join(
        f"<tr><td>{ev['iteration']}</td><td><code>{esc(ev['kind'])}</code></td>"
        f"<td>{esc(ev['message'])}</td></tr>"
        for ev in report.get("audit_events", [])
    )

    report_json_safe = esc(json.dumps(report, indent=2))
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>irys — Financial Document Verification Report</title>
<style>
  :root {{
    --bg: #f6f7f9; --surface: #ffffff; --border: #dde2e8;
    --ink: #111827; --muted: #5b6472; --accent: #1d3557;
    --ok-bg: #e7f6ec; --ok-fg: #146c36;
    --bad-bg: #fdecec; --bad-fg: #a61b1b;
    --warn-bg: #fef6e4; --warn-fg: #8a5300;
  }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.45; }}
  .wrap {{ max-width: 1200px; margin: 0 auto; padding: 28px 24px 48px; }}
  header {{ display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }}
  h1 {{ margin: 0; font-size: 20px; font-weight: 600; color: var(--accent); }}
  .sub {{ font-size: 13px; color: var(--muted); margin-top: 4px; }}
  .mode-tag {{ background: #e8eef5; color: var(--accent); padding: 6px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; white-space: nowrap; }}
  .kpis {{ display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin-bottom: 20px; }}
  .kpi {{ background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; }}
  .kpi .label {{ font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }}
  .kpi .val {{ font-size: 24px; font-weight: 600; margin-top: 4px; }}
  .docs {{ margin-bottom: 18px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }}
  .doc-pill {{ background: var(--surface); border: 1px solid var(--border); border-radius: 999px; padding: 4px 10px; font-size: 12px; }}
  .card {{ background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; margin-bottom: 20px; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  th, td {{ text-align: left; padding: 12px 14px; border-bottom: 1px solid var(--border); vertical-align: top; }}
  th {{ background: #f9fafb; font-weight: 600; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.03em; }}
  .badge {{ display: inline-block; padding: 3px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; }}
  .badge-ok {{ background: var(--ok-bg); color: var(--ok-fg); }}
  .badge-bad {{ background: var(--bad-bg); color: var(--bad-fg); }}
  .badge-warn {{ background: var(--warn-bg); color: var(--warn-fg); }}
  .claim-text {{ font-weight: 500; }}
  .reason {{ font-size: 12px; color: var(--muted); margin-top: 4px; }}
  .trace-list {{ margin: 0; padding-left: 16px; font-size: 12px; }}
  .trace-list li {{ margin-bottom: 4px; }}
  .rejected-tag {{ color: var(--bad-fg); font-weight: 700; }}
  .muted {{ color: var(--muted); font-size: 12px; }}
  .num {{ text-align: right; font-variant-numeric: tabular-nums; }}
  details {{ background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; margin-bottom: 16px; }}
  summary {{ cursor: pointer; font-weight: 600; font-size: 13px; color: var(--accent); }}
  pre {{ font-size: 12px; overflow-x: auto; background: #f8fafc; padding: 12px; border-radius: 6px; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Financial Document Verification Report</h1>
      <div class="sub">{esc(report.get('instruction', ''))}</div>
    </div>
    <div class="mode-tag">{esc(mode_label)}</div>
  </header>

  <div class="kpis">
    <div class="kpi"><div class="label">Sources</div><div class="val">{summary.get('total_sources', 0)}</div></div>
    <div class="kpi"><div class="label">Audited Claims</div><div class="val">{summary.get('audited_findings', 0)}</div></div>
    <div class="kpi"><div class="label">Verified</div><div class="val" style="color:var(--ok-fg)">{summary.get('verified', 0)}</div></div>
    <div class="kpi"><div class="label">Rejected</div><div class="val" style="color:var(--bad-fg)">{summary.get('rejected', 0)}</div></div>
    <div class="kpi"><div class="label">Unresolved</div><div class="val" style="color:var(--warn-fg)">{summary.get('unresolved', 0)}</div></div>
  </div>

  <div class="docs"><strong style="font-size:12px;color:var(--muted)">SOURCE DOCUMENTS:</strong> {sources_pills}</div>

  <div class="card">
    <table>
      <thead>
        <tr>
          <th style="width:95px">Claim</th>
          <th style="width:155px">Deterministic</th>
          <th style="width:155px">Semantic</th>
          <th>Finding &amp; Verification Reason</th>
          <th>Source Evidence Trace</th>
          <th style="width:70px;text-align:right">Conf.</th>
        </tr>
      </thead>
      <tbody>
        {''.join(rows_html) if rows_html else '<tr><td colspan="6" class="muted">No audited findings recorded.</td></tr>'}
      </tbody>
    </table>
  </div>

  <details>
    <summary>Audit Event Log ({len(report.get('audit_events', []))} events)</summary>
    <table>
      <thead><tr><th>Iter</th><th>Event</th><th>Message</th></tr></thead>
      <tbody>{events_rows}</tbody>
    </table>
  </details>

  <details>
    <summary>Raw Verification JSON</summary>
    <pre>{report_json_safe}</pre>
  </details>
</div>
</body>
</html>
"""
