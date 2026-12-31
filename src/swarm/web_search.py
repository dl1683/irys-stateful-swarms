"""Web search for the swarm.

Uses Exa when EXA_API_KEY is set (search, filter, then fetch text only for
allowed results) and falls back to DuckDuckGo + direct page fetch otherwise
or on error. Synchronous API; network calls are bounded by one process-wide
semaphore. Enable via SWARM_WEB_SEARCH=1 environment variable.

Sources the user's instruction excludes (see ``extract_source_exclusions``)
are filtered before any page is fetched, on every redirect hop, and again in
the final deliverable.
"""
from __future__ import annotations

import ipaddress
import logging
import os
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urljoin, urlparse

logger = logging.getLogger(__name__)

MAX_WEB_SEARCHES = 5
MAX_PAGES_PER_SEARCH = 5
MAX_PAGE_CHARS = 15_000
SEARCH_RESULTS = 8
MAX_REDIRECTS = 5
_POOL_SIZE = 5
_MIN_TITLE_CHARS = 20
# One cap on simultaneous network calls across all workers and queries.
_NET = threading.BoundedSemaphore(int(os.getenv("SWARM_WEB_CONCURRENCY", "16")))


def web_search_enabled() -> bool:
    return os.getenv("SWARM_WEB_SEARCH", "").strip() in ("1", "true", "yes")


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


EMPTY_EXCLUSIONS = {"urls": [], "domains": [], "titles": []}


def _clean_exclusions(payload) -> dict | None:
    """Validate the parser's JSON. None = unusable response (not 'nothing excluded')."""
    if not isinstance(payload, dict) or payload.get("parse_error"):
        return None
    if not all(isinstance(payload.get(k, []), list) for k in EMPTY_EXCLUSIONS):
        return None
    out = {"urls": [], "domains": [], "titles": []}
    for key in out:
        for v in payload.get(key, []):
            if not isinstance(v, str) or not v.strip():
                continue
            v = v.strip()
            if key == "urls" and "/" in normalize_url(v):
                out[key].append(v)
            elif key == "urls" and _host(v):
                out["domains"].append(_host(v))  # a bare site given as a URL
            elif key == "domains" and _host(v if "://" in v else f"http://{v}"):
                out[key].append(_host(v if "://" in v else f"http://{v}"))
            elif key == "titles" and len(_norm_text(v)) >= _MIN_TITLE_CHARS:
                out[key].append(v)
    return out


_EXCLUSION_PROMPT = """Read the user's instruction below and list every information source the user says must NOT be used, viewed, read, searched, quoted or cited (in any language or phrasing). Ignore sources the user merely mentions or wants used.

Return JSON: {{"urls": ["exact URLs that are excluded"], "domains": ["domains only if the user excludes a whole website"], "titles": ["titles of excluded documents/articles"]}}
Return empty lists if the instruction excludes nothing.

INSTRUCTION:
{instruction}"""


def extract_source_exclusions(instruction: str, caller) -> tuple[dict, int]:
    """Parse user-stated source exclusions from an instruction.

    One LLM call, retried once on an unusable answer. If it still fails, the
    result carries ``parse_failed: True`` so the run records that the user's
    source constraints could not be read (search still proceeds).
    """
    from .worker_dispatch import call_model

    if not instruction or not instruction.strip():
        return dict(EMPTY_EXCLUSIONS), 0
    tokens = 0
    for _ in range(2):
        try:
            payload, t = call_model(
                caller, _EXCLUSION_PROMPT.format(instruction=instruction), max_tokens=4096,
            )
            tokens += t
        except Exception as e:
            logger.warning("source-exclusion parse failed: %s", e)
            continue
        cleaned = _clean_exclusions(payload)
        if cleaned is not None:
            return cleaned, tokens
    logger.warning("source exclusions could not be parsed; none enforced")
    return {**EMPTY_EXCLUSIONS, "parse_failed": True}, tokens


def is_excluded(url: str, title: str = "", text: str = "",
                exclusions: dict | None = None) -> bool:
    """True if a page matches a user-excluded URL, site, or document title."""
    if not exclusions:
        return False
    key, host = normalize_url(url), _host(url)
    if key and key in {normalize_url(u) for u in exclusions.get("urls", [])}:
        return True
    for d in exclusions.get("domains", []):
        if host and (host == d or host.endswith("." + d)):
            return True
    haystack = _norm_text(f"{title} {text[:3000]}")
    for t in exclusions.get("titles", []):
        nt = _norm_text(t)
        if len(nt) >= _MIN_TITLE_CHARS and nt in haystack:
            return True
    return False


_URL_RE = r"https?://[^\s<>\"'`)\]）]+"


def redact_excluded(text, exclusions: dict | None):
    """Defense in depth: strip excluded URLs (and their citation wrapper)."""
    if not exclusions or not isinstance(text, str) or not text:
        return text

    def bad(u: str) -> bool:
        return is_excluded(u.rstrip(".,;:"), exclusions=exclusions)

    def drop_marker(m: re.Match) -> str:
        urls = re.findall(_URL_RE, m.group(0))
        return "" if urls and all(bad(u) for u in urls) else m.group(0)

    text = re.sub(r"[ \t]*[(（](?:Sources?|URLs?)\s*[:：][^()（）\n]*[)）]", drop_marker, text)
    def drop_url(m: re.Match) -> str:
        core = m.group(0).rstrip(".,;:")
        return m.group(0)[len(core):] if bad(core) else m.group(0)

    return re.sub(_URL_RE, drop_url, text)


# --- Search providers --------------------------------------------------------

def search_web(query: str, max_results: int = SEARCH_RESULTS,
               exclusions: dict | None = None) -> list[dict]:
    """Search the web. Returns [{title, url, snippet, text}] (text may be '').

    Excluded results are removed here, before any page content is requested.
    """
    if os.getenv("EXA_API_KEY", "").strip():
        try:
            return _exa_search(query, max_results, exclusions)
        except Exception as e:
            logger.warning("Exa search failed for %r, falling back: %s", query, e)
    try:
        with _NET:
            raw = _ddg_search(query, max_results)
        results = [
            {
                "title": r.get("title", ""),
                "url": r.get("href", ""),
                "snippet": r.get("body", ""),
                "text": "",
            }
            for r in raw
        ]
    except Exception as e:
        logger.error("DuckDuckGo search failed for %r: %s", query, e)
        return []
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


def _exa_search(query: str, max_results: int, exclusions: dict | None) -> list[dict]:
    from exa_py import Exa

    client = Exa(os.environ["EXA_API_KEY"].strip())
    kwargs = {"num_results": max_results, "type": "auto", "contents": False}
    if exclusions and exclusions.get("domains"):
        kwargs["exclude_domains"] = list(exclusions["domains"])
    found = _retry(lambda: client.search(query, **kwargs))
    allowed = [
        r for r in found.results
        if getattr(r, "url", "") and not is_excluded(
            r.url, getattr(r, "title", "") or "", exclusions=exclusions)
    ]
    if not allowed:
        return []
    got = _retry(lambda: client.get_contents(
        [r.url for r in allowed], text={"max_characters": MAX_PAGE_CHARS}))
    text_by_url = {getattr(c, "url", ""): getattr(c, "text", "") or "" for c in got.results}
    out = []
    for r in allowed:
        text = text_by_url.get(r.url, "")
        out.append({
            "title": getattr(r, "title", "") or "",
            "url": r.url,
            "snippet": text[:300].replace("\n", " "),
            "text": text,
        })
    return out


def fetch_page(url: str, max_chars: int = MAX_PAGE_CHARS,
               exclusions: dict | None = None) -> tuple[str, str]:
    """Fetch a URL; return (main text, final URL).

    Redirects are followed by hand so every hop is checked for safety and
    user exclusions BEFORE it is requested.
    """
    try:
        import httpx
        import trafilatura

        with httpx.Client(
            timeout=15,
            follow_redirects=False,
            headers={"User-Agent": "Mozilla/5.0 (compatible; Irys/1.0)"},
        ) as client:
            current = url
            for _ in range(MAX_REDIRECTS + 1):
                if not _is_safe_url(current) or is_excluded(current, exclusions=exclusions):
                    logger.debug("Blocked fetch: %s", current)
                    return "", current
                with _NET:
                    resp = client.get(current)
                if resp.is_redirect and resp.headers.get("location"):
                    current = urljoin(current, resp.headers["location"])
                    continue
                resp.raise_for_status()
                html = resp.text
                break
            else:
                return "", current

        text = trafilatura.extract(
            html, include_links=False, include_comments=False,
        ) or ""
        return text[:max_chars], current
    except Exception as e:
        logger.debug("Failed to fetch %s: %s", url, e)
        return "", url


def fetch_page_text(url: str, max_chars: int = MAX_PAGE_CHARS) -> str:
    """Fetch a URL and extract main text content."""
    return fetch_page(url, max_chars)[0]


def search_and_browse(query: str, *, max_pages: int = MAX_PAGES_PER_SEARCH,
                      exclusions: dict | None = None) -> str:
    """Search + page contents as a text block; excluded sources never appear."""
    seen, unique = set(), []
    for r in search_web(query, exclusions=exclusions):
        k = normalize_url(r["url"]) if r["url"].startswith("http") else ""
        if k and k not in seen:
            seen.add(k)
            unique.append(r)
    if not unique:
        return ""

    top = unique[:max_pages]
    need_fetch = [r for r in top if not r.get("text")]
    fetched: dict[str, tuple[str, str]] = {}
    if need_fetch:
        with ThreadPoolExecutor(max_workers=min(_POOL_SIZE, len(need_fetch))) as pool:
            pages = pool.map(lambda x: fetch_page(x["url"], exclusions=exclusions), need_fetch)
            for r, res in zip(need_fetch, pages):
                fetched[r["url"]] = res

    # Final content check (mirrors of excluded titles) before ANY field of a
    # result is shown: rejected results contribute neither snippet nor page.
    allowed = []
    for r in unique:
        text = r["text"] if r.get("text") else fetched.get(r["url"], ("", ""))[0]
        if not is_excluded(r["url"], r["title"], text or r["snippet"], exclusions):
            allowed.append((r, text))
    if not allowed:
        return ""

    parts = [f"Search: {query}\n", "SNIPPETS:"]
    parts += [f"- {r['title']}: {r['snippet']}" for r, _ in allowed]
    parts.append("")
    top_urls = {r["url"] for r in top}
    for r, text in allowed:  # original order, deterministic
        if r["url"] not in top_urls or not text or len(text) <= 100:
            continue
        parts.append(f"PAGE: {r['title'] or r['url']} ({r['url']})")
        parts.append(text)
        parts.append("")

    return "\n".join(parts)


def run_web_searches(queries: list[str], exclusions: dict | None = None) -> str:
    """Run up to MAX_WEB_SEARCHES queries concurrently; combined text in query order."""
    queries = [q for q in (queries or []) if isinstance(q, str) and q.strip()][:MAX_WEB_SEARCHES]
    if not queries:
        return ""
    with ThreadPoolExecutor(max_workers=min(_POOL_SIZE, len(queries))) as pool:
        blocks = list(pool.map(
            lambda q: search_and_browse(q, exclusions=exclusions), queries))
    return "\n---\n".join(b for b in blocks if b)


_PAGE_LINE = re.compile(r"^PAGE: (.*) \((https?://\S+)\)$", re.MULTILINE)


def canonicalize_web_sources(findings: list, web_results: str) -> None:
    """Pin web-derived findings to the exact URL of a page actually fetched.

    Workers see pages as ``PAGE: <title> (<url>)``. A finding's
    ``source_document`` is kept if it is one of those URLs, mapped to the URL
    when it names a page title that identifies exactly one fetched page, and
    cleared otherwise — a model-written URL is never trusted on its own.
    """
    title_urls: dict[str, set[str]] = {}
    urls: set[str] = set()
    for title, url in _PAGE_LINE.findall(web_results or ""):
        urls.add(url)
        title_urls.setdefault(title.strip(), set()).add(url)
    for f in findings:
        if not isinstance(f, dict):
            continue
        doc = str(f.get("source_document") or "").strip()
        if not doc or doc in urls:
            continue
        matches = title_urls.get(doc, set())
        if len(matches) == 1:
            f["source_document"] = next(iter(matches))
            f["source_section"] = f.get("source_section") or doc
        elif doc.startswith(("http://", "https://")) or matches:
            f["source_document"] = None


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
        hostname = parsed.hostname or ""
    except Exception:
        return False

    if not hostname:
        return False

    blocked_hosts = {
        "localhost", "127.0.0.1", "0.0.0.0", "[::1]",
        "metadata.google.internal",
    }
    if hostname.lower() in blocked_hosts:
        return False
    if hostname.startswith("169.254."):
        return False

    try:
        addr = ipaddress.ip_address(hostname)
        if addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_reserved:
            return False
    except ValueError:
        pass

    return True
