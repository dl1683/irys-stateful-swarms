"""Deterministic verification for synthesis completeness.

LLM decides what matters (curation). Deterministic code verifies it's there.
Model-based verify only for items with no extractable exact values.
"""
from __future__ import annotations

import ast
from decimal import Decimal, InvalidOperation
import math
import re


# --- Value extraction patterns ---

_SCALE_MULTIPLIERS: dict[str, int] = {
    "k": 1_000,
    "thousand": 1_000,
    "m": 1_000_000,
    "mn": 1_000_000,
    "million": 1_000_000,
    "b": 1_000_000_000,
    "bn": 1_000_000_000,
    "billion": 1_000_000_000,
}
_SCALE_SUFFIX_RE = r"(?:thousand|million|billion|mn|bn|[bmk])"
_NUMBER_CORE_RE = r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?"
_CURRENCY_MARKER_RE = re.compile(r"\$|\b(?:dollars|usd)\b", re.IGNORECASE)
_NON_DECIMAL_PREFIX_RE = re.compile(r"\b0[xXbBoO][0-9a-fA-F_]*")

DOLLAR_PATTERN = re.compile(
    rf"\(\s*\$\s*{_NUMBER_CORE_RE}(?![,.]\d)(?:\s*{_SCALE_SUFFIX_RE}\b)?\s*\)(?!\w)"
    rf"|(?:(?<![\w.%])-\$|\$\s*-|\$)\s*{_NUMBER_CORE_RE}(?![,.]\d)(?:\s*{_SCALE_SUFFIX_RE}\b(?!(?:\)?\w))|(?!(?:\)?\w)))"
    rf"|(?<![\w.%$])[-+]?{_NUMBER_CORE_RE}(?![,.]\d)(?:\s*{_SCALE_SUFFIX_RE}\b)?\s*(?:dollars|USD)\b",
    re.IGNORECASE,
)

PERCENT_PATTERN = re.compile(
    rf"(?<![\w.%])[-+]?{_NUMBER_CORE_RE}(?![,.]\d)\s*(?:%(?!\w)|percent\b)",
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
    r'(?:Section|Article|Clause|Exhibit|Schedule)\s+\d+(?:\.\d+)*(?:\([a-z]\)(?!\w)|(?!(?:\.[\d\w]|[\w(])))',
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


_DOLLAR_FULLMATCH_RE = re.compile(
    rf"^(?:"
    rf"\(\s*(?:\$\s*)?(?P<paren_num>{_NUMBER_CORE_RE})(?:\s*(?P<paren_scale>{_SCALE_SUFFIX_RE}))?\s*(?:dollars|USD)?\s*\)"
    rf"|(?P<sign>[-+])?\s*(?:\$\s*)?(?P<num>{_NUMBER_CORE_RE})(?:\s*(?P<scale>{_SCALE_SUFFIX_RE}))?\s*(?:dollars|USD)?"
    rf"|\$\s*(?P<dollar_sign>[-+])\s*(?P<dollar_num>{_NUMBER_CORE_RE})(?:\s*(?P<dollar_scale>{_SCALE_SUFFIX_RE}))?"
    rf")$",
    re.IGNORECASE,
)

_PERCENT_FULLMATCH_RE = re.compile(
    rf"^(?:"
    rf"\(\s*(?P<paren_sign>[-+])?(?P<paren_num>{_NUMBER_CORE_RE})\s*(?:%|percent)\s*\)"
    rf"|(?P<sign>[-+])?(?P<num>{_NUMBER_CORE_RE})\s*(?:%|percent)"
    rf")$",
    re.IGNORECASE,
)

_PLAIN_CORE_RE = r"(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)"

_PLAIN_NUMBER_FULLMATCH_RE = re.compile(
    rf"^(?:"
    rf"\(\s*(?P<paren_num>(?:{_NUMBER_CORE_RE}|\.\d+))\s*\)"
    rf"|(?P<sign>[-+])?(?P<num>{_PLAIN_CORE_RE})"
    rf"(?:\s*(?P<word_scale>thousand|million|billion))?"
    rf")$",
    re.IGNORECASE,
)

_PLAIN_NUMBER_IN_TEXT_RE = re.compile(
    rf"(?<![\w.,%$])(?P<sign>[-+])?(?P<num>{_PLAIN_CORE_RE})(?![,.]\d)(?:\s*(?P<word_scale>thousand|million|billion)\b)?",
    re.IGNORECASE,
)

_PAREN_DOLLAR_EXPR_RE = re.compile(
    rf"\(\s*\$\s*(?P<num>{_NUMBER_CORE_RE})(?:\s*(?P<scale>{_SCALE_SUFFIX_RE})\b)?\s*\)",
    re.IGNORECASE,
)
_DOLLAR_SCALED_EXPR_RE = re.compile(
    rf"\$\s*(?P<num>{_NUMBER_CORE_RE})\s*(?P<scale>{_SCALE_SUFFIX_RE})\b",
    re.IGNORECASE,
)
_WORD_SCALED_EXPR_RE = re.compile(
    rf"\b(?P<num>{_NUMBER_CORE_RE})\s*(?P<scale>thousand|million|billion)\b",
    re.IGNORECASE,
)


def _has_currency_marker(raw: str) -> bool:
    return bool(_CURRENCY_MARKER_RE.search(raw))


def _decimal_from_parts(num_str: str, sign: str | None, scale: str | None) -> Decimal | None:
    try:
        value = Decimal(num_str.replace(",", ""))
    except InvalidOperation:
        return None
    if not value.is_finite():
        return None
    if scale:
        mult = _SCALE_MULTIPLIERS.get(scale.lower())
        if mult is None:
            return None
        value *= Decimal(mult)
    if sign == "-":
        value = -value
    if _decimal_to_finite_float(value) is None:
        return None
    return value


def _decimal_to_finite_float(value: Decimal) -> float | None:
    try:
        as_float = float(value)
    except OverflowError:
        return None
    return as_float if math.isfinite(as_float) else None


def _decimal_to_int_or_float(value: Decimal) -> int | float | None:
    as_float = _decimal_to_finite_float(value)
    if as_float is None:
        return None
    if value == value.to_integral_value():
        return int(value)
    return as_float


def _parse_percent(raw: str) -> Decimal | None:
    if not isinstance(raw, str):
        return None
    m = _PERCENT_FULLMATCH_RE.fullmatch(raw.strip())
    if not m:
        return None
    if m.group("paren_num") is not None:
        # Parenthesized standalone percent like (-15%) keeps explicit sign; (15%) is treated as positive unless signed
        return _decimal_from_parts(m.group("paren_num"), m.group("paren_sign"), None)
    return _decimal_from_parts(m.group("num"), m.group("sign"), None)


def _parse_plain_number(raw: str) -> Decimal | None:
    if not isinstance(raw, str):
        return None
    m = _PLAIN_NUMBER_FULLMATCH_RE.fullmatch(raw.strip())
    if not m:
        return None
    if m.group("paren_num") is not None:
        return _decimal_from_parts(m.group("paren_num"), "-", None)
    return _decimal_from_parts(m.group("num"), m.group("sign"), m.group("word_scale"))


def normalize_dollar(raw: str) -> int | float | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    m = _DOLLAR_FULLMATCH_RE.fullmatch(s)
    if not m:
        return None
    if m.group("paren_num") is not None:
        dec = _decimal_from_parts(m.group("paren_num"), "-", m.group("paren_scale"))
    elif m.group("dollar_num") is not None:
        dec = _decimal_from_parts(m.group("dollar_num"), m.group("dollar_sign"), m.group("dollar_scale"))
    else:
        dec = _decimal_from_parts(m.group("num"), m.group("sign"), m.group("scale"))
    if dec is None:
        return None
    return _decimal_to_int_or_float(dec)


def extract_verification_targets(text: str) -> list[dict]:
    """Extract verifiable values from a must_include summary."""
    if not text:
        return []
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


def _has_token_boundaries(text: str, start: int, end: int) -> bool:
    token = text[start:end]
    if not token:
        return False
    if token[0].isalnum() and start > 0:
        prev = text[start - 1]
        if prev.isalnum():
            return False
        if token[0].isdigit() and prev in ("-", "."):
            return False
    if token[-1].isalnum() and end < len(text):
        nxt = text[end]
        if nxt.isalnum():
            return False
        if token[-1].isdigit() and nxt == "." and end + 1 < len(text) and text[end + 1].isdigit():
            return False
    return True


def _context_matches(
    text_lower: str,
    start: int,
    end: int,
    context_words: list[str],
    window: int = 300,
) -> bool:
    if not context_words:
        return True
    snippet = text_lower[max(0, start - window):end + window]
    return any(cw in snippet for cw in context_words)


def _dollar_present_in_text(
    canonical: int | float,
    text_lower: str,
    context_words: list[str] | None = None,
) -> bool:
    """Check if a dollar amount (in any format) appears in prose text."""
    cw = context_words or []
    for m in DOLLAR_PATTERN.finditer(text_lower):
        found = normalize_dollar(m.group())
        if (
            found is not None
            and found == canonical
            and _is_in_prose(text_lower, m.start())
            and _context_matches(text_lower, m.start(), m.end(), cw)
        ):
            return True
    return False


def _percent_present_in_text(
    canonical: Decimal,
    text_lower: str,
    context_words: list[str] | None = None,
) -> bool:
    """Check if a percentage value appears in prose text with optional context."""
    cw = context_words or []
    for m in PERCENT_PATTERN.finditer(text_lower):
        found = _parse_percent(m.group())
        if (
            found is not None
            and found == canonical
            and _is_in_prose(text_lower, m.start())
            and _context_matches(text_lower, m.start(), m.end(), cw)
        ):
            return True
    return False


def _plain_number_present_in_text(
    canonical: Decimal,
    text_lower: str,
    context_words: list[str] | None = None,
) -> bool:
    """Check if a standalone plain numeric value appears in prose text."""
    cw = context_words or []
    for m in _PLAIN_NUMBER_IN_TEXT_RE.finditer(text_lower):
        if not _has_token_boundaries(text_lower, m.start(), m.end()):
            continue
        if re.search(r"\$\s*$", text_lower[:m.start()]):
            continue
        if re.match(
            rf"\s*(?:%|(?:percent|dollars|usd|{_SCALE_SUFFIX_RE})\b)",
            text_lower[m.end():],
            re.IGNORECASE,
        ):
            continue
        found = _decimal_from_parts(m.group("num"), m.group("sign"), m.group("word_scale"))
        if (
            found is not None
            and found == canonical
            and _is_in_prose(text_lower, m.start())
            and _context_matches(text_lower, m.start(), m.end(), cw)
        ):
            return True
    return False


def _value_present_with_context(draft_lower: str, value: str,
                                context_words: list[str],
                                window: int = 300) -> bool:
    """Check if value appears near context words in prose (not headings/TOC)."""
    val_lower = value.lower()
    if not val_lower:
        return False
    idx = 0
    while True:
        pos = draft_lower.find(val_lower, idx)
        if pos == -1:
            return False
        end = pos + len(val_lower)
        if (
            _has_token_boundaries(draft_lower, pos, end)
            and _is_in_prose(draft_lower, pos)
            and _context_matches(draft_lower, pos, end, context_words, window)
        ):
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
    draft_lower = (draft or "").lower()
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
            elif target["type"] == "percent":
                pct = _parse_percent(target["raw"])
                if pct is None or not _percent_present_in_text(pct, draft_lower, context_words):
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
    except (ValueError, SyntaxError, TypeError, ZeroDivisionError, OverflowError) as exc:
        return {
            "verified": None,
            "reason": f"could_not_evaluate_expression:{exc}",
            "computed": None,
            "expected": expected_value,
        }
    tolerance = max(1e-9, abs(expected_value) * 0.005)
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
    if not isinstance(value, str) or not isinstance(text, str):
        return False
    val_stripped = value.strip()
    if not val_stripped or not text:
        return False
    cw_lower = [c.lower() for c in (context_terms or []) if c]
    text_lower = text.lower()

    if _has_currency_marker(val_stripped):
        dollar = normalize_dollar(val_stripped)
        if dollar is not None:
            return _dollar_present_in_text(dollar, text_lower, cw_lower)

    pct = _parse_percent(val_stripped)
    if pct is not None:
        return _percent_present_in_text(pct, text_lower, cw_lower)

    plain = _parse_plain_number(val_stripped)
    if plain is not None:
        return _plain_number_present_in_text(plain, text_lower, cw_lower)

    return _value_present_with_context(text_lower, val_stripped, cw_lower)


def _expand_scale_match(match: re.Match[str], *, negative: bool = False) -> str:
    num = match.group("num")
    scale = match.group("scale")
    prefix = "-" if negative else ""
    if scale:
        mult = _SCALE_MULTIPLIERS[scale.lower()]
        return f"({prefix}{num}*{mult})"
    return f"({prefix}{num})" if negative else num


def _normalize_expression(expression: str) -> str:
    if not isinstance(expression, str):
        return ""
    expr = expression.strip()
    if not expr:
        return ""
    expr = expr.replace("×", "*").replace("÷", "/").replace("−", "-").replace("–", "-")
    expr = re.sub(r"(?<=\d),(?=\d{3}\b)", "", expr)
    expr = _PAREN_DOLLAR_EXPR_RE.sub(lambda m: _expand_scale_match(m, negative=True), expr)
    expr = _DOLLAR_SCALED_EXPR_RE.sub(lambda m: _expand_scale_match(m, negative=False), expr)
    expr = _WORD_SCALED_EXPR_RE.sub(lambda m: _expand_scale_match(m, negative=False), expr)
    expr = re.sub(r"\$\s*", "", expr)
    expr = re.sub(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent\b)",
        lambda m: f"({m.group(1)}/100)",
        expr,
        flags=re.IGNORECASE,
    )
    expr = re.sub(
        r"(?:(?<=[\d\)])\s+(?=[xX])|(?<=[\d\)])(?<!\b0))[xX]\s*(?=[\d\(\+\-])",
        "*",
        expr,
    )
    return expr


def _parse_numeric_value(value: str) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    raw = str(value).strip()
    if not raw:
        return None
    if _has_currency_marker(raw):
        dollar = normalize_dollar(raw)
        if dollar is None:
            return None
        as_float = float(dollar)
        return as_float if math.isfinite(as_float) else None
    pct = _parse_percent(raw)
    if pct is not None:
        return _decimal_to_finite_float(pct / Decimal(100))
    plain = _parse_plain_number(raw)
    if plain is not None:
        return _decimal_to_finite_float(plain)
    return None


def _safe_eval_numeric_expr(expression: str) -> float:
    if _NON_DECIMAL_PREFIX_RE.search(expression):
        raise ValueError("non_decimal_literal")
    tree = ast.parse(expression, mode="eval")

    def visit(node) -> float:
        if isinstance(node, ast.Expression):
            return visit(node.body)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise ValueError(f"unsupported_constant:{type(node.value).__name__}")
            val = float(node.value)
            if not math.isfinite(val):
                raise ValueError("non_finite_value")
            return val
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
            value = visit(node.operand)
            result = -value if isinstance(node.op, ast.USub) else value
            if not math.isfinite(result):
                raise ValueError("non_finite_result")
            return result
        if isinstance(node, ast.BinOp):
            left = visit(node.left)
            right = visit(node.right)
            if isinstance(node.op, ast.Add):
                result = left + right
            elif isinstance(node.op, ast.Sub):
                result = left - right
            elif isinstance(node.op, ast.Mult):
                result = left * right
            elif isinstance(node.op, ast.Div):
                result = left / right
            elif isinstance(node.op, ast.Pow):
                if abs(right) > 10:
                    raise ValueError("exponent_too_large")
                result = left ** right
            else:
                raise ValueError(f"unsupported_expression_node:{type(node).__name__}")
            if isinstance(result, bool) or not isinstance(result, (int, float)) or not math.isfinite(result):
                raise ValueError("non_finite_result")
            return float(result)
        raise ValueError(f"unsupported_expression_node:{type(node).__name__}")

    return float(visit(tree))
