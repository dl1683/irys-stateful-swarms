"""No-corpus web research: search provider, user source exclusions,
report outline/summary, writing rules, and the evidence convergence gate."""

import json
from types import SimpleNamespace
from unittest.mock import patch

from src.swarm import web_search as ws
from src.swarm import synthesis as syn
from src.swarm.blackboard import Blackboard
from src.swarm.convergence import check_convergence
from src.swarm.models import Entry, ModelResult, Signal, WorkerRecord


class ScriptedCaller:
    """Returns queued texts (dicts are JSON-encoded) and records prompts."""

    def __init__(self, *texts):
        self.texts = list(texts)
        self.prompts = []

    def complete(self, prompt, *, max_tokens=8192, temperature=0.05, json_mode=True):
        self.prompts.append(prompt)
        t = self.texts.pop(0)
        t = json.dumps(t) if isinstance(t, dict) else t
        return ModelResult(text=t, tokens_input=10, tokens_output=5,
                           tokens_total=15, model="m", latency_ms=1)


# --- search provider ---------------------------------------------------------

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
        out = ws.search_web("q", exclusions={"domains": ["banned.com"]})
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
        out = ws.search_web("q", exclusions={"domains": ["banned.com"]})
    assert out == [{"title": "D", "url": "https://d.org/", "snippet": "s", "text": ""}]


def test_no_key_uses_ddg(monkeypatch):
    monkeypatch.delenv("EXA_API_KEY", raising=False)
    with patch.object(ws, "_ddg_search", return_value=[]) as ddg:
        ws.search_web("q")
    ddg.assert_called_once()


def test_search_and_browse_uses_provided_text_fetches_rest_dedups():
    results = [
        {"title": "A", "url": "https://a.org/p", "snippet": "", "text": "a" * 200},
        {"title": "A2", "url": "https://www.a.org/p/", "snippet": "", "text": "dup" * 100},
        {"title": "B", "url": "https://b.org/", "snippet": "", "text": ""},
    ]
    with patch.object(ws, "search_web", return_value=results), \
         patch.object(ws, "fetch_page", return_value=("b" * 200, "https://b.org/")) as fp:
        out = ws.search_and_browse("q")
    assert "PAGE: A (https://a.org/p)" in out
    assert "A2" not in out
    assert "PAGE: B (https://b.org/)" in out
    fp.assert_called_once_with("https://b.org/", exclusions=None)


def test_run_web_searches_keeps_query_order_and_passes_exclusions():
    seen = []

    def fake(q, exclusions=None):
        seen.append(exclusions)
        return f"block {q}"

    with patch.object(ws, "search_and_browse", side_effect=fake):
        out = ws.run_web_searches(["q1", "q2", "q3"], exclusions={"urls": ["x"]})
    assert out == "block q1\n---\nblock q2\n---\nblock q3"
    assert seen == [{"urls": ["x"]}] * 3


# --- source exclusions -------------------------------------------------------

EXCL = {
    "urls": ["https://journal.example.org/article?id=10.1/abc"],
    "domains": ["banned.com"],
    "titles": ["Protection Gaps in Insurance for Retirement Savings"],
}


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


def test_clean_exclusions_validates_parser_output():
    got = ws._clean_exclusions({
        "urls": ["https://a.org/doc", "https://site-only.org", 5, ""],
        "domains": ["www.b.org", "c.org"],
        "titles": ["short", "A sufficiently long document title"],
    })
    assert got == {"urls": ["https://a.org/doc"],
                   "domains": ["site-only.org", "b.org", "c.org"],
                   "titles": ["A sufficiently long document title"]}
    assert ws._clean_exclusions("garbage") is None
    assert ws._clean_exclusions({"urls": "not a list"}) is None
    assert ws._clean_exclusions({"findings": [], "parse_error": True}) is None


def test_extract_source_exclusions_any_phrasing_retry_and_failure_flag():
    caller = ScriptedCaller({"urls": ["https://x.org/paper"], "domains": [], "titles": []})
    got, tokens = ws.extract_source_exclusions("请不要参考 https://x.org/paper 这篇文章", caller)
    assert got["urls"] == ["https://x.org/paper"] and tokens == 15
    assert "请不要参考" in caller.prompts[0]
    got, _ = ws.extract_source_exclusions("x", ScriptedCaller("not json", {"urls": [], "titles": []}))
    assert got == {"urls": [], "domains": [], "titles": []}
    got, _ = ws.extract_source_exclusions("x", ScriptedCaller("not json", "still not"))
    assert got["parse_failed"] is True


class _Resp:
    def __init__(self, url, location=None, text="<p>x</p>"):
        self.url, self.text = url, text
        self.is_redirect = location is not None
        self.headers = {"location": location} if location else {}

    def raise_for_status(self):
        pass


def test_fetch_checks_every_redirect_hop_before_requesting(monkeypatch):
    requested = []

    class Client:
        def __init__(self, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def get(self, url):
            requested.append(url)
            if url == "https://short.ly/a":
                return _Resp(url, "https://news.banned.com/paper")
            return _Resp(url)

    import httpx
    monkeypatch.setattr(httpx, "Client", Client)
    text, final = ws.fetch_page("https://short.ly/a", exclusions=EXCL)
    assert text == "" and final == "https://news.banned.com/paper"
    assert requested == ["https://short.ly/a"]  # excluded hop never requested


def test_excluded_mirror_pages_never_reach_worker_text():
    results = [
        {"title": "Good", "url": "https://ok.org/1", "snippet": "", "text": "t" * 200},
        {"title": "Mirror", "url": "https://mirror.net/2", "snippet": "",
         "text": "Protection gaps in insurance for retirement savings. " + "z" * 200},
    ]
    with patch.object(ws, "search_web", return_value=results):
        out = ws.search_and_browse("q", exclusions=EXCL)
    assert "PAGE: Good" in out and "PAGE: Mirror" not in out


def test_redact_excluded_removes_excluded_citations_only():
    text = "A (Source: https://banned.com/p). B (Source: https://ok.org/q). See https://banned.com/z."
    assert ws.redact_excluded(text, EXCL) == "A. B (Source: https://ok.org/q). See ."
    assert ws.redact_excluded(text, {}) == text
    assert ws.redact_excluded(None, EXCL) is None


# --- synthesis ---------------------------------------------------------------

def _board():
    return Blackboard(task_instruction="Compare X and Y.")


def test_outline_conserves_items_plan_notes_guide_and_dupes_merge():
    bb = _board()
    bb.entries = [Entry(id="e1", type="strategy", content="COMPLETENESS CRITERION: a table",
                        created_by=WorkerRecord("seed_planner", "completeness_criteria", 0))]
    items = [{"summary": f"fact {n}", "entry_id": f"e{n + 10}"} for n in range(1, 6)]
    items.append({"summary": "fact 1", "entry_id": "e99"})               # exact dup
    items.append({"summary": "Include a table", "entry_id": "e1"})       # plan note
    caller = ScriptedCaller({
        "title": "X vs Y",
        "sections": [{"title": "Background", "items": ["i1", "i2", "i2"]},
                     {"title": "Comparison", "items": ["i3", "i99"]},
                     {"title": "Background", "items": ["i4"]}],
    })
    outline, _ = syn._plan_outline(bb, items, caller)
    assert [t for t, _ in outline["sections"]] == ["Background", "Comparison"]
    assert outline["sections"][0][1] == [items[0], items[1], items[3]]
    assert outline["sections"][1][1] == [items[2], items[4]]   # unassigned i5 -> last
    assert outline["retained"] == [items[0], items[1], items[3], items[2], items[4]]
    assert outline["plan_notes"] == 1
    assert "Include a table" in caller.prompts[0].split("ITEMS (")[0]


def test_outline_invalid_returns_none():
    outline, _ = syn._plan_outline(_board(), [{"summary": "a"}], ScriptedCaller({"sections": []}))
    assert outline is None


def test_executive_summary_rejects_urls_and_unsupported_numbers():
    report = "## S\n\nRevenue grew 12% in 2024 (Source: https://a.org/x)."
    ok = syn._executive_summary(_board(), report, "T",
                                ScriptedCaller("# T\n\n## Executive Summary\n\nRevenue grew 12% in 2024."))[0]
    assert ok.startswith("# T")
    for bad in ("# T\n\nGrew (Source: https://a.org/x).", "# T\n\nRevenue grew 15% in 2024.",
                "# T\n\nSee www.a.org.", "# T\n\nSee a.org/x.", "# T\n\nSee //a.org/x.",
                "# T\n\nSee ftp://a.org.", "# T\n\nCall tel:+1555.", "# T\n\nSee a.org/ now."):
        assert syn._executive_summary(_board(), report, "T", ScriptedCaller(bad))[0] == ""


def test_rejected_mirror_contributes_no_snippet_either():
    results = [
        {"title": "Good", "url": "https://ok.org/1", "snippet": "fine", "text": "t" * 200},
        {"title": "Mirror", "url": "https://mirror.net/2",
         "snippet": "Protection gaps in insurance for retirement savings",
         "text": "Protection gaps in insurance for retirement savings. " + "z" * 200},
    ]
    with patch.object(ws, "search_web", return_value=results):
        out = ws.search_and_browse("q", exclusions=EXCL)
    assert "Mirror" not in out and "mirror.net" not in out and "Protection gaps" not in out


def test_research_mode_only_without_documents(monkeypatch):
    monkeypatch.setenv("SWARM_WEB_SEARCH", "1")
    assert syn._research_mode(_board())
    bb = _board()
    bb.documents = [object()]
    assert not syn._research_mode(bb)
    monkeypatch.delenv("SWARM_WEB_SEARCH")
    assert not syn._research_mode(_board())


def test_sectioned_synthesis_follows_outline_one_heading_per_section(monkeypatch):
    monkeypatch.setattr(syn, "SECTION_CHUNK_SIZE", 2)
    items = [{"summary": f"f{n}"} for n in range(3)]
    outline = {"title": "T", "sections": [("Findings", items)], "retained": items}
    caller = ScriptedCaller("## Findings\n\npart one", "continued text")
    text, _ = syn._sectioned_synthesis(_board(), items, [], caller, outline=outline)
    assert text.count("## Findings") == 1
    assert "part one" in text and "continued text" in text
    assert "Part 2" not in text


def test_writing_rules_language_no_invented_metadata_and_web_citations(monkeypatch):
    monkeypatch.delenv("SWARM_WEB_SEARCH", raising=False)
    rules = syn._writing_rules()
    assert "same language as the TASK" in rules
    assert "Never invent dates" in rules
    assert "(Source: <URL>)" not in rules
    monkeypatch.setenv("SWARM_WEB_SEARCH", "1")
    assert "(Source: <URL>)" in syn._writing_rules()


def test_section_prompt_no_default_formal_elements():
    prompt = syn._section_prompt(_board(), "S", [{"summary": "a"}], "- a", "ev")
    assert "only if the task explicitly asks" in prompt
    assert "rights-reservation" not in prompt
    assert "same language as the TASK" in prompt


# --- convergence -------------------------------------------------------------

def test_no_corpus_research_cannot_converge_with_open_high_questions():
    bb = _board()
    bb.signals.append(Signal(id="s1", type="question", content="?", priority="high", status="open"))
    assert check_convergence(bb, {}, caller=None) == (False, 0)
    bb.signals[0].status = "addressed"
    caller = ScriptedCaller({"converged": True, "gaps": []})
    check_convergence(bb, {}, caller)  # gate passed -> model check runs
    assert caller.prompts
