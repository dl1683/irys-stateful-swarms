from __future__ import annotations

import re
from os.path import commonprefix

from .models import SectionIndex, SectionRange


def build_section_index(text: str) -> SectionIndex:
    sections: list[SectionRange] = []
    lines = text.split("\n")
    current_offset = 0
    patterns = [
        (1, r"^#{1}\s+(.+)$"),
        (1, r"^(ARTICLE|Article)\s+[IVXLCDM\d]+"),
        (2, r"^(SECTION|Section)\s+[\d.]+"),
        (2, r"^#{2}\s+(.+)$"),
        (3, r"^#{3}\s+(.+)$"),
        (3, r"^\s*\d+\.\d+\s+[A-Z]"),
        (1, r"^(EXHIBIT|Exhibit|SCHEDULE|Schedule)\s+[A-Z\d]"),
        (1, r"^#\s*Page\s+\d+"),
    ]
    for line in lines:
        stripped = line.strip()
        for level, pattern in patterns:
            if re.match(pattern, stripped):
                if sections:
                    sections[-1] = SectionRange(
                        sections[-1].name, sections[-1].start_char,
                        current_offset, sections[-1].level,
                    )
                sections.append(SectionRange(
                    name=stripped.lstrip("#").strip()[:120],
                    start_char=current_offset,
                    end_char=len(text), level=level,
                ))
                break
        current_offset += len(line) + 1
    if not sections:
        sections.append(SectionRange("Full Document", 0, len(text), 1))
    return SectionIndex(sections=sections)


_WHOLE_DOCUMENT = {
    "all", "full", "all sections", "all text", "document", "full document", "full text",
    "entire document", "entire text", "entire contract", "whole document", "whole contract",
}
_LABELS = {"section", "sec", "clause"}
_FILLER = _LABELS | {
    "sections", "clauses", "article", "articles", "exhibit", "exhibits", "schedule", "schedules",
    "and", "of", "the", "in", "or", "to", "through",
}
_REFERENCE = re.compile(
    r"\b(?P<kind>article|exhibit|schedule)s?\s+(?P<id>[ivxlcdm]+|\d+(?:\.\d+)*|[a-z])\b"
    r"|(?<![\w.$])(?P<number>\d+(?:\.\d+)+)(?![\w%])", re.I)
_RANGE = re.compile(r"\d\s*(?:[-\u2013\u2014]|to|through)[\s\u00a7]*(?:sections?\s*)?\d", re.I)


def _words(value: str) -> list[str]:
    return re.findall(r"[^\W_]+(?:\.[^\W_]+)*", value.lower())


def _contains(words: list[str], part: list[str]) -> bool:
    n = len(part)
    return n > 0 and any(words[i:i + n] == part for i in range(len(words) - n + 1))


def _next_peer(index: SectionIndex, i: int) -> int:
    """Position of the next heading of the same or a higher level, where section i ends."""
    sections = index.sections
    return next((k for k in range(i + 1, len(sections)) if sections[k].level <= sections[i].level), len(sections))


def _drop_contents_lines(text: str, index: SectionIndex, names: list[list[str]], hits: list[int]) -> list[int]:
    """Drop a heading with no text when a later hit has the same heading, less a page number, and text."""
    has_body = [bool(text[s.start_char:s.end_char].partition("\n")[2].strip()) for s in index.sections]
    with_text = {i for i in hits if any(has_body[i:_next_peer(index, i)])}
    last = {tuple(names[i]): i for i in sorted(with_text)}

    def is_contents_line(i: int) -> bool:
        name = names[i]
        titles = [name, name[:-1]] if len(name) > 2 and re.fullmatch(r"\d{1,3}", name[-1]) else [name]
        return i not in with_text and any(last.get(tuple(t), -1) > i for t in titles)

    return [i for i in hits if not is_contents_line(i)]


def find_contents_lines(text: str, index: SectionIndex) -> set[int]:
    """Positions of the sections that are only a line of the contents page.

    Such a section is a heading with nothing under it, and the same heading comes again
    further on with text under it. A line that ends like a sentence is a clause, not a
    heading, and never counts, however often it is repeated.
    """
    starts = {s.start_char: i for i, s in enumerate(index.sections)}
    found: set[int] = set()
    with_text: set[str] = set()  # headings, and other lines, that have text under them further on
    text_below = False
    start = len(text) + 1
    for line in reversed(text.split("\n")):  # one pass, so the cost grows with the length of the text
        start -= len(line) + 1
        if not line.strip():
            continue
        heading = " ".join(_words(re.sub(r"\{[^{}]*\}", "", line)))  # less pandoc's {.underline}
        is_clause = line.strip().rstrip('*"\u201d').endswith((".", ";", ":"))
        if text_below:
            with_text.add(heading)
        elif start in starts and heading in with_text and not is_clause:
            found.add(starts[start])
        text_below = start not in starts
    return found


def _repeat_note(index: SectionIndex, label: str, hits: list[int]) -> str:
    places = []
    for i in hits[:4]:
        s = index.sections[i]
        parent = next((p for p in reversed(index.sections[:i]) if p.level < s.level), None)
        places.append(f"under {parent.name[:60]!r}" if parent else f"as {s.name[:60]!r}")
    if len(hits) > 4:
        places.append("...")
    return f"[{label[:60]} appears {len(hits)} times, in this order: {'; '.join(places)}.]"


def _find_sections(text: str, index: SectionIndex, wanted: str) -> tuple[list[int], list[str]]:
    """Positions of the headings that match ``wanted``, and the notes a reader needs."""
    names = [_words(s.name) for s in index.sections]
    words = _words(wanted)
    exact = [i for i, name in enumerate(names) if name and name == words]
    # Pairs of what was asked for and the headings that match it
    asked = [(wanted, exact)] if exact else []
    if not exact:
        for m in _REFERENCE.finditer(wanted):
            if m["number"]:  # "Section 9.07" or "9.07 Governing Law" -> the heading numbered 9.07
                hits = [i for i, n in enumerate(names)
                        if (n[1:2] if n[:1] and n[0] in _LABELS else n[:1]) == [m["number"]]]
            else:
                hits = [i for i, n in enumerate(names) if n[:2] == [m["kind"].lower(), m["id"].lower()]]
            asked.append((m[0], hits))

    found: set[int] = set()
    notes = []
    for label, hits in asked:
        hits = _drop_contents_lines(text, index, names, hits)
        # An agreement and its appendix can both have a section 2.1: return each one and say so
        if len(hits) > 1:
            notes.append(_repeat_note(index, label, hits))
        found.update(hits)
    if found:
        if not exact:
            missing = [label for label, hits in asked if not hits] + _unmatched_words(text, index, wanted, found)
            if missing:
                notes.append(f"[Not found: {', '.join(dict.fromkeys(missing))}.]")
            if _RANGE.search(wanted):
                notes.append("[Ranges are not expanded: only the sections named are included.]")
        return sorted(found), list(dict.fromkeys(notes))

    def closest(i: int) -> tuple[list[int], list[str]]:
        return [i], [f"[Closest heading: {index.sections[i].name!r}.]"]

    # "Section 2" -> every heading that starts with it
    starts = [i for i, name in enumerate(names) if words and name[:len(words)] == words]
    starts = _drop_contents_lines(text, index, names, starts)
    if len(starts) > 1:
        return starts, [_repeat_note(index, wanted, starts)]

    # Whole words only: "all" must not match "shall", nor "ARTICLE I" match "ARTICLE IX"
    inside_request = [i for i, name in enumerate(names) if _contains(words, name)]
    around_request = [i for i, name in enumerate(names) if _contains(name, words)]
    if inside_request:
        return closest(max(inside_request, key=lambda k: len(names[k])))
    if around_request:
        return closest(_drop_contents_lines(text, index, names, around_request)[0])
    return [], []


def _unmatched_words(text: str, index: SectionIndex, wanted: str, found: set[int]) -> list[str]:
    """Words of the request that no returned section accounts for, such as IX in "Articles I and IX"."""
    returned, titles = set(), []
    for i in found:
        s = index.sections[i]
        returned.update(_words(s.name))
        body = text[s.start_char:s.end_char].partition("\n")[2]
        opening = _words(s.name + "\n" + body.lstrip()[:200])  # a title is often on the line after the number
        titles.append([w for w in opening[2 if opening[0].isalpha() else 1:] if w not in _FILLER])
    others = {w for i, s in enumerate(index.sections) if i not in found for w in _words(s.name)}

    unmatched = []
    request = re.sub(r"\([a-z0-9]{1,4}\)", " ", wanted, flags=re.I)  # 9.07(a) is inside 9.07
    for part in _REFERENCE.sub("\n", request).split("\n"):
        words = [w for w in _words(part) if w not in _FILLER]
        # In "9.07 Governing Law" the words after the number repeat its title,
        # but in "9.07 and Termination" they can name another section
        repeated = max(len(commonprefix([words, title])) for title in titles)
        is_list = re.match(r"\s*(?:[,;&/]|and\b|or\b)", part, re.I)
        unmatched += [w for w in words[:repeated] if is_list and w in others]
        unmatched += [w for w in words[repeated:] if is_list or w in others or w not in returned]
    return unmatched


def resolve_section_text(text: str, index: SectionIndex, section_name: str,
                         max_chars: int = 24000) -> str:
    """Return the text of the section(s) asked for, with their sub-sections, cut at ``max_chars``.

    If that is not exactly what was asked for, bracketed lines before the text say why.
    """
    wanted = section_name.strip()
    is_heading = any(s.name.lower() == wanted.lower() for s in index.sections)
    notes: list[str] = []
    if wanted in ("", "*") or (not is_heading and " ".join(_words(wanted)) in _WHOLE_DOCUMENT):
        chosen = text
    else:
        found, notes = _find_sections(text, index, wanted)
        parts, covered = [], 0
        for i in found:
            stop = _next_peer(index, i)
            if stop > covered:  # skip a section inside one already returned
                end = index.sections[stop].start_char if stop < len(index.sections) else len(text)
                parts.append(text[index.sections[i].start_char:end])
                covered = stop
        chosen = "\n".join(parts)
        if not found:
            chosen, notes = text, [f"[Section {wanted!r} was not found. This is the start of the document.]"]
    if len(chosen) > max_chars:
        notes.append(f"[First {max_chars} of {len(chosen)} characters.]")
    return "".join(n + "\n" for n in notes) + chosen[:max_chars]
