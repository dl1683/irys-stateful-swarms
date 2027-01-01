"""Web search: find pages, fetch them in full, and cite them.

Uses Exa when EXA_API_KEY is set and ``exa_py`` is installed, and DuckDuckGo
with direct page fetches otherwise or on error. Page text is never truncated.

Sources the user's instruction excludes are filtered before any page is
fetched, on every redirect hop, by page title, and again in the final output.
An exclusion is a plain string: a URL, a bare domain, or a document title.

A page enters with the address its text really comes from: the redirects of a
result are followed here even when the search provider supplied the text.
"""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import re
import socket
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Callable
from urllib.parse import urljoin, urlparse, urlunparse

from .models import ModelCaller, ModelResult

logger = logging.getLogger(__name__)

MAX_PAGES_PER_SEARCH = 5
SEARCH_RESULTS = 8
MAX_REDIRECTS = 5
_LONG_TITLE_CHARS = 20  # a shorter title only counts where it stands alone
# One cap on simultaneous network calls across all workers and queries.
_NET = threading.BoundedSemaphore(int(os.getenv("IRYS_WEB_CONCURRENCY", "16")))


@dataclass
class FetchedPage:
    query: str
    requested_url: str
    final_url: str  # canonical, after redirects
    title: str
    text: str  # complete extracted text


def canonical_url(url: str) -> str:
    """The URL without its fragment and with a lower-case scheme and host."""
    p = urlparse(str(url).strip())
    return urlunparse(p._replace(scheme=p.scheme.lower(), netloc=p.netloc.lower(), fragment=""))


# --- Source exclusions (user constraints) ---------------------------------

def _norm_text(s: str) -> str:
    s = unicodedata.normalize("NFKC", str(s or "")).casefold()
    return re.sub(r"[\W_]+", " ", s).strip()


def _host(url: str) -> str:
    try:
        host = (urlparse(str(url).strip()).hostname or "").lower().rstrip(".")
    except ValueError:
        return ""
    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError:
        pass
    return host[4:] if host.startswith("www.") else host


def normalize_url(url: str) -> str:
    """Scheme-, www-, port-, fragment- and trailing-slash-insensitive key."""
    try:
        p = urlparse(str(url).strip())
    except ValueError:
        return ""
    host = _host(url)
    if not host:
        return ""
    path = re.sub(r"/+$", "", p.path or "")
    return f"{host}{path}" + (f"?{p.query}" if p.query else "")


_URL_RE = r"https?://[^\s<>\"'`)\]）]+"
_DOMAIN_RE = r"(?<![\w@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?![\w-])"
# What an instruction is read as, from left to right. A quoted title counts, a
# quoted word ("avoid the term 'synergy'") does not, nor does an apostrophe.
_QUOTED_RE = (r"(?<!\bword )(?<!\bwords )(?<!\bterm )(?<!\bterms )(?<!\bphrase )"
              r"(?:[\"“《][^\"”》\n]+[\"”》]|(?<!\w)['‘](?:[^'’\n]|['’](?=\w))+['’](?!\w))")
_USE = r"(?:use|cite|consult|read|rely on|quote|reference|refer to|search|open|visit|view|check|see|prefer)"
_USED = r"(?:used|cited|consulted|read|relied on|quoted|referenced|searched|opened|visited|viewed)"
_BARRED = r"(?:prohibited|forbidden|banned|disallowed|excluded|off[- ]limits)"
_SCAN = re.compile("|".join(f"(?P<{name}>{pattern})" for name, pattern in (
    ("url", _URL_RE), ("quoted", _QUOTED_RE), ("domain", _DOMAIN_RE),
    # "a.org is banned", "a.org must not be used", "For a.org: do not use it."
    ("denied_before", rf"\b(?:is|are) (?:strictly )?(?:{_BARRED}|not (?:allowed|permitted|to be {_USED}))\b"
                      rf"|\b(?:must|should|may|can)(?: not|not|n['’]t) be {_USED}\b"
                      rf"|\b(?:must|should) be (?:avoided|excluded|ignored)\b"
                      rf"|\b(?:do not|don['’]t|must not|never) {_USE}(?: (?:it|them|this|that|these|those))?"
                      r"(?=\s*(?:$|[.;!?)]))"
                      r"|(?:不要|请勿|不得|禁止|排除)(?:使用|引用|参考)?(?=\s*(?:$|[。；]))"),
    ("deny", r"\b(?:do not|don['’]t|must not|never|avoid(?:ing)?|exclud\w*|without (?:using|citing|consulting)|"
             r"not (?:to )?(?:use|cite|consult|read|rely)|ignore)\b(?! (?:forget|hesitate|fail)\b)"
             rf"|\b{_BARRED}(?= (?:\w+ ){{0,2}}(?:sources?|(?:web)?sites?|domains?|pages?|documents?|reports?)\b|\s*[:：])"
             r"|不要|请勿|不得|禁止|排除"),
    # What follows is what the user still allows: "nothing except example.org".
    ("allow", r"\b(?:except|other than|apart from|besides|unless|outside)\b|除了|除非"),
    ("allowed_before", r"\b(?:is|are) (?:still |also )?(?:fine|ok(?:ay)?|allowed|permitted|acceptable)\b"),
    ("use", rf"\b{_USE}\b|使用|引用|参考"),
    ("stop", r"[;。！？；]|(?<=[.!?])\s+|\b(?:but|instead|rather|however)\b"),
    ("next", r"[,，、]|\band\b"),
)), re.I)
_LIST_ITEM = re.compile(r"\s*(?:[-*•–—]|\(?(?:\d{1,3}|[a-z])[.)])\s+", re.I)
_LIST_FOLLOWS = re.compile(r"[:：]\s*$|\b(?:following|below|these)\b[^.]*$", re.I)


def _clean_exclusion(value: Any) -> str | None:
    """The canonical form of one exclusion, or None if it is too vague to enforce."""
    if not isinstance(value, str) or not value.strip():
        return None
    v = value.strip().rstrip(".,;:")
    if "://" in v:
        # A bare site given as a URL excludes the whole site.
        return v if "/" in normalize_url(v) or "?" in v else (_host(v) or None)
    if re.fullmatch(_DOMAIN_RE, v, re.I):
        return _host(f"http://{v}")
    if re.match(_DOMAIN_RE + "/", v, re.I):
        return f"https://{v}"
    return v if len(_norm_text(v)) >= 2 else None


def _clean_all(values) -> list[str]:
    return list(dict.fromkeys(c for c in map(_clean_exclusion, values) if c))


_EXCLUSION_PROMPT = """Read the user's instruction below and list every information source the user says must NOT be used, viewed, read, searched, quoted or cited (in any language or phrasing). Ignore sources the user merely mentions or wants used.

Return JSON: {{"exclusions": ["an exact excluded URL", "a domain, only if the user excludes a whole website", "the full title of an excluded document or article"]}}
Return an empty list if the instruction excludes nothing.

INSTRUCTION:
{instruction}"""


def extract_source_exclusions(
    instruction: str,
    caller: ModelCaller | None = None,
    *,
    on_result: Callable[[ModelResult], None] | None = None,
) -> list[str]:
    """Sources the user's instruction says must not be used.

    Literal URLs, domains and quoted titles in prohibiting clauses always
    count. With a caller, one model call adds what other phrasings exclude,
    retried once on an unusable answer. The model can only add: neither an
    empty answer nor a failed call drops a prohibition that is stated outright.
    ``on_result`` receives every model result, for usage accounting.
    """
    if not instruction or not instruction.strip():
        return []
    found: list = []
    if caller is not None:
        prompt = _EXCLUSION_PROMPT.format(instruction=instruction)
        for _ in range(2):
            try:
                result = caller.complete(prompt, max_tokens=4096, json_mode=True)
                if on_result is not None:
                    on_result(result)
                answer = json.loads(_strip_fence(result.text))["exclusions"]
                if not isinstance(answer, list):
                    raise ValueError("exclusions is not a list")
                found = answer
                break
            except Exception as e:
                logger.warning("source-exclusion parse failed: %s", type(e).__name__)
    return _clean_all([*found, *_literal_exclusions(instruction)])


def _literal_exclusions(instruction: str) -> list[str]:
    """URLs, domains and quoted titles that the text itself prohibits.

    A prohibition that introduces a list applies to each of its entries.
    """
    literal: list[str] = []
    header = None  # (its indentation, whether it is a list entry itself, whether it has a verb)
    for line in filter(str.strip, instruction.splitlines()):
        item = _LIST_ITEM.match(line)
        text = line[item.end():] if item else line.strip()
        indent = len(line) - len(line.lstrip())
        listed = header is not None and (indent > header[0] or not header[1] and bool(
            item or (only := _SCAN.match(text)) and only.lastgroup in ("url", "quoted", "domain")
            and not text[only.end():].strip(" .,;")))
        found, denying, has_verb = _prohibited(text, inherited=listed, has_verb=listed and header[2])
        literal += found
        if not listed:
            header = (indent, bool(item), has_verb) if denying and _LIST_FOLLOWS.search(text) else None
    return literal


def _prohibited(text: str, *, inherited: bool = False, has_verb: bool = False) -> tuple[list[str], bool, bool]:
    """(what one line prohibits, whether it ends in a prohibition, whether that has a verb).

    A prohibition ends with its sentence, at an exception, or where a verb
    turns to something else once a source was named: "Do not use a.org, use
    b.org". With ``inherited`` the line is an entry of a prohibited list.
    """
    found: list[str] = []
    before: list[str] = []  # sources named so far without a verdict
    denying, named, verb, allowing = inherited, has_verb, has_verb, False
    for m in _SCAN.finditer(text):
        kind = m.lastgroup
        if kind in ("url", "quoted", "domain"):
            source = m[0][1:-1] if kind == "quoted" else m[0]
            (found if denying else before).append(source)
            named = named or denying
        elif kind == "denied_before":
            found += before
            before, denying = [], False
        elif kind == "deny":
            before, denying, named, verb = [], True, False, not re.fullmatch(
                r"do not|don['’]t|must not|never", m[0], re.I)
        elif kind == "allow":
            denying, allowing = False, True
        elif kind == "allowed_before":
            if denying and found:
                found.pop()
            before = []
        elif kind == "use":
            if not denying:
                allowing = True
            elif named and not re.search(r"\b(?:or|nor)\s+$", text[:m.start()], re.I):
                before, denying, allowing = [], False, True
            verb = True
        elif kind == "stop":
            before, denying, named, allowing = [], inherited, has_verb, False
        elif allowing:  # "Use a.org, b.org is banned" is about b.org only
            before = []
    return found, denying, verb


def _strip_fence(text: str) -> str:
    m = re.fullmatch(r"\s*```(?:json)?\s*(.*?)```\s*", text or "", re.S)
    return m.group(1) if m else text


def is_excluded(url: str, title: str = "", text: str = "",
                exclusions: list[str] | None = None) -> bool:
    """True if a page matches a user-excluded URL, site, or document title."""
    key, host = normalize_url(url), _host(url)
    heading = lines = None
    for e in exclusions or ():
        if "://" in e:
            if key and key == normalize_url(e):
                return True
        elif re.fullmatch(_DOMAIN_RE, e, re.I):
            if host and (host == e or host.endswith("." + e)):
                return True
        elif len(wanted := _norm_text(e)) >= _LONG_TITLE_CHARS:
            if heading is None:  # a title is expected where a document names itself
                heading = _norm_text(f"{title} {text[:3000]}")
            if wanted in heading:
                return True
        else:  # "Outlook" is a title of its own, not every title with that word
            if lines is None:
                parts = re.split(r"\s+[-–—|·:]\s+|[|()\[\]]|:\s", title) + text[:3000].splitlines()
                lines = {_norm_text(part) for part in [title, *parts]}
            if wanted and wanted in lines:
                return True
    return False


_WITHHELD = "[excluded source]"


def _names_pattern(exclusions: list[str]) -> str:
    """Matches excluded sites, addresses without a scheme, and titles in running text."""
    names = []
    for e in exclusions:
        if "://" in e or re.fullmatch(_DOMAIN_RE, e, re.I):
            address = re.escape(normalize_url(e) if "://" in e else e)
            sub, rest = ("", "") if "://" in e else (r"(?:[\w-]+\.)*", r"(?:/[^\s<>\"'`)\]）]*[\w/])?")
            names.append(rf"(?i:(?<![\w@.\-/=%?&]){sub}{address}{rest}(?![\w-]))")
        elif words := re.findall(r"[^\W_]+", e):
            title = r"[\W_]+".join(map(re.escape, words))
            if e.isascii():  # other scripts may not separate words
                title = rf"(?<!\w){title}(?!\w)"
            # A short title is often an ordinary word too; its capitals tell them apart.
            names.append(f"(?i:{title})" if len(_norm_text(e)) >= _LONG_TITLE_CHARS else title)
    return "|".join(sorted(names, key=len, reverse=True))


def redact_excluded(text: str, exclusions: list[str]) -> str:
    """Defense in depth: strip excluded URLs (and their citation wrapper), sites and titles."""
    if not exclusions or not isinstance(text, str) or not text:
        return text
    names = _names_pattern(exclusions)

    def bad(u: str) -> bool:
        return is_excluded(u.rstrip(".,;:"), exclusions=exclusions)

    def drop_marker(m: re.Match) -> str:
        urls = re.findall(_URL_RE, m.group(0))
        excluded = all(bad(u) for u in urls) if urls else bool(names and re.search(names, m.group(0)))
        return "" if excluded else m.group(0)

    def drop(m: re.Match) -> str:
        if not m.group(0).lower().startswith(("http://", "https://")):
            return _WITHHELD
        core = m.group(0).rstrip(".,;:")
        return m.group(0)[len(core):] if bad(core) else m.group(0)  # a good URL stays whole

    text = re.sub(r"[ \t]*[(（](?:Sources?|URLs?)\s*[:：][^()（）\n]*[)）]", drop_marker, text)
    return re.sub(_URL_RE + (f"|{names}" if names else ""), drop, text)


# --- Search providers --------------------------------------------------------

def search_web(query: str, max_results: int = SEARCH_RESULTS,
               exclusions: list[str] | None = None) -> list[dict]:
    """Search the web. Returns [{title, url, snippet, text}] (text may be '').

    Excluded results are removed here, before any page content is requested.
    """
    if os.getenv("EXA_API_KEY", "").strip():
        try:
            return _exa_search(query, max_results, exclusions)
        except Exception as e:
            logger.warning("Exa search failed, falling back: %s", type(e).__name__)
    try:
        with _NET:
            raw = _ddg_search(query, max_results)
    except Exception as e:
        logger.error("DuckDuckGo search failed: %s", type(e).__name__)
        return []
    results = [{"title": r.get("title", ""), "url": r.get("href", ""),
                "snippet": r.get("body", ""), "text": ""} for r in raw]
    return [r for r in results if not is_excluded(r["url"], r["title"], exclusions=exclusions)]


def _retry(fn, attempts: int = 3):
    last: Exception | None = None
    for attempt in range(attempts):
        try:
            with _NET:
                return fn()
        except Exception as e:
            last = e
            time.sleep(1 + attempt)
    raise last  # type: ignore[misc]


def _exa_search(query: str, max_results: int, exclusions: list[str] | None) -> list[dict]:
    from exa_py import Exa

    client = Exa(os.environ["EXA_API_KEY"].strip())
    kwargs: dict[str, Any] = {"num_results": max_results, "type": "auto", "contents": False}
    domains = [e for e in exclusions or () if re.fullmatch(_DOMAIN_RE, e, re.I)]
    if domains:
        kwargs["exclude_domains"] = domains
    found = _retry(lambda: client.search(query, **kwargs))
    allowed = [
        r for r in found.results
        if getattr(r, "url", "") and not is_excluded(
            r.url, getattr(r, "title", "") or "", exclusions=exclusions)
    ]
    if not allowed:
        return []
    got = _retry(lambda: client.get_contents([r.url for r in allowed], text=True))
    text_by_url = {getattr(c, "url", ""): getattr(c, "text", "") or "" for c in got.results}
    return [{
        "title": getattr(r, "title", "") or "",
        "url": r.url,
        "snippet": text_by_url.get(r.url, "")[:300].replace("\n", " "),
        "text": text_by_url.get(r.url, ""),
    } for r in allowed]


def _follow(url: str, exclusions: list[str] | None) -> tuple[Any, str]:
    """Request a URL; return (last response, its URL). The response is None if
    the way there was blocked or failed.

    Redirects are followed by hand so every hop is checked for safety and
    user exclusions BEFORE it is requested.
    """
    current = url
    try:
        import httpx

        with httpx.Client(
            timeout=15,
            follow_redirects=False,
            headers={"User-Agent": "Mozilla/5.0 (compatible; research-client/1.0)"},
        ) as client:
            for _ in range(MAX_REDIRECTS + 1):
                if not _is_safe_url(current) or is_excluded(current, exclusions=exclusions):
                    logger.debug("Blocked fetch: %s", current)
                    return None, current
                with _NET:
                    resp = client.get(current)
                if not (resp.is_redirect and resp.headers.get("location")):
                    return resp, current
                current = urljoin(current, resp.headers["location"])
    except Exception as e:
        logger.debug("Failed to fetch %s: %s", current, e)
    return None, current


def fetch_page(url: str, exclusions: list[str] | None = None) -> tuple[str, str]:
    """Fetch a URL; return (complete main text, final URL)."""
    resp, final = _follow(url, exclusions)
    if resp is None:
        return "", final
    try:
        import trafilatura

        resp.raise_for_status()
        return trafilatura.extract(resp.text, include_links=False, include_comments=False) or "", final
    except Exception as e:
        logger.debug("Failed to read %s: %s", final, e)
        return "", final


def resolve_url(url: str, exclusions: list[str] | None = None) -> str | None:
    """Where a URL leads, or None if that is excluded, unsafe or unknown.

    A page that answers with an error still shows its address: many sites
    refuse direct requests although a search provider has their text.
    """
    resp, final = _follow(url, exclusions)
    return None if resp is None else final


def search_and_fetch(query: str, *, max_pages: int = MAX_PAGES_PER_SEARCH,
                     exclusions: list[str] | None = None) -> list[FetchedPage]:
    """Search, then fetch the top pages. One entry per canonical final URL, in
    result order; pages that are excluded or have no text are left out, and so
    is text from a search provider if the address it belongs to stays unknown."""
    top: dict[str, dict] = {}
    for r in search_web(query, exclusions=exclusions):
        key = normalize_url(r["url"]) if r["url"].startswith("http") else ""
        if key:
            top.setdefault(key, r)
    results = list(top.values())[:max_pages]
    if not results:
        return []

    def load(r: dict) -> tuple[str, str]:
        if not r["text"]:
            return fetch_page(r["url"], exclusions=exclusions)
        final = resolve_url(r["url"], exclusions=exclusions)
        if final is None:
            logger.warning("search text dropped, its address could not be confirmed: %s", r["url"])
            return "", r["url"]
        return r["text"], final

    with ThreadPoolExecutor(max_workers=len(results)) as pool:
        loaded = list(pool.map(load, results))
    pages: dict[str, FetchedPage] = {}
    for r, (text, final) in zip(results, loaded):
        # The content check catches mirrors of an excluded title.
        if text.strip() and not is_excluded(final, r["title"], text, exclusions):
            pages.setdefault(normalize_url(final), FetchedPage(
                query=query, requested_url=r["url"], final_url=canonical_url(final),
                title=r["title"] or final, text=text))
    return list(pages.values())


# --- Citations ---------------------------------------------------------------

_PAREN = r"[^()（）\n]*(?:[(（][^()（）\n]*[)）][^()（）\n]*)*"
_IDS = r"\[web_[0-9a-f]+(?:\s*[,;]\s*web_[0-9a-f]+)*\]"
_MARKERS = re.compile(
    r"(?P<src>[ \t]*[(（](?:Sources?|URLs?)\s*[:：]" + _PAREN + r"[)）])"
    r"|(?P<md>\[(?P<text>[^\]\n]+)\]\((?P<url>https?://(?:[^\s()]|\([^\s()]*\))+)\))"
    r"|(?P<ids>[ \t]*" + _IDS + r"(?:[ \t]*[,;][ \t]*" + _IDS + r")*)"
)


def render_citations(text: str, citations: list[dict[str, Any]]) -> str:
    """Turn source markers into numbered [n] citations plus a References list.

    Handles "(Source: <url>...)" (half- or full-width), markdown links and
    "[web_...]" source ids. A marker for a web page that is not in
    ``citations`` is dropped: a model-written URL is never trusted. Markers
    that name documents are kept as they are. Numbers follow first use.
    """
    final: dict[str, str] = {}  # every known spelling -> final URL
    titles: dict[str, str] = {}
    by_id: dict[str, str] = {}
    for c in citations:
        url = str(c.get("final_url") or c.get("url") or "")
        if not url:
            continue
        titles.setdefault(url, str(c.get("title") or url))
        final[url] = url
        if c.get("url"):
            final.setdefault(str(c["url"]), url)
        if c.get("source_id"):
            by_id[str(c["source_id"])] = url
    numbers: dict[str, int] = {}
    by_length = sorted(final, key=len, reverse=True)

    def cite(urls: list[str]) -> str:
        refs = dict.fromkeys(numbers.setdefault(u, len(numbers) + 1) for u in urls)
        return "".join(f"[{n}]" for n in refs)

    def known_urls(part: str) -> list[str]:
        found = []
        for url in by_length:  # longest first
            # Only a complete URL counts: a cited page never vouches for a
            # longer, unfetched URL that happens to start the same way.
            whole = re.escape(url.rstrip("/")) + r"/?(?![\w/%#?&=~+-]|\.\w)"
            if m := re.search(whole, part):
                found.append((m.start(), final[url]))
                part = part[:m.start()] + " " * len(m[0]) + part[m.end():]
        return [u for _, u in sorted(found)]

    def replace(m: re.Match) -> str:
        if m.group("md"):
            url = m.group("url")
            return f"{m.group('text')} {cite([final[url]])}" if url in final else m.group("text")
        if m.group("ids"):
            refs = cite([by_id[i] for i in re.findall(r"web_[0-9a-f]+", m.group("ids")) if i in by_id])
            return f" {refs}" if refs else ""
        marker = m.group("src")
        if not re.search(r"https?://", marker):
            return marker  # a document citation
        refs = cite(known_urls(marker))
        head, _, body = re.split(r"([:：])", marker.strip()[:-1], maxsplit=1)
        documents = [p.strip() for p in body.split(";") if p.strip() and "://" not in p]
        kept = f" {head}: {'; '.join(documents)}{marker.strip()[-1]}" if documents else ""
        return kept + (f" {refs}" if refs else "")

    body = _MARKERS.sub(replace, text)
    if not numbers:
        return body
    refs = "\n".join(f"[{n}] {titles[u]}. {u}" for u, n in numbers.items())
    return f"{body.rstrip()}\n\n## References\n\n{refs}\n"


def _ddg_search(query: str, max_results: int) -> list[dict]:
    from ddgs import DDGS

    for attempt in range(3):
        try:
            with DDGS() as ddgs:
                return list(ddgs.text(query, max_results=max_results))
        except Exception as e:
            if attempt < 2:
                time.sleep(1 * (attempt + 1))
                logger.debug("DDG retry %d for %r: %s", attempt + 1, query, e)
            else:
                raise


def _is_safe_url(url: str) -> bool:
    """Block SSRF: reject localhost, private IPs, and metadata endpoints."""
    try:
        parsed = urlparse(url)
    except Exception:
        return False

    if parsed.scheme.lower() not in {"http", "https"}:
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        return False

    if (
        host in {"localhost", "metadata.google.internal"}
        or host.endswith(".localhost")
        or host.endswith(".metadata.google.internal")
    ):
        return False

    addr = None
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        try:
            addr = ipaddress.IPv4Address(socket.inet_aton(host))
        except OSError:
            addr = None

    if addr is not None:
        addr = getattr(addr, "ipv4_mapped", None) or addr
        if not addr.is_global or addr.is_multicast:
            return False

    return True
