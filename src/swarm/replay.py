"""Offline inspection of legacy blackboard snapshots."""
import json
from pathlib import Path

from .models import DocumentStatus, Entry, EntrySource
from .source_custody import _document_name_aliases, source_document_is_valid


def load_snapshot(path):
    path = Path(path)
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (ValueError, OSError, UnicodeError) as exc:
        raise ValueError(f"{path}: {exc}") from exc
    if not isinstance(data, dict) or not all(isinstance(data.get(k), list)
                                             for k in ("documents", "entries", "signals")):
        raise ValueError(f"{path}: expected documents, entries and signals arrays")
    for key in ("documents", "entries", "signals"):
        if any(not isinstance(item, dict) for item in data[key]):
            raise ValueError(f"{path}: invalid {key} record")
    if type(data.get("iteration")) is not int:
        raise ValueError(f"{path}: invalid iteration")
    return data


def inspect_snapshots(path):
    path = Path(path)
    files = sorted(path.glob("blackboard_iter_*.json")) if path.is_dir() else [path]
    if not files:
        raise ValueError("No blackboard snapshots found")
    snapshots = [(load_snapshot(p), p) for p in files]
    def phase(name):
        if "_pre_" in name:
            return 0
        if "_post_" in name:
            return 1
        if "_final" in name:
            return 3
        return 2
    snapshots.sort(key=lambda pair: (pair[0]["iteration"], phase(pair[1].name), pair[1].name))
    previous_entries = set()
    previous_signals = {}
    rows = []
    for data, file in snapshots:
        docs, entries, signals = (data[k] for k in ("documents", "entries", "signals"))
        valid = set()
        for doc in docs:
            for field in ("name", "id"):
                raw = doc.get(field)
                if isinstance(raw, str):
                    valid.update(_document_name_aliases(raw))
        mismatches = []
        for e in entries:
            source = e.get("source")
            if isinstance(source, dict) and source.get("document"):
                if not isinstance(source["document"], str) or not source_document_is_valid(source["document"], valid):
                    mismatches.append(e.get("id"))
        current_entries = {e.get("id") for e in entries if isinstance(e.get("id"), str)}
        current_signals = {s["id"]: s.get("status") for s in signals if isinstance(s.get("id"), str)}
        transitions = [{"id": k, "from": previous_signals.get(k), "to": v}
                       for k, v in sorted(current_signals.items())
                       if previous_signals.get(k) != v]
        open_critical = sum(s.get("status") == "open" and s.get("priority") == "critical" for s in signals)
        read = sum(d.get("read_status", "unread") != "unread" for d in docs)
        coverage_gaps = []
        for doc in docs:
            profile = doc.get("structural_profile") or {}
            expected = profile.get("numbered_items", 0) if isinstance(profile, dict) else 0
            if isinstance(expected, (int, float)) and expected > 0:
                count = sum(e.get("status") == "active"
                            and e.get("type") in ("observation", "analysis", "calculation")
                            and isinstance(e.get("source"), dict)
                            and e["source"].get("document") == doc.get("name") for e in entries)
                if count < expected * 0.5:
                    coverage_gaps.append(doc.get("name"))
        rows.append(dict(file=file.name, iteration=data["iteration"],
                         entries=len(entries), added=len(current_entries - previous_entries),
                         signals=transitions, open_critical=open_critical,
                         stalled=bool(previous_entries and not current_entries - previous_entries and open_critical),
                         documents_read=read, documents=len(docs),
                         provenance_mismatches=mismatches,
                         deterministic_gate=not ((docs and not read) or open_critical or coverage_gaps),
                         tokens=data.get("total_tokens_used"), budget=data.get("token_budget")))
        previous_entries, previous_signals = current_entries, current_signals
    return rows


def render(rows):
    lines = ["Offline snapshot inspection (deterministic checks only)"]
    for row in rows:
        lines.append(f"Iteration {row['iteration']} [{row['file']}]")
        lines.append(f"  Entries {row['entries']} (+{row['added']}); documents read {row['documents_read']}/{row['documents']}; tokens {row['tokens']}")
        lines.append(f"  Signal changes {len(row['signals'])}; critical open {row['open_critical']}; stalled {row['stalled']}")
        lines.append(f"  Unknown source references {len(row['provenance_mismatches'])}; basic gate {row['deterministic_gate']}")
    return "\n".join(lines)
