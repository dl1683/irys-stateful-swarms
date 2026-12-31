"""The target-closing loop — one loop over one state model.

    seed → triage → [controller → execute → maintain]* → plan → synthesize

Every iteration the controller sees compact state and decides; executors
do bounded work in parallel; convergence is explicit closure of material
targets with a recorded stop reason — never a silent timer expiry.
"""
from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from ..mcp_client import UtilityRegistry
from ..models import ModelCaller, Task
from ..web_search import extract_source_exclusions, redact_excluded, render_citations
from .actions import auto_bind, bulk_extract_frontier, execute_actions, finalize_bulk_extraction
from .control import (
    _force_analysis_gate,
    blackboard_audit, controller_decide, maintain_ledger, reframe_ledger,
    seed_targets, should_maintain,
)
from .state import Board, Source
from .synthesis import plan_synthesis, synthesize, write_final_state
from .triage import triage_sources

BUDGET_STOP_PCT = float(os.getenv("LOOP_BUDGET_STOP_PCT", "85"))
DIMINISHING_ROUNDS = 2
ANALYSIS_ENRICHMENT = os.getenv("LOOP_ANALYSIS_ENRICHMENT", "0").strip() in ("1", "true", "yes")
_ENRICHMENT_MAX_CALLS = int(os.getenv("LOOP_ENRICHMENT_MAX_CALLS", "15"))
_ENRICHMENT_MIN_OBS = int(os.getenv("LOOP_ENRICHMENT_MIN_OBS", "3"))
_ENRICHMENT_MAX_DERIVED = int(os.getenv("LOOP_ENRICHMENT_MAX_DERIVED", "1"))
# Iterations at which the blackboard is rebuilt (reframe pass): the ledger is
# re-derived from accumulated understanding — splits, new questions, reopens.
REFRAME_ITERATIONS = tuple(
    int(x) for x in os.getenv("LOOP_REFRAME_ITERATIONS", "3,7").split(",") if x.strip()
)
AUDIT_EVERY = int(os.getenv("LOOP_AUDIT_EVERY", "3"))


# Optional signals the loop can compute on its board. They cost nothing and
# permit nothing: web search and tools have their own switches.
UTILITIES = ("cross_silo",)


def parse_utilities(raw: str) -> tuple[str, ...]:
    """Comma-separated utility names; ``none`` turns all of them off."""
    names = [n for n in (part.strip().lower() for part in raw.split(",")) if n]
    if names == ["none"]:
        return ()
    unknown = [n for n in names if n not in UTILITIES]
    if unknown or not names:
        raise ValueError(f"unknown utilities {', '.join(unknown) or raw!r}; "
                         f"choose from {', '.join(UTILITIES)}, or none")
    return tuple(dict.fromkeys(names))


def _env_flag(name: str, default: bool, fallback: str = "") -> bool:
    raw = (os.getenv(name) or (os.getenv(fallback) if fallback else "") or "").strip().lower()
    return default if not raw else raw in ("1", "true", "yes", "on")


@dataclass
class LoopConfig:
    """Everything one run can vary.

    ``smart_every``: 0 gives every iteration to the smart caller; N gives it
    the first and every Nth iteration, and the worker the others.
    ``enabled_utilities``: which of ``UTILITIES`` run; no name in it can
    enable web search or a tool.
    ``extra``: ``token_budget`` overrides the run's token budget.
    """
    max_iterations: int = 12
    web_search_enabled: bool = False
    allow_bulk_admission: bool = True
    verify_claims: bool = True
    max_output_tokens: int = 8192
    smart_every: int = 0
    enabled_utilities: tuple[str, ...] = UTILITIES
    extra: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_env(cls, *, enabled_utilities: tuple[str, ...] | None = None) -> "LoopConfig":
        """The environment's configuration; a given argument wins over its variable."""
        if enabled_utilities is None:
            raw = os.getenv("IRYS_UTILITIES", "").strip()
            enabled_utilities = parse_utilities(raw) if raw else cls.enabled_utilities
        return cls(
            enabled_utilities=tuple(enabled_utilities),
            max_iterations=int(os.getenv("LOOP_MAX_ITERATIONS") or cls.max_iterations),
            web_search_enabled=_env_flag("IRYS_WEB_SEARCH", cls.web_search_enabled, "SWARM_WEB_SEARCH"),
            allow_bulk_admission=_env_flag("LOOP_BULK_ADMISSION", cls.allow_bulk_admission),
            verify_claims=_env_flag("LOOP_VERIFY_CLAIMS", cls.verify_claims),
            max_output_tokens=int(os.getenv("LOOP_MAX_OUTPUT_TOKENS") or cls.max_output_tokens),
            smart_every=int(os.getenv("LOOP_SMART_EVERY") or cls.smart_every),
        )


def _analysis_enrichment(board, worker_caller, smart_caller):
    """Post-convergence pass: run analyze on under-analyzed targets.

    Fires only when LOOP_ANALYSIS_ENRICHMENT=1. Identifies targets with
    many raw observations but few derived claims and dispatches analysis
    calls to increase the derive ratio before synthesis.
    """
    if board.budget_used_pct() >= BUDGET_STOP_PCT:
        board.log("analysis_enrichment", "skipped: budget exhausted")
        return

    candidates = []
    for t in board.targets:
        if t.status == "waived":
            continue
        bound = board.claims_for_target(t)
        obs = [c for c in bound if c.active and not c.is_derived]
        derived = [c for c in bound if c.active and c.is_derived]
        if len(obs) >= _ENRICHMENT_MIN_OBS and len(derived) <= _ENRICHMENT_MAX_DERIVED:
            candidates.append((t, len(obs), len(derived)))

    candidates.sort(key=lambda x: (-x[1], x[0].rank))
    candidates = candidates[:_ENRICHMENT_MAX_CALLS]

    if not candidates:
        board.log("analysis_enrichment", "no under-analyzed targets found")
        return

    board.log(
        "analysis_enrichment",
        f"enriching {len(candidates)} under-analyzed targets "
        f"(min_obs={_ENRICHMENT_MIN_OBS}, max_derived={_ENRICHMENT_MAX_DERIVED})",
        detail={"targets": [c[0].id for c in candidates]},
    )

    actions = []
    for t, obs_count, derived_count in candidates:
        actions.append({
            "kind": "analyze",
            "target_id": t.id,
            "instruction": (
                f"This target has {obs_count} raw observations but only "
                f"{derived_count} derived conclusions. Derive calculations, "
                f"comparisons, cross-document connections, risk assessments, "
                f"and actionable conclusions from the bound evidence."
            ),
        })

    derived_before = sum(1 for c in board.claims if c.is_derived)
    summary = execute_actions(actions, board, worker_caller,
                              smart_caller=smart_caller)
    derived_added = sum(1 for c in board.claims if c.is_derived) - derived_before

    if derived_added > 0 or summary.get("claims", 0) > 0:
        bind_result = auto_bind(board, worker_caller,
                                budget_stop_pct=BUDGET_STOP_PCT)
        board.log("analysis_enrichment_bind", "post-enrichment auto_bind",
                  detail=bind_result)

    board.log(
        "analysis_enrichment_done",
        f"enrichment complete: {derived_added} derived claims added from "
        f"{len(candidates)} targets",
        detail={**summary, "derived_added": derived_added},
    )
    board.snapshot("enriched")


def _defer_for_closure_review(board: Board, max_iterations: int, stop: str) -> bool:
    """Whether to give the controller one more round before this stop is accepted.

    It gets one while a closure disturbed by later evidence awaits a decision
    and iterations remain; the logged event tells it why. That round follows at
    once, with nothing in between that could change what there is to decide.
    """
    pending = board.unreviewed_disturbances()
    if not pending:
        return False
    deferred = board.iteration < max_iterations
    board.log(
        "closure_review_due" if deferred else "closure_review_missed",
        f"{stop} {'deferred' if deferred else 'accepted at the iteration limit'}: "
        f"{len(pending)} disturbed closures not reviewed",
        detail={"stop": stop, "targets": [r["target_id"] for r in pending]},
    )
    if deferred:
        board.snapshot()
    return deferred


def _honest_stop(board: Board, reason: str, max_iterations: int) -> str:
    """The stop reason, which is not convergence while disturbed closures await review."""
    pending = len(board.unreviewed_disturbances())
    if not pending:
        return reason
    if reason.startswith("converged"):
        reason = (f"max_iterations ({max_iterations})" if board.iteration >= max_iterations
                  else f"budget ({board.budget_used_pct()}%)")
    return f"{reason}; unreviewed_disturbances ({pending})"


def _investigate(board: Board, worker_caller: ModelCaller, smart: ModelCaller, auditor: ModelCaller,
                 config: LoopConfig) -> None:
    """Rounds of deciding and acting until a stop holds; sets ``board.stop_reason``."""
    max_iterations = config.max_iterations
    last_summary: dict = {}
    quiet_rounds = 0
    open_history: list[int] = []
    closeout = False

    while True:
        # ── Entry-admission gates ──
        # Do not pay for a controller call when no transaction can begin.
        # Gates fire before the iteration increment so rejected entries
        # leave board.iteration unchanged.
        if board.iteration >= max_iterations:
            board.stop_reason = f"max_iterations_entry ({max_iterations})"
            break
        if board.budget_used_pct() >= BUDGET_STOP_PCT:
            board.stop_reason = (
                f"budget_entry ({board.budget_used_pct()}%); "
                f"{len(board.material_open_targets())} material targets open"
            )
            break

        board.iteration += 1

        derived_before = sum(1 for c in board.claims if c.is_derived)
        resolved_before = len(board.resolved_targets())

        every = config.smart_every
        lead = smart if every <= 0 or board.iteration == 1 or board.iteration % every == 0 else worker_caller
        decision = controller_decide(
            lead, board, last_summary,
            max_iterations=max_iterations, closeout=closeout,
        )

        # ── Legacy hazard telemetry (shadow measurement of old ordering) ──
        # Record what stopping before dispatch would have done at this point,
        # before dispatch. All three predicates are always present as booleans.
        pre_dispatch_open = board.material_open_targets()
        budget_pct_before_dispatch = board.budget_used_pct()
        converge_would_fire = bool(decision["converge"] and not pre_dispatch_open)
        legacy_hazards = {
            "convergence": converge_would_fire,
            "max_iterations": board.iteration >= max_iterations,
            "budget": budget_pct_before_dispatch >= BUDGET_STOP_PCT,
        }
        legacy_first_stop = None
        for hazard_key in ("convergence", "max_iterations", "budget"):
            if legacy_hazards[hazard_key]:
                legacy_first_stop = hazard_key
                break

        # ── Committed transaction: dispatch the full admitted envelope ──
        actions = tuple(decision.get("actions") or ())
        action_summary: dict = {}
        if actions:
            action_summary = execute_actions(
                list(actions), board, worker_caller, smart_caller=lead,
            )

        derived_added = sum(1 for c in board.claims if c.is_derived) - derived_before
        resolved_delta = len(board.resolved_targets()) - resolved_before
        action_summary["derived_added"] = derived_added

        new_claims = (derived_added > 0) or (action_summary.get("claims", 0) > 0)
        if new_claims:
            bind_result = auto_bind(board, worker_caller,
                                    budget_stop_pct=BUDGET_STOP_PCT)
            action_summary["auto_bind"] = bind_result

        last_summary = action_summary
        semantic_progress = bool(
            derived_added > 0
            or resolved_delta > 0
            or decision.get("reopened", 0) > 0
            or action_summary.get("claims", 0) > 0
            or action_summary.get("new_observations", 0) > 0
            or action_summary.get("reopened", 0) > 0
        )
        quiet_rounds = 0 if semantic_progress else quiet_rounds + 1

        board.log(
            "action_transaction_shadow",
            "admitted controller transaction completed",
            detail={
                "iteration": board.iteration,
                "selected_action_count": len(actions),
                "dispatcher_envelope_count": len(actions),
                "selected_but_undispatched": 0,
                "derived_added": derived_added,
                "resolved_delta": resolved_delta,
                "legacy_hazards": legacy_hazards,
                "legacy_first_stop": legacy_first_stop,
                "semantic_progress": semantic_progress,
                "budget_pct_before_dispatch": budget_pct_before_dispatch,
                "budget_pct_after_transaction": board.budget_used_pct(),
            },
        )

        # ── Post-transaction stop predicates (read committed state) ──
        material_open = board.material_open_targets()
        open_history.append(len(material_open))
        closeout = (
            board.iteration >= max_iterations // 2
            and len(open_history) >= 2
            and open_history[-1] >= open_history[-2] > 0
        )
        if closeout:
            board.log(
                "closeout",
                f"{len(material_open)} material targets not shrinking",
            )

        if decision["converge"]:
            if not material_open:
                if _defer_for_closure_review(board, max_iterations, "convergence"):
                    continue
                board.stop_reason = f"converged: {decision['converge_reason']}"
                break
            board.log(
                "converge_denied",
                f"{len(material_open)} material targets still open",
                detail={"targets": [t.id for t in material_open]},
            )

        if board.iteration >= max_iterations:
            board.stop_reason = (
                f"max_iterations ({max_iterations}); "
                f"{len(material_open)} material targets open"
            )
            break

        post_budget_pct = board.budget_used_pct()
        if post_budget_pct >= BUDGET_STOP_PCT:
            board.stop_reason = (
                f"budget ({post_budget_pct}%); "
                f"{len(material_open)} material targets open"
            )
            break

        if quiet_rounds >= DIMINISHING_ROUNDS:
            if _defer_for_closure_review(board, max_iterations, "diminishing_returns"):
                continue
            board.stop_reason = (
                f"diminishing_returns ({quiet_rounds} quiet rounds); "
                f"{len(material_open)} material targets open"
            )
            break

        # ── Reframe / maintenance / audit / forced-analysis / snapshot ──
        if board.iteration in REFRAME_ITERATIONS:
            reframe_ledger(smart, board)
            open_history.clear()
            closeout = False
        elif should_maintain(board) or closeout:
            maintain_ledger(smart, board, closeout=closeout)

        if (AUDIT_EVERY > 0
                and board.iteration > 0
                and board.iteration % AUDIT_EVERY == 0
                and board.open_targets()):
            try:
                blackboard_audit(auditor, board)
            except Exception as exc:
                board.log("blackboard_audit", f"audit failed: {exc}",
                          detail={"error": str(exc)})

        forced = []
        _force_analysis_gate(board, forced)
        if forced:
            derived_before_forced = sum(1 for c in board.claims if c.is_derived)
            extra = execute_actions(forced, board, worker_caller,
                                       smart_caller=smart)
            derived_added_forced = (
                sum(1 for c in board.claims if c.is_derived) - derived_before_forced
            )
            board.log("force_analyze_exec",
                      f"executed {len(forced)} forced analyze actions",
                      detail=extra)
            if derived_added_forced > 0 or extra.get("claims", 0) > 0:
                bind_result = auto_bind(board, worker_caller,
                                        budget_stop_pct=BUDGET_STOP_PCT)
                board.log("force_analyze_bind", "post-forced auto_bind",
                          detail=bind_result)

        board.snapshot()


def _checked_deliverables(deliverables: Any) -> dict[str, str]:
    """Declared output files. Each must stay inside the output directory."""
    if not deliverables:
        return {}
    if not isinstance(deliverables, dict):
        raise ValueError("deliverables must map a name to a file name")
    for filename in deliverables.values():
        path = PureWindowsPath(str(filename))  # splits on both separators
        if (not isinstance(filename, str) or not filename.strip() or path.anchor
                or ".." in path.parts or PurePosixPath(filename).is_absolute()):
            raise ValueError(f"deliverable {filename!r} is not a file inside the output directory")
        if path.parts[0].rstrip(" .").lower() == "loop":  # Windows drops trailing dots and spaces
            raise ValueError(f"deliverable {filename!r} is in loop/, which holds the run's own artifacts")
    return dict(deliverables)


def _finish_outputs(board: Board, texts: dict[str, str]) -> tuple[dict[str, str], list[dict[str, Any]]]:
    """Redact excluded sources and number the web citations of every file."""
    grounded = {c.source_id for c in board.claims if c.active and c.source_id}
    citations = [
        {"url": s.requested_url or s.name, "final_url": s.name, "title": s.title, "source_id": s.id}
        for s in board.sources if s.kind == "web" and s.id in grounded
    ]
    exclusions = board.metadata.get("source_exclusions") or []
    finished = {}
    for filename, text in texts.items():
        text = redact_excluded(text, exclusions)
        if board.allows("search"):
            text = render_citations(text, citations)
            if filename.lower().endswith(".xlsx"):
                text = text.replace("\n## References\n", "\n## Sheet: References\n")
        finished[filename] = text
    return finished, citations


def _result(board: Board, texts: dict[str, str], citations: list[dict[str, Any]],
            started: float) -> dict[str, Any]:
    declared = board.metadata["deliverables"]
    if len(texts) == 1:
        answer = next(iter(texts.values()))
    else:
        answer = "\n\n".join(f"# {name}\n\n{text}" for name, text in texts.items())
    files: dict[str, str] = {}
    if declared and board.output_dir:
        from ..runner import _write_deliverables  # the one writer; runner imports this package
        out = Path(board.output_dir)
        files = {name: str(out / name) for name in _write_deliverables(texts, declared, out)}
    known = board.usage_known
    return {
        "answer": answer,
        "files": files,
        "board": board,
        "citations": citations,
        "metrics": {
            "iterations": board.iteration,
            "tokens_input": board.tokens_input if known else None,
            "tokens_output": board.tokens_output if known else None,
            "tokens_total": board.total_tokens_used if known else None,
            "usage_known": known,
            "cost_usd": board.cost_usd if known else None,
            "wall_seconds": round(time.monotonic() - started, 3),
        },
        "receipt": _receipt(board),
    }


def _receipt(board: Board) -> dict[str, Any]:
    """What the run did, from the board alone. Unknown usage is None, never 0."""
    known = board.usage_known
    checked = [c for c in board.claims if c.active and c.verified]
    _, unlinked = board.unlinked_bridges(limit=0)
    return {
        "stop_reason": board.stop_reason,
        "iterations": board.iteration,
        "sources_registered": len(board.sources),
        "sources_read": sum(1 for s in board.sources if s.read_status == "read"),
        # Distinct sources behind the claims that passed verification.
        "sources_verified": len(frozenset().union(*map(board.independent_sources, checked))),
        "claims": len(board.claims),
        "claims_verified": len(checked),
        "targets": {status: sum(1 for t in board.targets if t.status == status)
                    for status in ("open", "closed", "waived", "blocked")},
        "targets_reopened": list(dict.fromkeys(
            e.detail["target_id"] for e in board.events if e.kind == "reopen")),
        "bridges_unlinked": unlinked,
        "pairs_reconciled": len(board.reconciled_pairs),
        "constraints": list(board.constraints),
        "utilities_enabled": list(board.metadata["enabled_utilities"]),
        "web_search_enabled": board.allows("search"),
        "tool_calls": [{"server": o["server"], "name": o["name"], "ok": o["ok"]}
                       for o in board.observations],
        "source_exclusions": list(board.metadata.get("source_exclusions") or []),
        "usage_known": known,
        "tokens_total": board.total_tokens_used if known else None,
        "cost_usd": board.cost_usd if known else None,
        "metered_tokens": board.total_tokens_used,  # a lower bound if a call was unmetered
        "unmetered_calls": board.unmetered_calls,
    }


RECEIPT_FILES = ("receipt.json", "receipt.md")


def _write_receipt(receipt: dict[str, Any], output_dir: Path) -> None:
    """The one writer of receipts. ``loop/`` can hold no deliverable."""
    def shown(value: Any) -> str:
        if value is None:
            return "unknown"
        if isinstance(value, bool):
            return "yes" if value else "no"
        if isinstance(value, dict):
            return ", ".join(f"{k} {v}" for k, v in value.items())
        if isinstance(value, list):
            return "; ".join(
                f"{v['server']}/{v['name']} {'ok' if v['ok'] else 'failed'}" if isinstance(v, dict) else str(v)
                for v in value) or "none"
        return str(value) or "none"

    folder = output_dir / "loop"
    folder.mkdir(parents=True, exist_ok=True)
    as_json, as_text = (folder / name for name in RECEIPT_FILES)
    as_json.write_text(json.dumps(receipt, indent=2, default=str), encoding="utf-8")
    lines = [f"- {key.replace('_', ' ').capitalize()}: {' '.join(shown(value).split())}" for key, value in receipt.items()]
    as_text.write_text("# Run receipt\n\n" + "\n".join(lines) + "\n", encoding="utf-8")


def run_loop(task: Task, worker_caller: ModelCaller, smart_caller: ModelCaller | None = None, *,
             config: LoopConfig | None = None, utilities: UtilityRegistry | None = None,
             output_dir: Path | None = None, **kwargs) -> dict[str, Any]:
    """Run the loop on a task.

    worker_caller: runs the read, search, bind and verify executors.
    smart_caller: runs seed, triage, controller, maintenance and analyze.
    utilities: tools the operator allows; the caller opens and closes them.
    output_dir: where deliverables go, and under ``loop/`` the run's own
        artifacts, receipt included; without it nothing is written.
    Further keywords: ``synthesis_caller`` (seed and synthesis, default smart)
    and ``audit_caller`` (periodic audit, default synthesis).

    Returns ``answer``, ``files`` (declared file name -> written path),
    ``board``, ``citations``, ``metrics`` and ``receipt``. Token metrics are
    None if any call did not report its usage.
    """
    synth = kwargs.pop("synthesis_caller", None) or smart_caller or worker_caller
    auditor = kwargs.pop("audit_caller", None) or synth
    if kwargs:
        raise TypeError(f"run_loop() got unexpected keyword arguments: {', '.join(sorted(kwargs))}")
    smart = smart_caller or worker_caller
    config = config or LoopConfig.from_env()
    started = time.monotonic()
    max_iterations = config.max_iterations
    if not task.documents and not config.web_search_enabled and utilities is None:
        raise ValueError("nothing to investigate: no documents, no web search and no tools")

    metadata = dict(task.metadata or {})
    metadata["deliverables"] = _checked_deliverables(task.deliverables or metadata.get("deliverables"))
    metadata["web_search_enabled"] = config.web_search_enabled
    metadata["verify_claims"] = config.verify_claims
    metadata["enabled_utilities"] = list(config.enabled_utilities)
    board = Board(
        instruction=task.instruction,
        metadata=metadata,
        output_dir=str(output_dir) if output_dir else "",
        token_budget=int(config.extra.get("token_budget") or os.getenv("LOOP_TOKEN_BUDGET") or 3_000_000),
        utilities=utilities,
        max_output_tokens=config.max_output_tokens,
    )
    if output_dir:  # a run that fails must not leave the receipt of an earlier one
        for name in RECEIPT_FILES:
            (Path(output_dir) / "loop" / name).unlink(missing_ok=True)
    for doc in task.documents:
        _, added = board.register_source(Source(
            id=doc.id, name=doc.name, path=doc.name, size_bytes=doc.size_bytes, _doc=doc,
        ))
        if not added:
            raise ValueError(f"two documents have the id {doc.id!r}")
    if config.web_search_enabled:
        # Known before anything is fetched, so an excluded page is never seen.
        board.metadata["source_exclusions"] = extract_source_exclusions(
            task.instruction, smart, on_result=board.record_usage)

    # Think before reading; triage before thinking about everything.
    seed_targets(synth, board)
    triage_sources(smart, board)
    # Large validated frontiers get one bulk extraction pass over every
    # definite candidate before the controller loop (dormant elsewhere).
    bulk = bulk_extract_frontier(board, worker_caller, allowed=config.allow_bulk_admission)
    finalize_bulk_extraction(board, bulk, BUDGET_STOP_PCT)
    board.snapshot("seed")

    enriched = not ANALYSIS_ENRICHMENT
    while True:
        _investigate(board, worker_caller, smart, auditor, config)
        stopped = board.stop_reason
        board.stop_reason = _honest_stop(board, stopped, max_iterations)
        board.log("stop", board.stop_reason)
        board.snapshot("final")
        if enriched:
            break
        enriched = True  # one pass, also if the investigation resumes
        _analysis_enrichment(board, worker_caller, smart)
        # What it found may disturb closures, which are then reviewed before anything is written.
        if (board.budget_used_pct() < BUDGET_STOP_PCT
                and _defer_for_closure_review(board, max_iterations, "synthesis")):
            continue
        board.stop_reason = _honest_stop(board, stopped, max_iterations)
        break

    plan = plan_synthesis(smart, board)
    texts = synthesize(synth, board, plan, repair_caller=smart)
    texts, citations = _finish_outputs(board, texts)
    write_final_state(board)
    result = _result(board, texts, citations, started)
    if output_dir:
        _write_receipt(result["receipt"], Path(output_dir))
    return result
