"""Tests for provenance architecture: source_span, quote matching, hydrated analyze."""
import json
from dataclasses import dataclass, field

import pytest

from src.loop import LoopConfig, funnel
from src.loop.state import Board, Claim, Source, Target
from src.loop.actions import _find_quote_span, _normalize_with_map, _run_verify, _tfidf_span
from src.loop.hydration import build_evidence_context, source_claims_for_hydration
from src.loop.synthesis import _eligible_section_items, requirement_block, target_packet
from src.models import ModelResult


# --- helpers ---

@dataclass
class _FakeDoc:
    text: str = ""


def _make_source(name: str, text: str) -> Source:
    return Source(id=name, name=name, kind="document", _doc=_FakeDoc(text=text))


def _make_board(instruction: str = "test task") -> Board:
    return Board(instruction=instruction)


# --- Claim.source_span serialization ---

def test_source_span_to_dict():
    c = Claim(content="x", source_span=(3, 9))
    d = c.to_dict()
    assert d["source_span"] == [3, 9]


def test_source_span_to_dict_none():
    c = Claim(content="x")
    d = c.to_dict()
    assert d["source_span"] is None


def test_source_span_round_trip():
    c = Claim(content="x", source_span=(100, 200))
    d = c.to_dict()
    c2 = Claim.from_dict(d)
    assert c2.source_span == (100, 200)


def test_source_span_from_dict_legacy():
    c = Claim.from_dict({"content": "legacy claim"})
    assert c.source_span is None
    assert c.content == "legacy claim"


# --- dedup with spans ---

def test_dedup_preserves_same_content_different_spans():
    board = _make_board()
    c1 = Claim(content="interest rate is 4.5%", kind="observation",
               source_doc="doc.pdf", source_span=(10, 30))
    c2 = Claim(content="interest rate is 4.5%", kind="observation",
               source_doc="doc.pdf", source_span=(500, 520))
    assert board.add_claim(c1) is True
    assert board.add_claim(c2) is True
    assert len(board.claims) == 2


def test_dedup_blocks_exact_duplicate_span():
    board = _make_board()
    c1 = Claim(content="interest rate is 4.5%", kind="observation",
               source_doc="doc.pdf", source_span=(10, 30))
    c2 = Claim(content="interest rate is 4.5%", kind="observation",
               source_doc="doc.pdf", source_span=(10, 30))
    assert board.add_claim(c1) is True
    assert board.add_claim(c2) is False


def test_dedup_derived_claims_unchanged():
    board = _make_board()
    c1 = Claim(content="conclusion A", kind="analysis")
    c2 = Claim(content="conclusion A", kind="analysis")
    assert board.add_claim(c1) is True
    assert board.add_claim(c2) is False


# --- quote matching ---

def test_find_quote_span_exact():
    text = "Alpha interest rate is 4.5% per annum. Omega"
    span = _find_quote_span(text, "interest rate is 4.5% per annum")
    assert span is not None
    start, end = span
    assert text[start:end] == "interest rate is 4.5% per annum"


def test_find_quote_span_with_offset():
    text = "Alpha interest rate is 4.5% per annum."
    span = _find_quote_span(text, "interest rate is 4.5%", base_offset=1000)
    assert span is not None
    assert span[0] >= 1000


def test_find_quote_span_whitespace_fallback():
    text = "interest rate is 4.5%\n    per annum"
    quote = "interest rate is 4.5% per annum"
    span = _find_quote_span(text, quote)
    assert span is not None
    start, end = span
    assert " ".join(text[start:end].split()) == quote


def test_find_quote_span_case_fallback():
    text = "The INTEREST RATE is 4.5%"
    quote = "the interest rate is 4.5%"
    span = _find_quote_span(text, quote)
    assert span is not None


def test_find_quote_span_missing():
    text = "nothing relevant here"
    span = _find_quote_span(text, "not present at all")
    assert span is None


def test_find_quote_span_empty():
    assert _find_quote_span("some text", "") is None
    assert _find_quote_span("", "some quote") is None


# --- tfidf span matching ---

def test_tfidf_span_paraphrased_quote():
    text = (
        "The borrower shall maintain a minimum debt service coverage ratio "
        "of 1.25x, tested quarterly. The Second Lien Term Loan Facility is "
        "in an aggregate principal amount of $125,000,000 with a maturity "
        "date of December 31, 2028. Interest accrues at SOFR plus 350 basis "
        "points. " + "Filler text here. " * 200
    )
    quote = "The Second Lien Term Loan Facility is $125,000,000"
    span = _tfidf_span(text, quote)
    assert span is not None
    start, end = span
    excerpt = text[start:end]
    assert "$125,000,000" in excerpt
    assert "Second Lien" in excerpt


def test_tfidf_span_synonym_substitution():
    text = (
        "Filler intro paragraph. " * 20
        + "per annum interest rate: 4.5% applicable to the revolving credit facility"
        + " with additional terms. " * 20
    )
    quote = "Interest rate is 4.5% per annum for the revolving credit facility"
    span = _tfidf_span(text, quote)
    assert span is not None
    start, end = span
    excerpt = text[start:end]
    assert "4.5%" in excerpt
    assert "revolving" in excerpt


def test_tfidf_span_no_match():
    text = "The sky is blue and the grass is green. " * 50
    quote = "aggregate principal amount of $500,000,000 due December 2029"
    span = _tfidf_span(text, quote)
    assert span is None


def test_tfidf_span_with_base_offset():
    text = "The facility amount is $250,000,000 maturing in 2027."
    quote = "facility amount $250,000,000 maturing 2027"
    span = _tfidf_span(text, quote, base_offset=5000)
    assert span is not None
    assert span[0] >= 5000


def test_tfidf_span_short_quote():
    text = "some text here"
    span = _tfidf_span(text, "hi")
    assert span is None


# --- recursive hydration ---

def test_hydration_direct_source_claim():
    board = _make_board()
    src = _make_source("doc.pdf", "0123456789" * 100)
    board.add_source(src)
    c1 = Claim(content="fact", source_doc="doc.pdf", source_span=(10, 50))
    board.add_claim(c1)

    context, stats = build_evidence_context(board, [c1])
    assert stats["merged_windows"] == 1
    assert c1.id in stats["hydrated_claim_ids"]
    assert "0123456789" in context


def test_hydration_derived_follows_support():
    board = _make_board()
    src = _make_source("doc.pdf", "ABCDEFGHIJKLMNOP" * 100)
    board.add_source(src)
    c1 = Claim(content="raw fact", source_doc="doc.pdf", source_span=(0, 16))
    board.add_claim(c1)
    c2 = Claim(content="derived conclusion", kind="analysis", support_refs=[c1.id])
    board.add_claim(c2)

    context, stats = build_evidence_context(board, [c2])
    assert stats["merged_windows"] == 1
    assert c1.id in stats["hydrated_claim_ids"]
    assert "ABCDEFGHIJKLMNOP" in context


def test_hydration_derived_of_derived():
    board = _make_board()
    src = _make_source("doc.pdf", "X" * 200)
    board.add_source(src)
    c1 = Claim(content="raw", source_doc="doc.pdf", source_span=(0, 50))
    board.add_claim(c1)
    c2 = Claim(content="mid", kind="analysis", support_refs=[c1.id])
    board.add_claim(c2)
    c3 = Claim(content="top", kind="analysis", support_refs=[c2.id])
    board.add_claim(c3)

    context, stats = build_evidence_context(board, [c3])
    assert stats["merged_windows"] == 1
    assert c1.id in stats["hydrated_claim_ids"]


def test_hydration_cycle_protection():
    board = _make_board()
    c1 = Claim(content="a", kind="analysis")
    board.add_claim(c1)
    c2 = Claim(content="b", kind="analysis", support_refs=[c1.id])
    board.add_claim(c2)
    c1.support_refs = [c2.id]

    context, stats = build_evidence_context(board, [c1])
    assert stats["merged_windows"] == 0


def test_hydration_derived_from_only_yields_leaf_source():
    board = _make_board()
    src = _make_source("doc.pdf", "QRSTUVWXYZ" * 100)
    board.add_source(src)
    leaf = Claim(id="leaf", content="raw fact", source_doc="doc.pdf", source_span=(0, 10))
    board.add_claim(leaf)
    top = Claim(id="top", content="conclusion", kind="analysis", derived_from=[leaf.id])
    board.add_claim(top)

    context, stats = build_evidence_context(board, [top])
    assert stats["merged_windows"] == 1
    assert leaf.id in stats["hydrated_claim_ids"]
    assert "QRSTUVWXYZ" in context


def test_hydration_mixed_parents_multi_hop_without_duplicates():
    board = _make_board()
    board.add_source(_make_source("doc.pdf", "A" * 2000 + "B" * 2000))
    left = Claim(id="left", content="left fact", source_doc="doc.pdf", source_span=(0, 10))
    right = Claim(id="right", content="right fact", source_doc="doc.pdf", source_span=(2000, 2010))
    board.add_claim(left)
    board.add_claim(right)
    mid = Claim(id="mid", content="mid", kind="analysis", derived_from=[left.id])
    board.add_claim(mid)
    top = Claim(id="top", content="top", kind="analysis",
                derived_from=[mid.id, left.id], support_refs=[right.id])
    board.add_claim(top)

    found = [c.id for c, _ in source_claims_for_hydration(board, top)]
    assert sorted(found) == ["left", "right"]

    context, stats = build_evidence_context(board, [top])
    assert stats["source_windows"] == 2
    assert stats["merged_windows"] == 2
    assert set(stats["hydrated_claim_ids"]) == {left.id, right.id}


def test_hydration_skips_inactive_derived_from_parent():
    board = _make_board()
    board.add_source(_make_source("doc.pdf", "Z" * 200))
    leaf = Claim(id="leaf", content="raw", source_doc="doc.pdf", source_span=(0, 10))
    board.add_claim(leaf)
    top = Claim(id="top", content="top", kind="analysis", derived_from=[leaf.id])
    board.add_claim(top)
    leaf.superseded = True

    assert source_claims_for_hydration(board, top) == []

    context, stats = build_evidence_context(board, [top])
    assert stats["merged_windows"] == 0


def test_hydration_cycle_across_derived_from_and_support_refs():
    board = _make_board()
    board.add_source(_make_source("doc.pdf", "Y" * 200))
    leaf = Claim(id="leaf", content="raw", source_doc="doc.pdf", source_span=(0, 10))
    board.add_claim(leaf)
    c1 = Claim(id="c1", content="a", kind="analysis", derived_from=[leaf.id])
    board.add_claim(c1)
    c2 = Claim(id="c2", content="b", kind="analysis", support_refs=[c1.id])
    board.add_claim(c2)
    c1.derived_from = [c2.id, leaf.id]

    found = [c.id for c, _ in source_claims_for_hydration(board, c1)]
    assert found == [leaf.id]

    context, stats = build_evidence_context(board, [c1])
    assert stats["merged_windows"] == 1
    assert stats["hydrated_claim_ids"] == [leaf.id]


def test_hydration_overlap_merge():
    board = _make_board()
    text = "A" * 200
    src = _make_source("doc.pdf", text)
    board.add_source(src)
    c1 = Claim(content="fact1", source_doc="doc.pdf", source_span=(10, 50))
    c2 = Claim(content="fact2", source_doc="doc.pdf", source_span=(30, 80))
    board.add_claim(c1)
    board.add_claim(c2)

    context, stats = build_evidence_context(board, [c1, c2])
    assert stats["merged_windows"] == 1
    assert stats["source_windows"] == 2


def test_hydration_no_overlap_separate_blocks():
    board = _make_board()
    text = "A" * 5000
    src = _make_source("doc.pdf", text)
    board.add_source(src)
    c1 = Claim(content="fact1", source_doc="doc.pdf", source_span=(100, 200))
    c2 = Claim(content="fact2", source_doc="doc.pdf", source_span=(3000, 3100))
    board.add_claim(c1)
    board.add_claim(c2)

    context, stats = build_evidence_context(board, [c1, c2])
    assert stats["merged_windows"] == 2


def test_hydration_multi_source():
    board = _make_board()
    src1 = _make_source("doc1.pdf", "first document " * 100)
    src2 = _make_source("doc2.pdf", "second document " * 100)
    board.add_source(src1)
    board.add_source(src2)
    c1 = Claim(content="f1", source_doc="doc1.pdf", source_span=(0, 15))
    c2 = Claim(content="f2", source_doc="doc2.pdf", source_span=(0, 16))
    board.add_claim(c1)
    board.add_claim(c2)

    context, stats = build_evidence_context(board, [c1, c2])
    assert stats["merged_windows"] == 2
    assert "first document" in context
    assert "second document" in context


def test_hydration_missing_source():
    board = _make_board()
    c1 = Claim(content="orphan", source_doc="missing.pdf", source_span=(0, 10))
    board.add_claim(c1)

    context, stats = build_evidence_context(board, [c1])
    assert stats["missing_source"] == 1
    assert stats["merged_windows"] == 0


def test_hydration_no_span_counted():
    board = _make_board()
    c1 = Claim(content="no span", kind="analysis")
    board.add_claim(c1)

    context, stats = build_evidence_context(board, [c1])
    assert stats["missing_span"] == 1


# --- max_chars cap ---

def test_hydration_max_chars_cap():
    board = _make_board()
    text = "A" * 5000
    src = _make_source("doc.pdf", text)
    board.add_source(src)
    c1 = Claim(content="f1", source_doc="doc.pdf", source_span=(100, 200))
    c2 = Claim(content="f2", source_doc="doc.pdf", source_span=(3000, 3100))
    board.add_claim(c1)
    board.add_claim(c2)

    context, stats = build_evidence_context(board, [c1, c2], max_chars=800)
    assert stats["included_windows"] == 1
    assert stats["dropped_windows"] == 1
    assert stats["chars"] <= 800


def test_hydration_max_chars_zero_means_no_cap():
    board = _make_board()
    text = "B" * 5000
    src = _make_source("doc.pdf", text)
    board.add_source(src)
    c1 = Claim(content="f1", source_doc="doc.pdf", source_span=(100, 200))
    c2 = Claim(content="f2", source_doc="doc.pdf", source_span=(3000, 3100))
    board.add_claim(c1)
    board.add_claim(c2)

    context, stats = build_evidence_context(board, [c1, c2], max_chars=0)
    assert stats["included_windows"] == 2
    assert stats["dropped_windows"] == 0


def test_hydration_custom_expansion():
    board = _make_board()
    text = "X" * 2000
    src = _make_source("doc.pdf", text)
    board.add_source(src)
    c1 = Claim(content="f1", source_doc="doc.pdf", source_span=(1000, 1010))
    board.add_claim(c1)

    _, stats_narrow = build_evidence_context(board, [c1], expansion=100)
    _, stats_wide = build_evidence_context(board, [c1], expansion=500)
    assert stats_narrow["chars"] < stats_wide["chars"]


# --- synthesis packet _claim_objects lifecycle ---

def test_target_packet_claim_objects_stripped_by_pop():
    """_claim_objects must be poppable before json.dumps without error."""
    import json
    from src.loop.synthesis import target_packet
    from src.loop.state import Target

    board = _make_board()
    t = Target(need="test question", materiality="high")
    board.add_target(t)
    c1 = Claim(content="some fact", source_doc="doc.pdf",
               source_span=(0, 10), kind="observation")
    board.add_claim(c1)
    board.bind_claim(c1.id, [t.id])

    pkt = target_packet(board, t)
    assert "_claim_objects" in pkt
    objs = pkt.pop("_claim_objects")
    assert len(objs) >= 1
    json.dumps(pkt)  # must not raise


# --- verification verdicts --------------------------------------------------------

def _verified_board(*verdicts, claim_ids=("c1", "c2")):
    board = Board(instruction="x")
    board.add_source(Source(id="s1", name="a.txt"))
    board.add_target(Target(id="t1", need="q", materiality="critical"))
    for i in (1, 2, 3):
        board.add_claim(Claim(id=f"c{i}", content=f"fact number {i}", source_id="s1", source_doc="a.txt",
                              target_refs=["t1"], confidence=0.6))
    board._claim_counter = 3  # the ids above were not drawn from it

    class Caller:
        def complete(self, prompt, **kwargs):
            return ModelResult(text=json.dumps({"verdicts": list(verdicts)}), usage_known=True,
                               tokens_input=1, tokens_output=1)

    return board, _run_verify({"claim_ids": list(claim_ids)}, board, Caller())


def test_verdict_on_a_claim_outside_the_batch_is_ignored_and_logged():
    board, out = _verified_board({"claim_id": "c3", "verified": False, "confidence": 0.1},
                                 {"claim_id": "c1", "verified": True, "confidence": 0.9})
    assert (board.find_claim("c3").verified, board.find_claim("c3").confidence) == (None, 0.6)
    assert board.find_claim("c1").verified is True and out == {"verified": 1, "disputed": 0}
    ignored = next(e for e in board.events if e.kind == "verify_ignored")
    assert ignored.detail["verdicts"][0]["claim_id"] == "c3"


@pytest.mark.parametrize("said, meant", [
    (True, True), ("true", True), ("PASS", True), (False, False), ("false", False), ("fail", False),
    ("yes", None), (1, None), (0, None), (None, None), ("", None), ([True], None)])
def test_verdicts_are_read_strictly(said, meant):
    board, _ = _verified_board({"claim_id": "c1", "verified": said, "confidence": 0.2})
    claim = board.find_claim("c1")
    assert claim.verified is meant and claim.confidence == (0.6 if meant is None else 0.2)


def test_contradictory_verdicts_count_as_a_refutation():
    board, _ = _verified_board({"claim_id": "c1", "verified": False}, {"claim_id": "c1", "verified": True})
    assert board.find_claim("c1").verified is False


def test_refuted_claim_is_disputed_and_kept_out_of_synthesis():
    board, out = _verified_board({"claim_id": "c1", "verified": "false"}, {"claim_id": "c2", "verified": "true"})
    board.add_claim(Claim(id="r1", kind="requirement", content="must be signed", verified=False))
    assert out["disputed"] == 1
    assert (board.find_claim("c1").status, board.find_claim("c2").status) == ("disputed", "active")
    assert [c["id"] for c in target_packet(board, board.find_target("t1"))["claims"]] == ["c2", "c3"]
    section, = _eligible_section_items(board, {"sections": [{"title": "S", "target_ids": ["t1"]}]})
    assert [i["claims"][0].id for i in section["items"]] == ["c2", "c3"] and section["requirements"] == []
    assert requirement_block(board) == ""
    restored = Board.from_dict(json.loads(json.dumps(board.to_dict())))
    assert restored.find_claim("c1").status == "disputed"
    board.find_claim("c1").verified = True  # a later pass can reinstate it
    assert board.find_claim("c1").active


def test_refuted_basis_makes_a_closed_target_a_reopen_candidate():
    board, _ = _verified_board()
    board.resolve_target("t1", "closed", "done")
    assert board.reopen_candidates() == []
    board.find_claim("c1").verified = False
    assert board.reopen_candidates()[0]["disturbed_basis"] == 1


def test_audit_findings_only_cite_claims_that_exist():
    """Models also name targets and files; such a reference made the snapshot unreadable."""
    from src.loop.control import blackboard_audit
    board, _ = _verified_board()

    class Caller:
        def complete(self, prompt, **kwargs):
            return ModelResult(text=json.dumps({"cross_doc_findings": [
                {"kind": "comparison", "content": "a differs from b", "support_refs": ["c1", "t1", "a.txt"]}]}),
                usage_known=True, tokens_input=1, tokens_output=1)

    blackboard_audit(Caller(), board)
    assert board.claims[-1].support_refs == ["c1"]
    Board.from_dict(board.to_dict())


# --- corroboration ----------------------------------------------------------------

def test_the_same_finding_in_two_sources_keeps_both():
    board = Board(instruction="x")
    board.add_target(Target(id="t1", need="q", materiality="critical"))
    for i, (sid, content) in enumerate([("s1", "The fee is 40."), ("s2", "the fee is 40. "), ("s1", "The fee is 40.")]):
        if board.find_source(sid) is None:
            board.add_source(Source(id=sid, name="terms.txt"))  # one name, two documents
        board.add_claim(Claim(id=f"c{i}", content=content, source_id=sid, source_doc="terms.txt",
                              source_span=(i, i + 1), target_refs=["t1"]))
    packet = target_packet(board, board.find_target("t1"))
    assert [(c["id"], c["source_id"]) for c in packet["claims"]] == [("c0", "s1"), ("c1", "s2")]


# --- funnel -----------------------------------------------------------------------

def _batch(root):
    for name in ("a/one", "a/two"):
        loop = root / name / "state" / "loop"
        loop.mkdir(parents=True)
        (loop / "board_iter_1_final.json").write_text(json.dumps({"claims": []}))
        (root / name / "status.json").write_text("{}")
        (root / name / "scores.json").write_text(json.dumps(
            {"task_id": name, "n_criteria": 1, "criteria_results": [{"title": "x", "verdict": "pass"}]}))
    return root


def test_funnel_accepts_a_complete_batch(tmp_path, monkeypatch):
    monkeypatch.setattr("src.providers.make_caller", lambda spec: None)
    funnel.analyze_batch(str(_batch(tmp_path)), "judge", expected_tasks=2)
    assert len(json.loads((tmp_path / "funnel_report.json").read_text())["per_task"]) == 2


@pytest.mark.parametrize("scores, error", [
    (None, "a/two: not scored"), ("{", "unreadable"), ("[]", "no criteria"), ("{}", "no criteria"),
    ('{"criteria_results": []}', "no criteria"),
    ('{"criteria_results": [{"verdict": "error"}]}', "pass or fail"),
    ('{"n_criteria": 3, "criteria_results": [{"verdict": "pass"}]}', "1 of 3 criteria"),
    ('{"criteria_results": [{"verdict": "pass"}]}', "no valid task_id"),
    ('{"task_id": " ", "criteria_results": [{"verdict": "pass"}]}', "no valid task_id"),
    ('{"task_id": 7, "criteria_results": [{"verdict": "pass"}]}', "no valid task_id"),
    ('{"task_id": "a/two", "task": "a/one", "criteria_results": [{"verdict": "pass"}]}', "no valid task_id"),
    ('{"task_id": "a/one", "criteria_results": [{"verdict": "pass"}]}', "already scored in a/one")])
def test_funnel_refuses_missing_and_invalid_scores(tmp_path, monkeypatch, scores, error):
    monkeypatch.setattr("src.providers.make_caller", lambda spec: pytest.fail("nothing may be spent"))
    path = _batch(tmp_path) / "a" / "two" / "scores.json"
    path.unlink() if scores is None else path.write_text(scores)
    with pytest.raises(funnel.IncompleteBatchError, match=error):
        funnel.analyze_batch(str(tmp_path), "judge", expected_tasks=2)
    assert not (tmp_path / "funnel_report.json").exists()


def test_funnel_refuses_a_wrong_task_count_and_a_missing_board(tmp_path):
    _batch(tmp_path)
    with pytest.raises(funnel.IncompleteBatchError, match="found 2 tasks, expected 3"):
        funnel.complete_batch(tmp_path, 3)
    (tmp_path / "a" / "one" / "state" / "loop" / "board_iter_1_final.json").unlink()
    with pytest.raises(funnel.IncompleteBatchError, match="a/one: no final board"):
        funnel.complete_batch(tmp_path, 2)


def test_funnel_requires_exactly_the_expected_tasks(tmp_path):
    _batch(tmp_path)
    assert len(funnel.complete_batch(tmp_path, {"a/one", "a/two"})) == 2
    with pytest.raises(ValueError, match="a/three: expected, but not scored\na/two: task 'a/two' is not expected"):
        funnel.complete_batch(tmp_path, ["a/one", "a/three"])
    for bad in ([], [""], ["a/one", "a/one"], "a/one", 0, True, None):
        with pytest.raises(ValueError, match="expected_tasks must be"):
            funnel.complete_batch(tmp_path, bad)


def test_funnel_reads_the_id_the_scorer_writes_and_compares_it_with_the_run(tmp_path):
    run = _batch(tmp_path) / "a" / "two"
    scores = {"run_id": "a/two", "task": "a/two", "criteria_results": [{"title": "x", "verdict": "pass"}]}
    (run / "scores.json").write_text(json.dumps(scores))
    assert len(funnel.complete_batch(tmp_path, {"a/one", "a/two"})) == 2
    (run / "status.json").write_text(json.dumps({"task_id": "a/other"}))
    with pytest.raises(ValueError, match="is for task 'a/two', the run is 'a/other'"):
        funnel.complete_batch(tmp_path, 2)


def test_iteration_limit_is_read_from_the_conventional_name(monkeypatch):
    # Windows ignores case in variable names, so look at the name that is asked for.
    asked = []
    monkeypatch.setattr("src.loop.os.getenv", lambda name, default=None: asked.append(name) or (
        "5" if name == "LOOP_MAX_ITERATIONS" else default))
    assert LoopConfig.from_env().max_iterations == 5 and "LOOP_max_iterations" not in asked
