"""Reports cite only web pages that were actually fetched."""

from src.web_search import render_citations

CITATIONS = [
    {"url": "https://short.example/a", "final_url": "https://a.example/p?x=1", "title": "Alpha",
     "source_id": "web_e6"},
    {"url": "https://b.example/", "final_url": "https://b.example/", "title": "Beta", "source_id": "web_e5"},
]


def test_render_numbers_by_first_use_and_reuses_numbers():
    report = (
        "Fact one (Source: https://b.example/). "
        "Fact two (Source: https://a.example/p?x=1, Section 2). "
        "Fact three (Source: https://b.example/)."
    )
    out = render_citations(report, CITATIONS)
    assert out.startswith("Fact one [1]. Fact two [2]. Fact three [1].")
    assert out.endswith(
        "## References\n\n[1] Beta. https://b.example/\n"
        "[2] Alpha. https://a.example/p?x=1\n"
    )


def test_render_handles_links_entry_ids_and_drops_unknown():
    report = (
        "See [the guide](https://a.example/p?x=1). Claim [web_e5], [web_e99]. "
        "Bad (Source: https://invented.example/). "
        "Multi (Sources: https://b.example/; https://a.example/p?x=1)."
    )
    out = render_citations(report, CITATIONS)
    body = out.split("## References")[0]
    assert "the guide [1]" in body
    assert "Claim [2]." in body
    assert "e99" not in body and "invented" not in body
    assert "Multi [2][1]." in body


def test_render_without_citable_sources_returns_body_only():
    out = render_citations("Plain text [web_e1].", [])
    assert out == "Plain text."
    assert "References" not in out


PAREN = [
    {"final_url": "https://en.wikipedia.org/wiki/Foo_(bar)", "title": "Foo"},
    {"final_url": "https://a.example/", "title": "A"},
    {"final_url": "https://a.example/long", "title": "A long", "source_id": "web_e1"},
]


def test_render_parenthesised_urls_fullwidth_and_prefix_urls():
    report = (
        "Wiki fact (Source: https://en.wikipedia.org/wiki/Foo_(bar)).\n"
        "中文事实（Source: https://a.example/long）。\n"
        "Prefix (Source: https://a.example/)."
    )
    out = render_citations(report, PAREN)
    assert out.startswith("Wiki fact [1].\n中文事实 [2]。\nPrefix [3].")


def test_render_markdown_links_with_parens_and_untrusted_destinations():
    report = ("[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) and "
              "[elsewhere](https://invented.example/x).")
    out = render_citations(report, PAREN)
    assert out.startswith("Foo [1] and elsewhere.")


def test_render_keeps_table_rows_and_line_breaks():
    report = "| a | b |\n|---|---|\n| x (Source: https://a.example/) | y [web_e1] |\n\nNext"
    out = render_citations(report, PAREN)
    assert out.split("## References")[0].rstrip() == (
        "| a | b |\n|---|---|\n| x [1] | y [2] |\n\nNext")


def test_render_maps_the_requested_url_to_the_final_one():
    out = render_citations("Fact (Source: https://short.example/a).", CITATIONS)
    assert out.startswith("Fact [1].") and "[1] Alpha. https://a.example/p?x=1" in out


def test_render_does_not_let_a_page_vouch_for_a_longer_url():
    out = render_citations("Fact (Source: https://b.example/other-page).", CITATIONS)
    assert out == "Fact."


def test_render_keeps_document_citations():
    text = "A (Source: a/terms.txt, Section 2). B (Source: a/terms.txt; https://b.example/)."
    out = render_citations(text, CITATIONS)
    assert out.startswith("A (Source: a/terms.txt, Section 2). B (Source: a/terms.txt) [1].")


def test_render_is_stable_when_applied_twice():
    once = render_citations("Fact (Source: https://b.example/).", CITATIONS)
    assert render_citations(once, CITATIONS) == once
