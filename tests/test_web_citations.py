"""Web-source provenance: findings pin to fetched URLs; reports cite them."""

import importlib.util
from pathlib import Path

from src.swarm.web_search import canonicalize_web_sources

_spec = importlib.util.spec_from_file_location(
    "run_drb",
    Path(__file__).resolve().parents[1] / "benchmarks" / "deepresearch" / "run_drb.py",
)
run_drb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(run_drb)

WEB = (
    "Search: q\nSNIPPETS:\n- A: x\n\n"
    "PAGE: Alpha (Guide) (https://a.example/p?x=1)\nbody\n\n"
    "PAGE: Beta (https://b.example/)\nbody\n\n"
    "PAGE: Dup (https://d1.example/)\nbody\n\n"
    "PAGE: Dup (https://d2.example/)\nbody\n"
)


def test_canonicalize_keeps_fetched_url_and_maps_unique_title():
    f = [
        {"source_document": "https://b.example/"},
        {"source_document": "Alpha (Guide)", "source_section": None},
    ]
    canonicalize_web_sources(f, WEB)
    assert f[0]["source_document"] == "https://b.example/"
    assert f[1]["source_document"] == "https://a.example/p?x=1"
    assert f[1]["source_section"] == "Alpha (Guide)"


def test_canonicalize_rejects_unfetched_url_and_ambiguous_title():
    f = [
        {"source_document": "https://invented.example/"},
        {"source_document": "Dup"},
        {"source_document": "some other label"},
        {"source_document": None},
    ]
    canonicalize_web_sources(f, WEB)
    assert f[0]["source_document"] is None
    assert f[1]["source_document"] is None
    assert f[2]["source_document"] == "some other label"
    assert f[3]["source_document"] is None


def test_canonicalize_without_fetched_pages_trusts_no_url():
    f = [{"source_document": "https://x.example/"}, {"source_document": "label"}]
    canonicalize_web_sources(f, "snippets only, no pages")
    assert f[0]["source_document"] is None
    assert f[1]["source_document"] == "label"


TITLES = {"https://a.example/p?x=1": "Alpha", "https://b.example/": "Beta"}
ENTRIES = {"e5": "https://b.example/", "e6": "https://a.example/p?x=1"}


def test_render_numbers_by_first_use_and_reuses_numbers():
    report = (
        "Fact one (Source: https://b.example/). "
        "Fact two (Source: https://a.example/p?x=1, Section 2). "
        "Fact three (Source: https://b.example/)."
    )
    out = run_drb.render_citations(report, TITLES, ENTRIES)
    assert out.startswith("Fact one [1]. Fact two [2]. Fact three [1].")
    assert out.endswith(
        "## References\n\n[1] Beta. https://b.example/\n"
        "[2] Alpha. https://a.example/p?x=1\n"
    )


def test_render_handles_links_entry_ids_and_drops_unknown():
    report = (
        "See [the guide](https://a.example/p?x=1). Claim [e5], [e99]. "
        "Bad (Source: https://invented.example/). "
        "Multi (Sources: https://b.example/; https://a.example/p?x=1)."
    )
    out = run_drb.render_citations(report, TITLES, ENTRIES)
    body = out.split("## References")[0]
    assert "the guide [1]" in body
    assert "Claim [2]." in body
    assert "e99" not in body and "invented" not in body
    assert "Multi [2][1]." in body


def test_render_without_citable_sources_returns_body_only():
    out = run_drb.render_citations("Plain text [e1].", {}, {})
    assert out == "Plain text."
    assert "References" not in out


PAREN = {"https://en.wikipedia.org/wiki/Foo_(bar)": "Foo",
         "https://a.example/": "A", "https://a.example/long": "A long"}


def test_render_parenthesised_urls_fullwidth_and_prefix_urls():
    report = (
        "Wiki fact (Source: https://en.wikipedia.org/wiki/Foo_(bar)).\n"
        "中文事实（Source: https://a.example/long）。\n"
        "Prefix (Source: https://a.example/)."
    )
    out = run_drb.render_citations(report, PAREN, {})
    assert out.startswith("Wiki fact [1].\n中文事实 [2]。\nPrefix [3].")


def test_render_markdown_links_with_parens_and_untrusted_destinations():
    report = ("[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) and "
              "[elsewhere](https://invented.example/x).")
    out = run_drb.render_citations(report, PAREN, {})
    assert out.startswith("Foo [1] and elsewhere.")


def test_partial_emit_never_touches_existing_submission(tmp_path):
    root, work = tmp_path / "bench", tmp_path / "work"
    tasks = [{"key": 1, "prompt": "p1", "language": "en"},
             {"key": 2, "prompt": "p2", "language": "en"}]
    for t in tasks:
        d = work / str(t["key"])
        d.mkdir(parents=True)
        (d / "report.md").write_text(f"report {t['key']}", encoding="utf-8")
        (d / "metrics.json").write_text(
            '{"prompt_sha": "%s"}' % run_drb._prompt_sha(t["prompt"]), encoding="utf-8")
    assert run_drb.emit_submission("drb2", root, "sys", tasks, work) == 2
    out = root / "report" / "sys"
    assert sorted(p.name for p in out.iterdir()) == ["idx-1.md", "idx-2.md"]

    (work / "2" / "metrics.json").unlink()          # task 2 now incomplete
    (work / "1" / "report.md").write_text("changed", encoding="utf-8")
    assert run_drb.emit_submission("drb2", root, "sys", tasks, work) == 1
    assert (out / "idx-1.md").read_text(encoding="utf-8") == "report 1"
    assert (out / "idx-2.md").exists()

    assert run_drb.emit_submission("drb2", root, "sys", tasks, work,
                                   allow_partial=True) == 1
    assert sorted(p.name for p in out.iterdir()) == ["idx-1.md"]


def test_render_keeps_table_rows_and_line_breaks():
    report = "| a | b |\n|---|---|\n| x (Source: https://a.example/) | y [e1] |\n\nNext"
    out = run_drb.render_citations(report, PAREN, {"e1": "https://a.example/long"})
    assert out.split("## References")[0].rstrip() == (
        "| a | b |\n|---|---|\n| x [1] | y [2] |\n\nNext")
