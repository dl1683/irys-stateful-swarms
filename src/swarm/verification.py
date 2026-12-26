"""Deterministic verification for synthesis completeness.

LLM decides what matters (curation). Deterministic code verifies it's there.
Model-based verify only for items with no extractable exact values.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path


# --- Value extraction patterns ---

_DOLLAR_CORE = (
    r'\$\s*\d+(?:\.\d+)?\s*[BMKbmk]'
    r'|\$\s*[\d,]+(?:\.\d+)?'
    r'|\d+(?:,\d{3})+(?:\.\d+)?\s*(?:dollars|USD)'
)

DOLLAR_PATTERN = re.compile(
    rf'\(\s*(?:{_DOLLAR_CORE})\s*\)'
    rf'|-\s*(?:{_DOLLAR_CORE})'
    rf'|\$\s*-\s*(?:\d+(?:\.\d+)?\s*[BMKbmk]|[\d,]+(?:\.\d+)?)'
    rf'|{_DOLLAR_CORE}',
    re.IGNORECASE,
)

PERCENT_PATTERN = re.compile(
    r'\d+(?:\.\d+)?\s*%'
    r'|\d+(?:\.\d+)?\s*percent',
    re.IGNORECASE,
)

DATE_PATTERN = re.compile(
    r'(?:January|February|March|April|May|June|July|August|'
    r'September|October|November|December)'
    r'\s+\d{1,2}(?:st|nd|rd|th)?,?\s*\d{4}'
    r'|\d{1,2}/\d{1,2}/\d{2,4}'
    r'|\d{4}-\d{2}-\d{2}',
    re.IGNORECASE,
)

SECTION_REF_PATTERN = re.compile(
    r'(?:Section|Article|Clause|Exhibit|Schedule)\s+[\d.]+(?:\([a-z]\))?',
    re.IGNORECASE,
)

NUMBER_UNIT_PATTERN = re.compile(
    r'\b\d+(?:,\d{3})*(?:\.\d+)?\s*(?:days?|months?|years?|shares?)\b',
    re.IGNORECASE,
)


PLACEHOLDER_PATTERN = re.compile(
    r'\['
    r'(?:Amount|Party(?:\s+Name)?|Name|Date|Number|Value|Address|Title'
    r'|Company|Entity|Percentage|Price|Term|Period|Deadline|Location'
    r'|Placeholder|Insert|TBD|TBA|XXX|___+)'
    r'\]',
    re.IGNORECASE,
)


def detect_placeholders(text: str) -> list[dict]:
    """Find bracket-placeholder patterns that should have been filled with real values."""
    results = []
    for m in PLACEHOLDER_PATTERN.finditer(text):
        if _is_in_prose(text, m.start()):
            line_start = text.rfind('\n', 0, m.start()) + 1
            line_end = text.find('\n', m.end())
            if line_end == -1:
                line_end = len(text)
            results.append({
                "placeholder": m.group(),
                "position": m.start(),
                "context": text[line_start:line_end].strip()[:200],
            })
    return results


def normalize_dollar(raw: str) -> int | float | None:
    s = raw.strip()
    if not s:
        return None
    negative = False
    if s.startswith("(") and s.endswith(")"):
        negative = True
        s = s[1:-1].strip()
    s = re.sub(r'\b(?:dollars|usd)\b', '', s, flags=re.IGNORECASE)
    s = s.replace('$', '').replace(',', '').replace(' ', '').strip()
    if s.startswith('-'):
        negative = not negative
        s = s[1:].strip()
    elif s.startswith('+'):
        s = s[1:].strip()
    if not s:
        return None

    multipliers = {'k': 1_000, 'm': 1_000_000, 'b': 1_000_000_000}
    val: float | None = None
    for suffix, mult in multipliers.items():
        if s.lower().endswith(suffix):
            try:
                val = float(s[:-1]) * mult
            except ValueError:
                return None
            break
    if val is None:
        try:
            val = float(s)
        except ValueError:
            return None
    if negative:
        val = -val
    if val.is_integer():
        return int(val)
    return round(val, 6)


def extract_verification_targets(text: str) -> list[dict]:
    """Extract verifiable values from a must_include summary."""
    targets = []

    for m in DOLLAR_PATTERN.finditer(text):
        canonical = normalize_dollar(m.group())
        if canonical is not None:
            targets.append({
                "type": "dollar", "raw": m.group().strip(),
                "canonical": canonical,
            })

    for m in PERCENT_PATTERN.finditer(text):
        targets.append({"type": "percent", "raw": m.group().strip()})

    for m in DATE_PATTERN.finditer(text):
        targets.append({"type": "date", "raw": m.group().strip()})

    for m in SECTION_REF_PATTERN.finditer(text):
        targets.append({"type": "section_ref", "raw": m.group().strip()})

    for m in NUMBER_UNIT_PATTERN.finditer(text):
        targets.append({"type": "number_unit", "raw": m.group().strip()})

    return targets


_HEADING_RE = re.compile(r'^\s*#{1,6}\s+', re.MULTILINE)
_TOC_LINE_RE = re.compile(r'^\s*\d+\.\s+\S', re.MULTILINE)
_TOC_MAX_LINE_LEN = 80


def _is_in_prose(text: str, pos: int) -> bool:
    """Return True if *pos* sits on a prose line, not a heading or TOC entry."""
    line_start = text.rfind('\n', 0, pos) + 1
    line_end = text.find('\n', pos)
    if line_end == -1:
        line_end = len(text)
    line = text[line_start:line_end]
    if _HEADING_RE.match(line):
        return False
    if _TOC_LINE_RE.match(line) and len(line.strip()) <= _TOC_MAX_LINE_LEN:
        return False
    return True


def _dollar_present_in_text(canonical: int | float, text_lower: str) -> bool:
    """Check if a dollar amount (in any format) appears in prose text."""
    for m in DOLLAR_PATTERN.finditer(text_lower):
        found = normalize_dollar(m.group())
        if (found is not None and abs(found - canonical) <= 1e-6
                and _is_in_prose(text_lower, m.start())):
            return True
    return False


def _value_present_with_context(draft_lower: str, value: str,
                                context_words: list[str],
                                window: int = 300) -> bool:
    """Check if value appears near context words in prose (not headings/TOC)."""
    val_lower = value.lower()
    idx = 0
    while True:
        pos = draft_lower.find(val_lower, idx)
        if pos == -1:
            return False
        if not _is_in_prose(draft_lower, pos):
            idx = pos + 1
            continue
        if not context_words:
            return True
        snippet = draft_lower[max(0, pos - window):pos + len(val_lower) + window]
        if any(cw in snippet for cw in context_words):
            return True
        idx = pos + 1


def _extract_context_words(summary: str) -> list[str]:
    """Extract meaningful context words from a must_include summary."""
    stop_words = {
        'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been',
        'of', 'in', 'to', 'for', 'with', 'on', 'at', 'by', 'from',
        'and', 'or', 'not', 'that', 'this', 'but', 'if', 'as', 'has',
        'had', 'have', 'will', 'shall', 'may', 'must', 'should',
    }
    words = re.findall(r'[a-zA-Z]{3,}', summary.lower())
    return [w for w in words if w not in stop_words][:5]


def verify_deterministic(draft: str, must_include: list[dict]) -> tuple[list[int], list[int]]:
    """Verify must_include items deterministically.

    Returns (verified_indices, unresolved_indices).
    Verified = definitely present (exact match found).
    Unresolved = need model-based verification.
    """
    draft_lower = draft.lower()
    verified = []
    unresolved = []

    for i, item in enumerate(must_include):
        if isinstance(item, str):
            summary = item
        elif isinstance(item, dict):
            summary = item.get("summary", "")
        else:
            unresolved.append(i)
            continue

        if not summary:
            unresolved.append(i)
            continue

        targets = extract_verification_targets(summary)
        if not targets:
            unresolved.append(i)
            continue

        context_words = _extract_context_words(summary)
        all_found = True

        for target in targets:
            if target["type"] == "dollar":
                if not _dollar_present_in_text(target["canonical"], draft_lower):
                    all_found = False
                    break
            else:
                if not _value_present_with_context(
                    draft_lower, target["raw"], context_words
                ):
                    all_found = False
                    break

        if all_found:
            verified.append(i)
        else:
            unresolved.append(i)

    return verified, unresolved


def _max_decimal_places(text: str) -> int:
    return max(
        (len(m.group(1)) for m in re.finditer(r"\d+\.(\d+)", str(text))),
        default=0,
    )


def verify_calculation_expression(expression: str, expected: str) -> dict:
    """Verify a simple arithmetic expression against an expected numeric result."""
    expr = _normalize_expression(expression)
    expected_value = _parse_numeric_value(expected)
    if not expr or expected_value is None:
        return {
            "verified": None,
            "reason": "missing_expression_or_expected_value",
            "computed": None,
            "expected": expected_value,
        }
    try:
        computed = _safe_eval_numeric_expr(expr)
    except (ValueError, SyntaxError, TypeError, ZeroDivisionError) as exc:
        return {
            "verified": None,
            "reason": f"could_not_evaluate_expression:{exc}",
            "computed": None,
            "expected": expected_value,
        }
    is_percent_expected = bool(re.search(r"%|percent\b", str(expected), re.IGNORECASE))
    if is_percent_expected:
        exp_dp = _max_decimal_places(expected)
        dp = exp_dp if exp_dp > 0 else _max_decimal_places(expression)
        # Half-ULP of the stated percentage precision (in decimal fraction),
        # capped at 1e-4 for integer percentages with integer operands.
        abs_floor = min(1e-4, 0.5 * (10 ** -(dp + 2))) if dp > 0 else 1e-4
    else:
        abs_floor = 0.01
    tolerance = max(abs_floor, abs(expected_value) * 0.005)
    return {
        "verified": abs(computed - expected_value) <= tolerance,
        "reason": "ok",
        "computed": computed,
        "expected": expected_value,
        "tolerance": tolerance,
    }


def value_survives_in_text(value: str, text: str,
                           context_terms: list[str] | None = None) -> bool:
    """Check whether a derived value appears in artifact text with optional context."""
    if not value or not text:
        return False
    context_terms = context_terms or []
    text_lower = text.lower()
    dollar = normalize_dollar(value)
    if dollar is not None:
        return _dollar_present_in_text(dollar, text_lower)
    numeric = _parse_numeric_value(value)
    if numeric is not None:
        if value.strip().lower() in text_lower:
            return _value_present_with_context(
                text_lower, value, [c.lower() for c in context_terms if c],
            )
    return _value_present_with_context(
        text_lower, value, [c.lower() for c in context_terms if c],
    )


_SCALE_MULTIPLIERS = {
    "k": 1_000,
    "m": 1_000_000,
    "b": 1_000_000_000,
}


def _normalize_expression(expression: str) -> str:
    expr = expression.strip()
    if not expr:
        return ""
    expr = expr.replace("×", "*").replace("÷", "/").replace("−", "-")
    # Convert accounting-negative dollar amounts like ($50,000) before stripping '$'
    expr = re.sub(
        r"\(\s*\$\s*([\d,]+(?:\.\d+)?(?:\s*[BMKbmk])?)\s*\)",
        r"(-\1)",
        expr,
    )
    # Replace 'x'/'X' only when used as a multiplication operator between operands
    expr = re.sub(
        r"(?<=[0-9%.)])(?:\s+[xX]\s+|(?<!\b0)[xX])(?=[0-9$(-])",
        "*",
        expr,
    )
    expr = expr.replace(",", "")
    expr = re.sub(r"\$\s*", "", expr)
    expr = re.sub(
        r"(\d+(?:\.\d+)?)\s*([BMKbmk])\b",
        lambda m: f"({m.group(1)}*{_SCALE_MULTIPLIERS[m.group(2).lower()]})",
        expr,
    )
    expr = re.sub(
        r"(\d+(?:\.\d+)?)\s*%",
        lambda m: f"({m.group(1)}/100)",
        expr,
    )
    return expr


def _parse_numeric_value(value: str) -> float | None:
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    dollar = normalize_dollar(raw)
    if dollar is not None:
        return float(dollar)
    negative = False
    if raw.startswith("(") and raw.endswith(")"):
        negative = True
        raw = raw[1:-1].strip()
    percent = re.search(r"[-+]?\d+(?:,\d{3})*(?:\.\d+)?\s*%", raw)
    if percent:
        val = float(percent.group().replace(",", "").replace("%", "")) / 100
        return -val if negative else val
    number = re.search(r"[-+]?\d+(?:,\d{3})*(?:\.\d+)?", raw)
    if not number:
        return None
    val = float(number.group().replace(",", ""))
    return -val if negative else val


def _safe_eval_numeric_expr(expression: str) -> float:
    tree = ast.parse(expression, mode="eval")

    def visit(node):
        if isinstance(node, ast.Expression):
            return visit(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return float(node.value)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
            value = visit(node.operand)
            return -value if isinstance(node.op, ast.USub) else value
        if isinstance(node, ast.BinOp):
            left = visit(node.left)
            right = visit(node.right)
            if isinstance(node.op, ast.Add):
                return left + right
            if isinstance(node.op, ast.Sub):
                return left - right
            if isinstance(node.op, ast.Mult):
                return left * right
            if isinstance(node.op, ast.Div):
                return left / right
            if isinstance(node.op, ast.Pow):
                if abs(right) > 10:
                    raise ValueError("exponent_too_large")
                return left ** right
        raise ValueError(f"unsupported_expression_node:{type(node).__name__}")

    return float(visit(tree))


_PERCENT_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])(-?\s*\d+(?:,\d{3})*(?:\.\d+)?)\s*%"
)
_PERIOD_UNIT_RE = re.compile(
    r"(?:/\s*(?:mo|month|yr|year|qtr|quarter|annum|day|week)\b"
    r"|\b(?:per\s+(?:month|year|annum|quarter)|monthly|annually|quarterly)\b)",
    re.IGNORECASE,
)
_UNSTATED_PCT_CHANGE_RE = re.compile(
    r"\b(?:increased|decreased|rose|fell|grew|dropped|up|down)\s+(?:by\s+)?\d+(?:\.\d+)?\s*%",
    re.IGNORECASE,
)
_CLAUSE_SPLIT_RE = re.compile(
    r"(?:\.(?=\s|$)|[;\n]+|\s+(?:while|whereas|versus|vs\.?)\s+)",
    re.IGNORECASE,
)


def _is_binary_minus(text: str, start: int) -> bool:
    """Return True if a leading '-' at `start` is binary subtraction after an operand."""
    before = text[:start].rstrip()
    if not before:
        return False
    return bool(re.search(r"(?:\d|\)|%|\d[BMKbmk])$", before))


def extract_typed_numeric_values(text: str) -> list[dict]:
    """Extract typed monetary and percentage values preserving sign, scale, and span."""
    if not text:
        return []
    tokens: list[dict] = []
    dollar_spans: list[tuple[int, int]] = []
    for m in DOLLAR_PATTERN.finditer(text):
        raw = m.group()
        start, end = m.start(), m.end()
        if raw.lstrip().startswith("-") and _is_binary_minus(text, start):
            trimmed = raw.lstrip()[1:].lstrip()
            start = end - len(trimmed)
            raw = trimmed
        val = normalize_dollar(raw)
        if val is None:
            continue
        span = (start, end)
        dollar_spans.append(span)
        tokens.append({
            "kind": "monetary",
            "value": float(val),
            "raw": raw,
            "span": span,
        })
    for m in _PERCENT_TOKEN_RE.finditer(text):
        start, end = m.start(), m.end()
        if any(not (end <= ds[0] or start >= ds[1]) for ds in dollar_spans):
            continue
        raw = m.group()
        raw_num = m.group(1).replace(",", "").replace(" ", "")
        if raw_num.startswith("-") and _is_binary_minus(text, start):
            trimmed = raw.lstrip()[1:].lstrip()
            start = end - len(trimmed)
            raw = trimmed
            raw_num = raw_num[1:]
        val = float(raw_num)
        tokens.append({
            "kind": "percent",
            "value": val,
            "raw": raw,
            "span": (start, end),
        })
    tokens.sort(key=lambda t: t["span"][0])
    return tokens


def _values_match(a: dict, b: dict, tol: float = 1e-6) -> bool:
    return a["kind"] == b["kind"] and abs(a["value"] - b["value"]) <= tol


def _build_source_alias_map(source_docs: list[str]) -> dict[str, str]:
    """Map exact filenames and unique stems (>=3 chars) to canonical source_doc names."""
    aliases: dict[str, str] = {}
    stem_counts: dict[str, list[str]] = {}
    for doc in source_docs:
        if not doc:
            continue
        aliases[doc.lower()] = doc
        stem = Path(doc).stem.lower()
        if len(stem) >= 3:
            stem_counts.setdefault(stem, []).append(doc)
    for stem, docs in stem_counts.items():
        if len(docs) == 1 and stem not in aliases:
            aliases[stem] = docs[0]
    return aliases


def _find_source_mentions(text: str, alias_map: dict[str, str]) -> list[tuple[int, int, str]]:
    """Find explicit word-bounded mentions of known source names/stems in text."""
    if not text or not alias_map:
        return []
    ordered_aliases = sorted(alias_map.keys(), key=len, reverse=True)
    pattern = re.compile(
        r"(?<![A-Za-z0-9_])(" + "|".join(re.escape(a) for a in ordered_aliases) + r")(?![A-Za-z0-9_])",
        re.IGNORECASE,
    )
    return [(m.start(), m.end(), alias_map[m.group(1).lower()]) for m in pattern.finditer(text)]


def verify_cross_doc_claim(
    claim_text: str,
    claim_kind: str,
    support_records: list[dict],
    *,
    invalid_refs: list[str] | None = None,
    missing_evidence_refs: list[str] | None = None,
    equation_rhs_texts: list[str] | None = None,
) -> dict:
    """Deterministically verify numerical attribution across cited support records.

    Never assigns semantic truth; returns one of:
    - rejected_invalid_refs
    - rejected_missing_evidence
    - rejected_ungrounded
    - rejected_attribution_mismatch
    - unresolved_ambiguous
    - deterministic_consistent
    """
    invalid_refs = list(invalid_refs or [])
    missing_evidence_refs = list(missing_evidence_refs or [])

    if invalid_refs:
        return {
            "status": "rejected_invalid_refs",
            "reason": f"invalid_or_inactive_support_refs:{','.join(invalid_refs)}",
            "invalid_refs": invalid_refs,
            "missing_evidence_refs": missing_evidence_refs,
            "by_source": {},
        }

    if not support_records or missing_evidence_refs:
        return {
            "status": "rejected_missing_evidence",
            "reason": (
                f"missing_evidence_on_support_refs:{','.join(missing_evidence_refs)}"
                if missing_evidence_refs else "no_support_refs"
            ),
            "invalid_refs": [],
            "missing_evidence_refs": missing_evidence_refs,
            "by_source": {},
        }

    by_source: dict[str, list[dict]] = {}
    all_support_tokens: list[dict] = []
    source_periods: set[str] = set()
    for rec in support_records:
        src = str(rec.get("source_doc") or "")
        evidence_only = str(rec.get("evidence") or "").strip()
        toks = extract_typed_numeric_values(evidence_only)
        if src:
            by_source.setdefault(src, []).extend(toks)
        all_support_tokens.extend(toks)
        for pm in _PERIOD_UNIT_RE.finditer(evidence_only):
            source_periods.add(pm.group(0).lower().lstrip("/ ").strip())

    claim_tokens = extract_typed_numeric_values(claim_text)
    if not claim_tokens:
        return {
            "status": "unresolved_ambiguous",
            "reason": "no_typed_numeric_values_in_claim",
            "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
        }

    claim_periods = {
        pm.group(0).lower().lstrip("/ ").strip()
        for pm in _PERIOD_UNIT_RE.finditer(claim_text)
    }
    if len(claim_periods | source_periods) > 1:
        return {
            "status": "unresolved_ambiguous",
            "reason": f"mixed_period_qualifiers:{sorted(claim_periods | source_periods)}",
            "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
        }

    rhs_tokens: list[dict] = []
    for rhs in (equation_rhs_texts or []):
        rhs_tokens.extend(extract_typed_numeric_values(rhs))

    if not equation_rhs_texts and _UNSTATED_PCT_CHANGE_RE.search(claim_text):
        return {
            "status": "unresolved_ambiguous",
            "reason": "unstated_percentage_operation",
            "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
        }

    # Check if claim mixes monetary and percent without an explicit equation
    claim_kinds_present = {t["kind"] for t in claim_tokens}
    support_kinds_present = {t["kind"] for t in all_support_tokens}
    if (
        not equation_rhs_texts
        and len(claim_kinds_present) == 1
        and claim_kinds_present != support_kinds_present
        and support_kinds_present
        and not any(_values_match(ct, st) for ct in claim_tokens for st in all_support_tokens)
    ):
        return {
            "status": "unresolved_ambiguous",
            "reason": "incompatible_units_between_claim_and_sources",
            "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
        }

    source_docs = list(by_source.keys())
    alias_map = _build_source_alias_map(source_docs)
    mentions = _find_source_mentions(claim_text, alias_map)

    # Check source-specific attribution when explicit source names appear in the claim
    if mentions and len(source_docs) >= 2:
        clauses: list[tuple[int, int]] = []
        pos = 0
        for cm in _CLAUSE_SPLIT_RE.finditer(claim_text):
            clauses.append((pos, cm.start()))
            pos = cm.end()
        clauses.append((pos, len(claim_text)))

        attributed_checks = 0
        for idx, tok in enumerate(claim_tokens):
            if any(_values_match(tok, rt) for rt in rhs_tokens):
                continue
            t_start = tok["span"][0]
            clause_bounds = next(
                ((cs, ce) for cs, ce in clauses if cs <= t_start <= ce),
                (0, len(claim_text)),
            )
            cs, ce = clause_bounds
            prev_tok_end = claim_tokens[idx - 1]["span"][1] if idx > 0 else cs
            window_start = max(cs, prev_tok_end)
            clause_mentions = [
                m for m in mentions if cs <= m[0] and m[1] <= ce
            ]
            # Bind to the closest preceding mention since the previous value in the
            # clause, or a unique post-mention in the clause if none precedes.
            preceding = [m for m in clause_mentions if window_start <= m[0] and m[1] <= t_start]
            if preceding:
                distinct_prev = {m[2] for m in preceding}
                if len(distinct_prev) > 1:
                    return {
                        "status": "unresolved_ambiguous",
                        "reason": "multiple_sources_in_single_clause",
                        "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
                    }
                target_doc = preceding[-1][2]
            elif len({m[2] for m in clause_mentions}) == 1:
                target_doc = clause_mentions[0][2]
            else:
                continue

            attributed_checks += 1
            src_tokens = by_source.get(target_doc, [])
            if not any(_values_match(tok, st) for st in src_tokens):
                return {
                    "status": "rejected_attribution_mismatch",
                    "reason": f"value_{tok['raw']}_not_in_attributed_source:{target_doc}",
                    "attributed_source": target_doc,
                    "value": tok["raw"],
                    "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
                }

        if attributed_checks == 0 and not equation_rhs_texts:
            return {
                "status": "unresolved_ambiguous",
                "reason": "source_mentions_not_mapped_to_values",
                "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
            }

    # Check every non-RHS numeric token exists in at least one cited support record
    for tok in claim_tokens:
        if any(_values_match(tok, rt) for rt in rhs_tokens):
            continue
        if not any(_values_match(tok, st) for st in all_support_tokens):
            return {
                "status": "rejected_ungrounded",
                "reason": f"value_not_conserved_in_support_refs:{tok['raw']}",
                "value": tok["raw"],
                "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
            }

    # If multiple sources exist but none were explicitly matched by name in a non-equation
    # comparison/contradiction, do not guess which alias maps to which file.
    if len(source_docs) >= 2 and not mentions and not equation_rhs_texts and claim_kind in ("comparison", "contradiction"):
        return {
            "status": "unresolved_ambiguous",
            "reason": "no_explicit_source_names_matched_for_multi_doc_claim",
            "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
        }

    return {
        "status": "deterministic_consistent",
        "reason": "ok",
        "by_source": {k: [t["raw"] for t in v] for k, v in by_source.items()},
    }
