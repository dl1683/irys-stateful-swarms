"""Synthesis — planner + per-deliverable generation.

By the time we get here the thinking is done: targets are resolved and
their claims carry the analysis. The planner is the intelligent act of
allocating closed targets to deliverables (the same target can feed a
memo as a summary and a spreadsheet as a full calculation table). Each
deliverable then gets its own synthesis call — editorial work, not
analytical work.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

from .hydration import build_evidence_context
from .llm import call_json, call_text
from .state import Board, Target

_CLAIMS_PER_TARGET = 48
_CONTENT_CAP = 500
_EVIDENCE_CAP = 220
_REPAIR_ENABLED = os.getenv("LOOP_SYNTHESIS_REPAIR", "1").strip() in (
    "1", "true", "yes",
)
_REPAIR_DRAFT_CAP = int(os.getenv("LOOP_SYNTHESIS_REPAIR_DRAFT_CAP", "120000"))

_SYNTHESIS_HYDRATE = os.getenv("LOOP_SYNTHESIS_HYDRATE", "0").strip().lower() in (
    "1", "true", "yes",
)
_SYNTHESIS_HYDRATE_MAX = int(os.getenv("LOOP_SYNTHESIS_HYDRATE_MAX_CHARS", "400000"))


def _dedup_claims(claims, cap: int) -> list:
    """Remove near-duplicate claims from the same source, keep highest-confidence.

    The same finding in two sources is corroboration, so both claims stay.
    """
    seen: set[tuple] = set()
    out = []
    for c in claims:
        key = (c.content[:200].lower().strip(), c.source_id or c.source_doc)
        if key not in seen:
            seen.add(key)
            out.append(c)
        if len(out) >= cap:
            break
    return out


def target_packet(board: Board, target: Target,
                  cap: int | None = _CLAIMS_PER_TARGET) -> dict:
    """Everything synthesis may use for one target.

    cap=None exposes every deduplicated active claim — the section-local
    chunker takes all of them and splits across calls instead of dropping
    claims at a count cap.
    """
    bound = board.claims_for_target(target)
    derived = sorted(
        (c for c in bound if c.is_derived),
        key=lambda c: -c.confidence,
    )
    raw = sorted(
        (c for c in bound if not c.is_derived),
        key=lambda c: -c.confidence,
    )
    ordered = derived + raw
    picked = _dedup_claims(ordered, cap if cap is not None else len(ordered))
    return {
        "id": target.id,
        "need": target.need,
        "materiality": target.materiality,
        "status": target.status,
        "reason": target.reason,
        "claims": [
            {
                "id": c.id,
                "kind": c.kind,
                "content": c.content[:_CONTENT_CAP],
                "evidence": c.evidence[:_EVIDENCE_CAP],
                "source": c.source_doc,
                "source_id": c.source_id,
                "section": c.source_section,
                "verified": c.verified,
                "confidence": round(c.confidence, 2),
                "support_refs": c.support_refs,
                "source_span": list(c.source_span) if c.source_span else None,
            }
            for c in picked
        ],
        "_claim_objects": picked,
    }


def requirement_block(board: Board) -> str:
    """All requirement claims — deliverable constraints discovered in sources.

    These bypass packet caps: a requirement is binding regardless of which
    target it is bound to.
    """
    reqs = [c for c in board.claims if c.active and c.kind == "requirement"]
    return "\n".join(
        f"- {c.content}" + (f" (Source: {c.source_doc})" if c.source_doc else "")
        for c in reqs
    )


def plan_synthesis(smart_caller, board: Board) -> dict:
    """Allocate targets to deliverables — form is decided late, by judgment."""
    deliverables = board.metadata.get("deliverables", {})
    files = list(deliverables.values()) if deliverables else ["output.docx"]

    target_lines = "\n".join(
        f"{t.id} [{t.status}/{t.materiality}] {t.need} ({len(t.claim_refs)} claims)"
        for t in board.targets
    )

    prompt = f"""You are planning the final deliverable(s) of a completed investigation. All analytical work is done — your job is allocation and structure: which resolved questions feed which file, in what order, at what depth, in what form.

REQUEST:
{board.instruction}

ANSWER SHAPE: {board.metadata.get('answer_shape', '')}

OUTPUT FILES REQUIRED: {json.dumps(files)}

RESOLVED AND OPEN QUESTIONS:
{target_lines}

{f'''DELIVERABLE REQUIREMENTS DISCOVERED IN SOURCES (binding — the plan must satisfy every one):
{requirement_block(board)}
''' if requirement_block(board) else ''}
Rules:
- The same question can feed multiple files DIFFERENTLY (summary in a memo, full table in a spreadsheet, clause edits in a redline). Allocate accordingly.
- .xlsx files need data-shaped sections (tables); .docx files need prose/structured documents. Match form to file type and to what the request actually asks for.
- Closed targets carry the substance. Waived/blocked/open targets with critical/high materiality must appear in a limitations note, never silently dropped.

Return JSON:
{{"files": [{{
  "filename": "<exact filename>",
  "form": "<what kind of document this is, in plain words>",
  "sections": [{{"title": "...", "target_ids": ["..."], "guidance": "<depth/form for this section>"}}]
}}]}}
Every required file must appear."""

    parsed = call_json(smart_caller, board, prompt, kind="synthesis_plan")
    if not isinstance(parsed, dict) or not parsed.get("files"):
        # Fallback: all material targets into each file, flat.
        closed_ids = [t.id for t in board.targets if t.status == "closed"]
        parsed = {"files": [
            {"filename": f, "form": "document",
             "sections": [{"title": "Analysis", "target_ids": closed_ids,
                           "guidance": "complete answer"}]}
            for f in files
        ]}
        board.log("synthesis_plan", "planner fallback: flat allocation")
    return parsed


_SECTION_CHUNK_CAP = 400_000  # existing packet ceiling, per call
_MAX_ITEMS_PER_CHUNK = int(os.getenv("LOOP_SYNTHESIS_MAX_ITEMS_PER_CHUNK", "300"))


def _claim_row(c) -> dict:
    return {
        "id": c.id, "kind": c.kind,
        "content": c.content[:_CONTENT_CAP],
        "evidence": c.evidence[:_EVIDENCE_CAP],
        "source": c.source_doc, "source_id": c.source_id, "section": c.source_section,
        "verified": c.verified, "confidence": round(c.confidence, 2),
        "support_refs": c.support_refs,
        "source_span": list(c.source_span) if c.source_span else None,
    }


def _eligible_section_items(board: Board, file_plan: dict) -> list[dict]:
    """Enumerate the atomic claim items of each planned section, each carrying
    its target context: the active claims bound to the section's targets
    (uncapped, deduplicated per section) plus binding requirement claims.
    Unbound claims stay out of scope."""
    req_claims = [c for c in board.claims
                  if c.active and c.kind == "requirement"]

    # Binding requirements are per-call governing context: a distinct role
    # repeated into every chunk of every section (tracked as requirement_ids,
    # never mixed into the serialize-once claim-item stream).
    requirement_items = [
        {"type": "requirement", "payload": {"requirement": _claim_row(rc)},
         "claims": [rc]}
        for rc in req_claims
    ]
    req_ids = {rc.id for rc in req_claims}

    sections_out: list[dict] = []
    for sec in file_plan.get("sections", []):
        title = str(sec.get("title", ""))
        items: list[dict] = []
        # Requirements govern every call; a requirement claim never repeats
        # as an ordinary claim item within the section.
        seen_claim_ids: set[str] = set(req_ids)
        seen_tids: set[str] = set()
        for tid in [str(t) for t in sec.get("target_ids", [])]:
            if tid in seen_tids:
                continue
            seen_tids.add(tid)
            t = board.find_target(tid)
            if t is None:
                continue
            pkt = target_packet(board, t, cap=None)
            claim_objs = pkt.pop("_claim_objects", [])
            header = {"target_id": pkt["id"], "need": pkt["need"],
                      "materiality": pkt["materiality"],
                      "status": pkt["status"], "reason": pkt["reason"]}
            for c in claim_objs:
                if c.id in seen_claim_ids:
                    continue  # duplicate within the section serializes once
                seen_claim_ids.add(c.id)
                items.append({"type": "claim",
                              "payload": {"target": header,
                                          "claim": _claim_row(c)},
                              "claims": [c]})
        sections_out.append({"title": title,
                             "guidance": str(sec.get("guidance", "")),
                             "requirements": requirement_items,
                             "items": items})

    return sections_out


_CHUNK_SEP = "\n"


class EmptyAssemblyError(RuntimeError):
    """Every section of a required deliverable produced no synthesized body.
    A structurally empty assembly must fail loudly — it is never represented
    as a completed work product."""


class ChunkCapacityError(ValueError):
    """The governing requirement preamble plus one bounded item cannot fit
    the per-call ceiling — a structural failure, never an over-cap call.
    Carries a `detail` dict identifying the offending composition."""

    def __init__(self, message: str, detail: dict | None = None):
        super().__init__(message)
        self.detail = detail or {}


def _chunk_section_items(items: list[dict], char_cap: int,
                         requirements: list[dict] | None = None,
                         max_items: int = 0,
                         ) -> list[list[dict]]:
    """Deterministic atomic chunks: each item (one claim) is
    serialized whole; packing accounts for the exact joined payload length
    including separators; the split is always BETWEEN items. Requirements are
    per-call governing context prepended to EVERY chunk, and their length is
    charged against each chunk's cap — including the first item. Only a
    genuinely indivisible single item with NO governing preamble may exceed
    the cap alone; a preamble+item that cannot fit fails explicitly.
    max_items caps items per chunk regardless of character budget."""
    if not items:
        return [[]]  # empty-section semantics take precedence over preamble
    req = [{**r, "serialized": json.dumps(r["payload"], indent=1, default=str)}
           for r in (requirements or [])]
    req_len = (sum(len(r["serialized"]) for r in req)
               + len(_CHUNK_SEP) * len(req))
    if req and req_len >= char_cap:
        raise ChunkCapacityError(
            f"requirement preamble ({req_len} chars) exceeds the per-call "
            f"ceiling ({char_cap})",
            detail={"reason": "preamble_exceeds_cap",
                    "preamble_chars": req_len, "cap": char_cap,
                    "requirement_ids": [c.id for r in req
                                        for c in r.get("claims", [])]})
    chunks: list[list[dict]] = []
    cur: list[dict] = []
    cur_len = req_len
    for it in items:
        s = json.dumps(it["payload"], indent=1, default=str)
        length = len(s) + (len(_CHUNK_SEP) if cur else 0)
        if cur and (cur_len + length > char_cap
                    or (max_items and len(cur) >= max_items)):
            chunks.append(req + cur)
            cur = []
            cur_len = req_len
            length = len(s)
        if not cur and req and req_len + length > char_cap:
            raise ChunkCapacityError(
                f"requirement preamble ({req_len}) + item ({length}) exceeds "
                f"the per-call ceiling ({char_cap})",
                detail={"reason": "preamble_plus_item_exceeds_cap",
                        "preamble_chars": req_len, "item_chars": length,
                        "cap": char_cap, "item_type": it.get("type"),
                        "item_claim_ids": [c.id for c in it.get("claims", [])]})
        cur.append({**it, "serialized": s})
        cur_len += length
    if cur:
        chunks.append(req + cur)
    return chunks or [[]]


def _synthesize_section(caller, repairer, board: Board, *, filename: str,
                        file_form: str, format_rules: str,
                        section: dict, chunk: list[dict], chunk_index: int,
                        chunk_count: int,
                        sec_chunks: list | None = None) -> tuple[str, dict]:
    """Draft (and, when enabled, repair) exactly one section chunk against
    exactly its serialized items. Returns (text, chunk_manifest).

    The chunk manifest is registered into sec_chunks BEFORE the model call
    and mutated in place — a thrown call still persists the exact payload
    that reached the model."""
    payloads = _CHUNK_SEP.join(it["serialized"] for it in chunk)
    requirement_ids = [c.id for it in chunk if it["type"] == "requirement"
                       for c in it.get("claims", [])]
    claim_ids = [c.id for it in chunk if it["type"] != "requirement"
                 for c in it.get("claims", [])]

    hydration_stats: dict = {}
    source_text_block = ""
    # Hydration covers every claim present in this call, requirements included.
    chunk_claims = [c for it in chunk for c in it.get("claims", [])]
    if _SYNTHESIS_HYDRATE and chunk_claims:
        evidence_context, hydration_stats = build_evidence_context(
            board, chunk_claims, max_chars=_SYNTHESIS_HYDRATE_MAX,
        )
        board.log(
            "synthesis_hydrate",
            f"{filename} / {section['title']} chunk {chunk_index + 1}: "
            f"{hydration_stats.get('merged_windows', 0)} windows, "
            f"{hydration_stats.get('chars', 0)} chars"
            + (f", {hydration_stats.get('dropped_windows')} dropped"
               if hydration_stats.get("dropped_windows") else ""),
            detail={"filename": filename, "section": section["title"],
                    "chunk_index": chunk_index, **hydration_stats},
        )
        if evidence_context:
            source_text_block = (
                "\n\nPRIMARY SOURCE TEXT backing the items above — use it for "
                "exact wording, numbers, dates, parties, and citations. Do not "
                "import facts not reflected in the items.\n" + evidence_context
            )

    chunk_note = (f" (part {chunk_index + 1} of {chunk_count} for this section — "
                  "write ONLY this part's content; other parts are handled "
                  "separately; do not summarize or introduce them)"
                  if chunk_count > 1 else "")

    prompt = f"""You are writing ONE SECTION of the final deliverable of a completed expert investigation. The items below are your ONLY knowledge — write from them, never invent.

ORIGINAL REQUEST:
{board.instruction}

FILE: {filename} - {file_form}
{format_rules}

SECTION: {section['title']}{chunk_note}
SECTION GUIDANCE: {section['guidance']}

ITEMS (binding requirements and resolved questions with their claims — a "requirement" item is a constraint on the work product and must be satisfied wherever it applies):
{payloads if payloads.strip() else '(no packet-supported content for this section)'}
{source_text_block}

NUMERICAL FIDELITY: every specific number, amount, percentage, date, count, dollar figure, ratio, or calculation in the items MUST appear verbatim in the output.

Write ONLY this section's content (no document title, no other sections, no meta-commentary). Professional, specific, decision-ready."""

    # Register the manifest BEFORE any model call — a thrown call still
    # persists the exact payload it received.
    manifest = {
        "chunk_index": chunk_index, "chunk_count": chunk_count,
        "items": len(chunk), "claim_ids": claim_ids,
        "requirement_ids": requirement_ids,
        "serialized_chars": len(payloads),  # exact joined payload length
        "hydration_stats": hydration_stats,
        "hydration_chars": hydration_stats.get("chars", 0),
        "hydration_sha256": (
            hashlib.sha256(source_text_block.encode("utf-8")).hexdigest()
            if source_text_block else None
        ),
        "serialized_payload": payloads,
        "result": "raised",
        "repair": "off",
    }
    if sec_chunks is not None:
        sec_chunks.append(manifest)

    tin0, tout0 = board.tokens_input, board.tokens_output
    try:
        text = call_text(caller, board, prompt, kind="synthesize",
                         max_tokens=32768, temperature=0.25)
    except Exception as exc:
        # A thrown section call is an explicit assembly failure — stamp the
        # accounting, log the exact context, then keep fail-loud behavior.
        manifest["tokens_in"] = board.tokens_input - tin0
        manifest["tokens_out"] = board.tokens_output - tout0
        board.log(
            "assembly_failure",
            f"{filename} / {section['title']}: chunk {chunk_index + 1}/"
            f"{chunk_count} draft call raised: {str(exc)[:160]}",
            detail={"filename": filename, "section": section["title"],
                    "chunk_index": chunk_index, "claim_ids": claim_ids,
                    "requirement_ids": requirement_ids,
                    "error": str(exc)[:300]},
        )
        raise
    manifest["result"] = "ok" if text.strip() else "empty"

    if text and _REPAIR_ENABLED:
        try:
            repaired = _repair_section(
                repairer, board, filename=filename, format_rules=format_rules,
                section=section, payloads=payloads,
                source_text_block=source_text_block, draft=text,
            )
        except Exception:
            manifest["repair"] = "raised"
            manifest["tokens_in"] = board.tokens_input - tin0
            manifest["tokens_out"] = board.tokens_output - tout0
            raise
        if _usable_repair(text, repaired):
            text = repaired
            manifest["repair"] = "kept"
        else:
            manifest["repair"] = "discarded"

    manifest["tokens_in"] = board.tokens_input - tin0
    manifest["tokens_out"] = board.tokens_output - tout0
    return text, manifest


def _repair_section(caller, board: Board, *, filename: str, format_rules: str,
                    section: dict, payloads: str,
                    source_text_block: str, draft: str) -> str:
    """Scoped coverage editor: repair one section chunk against exactly its
    own items. Never sees or rewrites other sections."""
    prompt = f"""You are the coverage editor for ONE SECTION of an expert work product. Compare the draft against its items and rewrite the COMPLETE section so every item-supported material fact survives.

FILE: {filename}
{format_rules}

SECTION: {section['title']}
SECTION GUIDANCE: {section['guidance']}

EDITORIAL RULES:
- Preserve correct draft content, names, dates, amounts, citations, structure.
- Do not invent outside the items. Exact numbers, dates, thresholds, parties, defined terms, and section names are high-risk facts — include them verbatim when material.
- If the items contain a material fact the draft missed, add it in place; never append a generic note.

ITEMS (the exact population the draft was written from — atomic, never truncated):
{payloads}
{source_text_block}

DRAFT SECTION TO REPAIR:
{draft[:_REPAIR_DRAFT_CAP]}

Return only the complete revised section. No commentary."""
    return call_text(caller, board, prompt, kind="synthesis_repair",
                     max_tokens=32768, temperature=0.15)


def _assemble_sections(filename: str, section_outputs: list[tuple[str, list[str]]],
                       residual_note: str) -> str:
    """Deterministic assembly: code supplies headings and concatenates in plan
    order. No model call rewrites, summarizes, or drops sections."""
    is_xlsx = filename.lower().endswith(".xlsx")
    parts: list[str] = []
    if is_xlsx:
        # Sheets are the structure; injected headings would collide.
        for _title, texts in section_outputs:
            parts.extend(t for t in texts if t.strip())
        if residual_note:
            rows = "\n".join(
                f"| {line.lstrip('- ').strip()} |"
                for line in residual_note.splitlines() if line.strip()
            )
            parts.append("## Sheet: Limitations\n| Unresolved material "
                         "question |\n| --- |\n" + rows)
    else:
        for title, texts in section_outputs:
            body = "\n\n".join(t for t in texts if t.strip())
            if not body:
                body = "(no packet-supported content for this section)"
            if title:
                parts.append(f"## {title}\n\n{body}")
            else:
                parts.append(body)
        if residual_note:
            parts.append("## Limitations\n\nThe following material questions "
                         "were not fully resolved during the investigation:\n"
                         + residual_note)
    return "\n\n".join(parts)


def synthesize(smart_caller, board: Board, plan: dict,
               repair_caller=None) -> dict[str, str]:
    """Generate each deliverable section-locally: atomic section-scoped packet
    chunks, section-scoped drafting/repair, deterministic assembly.

    smart_caller drafts. repair_caller, if provided, does the scoped repair passes.
    """
    repairer = repair_caller or smart_caller
    results: dict[str, str] = {}
    deliverables = board.metadata.get("deliverables", {})
    required = list(deliverables.values()) if deliverables else ["output.docx"]

    # Guard: every required file must have a plan entry with its EXACT name.
    planned_names = {str(f.get("filename", "")) for f in plan.get("files", [])}
    closed_ids = [t.id for t in board.targets if t.status == "closed"]
    for name in required:
        if name in planned_names:
            continue
        # Try fuzzy match (planner drifted on the name) — rename in place.
        fuzzy = next(
            (f for f in plan.get("files", [])
             if str(f.get("filename", "")) not in required
             and Path(str(f.get("filename", ""))).suffix == Path(name).suffix),
            None,
        )
        if fuzzy is not None:
            board.log("synthesis_plan", f"renamed plan file {fuzzy.get('filename')} -> {name}")
            fuzzy["filename"] = name
            planned_names.add(name)
        else:
            plan.setdefault("files", []).append({
                "filename": name, "form": "document",
                "sections": [{"title": "Analysis", "target_ids": closed_ids,
                              "guidance": "complete answer"}],
            })
            board.log("synthesis_plan", f"added missing plan entry for {name}")
    # Drop hallucinated extras not in the required set.
    plan["files"] = [
        f for f in plan.get("files", [])
        if str(f.get("filename", "")) in required
    ]
    residuals = [
        t for t in board.targets
        if t.rank >= 2 and t.status in ("open", "blocked", "waived")
        and not t.reason.startswith("merged into")
    ]
    residual_note = "\n".join(
        f"- [{t.status}] {t.need}" + (f" — {t.reason}" if t.reason else "")
        for t in residuals
    )

    for file_plan in plan.get("files", []):
        filename = str(file_plan.get("filename", "output.docx"))
        is_xlsx = filename.lower().endswith(".xlsx")

        format_rules = (
            "FORMAT: Spreadsheet content. Use '## Sheet: <name>' to start each "
            "sheet, then markdown pipe tables (| col | col |). Every row of "
            "data the analysis supports — spreadsheets are for completeness, "
            "not summaries. No prose paragraphs."
            if is_xlsx else
            "FORMAT: Markdown that converts to a professional document. "
            "'##'/'###' for headings within this section, '-' for bullets, "
            "plain paragraphs for prose. Concrete numbers, exact names, "
            "citations to sources inline like (Source: <source>, <section>), "
            "copying the item's source exactly."
        )
        sections = _eligible_section_items(board, file_plan)
        file_manifest: dict = {"filename": filename, "sections": []}
        section_outputs: list[tuple[str, list[str]]] = []
        total_calls = 0

        def _persist_artifacts() -> None:
            """Every exit path — success or failure — persists exactly what
            happened: the assembly manifest and the funnel-searchable packet
            record of every chunk that actually reached a model call."""
            _dump_assembly(board, filename, file_manifest)
            _dump_packets(board, filename, {
                "sections": [
                    {"section": s["title"],
                     "chunks": [c.get("serialized_payload", "")
                                for c in s.get("chunks", [])]}
                    for s in file_manifest["sections"]
                ],
            })

        try:
          for section in sections:
            section_req_ids = [c.id for it in section.get("requirements", [])
                               for c in it.get("claims", [])]
            # Register the section manifest up front and mutate it in place —
            # a mid-section failure still persists every executed chunk.
            sec_manifest: dict = {"title": section["title"], "chunks": []}
            file_manifest["sections"].append(sec_manifest)
            try:
                chunks = _chunk_section_items(
                    section["items"], _SECTION_CHUNK_CAP,
                    requirements=section.get("requirements"),
                    max_items=_MAX_ITEMS_PER_CHUNK,
                )
            except ChunkCapacityError as exc:
                board.log(
                    "assembly_failure",
                    f"{filename} / {section['title']}: {exc}",
                    detail={"filename": filename, "section": section["title"],
                            "reason": "chunk_capacity",
                            "requirement_ids": section_req_ids,
                            "error": str(exc)[:300], **exc.detail},
                )
                # The failure entry identifies the offending composition; it
                # never claims a chunk was sent. Persistence happens in the
                # finally below for every exit path.
                sec_manifest["failure"] = {
                    "reason": "chunk_capacity",
                    "requirement_ids": section_req_ids,
                    "error": str(exc)[:300], **exc.detail,
                }
                raise
            texts: list[str] = []
            for i, chunk in enumerate(chunks):
                if not chunk:
                    sec_manifest["chunks"].append(
                        {"chunk_index": 0, "chunk_count": 1, "items": 0,
                         "requirement_ids": section_req_ids,
                         "result": "empty_section"})
                    # A section with no eligible items is a structural
                    # failure surfaced explicitly, never a silent omission.
                    board.log(
                        "assembly_failure",
                        f"{filename} / {section['title']}: no eligible items",
                        detail={"filename": filename,
                                "section": section["title"],
                                "reason": "empty_section",
                                "requirement_ids": section_req_ids},
                    )
                    continue
                text, m = _synthesize_section(
                    smart_caller, repairer, board,
                    filename=filename,
                    file_form=str(file_plan.get("form", "document")),
                    format_rules=format_rules,
                    section=section, chunk=chunk,
                    chunk_index=i, chunk_count=len(chunks),
                    sec_chunks=sec_manifest["chunks"],  # registered pre-call
                )
                texts.append(text)
                total_calls += 1
                if m["result"] == "empty":
                    # An empty/failed section call is an explicit assembly
                    # failure, never a silent omission.
                    board.log(
                        "assembly_failure",
                        f"{filename} / {section['title']}: chunk "
                        f"{i + 1}/{len(chunks)} produced no content",
                        detail={"filename": filename,
                                "section": section["title"],
                                "chunk_index": i,
                                "claim_ids": m["claim_ids"]},
                    )
            section_outputs.append((section["title"], texts))
        finally:
            # Success or failure, persist exactly what happened: the assembly
            # manifest and the funnel-searchable record of every chunk that
            # actually reached a model call.
            _persist_artifacts()

        if not sections:
            board.log(
                "assembly_failure",
                f"{filename}: plan produced no renderable sections",
                detail={"filename": filename, "reason": "empty_plan"},
            )
        # Failure-honesty guard: a deliverable whose every section produced no
        # synthesized body is a failed task, never a completed one. The
        # assembly evidence is already persisted by the finally above; fail
        # loudly so no `completed` status can be written. Score-neutral: this
        # path cannot trigger when any section produced content.
        if not any(t.strip() for _title, texts in section_outputs
                   for t in texts):
            board.log(
                "assembly_failure",
                f"{filename}: every section empty — refusing to represent an "
                "empty assembly as a completed deliverable",
                detail={"filename": filename, "reason": "all_sections_empty",
                        "sections": [t for t, _ in section_outputs]},
            )
            raise EmptyAssemblyError(
                f"{filename}: all {len(section_outputs)} sections produced "
                "no synthesized content")
        final = _assemble_sections(filename, section_outputs, residual_note)
        results[filename] = final or "(synthesis produced no content)"
        board.log(
            "synthesize",
            f"{filename}: {len(final)} chars from {total_calls} section calls "
            f"across {len(sections)} sections",
            detail={"filename": filename, "section_calls": total_calls,
                    "sections": [
                        {"title": s["title"],
                         "chunks": [{k: v for k, v in c.items()
                                     if k != "serialized_payload"}
                                    for c in s["chunks"]]}
                        for s in file_manifest["sections"]
                    ]},
        )

    return results


def _dump_assembly(board: Board, filename: str, manifest: dict) -> None:
    """Persist the assembly manifest and each exact serialized chunk supplied
    to synthesis — funnel analysis reads what the model actually saw."""
    if not board.output_dir:
        return
    try:
        d = Path(board.output_dir) / "loop"
        d.mkdir(parents=True, exist_ok=True)
        safe = filename.replace("/", "_").replace("\\", "_")
        (d / f"assembly_{safe}.json").write_text(
            json.dumps(manifest, indent=1, default=str), encoding="utf-8",
        )
    except OSError:
        pass


def _usable_repair(draft: str, repaired: str | None) -> bool:
    """Reject parse failures and obvious truncation from the repair pass."""
    if not repaired:
        return False
    cleaned = repaired.strip()
    if not cleaned:
        return False
    if len(draft) < 1200:
        return len(cleaned) >= len(draft) * 0.5
    return len(cleaned) >= max(1200, int(len(draft) * 0.6))


def _dump_packets(board: Board, filename: str, packet_blocks) -> None:
    """Persist exactly what synthesis saw — the funnel analyzer needs this
    to answer 'did this claim survive packet selection?' without inference."""
    if not board.output_dir:
        return
    try:
        d = Path(board.output_dir) / "loop"
        d.mkdir(parents=True, exist_ok=True)
        safe = filename.replace("/", "_").replace("\\", "_")
        (d / f"packets_{safe}.json").write_text(
            json.dumps(packet_blocks, indent=1, default=str), encoding="utf-8",
        )
    except OSError:
        pass


def write_final_state(board: Board) -> None:
    """Stop-reason + residual ledger — the run must explain itself."""
    if not board.output_dir:
        return
    d = Path(board.output_dir) / "loop"
    d.mkdir(parents=True, exist_ok=True)
    summary = {
        "stop_reason": board.stop_reason,
        "iterations": board.iteration,
        "targets": {
            "total": len(board.targets),
            "closed": sum(1 for t in board.targets if t.status == "closed"),
            "waived": sum(1 for t in board.targets if t.status == "waived"),
            "blocked": sum(1 for t in board.targets if t.status == "blocked"),
            "open_at_stop": [
                {"id": t.id, "materiality": t.materiality, "need": t.need,
                 "blockers": board.target_blockers(t)}
                for t in board.open_targets()
            ],
        },
        "claims": {
            "total": len(board.claims),
            "derived": sum(1 for c in board.claims if c.is_derived),
            "unbound": len(board.unbound_claims()),
        },
        "tokens": board.total_tokens_used,
        "unmetered_calls": board.unmetered_calls,
        "cost_by_model": board.cost_by_model,
    }
    (d / "final_state.json").write_text(
        json.dumps(summary, indent=2, default=str), encoding="utf-8",
    )
