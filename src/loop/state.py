"""State model for the target-closing loop.

Four primitives: Sources, Claims, Targets, Actions — plus an append-only
Event log. Everything the system knows or does is one of these. What an
external tool returned is kept apart, as an Observation: a lead for the
controller, never evidence.

Design rules:
- Target persisted status is only open/closed/waived/blocked. Everything
  else (needs_evidence, needs_analysis, ...) is COMPUTED from structure.
- Claims have a kind plus orthogonal flags — no linear readiness ladder.
- Code does bookkeeping (counts, flags, provenance); LLMs make every
  semantic judgment. Blockers computed here are structural facts only.
"""
from __future__ import annotations

import json
import math
import os
import threading
from bisect import insort
from collections.abc import Iterator
from dataclasses import dataclass, field
from graphlib import CycleError, TopologicalSorter
from itertools import combinations
from pathlib import Path
from typing import Any

CLAIM_KINDS = (
    "observation", "analysis", "calculation", "comparison", "issue",
    "recommendation", "gap", "uncertainty", "contradiction", "decision",
    "requirement",
)
DERIVED_KINDS = (
    "analysis", "calculation", "comparison", "issue",
    "recommendation", "decision",
)
ACTION_KINDS = ("read", "search", "bind", "analyze", "verify", "reconcile", "tool")
TARGET_STATUSES = ("open", "closed", "waived", "blocked")
MATERIALITY = ("critical", "high", "medium", "low")
# 3: stable source ids on claims, no obligations or units
# 4: anchors and derived_from on claims, constraints and reconciled_pairs on the board
SCHEMA_VERSION = 4


def _materiality_rank(m: str) -> int:
    return {"low": 0, "medium": 1, "high": 2, "critical": 3}.get(m, 1)


def normalize_anchors(raw: Any) -> list[str]:
    """Lowercase, whitespace-collapsed, unique anchors; whatever is not text is dropped."""
    if not isinstance(raw, (list, tuple)):
        return []
    anchors = (" ".join(a.lower().split()) for a in raw if isinstance(a, str))
    return list(dict.fromkeys(a for a in anchors if a))


def _normal(text: str) -> str:
    """Text as it is compared for duplicates: case and whitespace aside, all of it."""
    return " ".join(text.lower().split())


def _amount(value: Any) -> Any:
    """A number from a snapshot record, or ValueError. True is no amount, nor is NaN."""
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError(f"{value!r} is not a finite number")
    return value


def _count(value: Any) -> int:
    """A count from a snapshot record, or ValueError."""
    if type(value) is not int or value < 0:
        raise ValueError(f"{value!r} is not a count")
    return value


def _strings(data: dict, key: str) -> list[str]:
    """A list of non-empty strings from a snapshot record, or ValueError."""
    value = data.get(key, [])
    if not isinstance(value, list) or not all(isinstance(v, str) and v.strip() for v in value):
        raise ValueError(f"{key} is not a list of non-empty strings")
    return list(value)


@dataclass
class Claim:
    id: str = ""
    kind: str = "observation"
    content: str = ""
    source_id: str | None = None  # identity; source_doc is only its name
    source_doc: str | None = None
    source_section: str | None = None
    evidence: str = ""
    source_span: tuple[int, int] | None = None
    support_refs: list[str] = field(default_factory=list)
    contradicts_refs: list[str] = field(default_factory=list)
    target_refs: list[str] = field(default_factory=list)
    # What the claim is about (entities, concepts, clauses, dates). Two claims
    # with a common anchor may belong together wherever they were found.
    anchors: list[str] = field(default_factory=list)
    # Claims this one was concluded from. It falls with them, and with the claims in support_refs.
    derived_from: list[str] = field(default_factory=list)
    confidence: float = 0.6
    verified: bool | None = None
    superseded: bool = False
    iteration: int = 0
    created_by: str = ""

    def __post_init__(self):
        self.anchors = normalize_anchors(self.anchors)

    @property
    def parents(self) -> list[str]:
        """Ids of the claims this one rests on directly, each once."""
        return list(dict.fromkeys((*self.derived_from, *self.support_refs)))

    @property
    def is_derived(self) -> bool:
        return self.kind in DERIVED_KINDS

    @property
    def status(self) -> str:
        """``disputed`` once verification refuted the claim; a later pass can lift that."""
        if self.superseded:
            return "superseded"
        return "disputed" if self.verified is False else "active"

    @property
    def active(self) -> bool:
        """Whether the claim may support anything: binding, analysis, synthesis."""
        return self.status == "active"

    def to_dict(self) -> dict:
        return {
            "id": self.id, "kind": self.kind, "content": self.content,
            "source_id": self.source_id,
            "source_doc": self.source_doc, "source_section": self.source_section,
            "evidence": self.evidence,
            "source_span": list(self.source_span) if self.source_span is not None else None,
            "support_refs": self.support_refs,
            "contradicts_refs": self.contradicts_refs,
            "target_refs": self.target_refs,
            "anchors": self.anchors, "derived_from": self.derived_from,
            "confidence": self.confidence, "verified": self.verified,
            "superseded": self.superseded, "status": self.status,
            "iteration": self.iteration, "created_by": self.created_by,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "Claim":
        span = data.get("source_span")
        source_span = None
        if isinstance(span, (list, tuple)) and len(span) == 2:
            try:
                source_span = (int(span[0]), int(span[1]))
            except (TypeError, ValueError):
                source_span = None
        verified = data.get("verified")
        if verified is not None and type(verified) is not bool:  # 0 == False, but it is no verdict
            raise ValueError(f"claim verified is {verified!r}")
        superseded = data.get("superseded", False)
        if type(superseded) is not bool:
            raise ValueError(f"claim superseded is {superseded!r}")
        source_id = data.get("source_id")
        if source_id is not None and (not isinstance(source_id, str) or not source_id.strip()):
            raise ValueError(f"claim source_id is {source_id!r}")
        try:
            confidence = float(data.get("confidence", 0.6))
        except (TypeError, ValueError):
            confidence = 0.6
        return cls(
            id=str(data.get("id", "")),
            kind=str(data.get("kind", "observation")),
            content=str(data.get("content", "")),
            source_id=source_id,
            source_doc=data.get("source_doc"),
            source_section=data.get("source_section"),
            evidence=str(data.get("evidence", "")),
            source_span=source_span,
            support_refs=_strings(data, "support_refs"),
            contradicts_refs=_strings(data, "contradicts_refs"),
            target_refs=_strings(data, "target_refs"),
            anchors=_strings(data, "anchors"),
            derived_from=_strings(data, "derived_from"),
            confidence=confidence,
            verified=verified,
            superseded=superseded,
            iteration=int(data.get("iteration", 0)),
            created_by=str(data.get("created_by", "")),
        )


@dataclass
class Target:
    id: str = ""
    need: str = ""
    materiality: str = "medium"
    status: str = "open"
    reason: str = ""
    claim_refs: list[str] = field(default_factory=list)
    created_iteration: int = 0
    resolved_iteration: int | None = None
    proposed_by: str = "seed"
    # Claims that justified closure — closure is a defeasible verdict, not a
    # tombstone. Later evidence touching the basis flags a reopen candidate.
    closure_basis: list[str] = field(default_factory=list)
    closure_revision: int = 0  # how often this target was closed; tells one closure from the next

    @property
    def is_open(self) -> bool:
        return self.status == "open"

    @property
    def rank(self) -> int:
        return _materiality_rank(self.materiality)

    def to_dict(self) -> dict:
        return {
            "id": self.id, "need": self.need, "materiality": self.materiality,
            "status": self.status, "reason": self.reason,
            "claim_refs": self.claim_refs,
            "created_iteration": self.created_iteration,
            "resolved_iteration": self.resolved_iteration,
            "proposed_by": self.proposed_by,
            "closure_basis": self.closure_basis,
            "closure_revision": self.closure_revision,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "Target":
        return cls(
            id=str(data.get("id", "")),
            need=str(data.get("need", "")),
            materiality=str(data.get("materiality", "medium")),
            status=str(data.get("status", "open")),
            reason=str(data.get("reason", "")),
            claim_refs=_strings(data, "claim_refs"),
            created_iteration=int(data.get("created_iteration", 0)),
            resolved_iteration=data.get("resolved_iteration"),
            proposed_by=str(data.get("proposed_by", "seed")),
            closure_basis=_strings(data, "closure_basis"),
            closure_revision=_count(data.get("closure_revision", 0)),
        )


@dataclass
class Source:
    """A document, web page or opened tool passage that can ground claims.

    Wraps the lazy Document machinery — text is materialized on first read,
    never during triage (triage is metadata-only by design). Every other kind
    carries its text itself, in ``web_text``.
    """
    id: str = ""
    name: str = ""
    path: str = ""
    kind: str = "document"
    size_bytes: int = 0
    read_status: str = "unread"
    relevance: str = "unknown"
    relevance_reason: str = ""
    web_text: str = ""
    title: str = ""
    requested_url: str = ""
    _doc: Any = field(default=None, repr=False)
    _section_index: Any = field(default=None, repr=False)

    @property
    def path_hint(self) -> str:
        """Directory portion of the path — structural signal for triage."""
        if not self.path:
            return ""
        norm = self.path.replace("\\", "/")
        parts = norm.split("/")
        return "/".join(parts[-4:-1]) if len(parts) > 1 else ""

    @property
    def label(self) -> str:
        """What a catalog line calls this source."""
        if self.kind != "document":
            return f"{self.title} ({self.name})" if self.title else self.name
        if not self.path_hint or self.path == self.name:
            return self.name
        return f"{self.path_hint}/{self.name}"

    def text(self) -> str:
        if self.kind != "document":
            return self.web_text
        if self._doc is None:
            return ""
        return self._doc.text

    def section_index(self):
        if self._section_index is None:
            from ..section_index import build_section_index
            self._section_index = build_section_index(self.text())
        return self._section_index

    def to_dict(self) -> dict:
        d = {
            "id": self.id, "name": self.name, "path": self.path,
            "kind": self.kind, "size_bytes": self.size_bytes,
            "read_status": self.read_status,
            "relevance": self.relevance,
            "relevance_reason": self.relevance_reason,
        }
        if self.kind != "document":  # exists nowhere else
            d |= {"title": self.title, "requested_url": self.requested_url,
                  "web_text": self.web_text}
        return d

    @classmethod
    def from_dict(cls, data: dict) -> "Source":
        return cls(
            id=str(data.get("id", "")),
            name=str(data.get("name", "")),
            path=str(data.get("path", "")),
            kind=str(data.get("kind", "document")),
            size_bytes=int(data.get("size_bytes", 0)),
            read_status=str(data.get("read_status", "unread")),
            relevance=str(data.get("relevance", "unknown")),
            relevance_reason=str(data.get("relevance_reason", "")),
            web_text=str(data.get("web_text", "")),
            title=str(data.get("title", "")),
            requested_url=str(data.get("requested_url", "")),
        )


@dataclass
class Event:
    iteration: int = 0
    kind: str = ""
    summary: str = ""
    detail: dict = field(default_factory=dict)
    model: str = ""
    tokens: int = 0
    tokens_in: int = 0
    tokens_out: int = 0

    def to_dict(self) -> dict:
        d = {
            "iteration": self.iteration, "kind": self.kind,
            "summary": self.summary, "detail": self.detail,
            "model": self.model, "tokens": self.tokens,
        }
        if self.tokens_in or self.tokens_out:
            d["tokens_in"] = self.tokens_in
            d["tokens_out"] = self.tokens_out
        return d

    @classmethod
    def from_dict(cls, data: dict) -> "Event":
        return cls(
            iteration=int(data.get("iteration", 0)),
            kind=str(data.get("kind", "")),
            summary=str(data.get("summary", "")),
            detail=data.get("detail") or {},
            model=str(data.get("model", "")),
            tokens=int(data.get("tokens", 0)),
            tokens_in=int(data.get("tokens_in", 0)),
            tokens_out=int(data.get("tokens_out", 0)),
        )


@dataclass
class Board:
    """The shared state: sources, claims, targets, events + bookkeeping."""
    instruction: str = ""
    metadata: dict = field(default_factory=dict)
    sources: list[Source] = field(default_factory=list)
    claims: list[Claim] = field(default_factory=list)
    targets: list[Target] = field(default_factory=list)
    events: list[Event] = field(default_factory=list)
    observations: list[dict] = field(default_factory=list)  # tool results
    constraints: list[str] = field(default_factory=list)  # the user's own words, never a paraphrase
    reconciled_pairs: list[list[str]] = field(default_factory=list)  # sorted [id, id], each once
    # Fingerprints of the disturbed closures somebody explicitly decided about.
    reviewed_disturbances: set[tuple] = field(default_factory=set)
    iteration: int = 0
    stop_reason: str = ""
    total_tokens_used: int = 0
    tokens_input: int = 0
    tokens_output: int = 0
    unmetered_calls: int = 0  # calls whose usage the provider did not report
    cost_usd: float | None = 0.0  # None once a call of unknown cost was made
    cost_by_model: dict = field(default_factory=dict)
    token_budget: int = 3_000_000
    output_dir: str = ""
    # Runtime only, never persisted.
    utilities: Any = field(default=None, repr=False)
    max_output_tokens: int = 8192

    def __post_init__(self):
        self._lock = threading.RLock()
        self._claim_counter = 0
        self._target_counter = 0
        self._claim_index: dict[str, Claim] = {}
        self._target_index: dict[str, Target] = {}
        self._source_index: dict[str, Source] = {}
        self._content_index: dict[str, str] = {}

    def allows(self, action_kind: str) -> bool:
        """Whether this run may take this kind of action at all."""
        if action_kind == "search":
            return bool(self.metadata.get("web_search_enabled"))
        if action_kind == "verify":
            return bool(self.metadata.get("verify_claims", True))
        if action_kind == "tool":
            return self.utilities is not None
        if action_kind == "reconcile":
            return "cross_silo" in (self.metadata.get("enabled_utilities") or ())
        return action_kind in ACTION_KINDS

    # --- IDs ---

    def next_claim_id(self) -> str:
        with self._lock:
            self._claim_counter += 1
            return f"c{self._claim_counter}"

    def next_target_id(self) -> str:
        with self._lock:
            self._target_counter += 1
            return f"t{self._target_counter}"

    # --- Mutation (thread-safe: executors run in parallel) ---

    def add_source(self, source: Source) -> None:
        with self._lock:
            self.sources.append(source)
            self._source_index[source.id] = source

    def register_source(self, source: Source) -> tuple[Source, bool]:
        """Add a source unless its id is known. Returns (canonical source, added)."""
        with self._lock:
            known = self._source_index.get(source.id)
            if known is not None:
                return known, False
            self.sources.append(source)
            self._source_index[source.id] = source
            return source, True

    def add_observation(self, observation: dict) -> None:
        with self._lock:
            self.observations.append({"id": f"obs{len(self.observations) + 1}", **observation})

    def add_constraints(self, candidates: Any) -> None:
        """Keep the candidates that are exact substrings of the instruction."""
        for text in candidates if isinstance(candidates, list) else []:
            text = text.strip() if isinstance(text, str) else ""
            if text and text in self.instruction and text not in self.constraints:
                self.constraints.append(text)

    @staticmethod
    def _claim_key(claim: Claim) -> str:
        key = f"{claim.kind}|{_normal(claim.content)}"
        origin = claim.source_id or claim.source_doc
        if origin:
            loc = claim.source_span if claim.source_span is not None else (claim.source_section or "")
            key += f"|{origin}|{loc}"
        return key

    def add_claim(self, claim: Claim) -> bool:
        """Add a claim; returns False if an exact-content duplicate exists.

        Dedup is exact (normalized content key) — semantically-similar claims
        are left for bind/maintenance judgment, not code heuristics.

        A claim whose evidence was refuted or superseded while it was being
        concluded arrives disputed: no later invalidation would reach it.
        """
        if not claim.id:
            claim.id = self.next_claim_id()
        key = self._claim_key(claim)
        with self._lock:
            if key in self._content_index:
                return False
            lost = [ref for ref in claim.parents
                    if (parent := self.find_claim(ref)) is not None and not parent.active]
            if lost and claim.active:
                claim.verified = False
                self.log("claim_invalidated", f"{claim.id} rests on claims that no longer hold", detail={
                    "claim_id": claim.id, "status": claim.status, "lost": lost})
            self._content_index[key] = claim.id
            self.claims.append(claim)
            self._claim_index[claim.id] = claim
            for tid in claim.target_refs:
                t = self._target_index.get(tid)
                if t is not None and claim.id not in t.claim_refs:
                    t.claim_refs.append(claim.id)
        return True

    def add_target(self, target: Target) -> None:
        if not target.id:
            target.id = self.next_target_id()
        with self._lock:
            self.targets.append(target)
            self._target_index[target.id] = target

    def bind_claim(self, claim_id: str, target_ids: list[str]) -> bool:
        """Attach a claim to targets. Returns True if anything changed."""
        claim = self.find_claim(claim_id)
        if claim is None:
            return False
        changed = False
        with self._lock:
            for tid in target_ids:
                target = self._target_index.get(tid)
                if target is None:
                    continue
                if tid not in claim.target_refs:
                    claim.target_refs.append(tid)
                    changed = True
                if claim_id not in target.claim_refs:
                    target.claim_refs.append(claim_id)
                    changed = True
        return changed

    def resolve_target(self, target_id: str, status: str, reason: str) -> bool:
        if status not in ("closed", "waived", "blocked", "open"):
            return False
        with self._lock:
            target = self.find_target(target_id)
            if target is None:
                return False
            if target.status == status == "closed":
                # Closing it again would take the evidence that disturbed the
                # closure into its basis, and nobody would have looked at it.
                return False
            if target.status == "closed" and status != "open" and any(
                    r["target_id"] == target.id for r in self.unreviewed_disturbances()):
                # Nor may it leave the review by another door: first reopen or reaffirm.
                self.log("resolution_refused", f"{target.id}: {status} while its closure awaits review",
                         detail={"target_id": target.id, "status": status, "reason": reason})
                return False
            if target.status == "closed" and status == "open":
                self.log("reopen", f"{target.id}: {reason}", detail={
                    "target_id": target.id, "reason": reason,
                    "closure_basis": list(target.closure_basis), "closed_because": target.reason})
            target.status = status
            target.reason = reason
            if status == "open":
                target.resolved_iteration = None
                target.closure_basis = []
            else:
                target.resolved_iteration = self.iteration
                if status == "closed":
                    target.closure_revision += 1
                    target.closure_basis = [c.id for c in self.claims_for_target(target)]
        return True

    # --- Claims losing or regaining their standing ---

    def invalidate_claim(self, claim_id: str, *, superseded: bool = False) -> dict[str, list[str]]:
        """The one way a claim stops being active: refuted, or superseded.

        Conclusions that rest on it, however indirectly, become disputed too,
        and every target closed on any of them opens again. Returns the ids of
        the ``claims`` and ``targets`` this changed.
        """
        with self._lock:
            claim = self.find_claim(claim_id)
            if claim is None:
                return {"claims": [], "targets": []}
            was_active = claim.active
            if superseded:
                claim.superseded = True
            else:
                claim.verified = False
            if not was_active:  # its consequences were drawn before
                return {"claims": [], "targets": []}
            invalid = [claim.id]
            for cid in invalid:  # grows while it is walked
                for dependent in self.claims:
                    if dependent.active and cid in dependent.parents:
                        dependent.verified = False
                        invalid.append(dependent.id)
            targets = [t.id for t in self.targets
                       if t.status == "closed" and not set(invalid).isdisjoint(t.closure_basis)]
            self.log("claim_invalidated", f"{claim.id} is {claim.status}", detail={
                "claim_id": claim.id, "status": claim.status,
                "dependents": invalid[1:], "reopened": targets})
            for tid in targets:
                self.resolve_target(tid, "open", "evidence behind the earlier answer no longer holds")
            return {"claims": invalid, "targets": targets}

    def confirm_claim(self, claim_id: str) -> bool:
        """Mark a claim verified, unless something it rests on no longer holds."""
        with self._lock:
            claim = self.find_claim(claim_id)
            if claim is None or not all(
                    (parent := self.find_claim(ref)) is not None and parent.active
                    for ref in claim.parents):
                return False
            claim.verified = True
            return True

    # --- Cross-silo links ---

    def lineage(self, claim: Claim, *, active_only: bool = False) -> list[Claim]:
        """The claim and every claim it rests on, however indirectly, nearest first."""
        found = [claim]
        seen = {claim.id}
        for c in found:  # grows while it is walked
            for ref in c.parents:
                parent = self.find_claim(ref)
                if parent is not None and ref not in seen and (parent.active or not active_only):
                    seen.add(ref)
                    found.append(parent)
        return found

    def independent_sources(self, claim: Claim) -> frozenset[str]:
        """Ids of the sources a claim rests on, through everything it was derived from.

        A derived claim is never given a ``source_id`` of its own.
        """
        found: set[str] = set()
        for c in self.lineage(claim, active_only=True):
            source = self.source_of(c)
            source_id = c.source_id or (source.id if source else None)
            if source_id:
                found.add(source_id)
        return frozenset(found)

    def _bridge_index(self) -> tuple[list[Claim], dict[str, int], list[int], list[int]]:
        """Active anchored claims, and who is linkable to whom, as bit sets.

        Bit i stands for claim i, so that counting every pair stays cheap even
        when thousands of claims have an anchor in common. Returns the claims,
        the claims of each anchor, and per claim the bridges to others: those
        across targets and those across sources.
        """
        claims = [c for c in self.claims if c.active and c.anchors]
        targets = [frozenset(c.target_refs) for c in claims]
        sources = [self.independent_sources(c) for c in claims]
        by_anchor: dict[str, int] = {}
        for i, c in enumerate(claims):
            for anchor in c.anchors:
                by_anchor[anchor] = by_anchor.get(anchor, 0) | 1 << i

        def elsewhere(keys: list[frozenset[str]]) -> list[int]:
            """Per claim, the claims with another key. A claim without one is nowhere."""
            same: dict[frozenset[str], int] = {}
            for i, key in enumerate(keys):
                same[key] = same.get(key, 0) | 1 << i
            placed = sum(bits for key, bits in same.items() if key)
            return [placed & ~same[key] if key else 0 for key in keys]

        linked = [0] * len(claims)
        position = {c.id: i for i, c in enumerate(claims)}
        known = [tuple(pair) for pair in self.reconciled_pairs]
        known += [(c.id, ref) for c in claims for ref in c.derived_from]
        for a, b in known:
            if a in position and b in position:
                linked[position[a]] |= 1 << position[b]
                linked[position[b]] |= 1 << position[a]
        across: tuple[list[int], list[int]] = ([], [])
        for masks, keys in zip(across, (targets, sources)):
            for i, others in enumerate(elsewhere(keys)):
                shared = 0
                for anchor in claims[i].anchors:
                    shared |= by_anchor[anchor]
                masks.append(shared & others & ~linked[i])
        return claims, by_anchor, *across

    def unlinked_bridges(self, limit: int = 20) -> tuple[list[dict], int]:
        """Pairs of claims about one thing that nobody has put side by side.

        A bridge is two active claims with a common anchor that serve different
        targets or rest on different sources, neither derived from the other
        and not yet reconciled. Costs no model call. Returns at most ``limit``
        of them, those with the rarest anchor first, and the number of all.
        """
        with self._lock:
            claims, by_anchor, across_targets, across_sources = self._bridge_index()
        links = [t | s for t, s in zip(across_targets, across_sources)]
        total = sum((bits >> i + 1).bit_count() for i, bits in enumerate(links))

        def pairs() -> Iterator[tuple[int, int]]:
            for _, group in sorted(by_anchor.items(), key=lambda kv: (kv[1].bit_count(), kv[0])):
                for i in _bits(group):
                    for j in _bits(links[i] & group & (-1 << i + 1)):
                        yield i, j

        top: dict[tuple[int, int], dict] = {}
        for i, j in pairs() if limit > 0 else ():
            if (i, j) not in top:
                top[i, j] = {
                    "claim_ids": sorted((claims[i].id, claims[j].id)),
                    "anchors": sorted(set(claims[i].anchors) & set(claims[j].anchors)),
                    "distinct_targets": bool(across_targets[i] >> j & 1),
                    "distinct_sources": bool(across_sources[i] >> j & 1),
                }
                if len(top) >= limit:
                    break
        return list(top.values()), total

    def reconcile_refusal(self, claim_ids: list[str], target_ids: list[str]) -> str | None:
        """Why these claims cannot be reconciled now, or None."""
        if len(claim_ids) < 2 or len(set(claim_ids)) != len(claim_ids):
            return "it takes two or more distinct claims"
        for tid in target_ids:
            if self.find_target(tid) is None:
                return f"there is no target {tid[:80]}"
        with self._lock:
            chosen = []
            for cid in claim_ids:
                claim = self.find_claim(cid)
                if claim is None or not claim.active:
                    return f"{cid[:80]} is not an active claim"
                chosen.append(claim)
            if not set.intersection(*(set(c.anchors) for c in chosen)):
                return "the claims have no anchor in common"
            claims, _, across_targets, across_sources = self._bridge_index()
        bit = {c.id: 1 << i for i, c in enumerate(claims)}
        wanted = sum(bit[cid] for cid in claim_ids)
        if not any(wanted & (across_targets[i] | across_sources[i])
                   for i, c in enumerate(claims) if bit[c.id] & wanted):
            return "no two of the claims are an unlinked bridge"
        return None

    def commit_reconciliation(self, claim: Claim, claim_ids: list[str]) -> str | None:
        """Add the conclusion drawn from ``claim_ids`` and mark their pairs, or neither.

        Checks everything again, since claims may have been refuted or
        reconciled while the model was thinking. Returns the reason if refused.
        """
        with self._lock:
            refusal = self.reconcile_refusal(claim_ids, claim.target_refs)
            if refusal:
                return refusal
            if _normal(claim.content) in {_normal(self.find_claim(cid).content) for cid in claim_ids}:
                return "the conclusion only repeats one of the claims"
            if not self.add_claim(claim):
                return "the conclusion is already on the board"
            for pair in combinations(sorted(claim_ids), 2):
                if list(pair) not in self.reconciled_pairs:
                    insort(self.reconciled_pairs, list(pair))
        return None

    def reopen_candidates(self) -> list[dict]:
        """Closed targets whose closure basis later evidence has disturbed.

        Structural facts only: new claims bound after closure, or basis
        claims contradicted/superseded/disputed. Whether to actually reopen is a
        judgment call: the reframe pass or the controller's closure review
        decides. ``fingerprint`` names this very disturbance of this very
        closure, so any further evidence makes it another one.
        """
        out = []
        contradicted_by: dict[str, set[str]] = {}
        for o in self.claims:
            if o.active:
                for cid in o.contradicts_refs:
                    contradicted_by.setdefault(cid, set()).add(o.id)
        for t in self.targets:
            if t.status != "closed":
                continue
            new_claims = sorted({c.id for c in self.claims_for_target(t)} - set(t.closure_basis))
            disturbed: set[str] = set()
            contradicting: set[str] = set()
            for c in map(self._claim_index.get, t.closure_basis):
                if c is None:
                    continue
                against = contradicted_by.get(c.id, set()) | set(c.contradicts_refs)
                contradicting |= against
                if against or not c.active:
                    disturbed.add(c.id)
            if new_claims or disturbed:
                basis_ids, against_ids = sorted(disturbed), sorted(contradicting)
                out.append({
                    "target_id": t.id, "need": t.need[:120],
                    "new_claims": len(new_claims),
                    "disturbed_basis": len(basis_ids),
                    "closure_revision": t.closure_revision,
                    "new_claim_ids": new_claims,
                    "disturbed_basis_ids": basis_ids,
                    "contradicting_ids": against_ids,
                    "fingerprint": (t.id, t.closure_revision, tuple(new_claims),
                                    tuple(basis_ids), tuple(against_ids)),
                })
        return out

    def unreviewed_disturbances(self) -> list[dict]:
        """The reopen candidates nobody has explicitly decided about yet."""
        return [r for r in self.reopen_candidates()
                if r["fingerprint"] not in self.reviewed_disturbances]

    def review_closure(self, fingerprint: tuple, *, reopen: bool, reason: str) -> bool:
        """Decide about one disturbed closure: reopen the target, or let the closure stand.

        Refused unless the target is disturbed in exactly this way right now.
        """
        with self._lock:
            if not any(r["fingerprint"] == fingerprint for r in self.unreviewed_disturbances()):
                return False
            self.reviewed_disturbances.add(fingerprint)
            tid = fingerprint[0]
            self.log("closure_review", f"{tid} {'reopened' if reopen else 'reaffirmed'}: {reason}", detail={
                "target_id": tid, "decision": "reopen" if reopen else "reaffirm",
                "reason": reason, "fingerprint": fingerprint})
            if reopen:
                self.resolve_target(tid, "open", reason)
        return True

    # --- Lookup ---

    def find_claim(self, claim_id: str) -> Claim | None:
        return self._claim_index.get(claim_id)

    def find_target(self, target_id: str) -> Target | None:
        return self._target_index.get(target_id)

    def find_source(self, source_id: str) -> Source | None:
        return self._source_index.get(source_id)

    def source_of(self, claim: Claim) -> Source | None:
        """The source a claim was taken from, by its id.

        Names are not unique, so a claim without an id (an older snapshot)
        resolves by name only if exactly one source has it.
        """
        if claim.source_id:
            return self._source_index.get(claim.source_id)
        named = [s for s in self.sources if s.name == claim.source_doc] if claim.source_doc else []
        return named[0] if len(named) == 1 else None

    # --- Token accounting ---

    @property
    def usage_known(self) -> bool:
        return self.unmetered_calls == 0

    def record_usage(self, result: Any) -> bool:
        """Account for one ModelResult. Returns False if it has no usage."""
        tokens_in = getattr(result, "tokens_input", None)
        tokens_out = getattr(result, "tokens_output", None)
        model = getattr(result, "model", "") or ""
        known = (getattr(result, "usage_known", False) is True
                 and tokens_in is not None and tokens_out is not None)
        cost = getattr(result, "cost_usd", None)
        if known:
            self.add_tokens(tokens_in, tokens_out, model)
            if cost is None:
                from ..providers import estimate_cost_usd
                cost = estimate_cost_usd(model, tokens_in, tokens_out)
        with self._lock:
            if not known:
                self.unmetered_calls += 1
            self.cost_usd = None if cost is None or self.cost_usd is None else self.cost_usd + cost
        return known

    def add_tokens(self, tokens_in: int, tokens_out: int, model: str) -> None:
        with self._lock:
            total = tokens_in + tokens_out
            self.total_tokens_used += total
            self.tokens_input += tokens_in
            self.tokens_output += tokens_out
            if model:
                if model not in self.cost_by_model:
                    self.cost_by_model[model] = {
                        "input": 0, "output": 0, "total": 0, "calls": 0,
                    }
                self.cost_by_model[model]["input"] += tokens_in
                self.cost_by_model[model]["output"] += tokens_out
                self.cost_by_model[model]["total"] += total
                self.cost_by_model[model]["calls"] += 1

    def budget_used_pct(self) -> float:
        return round(self.total_tokens_used / max(self.token_budget, 1) * 100, 1)

    # --- Bookkeeping (structural facts only — no semantic judgment) ---

    def claims_for_target(self, target: Target) -> list[Claim]:
        return [
            c for c in (self._claim_index.get(cid) for cid in target.claim_refs)
            if c is not None and c.active
        ]

    def unbound_claims(self) -> list[Claim]:
        return [c for c in self.claims if c.active and not c.target_refs]

    def target_blockers(self, target: Target) -> list[str]:
        """Computed structural blockers — why this target cannot close yet."""
        if not target.is_open:
            return []
        bound = self.claims_for_target(target)
        blockers = []
        raw = [c for c in bound if c.kind == "observation"]
        derived = [c for c in bound if c.is_derived]
        if not bound:
            blockers.append("needs_evidence")
        elif raw and not derived:
            blockers.append("needs_analysis")
        contradicted = [
            c for c in derived
            if c.contradicts_refs or any(
                c.id in (o.contradicts_refs or [])
                for o in bound if o.id != c.id
            )
        ]
        if contradicted:
            blockers.append("has_contradiction")
        unverified_material = [
            c for c in derived
            if target.rank >= 2 and c.verified is None and c.confidence < 0.55
        ]
        if unverified_material:
            blockers.append("needs_verification")
        return blockers

    def target_card(self, target: Target) -> dict:
        """Compact card the controller sees — counts and blockers, not the graph."""
        bound = self.claims_for_target(target)
        derived = [c for c in bound if c.is_derived]
        best = sorted(derived or bound, key=lambda c: -c.confidence)[:8]
        reopened = {"reopened_because": target.reason} if target.is_open and target.reason else {}
        return {
            "id": target.id,
            "need": target.need,
            "materiality": target.materiality,
            "status": target.status,
            "blockers": self.target_blockers(target),
            "claims_bound": len(bound),
            "raw": sum(1 for c in bound if c.kind == "observation"),
            "derived": len(derived),
            "kinds": sorted({c.kind for c in derived}),
            "best_claims": [
                {"id": c.id, "kind": c.kind, "content": c.content}
                for c in best
            ],
            **reopened,
        }

    def open_targets(self) -> list[Target]:
        return sorted(
            (t for t in self.targets if t.is_open),
            key=lambda t: -t.rank,
        )

    def resolved_targets(self) -> list[Target]:
        return [t for t in self.targets if not t.is_open]

    def material_open_targets(self) -> list[Target]:
        return [t for t in self.open_targets() if t.rank >= 2]

    # --- Events / observability ---

    def log(self, kind: str, summary: str, detail: dict | None = None,
            model: str = "", tokens: int = 0,
            tokens_in: int = 0, tokens_out: int = 0) -> None:
        ev = Event(
            iteration=self.iteration, kind=kind, summary=summary,
            detail=detail or {}, model=model, tokens=tokens,
            tokens_in=tokens_in, tokens_out=tokens_out,
        )
        with self._lock:
            self.events.append(ev)
        self._append_event_file(ev)

    def _append_event_file(self, ev: Event) -> None:
        if not self.output_dir:
            return
        try:
            d = Path(self.output_dir) / "loop"
            d.mkdir(parents=True, exist_ok=True)
            with open(d / "events.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps(ev.to_dict(), default=str) + "\n")
        except OSError:
            pass

    def recent_events(self, iteration: int) -> list[Event]:
        return [e for e in self.events if e.iteration == iteration]

    # --- Snapshots ---

    def snapshot(self, label: str = "") -> None:
        if not self.output_dir:
            return
        d = Path(self.output_dir) / "loop"
        d.mkdir(parents=True, exist_ok=True)
        suffix = f"_{label}" if label else ""
        path = d / f"board_iter_{self.iteration}{suffix}.json"
        path.write_text(json.dumps(self.to_dict(), indent=2, default=str), encoding="utf-8")
        trace = os.getenv("LOOP_TRACE_JSONL")
        if trace:
            from .replay import append_snapshot_trace
            try:
                append_snapshot_trace(self, trace)
            except (OSError, ValueError) as exc:
                import warnings
                warnings.warn(f"Loop trace could not be written: {exc}", RuntimeWarning)

    def to_dict(self) -> dict:
        return {
            "schema_version": SCHEMA_VERSION,
            "instruction": self.instruction,
            "metadata": dict(self.metadata),
            "iteration": self.iteration,
            "stop_reason": self.stop_reason,
            "sources": [s.to_dict() for s in self.sources],
            "claims": [c.to_dict() for c in self.claims],
            "targets": [
                {**t.to_dict(), "blockers": self.target_blockers(t)}
                for t in self.targets
            ],
            "events": [e.to_dict() for e in self.events],
            "observations": self.observations,
            "constraints": self.constraints,
            "reconciled_pairs": self.reconciled_pairs,
            "reviewed_disturbances": sorted(self.reviewed_disturbances),
            "total_tokens_used": self.total_tokens_used,
            "tokens_input": self.tokens_input,
            "tokens_output": self.tokens_output,
            "unmetered_calls": self.unmetered_calls,
            "cost_usd": self.cost_usd,
            "token_budget": self.token_budget,
            "budget_used_pct": self.budget_used_pct(),
            "cost_by_model": dict(self.cost_by_model),
        }

    @classmethod
    def from_dict(cls, data: dict, *, metadata_override: dict | None = None,
                  output_dir: str = "", strict: bool = True) -> "Board":
        """Reconstruct a Board from ``to_dict()`` output, of this or an older schema.

        Raises ValueError for a schema this version does not know and for a
        payload that is not a board. Runtime-only fields (_doc on document
        sources) stay None: a caller that needs document text attaches the
        documents again, by source id. Ids must be present and unique, and
        every reference must resolve; ``strict=False`` waives only the
        references, to look at an old snapshot that has dangling ones.
        """
        data = _migrate_snapshot(data)
        try:
            if not isinstance(data["instruction"], str):
                raise ValueError(f"instruction is {data['instruction']!r}")
            cost = data.get("cost_usd")
            for usage in data.get("cost_by_model", {}).values():
                for amount in usage.values():
                    _amount(amount)
            board = cls(
                instruction=data["instruction"],
                metadata=dict(data.get("metadata", {}) if metadata_override is None
                              else metadata_override),
                sources=[Source.from_dict(s) for s in data.get("sources", [])],
                claims=[Claim.from_dict(c) for c in data.get("claims", [])],
                targets=[Target.from_dict(t) for t in data.get("targets", [])],
                events=[Event.from_dict(e) for e in data.get("events", [])],
                observations=[dict(o) for o in data.get("observations", [])],
                constraints=_strings(data, "constraints"),
                reconciled_pairs=_pairs(data.get("reconciled_pairs", [])),
                reviewed_disturbances=_fingerprints(data.get("reviewed_disturbances", [])),
                iteration=int(data.get("iteration", 0)),
                stop_reason=str(data.get("stop_reason", "")),
                total_tokens_used=int(data.get("total_tokens_used", 0)),
                tokens_input=int(data.get("tokens_input", 0)),
                tokens_output=int(data.get("tokens_output", 0)),
                unmetered_calls=int(data.get("unmetered_calls", 0)),
                cost_usd=None if cost is None else float(_amount(cost)),
                token_budget=int(data.get("token_budget", 3_000_000)),
                cost_by_model=dict(data.get("cost_by_model", {})),
                output_dir=output_dir,
            )
        except (TypeError, ValueError, AttributeError, OverflowError) as exc:
            raise ValueError(f"corrupt board snapshot: {exc}") from exc
        for text in board.constraints:
            if text not in board.instruction:
                raise ValueError(f"corrupt board snapshot: constraint {text[:80]!r} is not in the instruction")
        board._rebuild_runtime_indices()
        if strict:
            board._validate_snapshot_graph()
        return board

    def _rebuild_runtime_indices(self) -> None:
        """Rebuild all runtime lookup indices and counters from persisted data."""
        self._claim_index = {c.id: c for c in self.claims}
        self._target_index = {t.id: t for t in self.targets}
        self._source_index = {s.id: s for s in self.sources}
        self._content_index = {self._claim_key(c): c.id for c in self.claims}

        def _max_suffix(prefix: str, ids: list[str]) -> int:
            best = 0
            for i in ids:
                if i.startswith(prefix):
                    try:
                        best = max(best, int(i[len(prefix):]))
                    except ValueError:
                        pass
            return best

        self._claim_counter = _max_suffix("c", [c.id for c in self.claims])
        self._target_counter = _max_suffix("t", [t.id for t in self.targets])

    def _validate_snapshot_graph(self) -> None:
        """Raise ValueError unless every reference leads to a record on the board."""
        claim_ids = set(self._claim_index.keys())
        target_ids = set(self._target_index.keys())
        source_ids = set(self._source_index.keys())

        errors: list[str] = []
        for c in self.claims:
            if c.source_id is not None and c.source_id not in source_ids:
                errors.append(f"claim {c.id} refs missing source {c.source_id}")
            for tid in c.target_refs:
                if tid not in target_ids:
                    errors.append(f"claim {c.id} refs missing target {tid}")
            for sid in c.support_refs:
                if sid not in claim_ids:
                    errors.append(f"claim {c.id} support_ref to missing claim {sid}")
            for cid in c.contradicts_refs:
                if cid not in claim_ids:
                    errors.append(f"claim {c.id} contradicts_ref to missing claim {cid}")
            for cid in c.derived_from:
                if cid == c.id:
                    errors.append(f"claim {c.id} is derived_from itself")
                elif cid not in claim_ids:
                    errors.append(f"claim {c.id} derived_from missing claim {cid}")
        try:
            TopologicalSorter({c.id: c.derived_from for c in self.claims}).prepare()
        except CycleError as exc:
            errors.append(f"derived_from is cyclic: {' -> '.join(exc.args[1])}")
        for pair in self.reconciled_pairs:
            for cid in pair:
                if cid not in claim_ids:
                    errors.append(f"reconciled pair {pair} refs missing claim {cid}")
        for tid, _, *id_lists in self.reviewed_disturbances:
            if tid not in target_ids:
                errors.append(f"reviewed disturbance refs missing target {tid}")
            for cid in (cid for ids in id_lists for cid in ids):
                if cid not in claim_ids:
                    errors.append(f"reviewed disturbance of {tid} refs missing claim {cid}")
        for t in self.targets:
            for cid in t.claim_refs:
                if cid not in claim_ids:
                    errors.append(f"target {t.id} refs missing claim {cid}")
            for cid in t.closure_basis:
                if cid not in claim_ids:
                    errors.append(f"target {t.id} closure_basis refs missing claim {cid}")
        for o in self.observations:
            if o.get("source_id") and o["source_id"] not in source_ids:
                errors.append(f"observation {o['id']} refs missing source {o['source_id']}")
        if errors:
            raise ValueError(
                f"snapshot graph validation failed ({len(errors)} errors):\n"
                + "\n".join(errors[:20])
            )


def _bits(mask: int) -> Iterator[int]:
    """Positions of the set bits, lowest first."""
    while mask:
        low = mask & -mask
        yield low.bit_length() - 1
        mask ^= low


def _pairs(value: Any) -> list[list[str]]:
    """Reconciled pairs from a snapshot, or ValueError."""
    if not isinstance(value, list):
        raise ValueError("reconciled_pairs is not a list")
    for pair in value:
        if (not isinstance(pair, list) or len(pair) != 2
                or not all(isinstance(i, str) and i.strip() for i in pair) or not pair[0] < pair[1]):
            raise ValueError(f"reconciled pair {pair!r} is not two sorted claim ids")
    if len({tuple(pair) for pair in value}) != len(value):
        raise ValueError("reconciled_pairs has a pair twice")
    return sorted(list(pair) for pair in value)


def _fingerprints(value: Any) -> set[tuple]:
    """Reviewed disturbances from a snapshot, or ValueError."""
    if not isinstance(value, (list, tuple)):
        raise ValueError("reviewed_disturbances is not a list")
    found = set()
    for item in value:
        if (not isinstance(item, (list, tuple)) or len(item) != 5 or not isinstance(item[0], str)
                or not all(isinstance(ids, (list, tuple)) and all(isinstance(i, str) for i in ids)
                           for ids in item[2:])):
            raise ValueError(f"reviewed disturbance {item!r} is malformed")
        found.add((item[0], _count(item[1]), *(tuple(ids) for ids in item[2:])))
    return found


def _migrate_snapshot(data: dict) -> dict:
    """The snapshot in the current schema, or ValueError."""
    if not isinstance(data, dict):
        raise ValueError("corrupt board snapshot: not an object")
    version = data.get("schema_version", 1)
    if type(version) is not int or version < 1:
        raise ValueError(f"corrupt board snapshot: schema_version {version!r}")
    if version > SCHEMA_VERSION:
        raise ValueError(f"board snapshot has schema version {version}; "
                         f"this version reads up to {SCHEMA_VERSION}")
    missing = {"instruction", "sources", "claims", "targets"} - data.keys()
    if missing:
        raise ValueError(f"corrupt board snapshot: no {', '.join(sorted(missing))}")
    for key in ("sources", "claims", "targets", "events", "observations"):
        items = data.get(key, [])
        if not isinstance(items, list) or not all(isinstance(i, dict) for i in items):
            raise ValueError(f"corrupt board snapshot: {key} is not a list of objects")
        if key == "events":
            continue  # the log has no ids
        seen = set()
        for item in items:  # a lookup by id would silently keep only the last one
            record_id = item.get("id")
            if not isinstance(record_id, str) or not record_id.strip():
                raise ValueError(f"corrupt board snapshot: {key} has a record without an id")
            if record_id in seen:
                raise ValueError(f"corrupt board snapshot: {key} has the id {record_id!r} twice")
            seen.add(record_id)
    if version >= 3:  # version 3 only lacks fields, and their defaults say so
        return data

    # Versions 1 and 2: obligations and units are gone, and a claim named its
    # source by name only. The id is added where the name leaves no doubt.
    data = {k: v for k, v in data.items() if k not in ("obligations", "units")}
    metadata = data.get("metadata") or {}
    if not isinstance(metadata, dict):
        raise ValueError("corrupt board snapshot: metadata is not an object")
    data["metadata"] = {k: v for k, v in metadata.items() if k != "contract_enabled"}
    by_name: dict[str, set[str]] = {}
    for s in data.get("sources", []):
        by_name.setdefault(str(s.get("name", "")), set()).add(str(s.get("id", "")))
    ids = set().union(*by_name.values()) if by_name else set()
    claims = []
    for c in data.get("claims", []):
        named = c.get("source_doc")
        found = {named} if named in ids else by_name.get(str(named), set())
        claims.append({**c, "source_id": next(iter(found)) if len(found) == 1 else None})
    data["claims"] = claims
    # These versions counted an unreported usage as 0 and kept no cost.
    data["cost_usd"] = None
    data["schema_version"] = SCHEMA_VERSION
    return data
