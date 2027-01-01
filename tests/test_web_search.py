"""Web search: safety, exclusions, page fetching, and web evidence in a run."""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from src import web_search as ws
from src.loop import LoopConfig, run_loop
from src.loop import actions
from src.loop.state import Board, Target
from src.models import ModelResult, Task
from src.web_search import FetchedPage, _is_safe_url, search_web


class TestSSRF:
    def test_blocks_localhost(self):
        assert not _is_safe_url("http://localhost/evil")

    def test_blocks_127(self):
        assert not _is_safe_url("http://127.0.0.1:8080/path")

    def test_blocks_metadata(self):
        assert not _is_safe_url("http://169.254.169.254/latest/meta-data/")

    def test_blocks_metadata_google(self):
        assert not _is_safe_url("http://metadata.google.internal/v1/")

    def test_blocks_private_ip(self):
        assert not _is_safe_url("http://192.168.1.1/admin")
        assert not _is_safe_url("http://10.0.0.1/")

    def test_blocks_ipv6_loopback(self):
        assert not _is_safe_url("http://[::1]/")

    def test_allows_public(self):
        assert _is_safe_url("https://www.google.com")
        assert _is_safe_url("https://en.wikipedia.org/wiki/Python")

    def test_blocks_empty(self):
        assert not _is_safe_url("")
        assert not _is_safe_url("not-a-url")

    def test_blocks_non_http_schemes(self):
        assert not _is_safe_url("file://example.com/etc/passwd")
        assert not _is_safe_url("ftp://example.com/a")
        assert not _is_safe_url("gopher://example.com/")

    def test_blocks_reserved_hostnames_with_trailing_dot_and_subdomains(self):
        assert not _is_safe_url("http://localhost./")
        assert not _is_safe_url("http://sub.localhost/")
        assert not _is_safe_url("http://metadata.google.internal./")

    def test_blocks_non_canonical_ipv4_literals(self):
        assert not _is_safe_url("http://127.1/")
        assert not _is_safe_url("http://2130706433/")
        assert not _is_safe_url("http://0x7f000001/")
        assert not _is_safe_url("http://0177.0.0.1/")

    def test_blocks_ipv4_mapped_ipv6(self):
        assert not _is_safe_url("http://[::ffff:127.0.0.1]/")
        assert not _is_safe_url("http://[::ffff:169.254.169.254]/")

    def test_blocks_cgnat_and_multicast(self):
        assert not _is_safe_url("http://100.64.0.1/")
        assert not _is_safe_url("http://224.0.0.1/")

    def test_allows_public_ips(self):
        assert _is_safe_url("https://8.8.8.8/")


class TestSearchWeb:
    @patch("src.web_search._ddg_search")
    def test_returns_formatted_results(self, mock_ddg):
        mock_ddg.return_value = [
            {"title": "Test", "href": "https://example.com", "body": "snippet"},
        ]
        results = search_web("test query", max_results=1)
        assert len(results) == 1
        assert results[0]["title"] == "Test"
        assert results[0]["url"] == "https://example.com"

    @patch("src.web_search._ddg_search")
    def test_handles_failure(self, mock_ddg):
        mock_ddg.side_effect = Exception("network error")
        results = search_web("test")
        assert results == []


def _exa_result(url, title, text=""):
    return SimpleNamespace(url=url, title=title, text=text)


def test_exa_searches_without_contents_then_fetches_only_allowed(monkeypatch):
    monkeypatch.setenv("EXA_API_KEY", "k")
    found = SimpleNamespace(results=[_exa_result("https://a.org/x", "A"),
                                     _exa_result("https://banned.com/y", "B")])
    contents = SimpleNamespace(results=[_exa_result("https://a.org/x", "A", "body " * 50)])
    with patch("exa_py.Exa") as exa, patch.object(ws, "_ddg_search") as ddg:
        exa.return_value.search.return_value = found
        exa.return_value.get_contents.return_value = contents
        out = ws.search_web("q", exclusions=["banned.com"])
    assert [r["url"] for r in out] == ["https://a.org/x"]
    assert out[0]["text"].startswith("body")
    kwargs = exa.return_value.search.call_args.kwargs
    assert kwargs["contents"] is False and kwargs["exclude_domains"] == ["banned.com"]
    assert exa.return_value.get_contents.call_args.args[0] == ["https://a.org/x"]
    ddg.assert_not_called()


def test_exa_failure_falls_back_to_ddg(monkeypatch):
    monkeypatch.setenv("EXA_API_KEY", "k")
    monkeypatch.setattr(ws.time, "sleep", lambda s: None)
    with patch("exa_py.Exa") as exa, patch.object(ws, "_ddg_search") as ddg:
        exa.return_value.search.side_effect = RuntimeError("down")
        ddg.return_value = [{"title": "D", "href": "https://d.org/", "body": "s"},
                            {"title": "X", "href": "https://banned.com/", "body": "s"}]
        out = ws.search_web("q", exclusions=["banned.com"])
    assert out == [{"title": "D", "url": "https://d.org/", "snippet": "s", "text": ""}]


def test_no_key_uses_ddg(monkeypatch):
    monkeypatch.delenv("EXA_API_KEY", raising=False)
    with patch.object(ws, "_ddg_search", return_value=[]) as ddg:
        ws.search_web("q")
    ddg.assert_called_once()


def test_search_and_fetch_uses_provided_text_fetches_rest_and_dedups():
    long = "a" * 100_000
    results = [
        {"title": "A", "url": "https://a.org/p", "snippet": "", "text": long},
        {"title": "A2", "url": "https://www.a.org/p/", "snippet": "", "text": "dup"},
        {"title": "B", "url": "https://b.org/", "snippet": "", "text": ""},
    ]
    with patch.object(ws, "search_web", return_value=results), \
         patch.object(ws, "resolve_url", side_effect=lambda url, exclusions: url), \
         patch.object(ws, "fetch_page", return_value=("b" * 200, "https://B.org/final#part")) as fetch:
        pages = ws.search_and_fetch("q")
    fetch.assert_called_once_with("https://b.org/", exclusions=None)
    assert [(p.title, p.requested_url, p.final_url) for p in pages] == [
        ("A", "https://a.org/p", "https://a.org/p"),
        ("B", "https://b.org/", "https://b.org/final")]
    assert pages[0].text == long  # never cut


def test_two_results_redirecting_to_one_page_become_one():
    results = [{"title": t, "url": f"https://short.ly/{t}", "snippet": "", "text": ""} for t in "ab"]
    with patch.object(ws, "search_web", return_value=results), \
         patch.object(ws, "fetch_page", return_value=("body", "https://real.org/x")):
        assert [p.final_url for p in ws.search_and_fetch("q")] == ["https://real.org/x"]


# --- source exclusions -------------------------------------------------------

TITLE = "Protection Gaps in Insurance for Retirement Savings"
EXCL = ["https://journal.example.org/article?id=10.1/abc", "banned.com", TITLE]


def test_is_excluded_url_normalisation():
    assert ws.is_excluded("http://www.journal.example.org/article?id=10.1/abc#s1", exclusions=EXCL)
    assert not ws.is_excluded("https://journal.example.org/article?id=10.1/other", exclusions=EXCL)


def test_is_excluded_domain_includes_subdomains_not_lookalikes():
    assert ws.is_excluded("https://news.banned.com/x", exclusions=EXCL)
    assert ws.is_excluded("https://banned.com", exclusions=EXCL)
    assert not ws.is_excluded("https://notbanned.com/x", exclusions=EXCL)


def test_is_excluded_title_in_title_or_page_head_only():
    assert ws.is_excluded("https://mirror.net/r", "PROTECTION GAPS in insurance for retirement savings (PDF)",
                          exclusions=EXCL)
    assert ws.is_excluded("https://mirror.net/r", "Report",
                          "Protection gaps in insurance for retirement savings. OECD 2025", exclusions=EXCL)
    assert not ws.is_excluded("https://x.net", "Retirement savings in Asia", "gaps", exclusions=EXCL)
    assert not ws.is_excluded("https://x.net", "anything", exclusions=None)


class ScriptedCaller:
    """Returns queued texts (dicts are JSON-encoded) and records prompts."""

    def __init__(self, *texts):
        self.texts = list(texts)
        self.prompts = []

    def complete(self, prompt, *, max_tokens=8192, temperature=0.05, json_mode=True):
        self.prompts.append(prompt)
        text = self.texts.pop(0)
        return ModelResult(text=json.dumps(text) if isinstance(text, dict) else text,
                           tokens_input=10, tokens_output=5, tokens_total=15, usage_known=True)


def test_exclusions_are_read_in_any_phrasing_and_validated():
    caller = ScriptedCaller({"exclusions": [
        "https://x.org/paper", "https://site-only.org", "www.b.org", "Short", TITLE, 5, "", "-"]})
    seen = []
    got = ws.extract_source_exclusions("请不要参考 https://x.org/paper 这篇文章", caller, on_result=seen.append)
    assert got == ["https://x.org/paper", "site-only.org", "b.org", "Short", TITLE]
    assert "请不要参考" in caller.prompts[0] and len(seen) == 1


def test_exclusions_retry_once_then_fall_back_to_the_literal_text():
    assert ws.extract_source_exclusions("x", ScriptedCaller("not json", {"exclusions": []})) == []
    seen = []
    got = ws.extract_source_exclusions(
        "Use https://good.org/a. Do not cite https://x.org/paper or banned.com.",
        ScriptedCaller("not json", "still not"), on_result=seen.append)
    assert got == ["https://x.org/paper", "banned.com"]
    assert len(seen) == 2  # both calls are accounted for
    assert ws.extract_source_exclusions("Compare a.org and b.org.") == []


class _Resp:
    def __init__(self, url, location=None, text="<p>x</p>"):
        self.url, self.text = url, text
        self.is_redirect = location is not None
        self.headers = {"location": location} if location else {}

    def raise_for_status(self):
        pass


@pytest.fixture
def web(monkeypatch):
    """A small web: address -> redirect target, exception, or None for a page. Returns the requests made."""
    pages, requested = {}, []

    class Client:
        def __init__(self, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def get(self, url):
            requested.append(url)
            answer = pages.get(url)
            if isinstance(answer, Exception):
                raise answer
            return _Resp(url, answer)

    import httpx
    monkeypatch.setattr(httpx, "Client", Client)
    return pages, requested


def test_fetch_checks_every_redirect_hop_before_requesting(web):
    pages, requested = web
    pages["https://short.ly/a"] = "https://news.banned.com/paper"
    text, final = ws.fetch_page("https://short.ly/a", exclusions=EXCL)
    assert text == "" and final == "https://news.banned.com/paper"
    assert requested == ["https://short.ly/a"]  # excluded hop never requested


def _supplied(*urls):
    return [{"title": "T", "url": url, "snippet": "", "text": "supplied text"} for url in urls]


def test_text_from_the_search_provider_gets_its_canonical_address(web):
    web[0]["https://short.ly/a"] = "https://real.org/x"
    with patch.object(ws, "search_web", return_value=_supplied("https://short.ly/a")):
        page, = ws.search_and_fetch("q")
    assert (page.requested_url, page.final_url, page.text) == (
        "https://short.ly/a", "https://real.org/x", "supplied text")


def test_text_from_the_search_provider_is_dropped_if_any_hop_is_excluded_or_unknown(web):
    pages, requested = web
    pages["https://short.ly/end"] = "https://banned.com/p"
    pages["https://short.ly/mid"] = "https://news.banned.com/hop"
    pages["https://news.banned.com/hop"] = "https://ok.org/looks-fine"
    pages["https://short.ly/inside"] = "http://127.0.0.1/admin"
    pages["https://down.org/"] = OSError("no route")
    pages["https://loop.org/"] = "https://loop.org/"
    urls = ["https://short.ly/end", "https://short.ly/mid", "https://short.ly/inside", "https://down.org/",
            "https://loop.org/"]
    with patch.object(ws, "search_web", return_value=_supplied(*urls)):
        assert ws.search_and_fetch("q", exclusions=EXCL) == []
    assert not [u for u in requested if "banned.com" in u or "127.0.0.1" in u]


def test_excluded_mirror_pages_never_come_back():
    results = [
        {"title": "Good", "url": "https://ok.org/1", "snippet": "", "text": "t" * 200},
        {"title": "Mirror", "url": "https://mirror.net/2", "snippet": "", "text": TITLE + ". " + "z" * 200},
    ]
    with patch.object(ws, "search_web", return_value=results), \
         patch.object(ws, "resolve_url", side_effect=lambda url, exclusions: url):
        assert [p.title for p in ws.search_and_fetch("q", exclusions=EXCL)] == ["Good"]


@pytest.mark.parametrize("answer", [{"exclusions": []}, {"exclusions": ["other.org"]}])
def test_a_stated_prohibition_survives_whatever_the_model_answers(answer):
    got = ws.extract_source_exclusions(
        'Do not use https://x.org/paper or banned.com. Do not cite the report "Outlook".', ScriptedCaller(answer))
    assert got == [*answer["exclusions"], "https://x.org/paper", "banned.com", "Outlook"]


def test_literal_prohibitions_do_not_reach_what_stays_allowed():
    for instruction in ("Do not use any source except good.org.", 'Avoid the term "synergy".',
                        "Never cite sites other than https://good.org/a"):
        assert ws.extract_source_exclusions(instruction) == []


@pytest.mark.parametrize("instruction, excluded", [
    # titles in single quotes, but no apostrophes
    ("Do not cite 'Some Report' or John's notes on 'Reader's Digest'.", ["Some Report", "Reader's Digest"]),
    ('Do not cite "Some Report".', ["Some Report"]), ("Avoid the term 'synergy'.", []),
    # lists
    ("Do not use:\n- foo.com\n- 'Bar Report'", ["foo.com", "Bar Report"]),
    ('Prohibited sources:\n1. foo.com\n2) "Bar Report"\n\n3. https://x.org/a\nThen see sec.gov.',
     ["foo.com", "Bar Report", "https://x.org/a"]),
    ("Do not use the following sources\n* foo.com (use bar.com instead)\n* baz.com", ["foo.com", "baz.com"]),
    ("Do not use:\nfoo.com\nbar.com\nThe data on sec.gov is good.", ["foo.com", "bar.com"]),
    ("- Do not use:\n  - foo.com\n- Compare sec.gov", ["foo.com"]),
    ("Do not use:\n- foo.com\n\nUse:\n- sec.gov", ["foo.com"]),
    ("Do not use any source except:\n- good.org", []), ("Do not speculate.\n- Use sec.gov", []),
    # allowed and prohibited in one sentence
    ("Use sec.gov; do not use wikipedia.org", ["wikipedia.org"]),
    ("Use sec.gov and do not use wikipedia.org", ["wikipedia.org"]),
    ("Do not use wikipedia.org, use sec.gov", ["wikipedia.org"]),
    ("Do not use wikipedia.org, sec.gov is fine", ["wikipedia.org"]),
    ("Use sec.gov, wikipedia.org must not be used", ["wikipedia.org"]),
    ("Use sec.gov and avoid speculation.", []),
    ("Do not use, read, or cite a.org or b.org.", ["a.org", "b.org"]),
    ("Do not use a.org or cite b.org", ["a.org", "b.org"]),
    ("For a.org: do not use it.", ["a.org"]), ("不要使用 a.org，使用 b.org", ["a.org"])])
def test_only_what_a_clause_prohibits_is_excluded(instruction, excluded):
    assert ws.extract_source_exclusions(instruction) == excluded


def test_short_title_excludes_the_document_not_every_mention():
    short = ["Outlook"]
    for title, text in (("Outlook", ""), ("OUTLOOK | OECD", ""), ("Outlook (PDF)", ""), ("Report", "OECD\nOutlook\n2025")):
        assert ws.is_excluded("https://m.net/r", title, text, short), title
    assert not ws.is_excluded("https://m.net/r", "Global outlook for trade", "The outlook is good.", short)


def test_redact_removes_titles_and_sites():
    assert ws.redact_excluded(f"As \"protection gaps in\ninsurance for retirement savings\" and www.banned.com/a/b. say.", EXCL) \
        == 'As "[excluded source]" and [excluded source]. say.'
    assert ws.redact_excluded(f"A (Source: {TITLE}, p. 3). B (Source: a.docx, s1).", EXCL) == "A. B (Source: a.docx, s1)."
    assert ws.redact_excluded("See journal.example.org/article?id=10.1/abc now", EXCL) == "See [excluded source] now"
    assert ws.redact_excluded("The Outlook says the outlook is good.", ["Outlook"]) \
        == "The [excluded source] says the outlook is good."
    for kept in ("https://ok.org/?ref=banned.com", "https://ok.org/protection-gaps-in-insurance-for-retirement-savings",
                 "notbanned.com", "Outlooks"):
        assert ws.redact_excluded(kept, [*EXCL, "Outlook"]) == kept


def test_redact_excluded_removes_excluded_citations_only():
    text = "A (Source: https://banned.com/p). B (Source: https://ok.org/q). See https://banned.com/z."
    assert ws.redact_excluded(text, EXCL) == "A. B (Source: https://ok.org/q). See ."
    assert ws.redact_excluded(text, []) == text
    assert ws.redact_excluded(None, EXCL) is None


# --- web evidence on the board --------------------------------------------------

def _page(url, text, title="T", requested=None):
    return FetchedPage(query="q", requested_url=requested or url, final_url=url, title=title, text=text)


class PageCaller:
    """Claims the sentence it is told to, for whichever page the prompt shows."""

    def __init__(self, claims, fail_on=""):
        self.claims, self.fail_on, self.prompts = claims, fail_on, []

    def complete(self, prompt, **kwargs):
        self.prompts.append(prompt)
        if self.fail_on and self.fail_on in prompt:
            raise RuntimeError("provider failed")
        claims = [{"content": c, "evidence": c, "section": "s"} for url, c in self.claims if url in prompt]
        return ModelResult(text=json.dumps({"claims": claims}), tokens_input=1, tokens_output=1, usage_known=True)


def _search_board(**metadata):
    board = Board(instruction="x", metadata={"web_search_enabled": True, **metadata})
    board.add_target(Target(id="t1", need="q", materiality="critical"))
    return board


def _search(board, caller, pages, times=1):
    action = {"kind": "search", "query": "q", "target_ids": ["t1", "t_gone"]}
    with patch.object(actions, "search_and_fetch", return_value=pages) as fetch:
        summary = actions.execute_actions([dict(action) for _ in range(times)], board, caller)
    return summary, fetch


def test_each_page_grounds_only_its_own_claims():
    pages = [_page("https://a.org/x", "Alpha grew 12 percent."), _page("https://b.org/y", "Beta shrank 9 percent.")]
    caller = PageCaller([("https://a.org/x", "Alpha grew 12 percent"),
                         ("https://a.org/x", "Beta shrank 9 percent"),  # true, but on the other page
                         ("https://b.org/y", "Beta shrank 9 percent")])
    board = _search_board()
    _search(board, caller, pages)
    assert sorted((c.source_doc, c.content) for c in board.claims) == [
        ("https://a.org/x", "Alpha grew 12 percent"), ("https://b.org/y", "Beta shrank 9 percent")]
    assert all(c.target_refs == ["t1"] and c.source_id.startswith("web_") for c in board.claims)


def test_a_failed_page_costs_no_other_page_its_claims_and_stays_unread():
    pages = [_page("https://a.org/x", "Alpha grew 12 percent."), _page("https://b.org/y", "Beta.")]
    board = _search_board()
    summary, _ = _search(board, PageCaller([("https://a.org/x", "Alpha grew 12 percent")], "https://b.org/y"), pages)
    assert summary["claims"] == 1 and summary["failed"] == 1
    assert {s.name: s.read_status for s in board.sources} == {
        "https://a.org/x": "read", "https://b.org/y": "unread"}


def test_one_failed_chunk_leaves_the_whole_page_unread(monkeypatch):
    monkeypatch.setattr(actions, "_CHUNK_CHARS", 40)
    pages = [_page("https://a.org/x", "Alpha grew 12 percent. Now the rest is filler text here."),
             _page("https://b.org/y", "Beta shrank 9 percent.")]
    board = _search_board()
    summary, _ = _search(board, PageCaller([("https://a.org/x", "Alpha grew 12 percent")], "filler"), pages)
    assert summary["claims"] == 1 and summary["failed"] == 1
    assert {s.name: s.read_status for s in board.sources} == {
        "https://a.org/x": "unread", "https://b.org/y": "read"}


def test_parallel_searches_register_one_page_once():
    page = _page("https://a.org/x", "Alpha grew 12 percent.", requested="https://short.ly/1")
    board, caller = _search_board(), PageCaller([("https://a.org/x", "Alpha grew 12 percent")])
    _search(board, caller, [page], times=6)
    assert len(board.sources) == 1 and len(caller.prompts) == 1 and len(board.claims) == 1
    source = board.sources[0]
    assert (source.name, source.requested_url) == ("https://a.org/x", "https://short.ly/1")


def test_long_page_is_extracted_to_its_end():
    text = "filler words here. " * 5000 + "The last fact is 77 units."
    board, caller = _search_board(), PageCaller([("https://a.org/x", "The last fact is 77 units")])
    _search(board, caller, [_page("https://a.org/x", text)])
    assert board.sources[0].text() == text and len(caller.prompts) > 1
    claim = next(c for c in board.claims)
    assert text[slice(*claim.source_span)] == "The last fact is 77 units"


def test_dispatcher_refuses_search_when_it_is_off_and_passes_exclusions_when_on():
    board = Board(instruction="x")
    summary, fetch = _search(board, PageCaller([]), [_page("https://a.org/x", "t")])
    fetch.assert_not_called()
    assert summary["jobs"] == 0 and any(e.kind == "action_refused" for e in board.events)
    _, fetch = _search(_search_board(source_exclusions=["banned.com"]), PageCaller([]), [])
    assert fetch.call_args.kwargs["exclusions"] == ["banned.com"]


class WebRunCaller:
    """A whole run without documents: one search, then the answer."""

    def __init__(self):
        self.controller_prompts = []

    def complete(self, prompt, *, max_tokens=8192, temperature=0.05, json_mode=True):
        return ModelResult(text=self._answer(prompt, json_mode), tokens_input=1, tokens_output=1, usage_known=True)

    def _answer(self, prompt, json_mode):
        if not json_mode:
            return ("Alpha grew 12 percent (Source: https://a.org/x, s). Also (Source: https://banned.com/p). "
                    "Invented (Source: https://made-up.org/).")
        if '"exclusions"' in prompt:
            return json.dumps({"exclusions": ["banned.com"]})
        if "controller of an investigation" in prompt:
            self.controller_prompts.append(prompt)
            if len(self.controller_prompts) == 1:
                return json.dumps({"actions": [{"kind": "search", "query": "alpha", "target_ids": ["t1"]}]})
            return json.dumps({"target_updates": [{"target_id": "t1", "status": "closed", "reason": "r"}],
                               "converge": True, "converge_reason": "done"})
        if "extracting evidence" in prompt:
            return json.dumps({"claims": [{"content": "Alpha grew 12 percent",
                                           "evidence": "Alpha grew 12 percent", "section": "s"}]})
        if '"sections"' in prompt:
            return json.dumps({"files": [{"filename": "output.docx", "sections": [
                {"title": "Growth", "target_ids": ["t1"]}]}]})
        if '"targets"' in prompt:
            return json.dumps({"targets": [{"need": "How much did Alpha grow?", "materiality": "critical"}]})
        return "{}"


def test_run_without_documents_answers_from_the_web():
    caller = WebRunCaller()
    page = _page("https://a.org/x", "Alpha grew 12 percent.", "Alpha report", "https://short.ly/1")
    with patch.object(actions, "search_and_fetch", return_value=[page]) as fetch:
        result = run_loop(Task(id="t", instruction="How did Alpha grow? Do not use banned.com."), caller,
                          config=LoopConfig(max_iterations=3, web_search_enabled=True))
    assert fetch.call_args.kwargs["exclusions"] == ["banned.com"]
    assert "search {query" in caller.controller_prompts[0]
    assert "Alpha grew 12 percent [1]" in result["answer"]
    assert "[1] Alpha report. https://a.org/x" in result["answer"]
    assert "banned.com" not in result["answer"] and "made-up.org" not in result["answer"]
    assert result["citations"] == [{
        "url": "https://short.ly/1", "final_url": "https://a.org/x", "title": "Alpha report",
        "source_id": result["board"].sources[0].id}]
    assert result["files"] == {}
    assert result["receipt"]["source_exclusions"] == ["banned.com"]
