"""Cross-silo links: anchors, bridges, reconciliation, defeasible closure, receipts."""
import json
import random
import threading
from itertools import combinations

import pytest

from src.loop import LoopConfig, parse_utilities, run_loop
from src.loop.actions import (
    _bulk_prompt, _ingest_claims, _run_analyze, _run_reconcile, _run_verify, bulk_extract_frontier, execute_actions,
)
from src.loop.control import blackboard_audit, controller_decide, seed_targets
from src.loop.hydration import source_claims_for_hydration
from src.loop.state import SCHEMA_VERSION, Board, Claim, Source, Target, normalize_anchors
from src.loop.synthesis import target_packet
from src.models import Document, ModelResult, Task

ON = {"enabled_utilities": ["cross_silo"]}


class Caller:
    """Answers with fixed text, or with what a function of the prompt returns."""
    supports_max_tokens = supports_usage_accounting = True

    def __init__(self, answer):
        self.answer, self.prompts = answer, []

    def complete(self, prompt, **kwargs):
        self.prompts.append(prompt)
        answer = self.answer(prompt) if callable(self.answer) else self.answer
        return ModelResult(text=answer if isinstance(answer, str) else json.dumps(answer),
                           usage_known=True, tokens_input=1, tokens_output=1, model="fake")


def _board(**metadata) -> Board:
    """c1 (t1, s1) and c2 (t2, s2) are the one bridge; c3 is about something else."""
    board = Board(instruction="Compare the leases. Use only 2024 figures.", metadata={**ON, **metadata})
    for i in (1, 2, 3):
        board.add_source(Source(id=f"s{i}", name=f"doc{i}.txt", kind="web", web_text=f"text of source {i}"))
        board.add_target(Target(need=f"question {i}", materiality="critical"))
        board.add_claim(Claim(content=f"fact {i}", evidence=f"quote {i}", source_id=f"s{i}",
                              source_doc=f"doc{i}.txt", source_span=(0, 6), target_refs=[f"t{i}"],
                              anchors=["Acme Corp"] if i < 3 else ["Other"]))
    return board


ANSWER = {"claim": {"kind": "comparison", "content": "Both leases bind Acme.", "confidence": 0.8}}
ACTION = {"kind": "reconcile", "claim_ids": ["c1", "c2"], "target_ids": []}


# --- anchors and constraints ------------------------------------------------------

def test_anchors_are_normalized_wherever_they_enter():
    assert normalize_anchors(["  ACME  Corp ", "acme corp", "", " ", 7, None, "§ 4"]) == ["acme corp", "§ 4"]
    assert normalize_anchors("acme") == normalize_anchors(None) == normalize_anchors({"a": 1}) == []
    assert Claim(anchors=["A\n B"]).anchors == ["a b"]


def test_normal_extraction_keeps_anchors():
    board = Board(instruction="x", metadata=ON)
    board.add_source(Source(id="s1", name="a.txt", kind="web", web_text="Acme pays rent."))
    caller = Caller({"claims": [
        {"content": "Acme pays rent", "evidence": "Acme pays rent", "anchors": [" ACME ", "acme", 3]},
        {"content": "rent is paid", "evidence": "pays rent", "anchors": "not a list"}]})
    execute_actions([{"kind": "read", "source_id": "s1"}], board, caller)
    assert '"anchors"' in caller.prompts[0] and "_ANCHOR" not in caller.prompts[0]
    assert [c.anchors for c in board.claims] == [["acme"], []]


def test_bulk_extraction_keeps_anchors():
    board = Board(instruction="x", metadata={"retrieval_frontier_enabled": True})
    board.add_target(Target(id="t1", need="q", materiality="critical"))
    for i in range(61):
        doc = Document(id=f"d{i}", name=f"{i}.txt", text="Acme pays rent.", size_bytes=15)
        board.add_source(Source(id=doc.id, name=doc.name, path=doc.name, size_bytes=15, _doc=doc))
    board.metadata["retrieval_frontier"] = {
        "t1": [{"source_id": "d0", "priority": "definite", "reason": "name", "batch_index": 0, "response_rank": 0}]}
    board.metadata["retrieval_fallback"] = [f"d{i}" for i in range(1, 61)]
    caller = Caller({"claims": [{"content": "Acme pays rent", "evidence": "Acme pays rent", "anchors": ["ACME"]}]})
    assert bulk_extract_frontier(board, caller)["claims_added"] == 1
    assert '"anchors"' in _bulk_prompt(board, board.sources[0], "text", ["t1"], [])
    assert board.claims[0].anchors == ["acme"]


def test_constraints_are_only_the_users_exact_words():
    board = Board(instruction="Compare the leases. Use only 2024 figures.")
    seed_targets(Caller({"targets": [{"need": "q"}], "constraints": [
        " Use only 2024 figures. ", "Use only 2024 figures.", "use only 2024 figures", "Restrict to 2024", "", 3]}), board)
    assert board.constraints == ["Use only 2024 figures."]
    board.add_constraints("Compare")  # a bare string is no list of clauses
    assert len(board.constraints) == 1


# --- bridges ------------------------------------------------------------------------

def test_a_bridge_needs_a_common_anchor_and_another_target_or_source():
    board = _board()
    assert board.unlinked_bridges() == ([{
        "claim_ids": ["c1", "c2"], "anchors": ["acme corp"],
        "distinct_targets": True, "distinct_sources": True}], 1)
    board.add_claim(Claim(content="same silo as c1", source_id="s1", target_refs=["t1"], anchors=["acme corp"]))
    assert {tuple(b["claim_ids"]) for b in board.unlinked_bridges()[0]} == {("c1", "c2"), ("c2", "c4")}
    board.invalidate_claim("c2")
    assert board.unlinked_bridges() == ([], 0)


def test_count_is_exact_beyond_the_limit_and_matches_brute_force():
    rng = random.Random(4)
    board = Board(instruction="x")
    for i in range(6):
        board.add_target(Target())
    for i in range(70):
        board.add_claim(Claim(content=f"f{i}", source_id=rng.choice([None, "a", "b", "c"]),
                              target_refs=rng.sample(["t1", "t2", "t3"], rng.randint(0, 2)),
                              anchors=rng.sample("pqrstuv", rng.randint(0, 3)),
                              derived_from=[f"c{rng.randint(1, i)}"] if i and rng.random() < .2 else [],
                              verified=rng.choice([None, True, False])))
    active = [c for c in board.claims if c.active and c.anchors]
    pairs = [sorted((a.id, b.id)) for a, b in combinations(active, 2)]
    board.reconciled_pairs = sorted(rng.sample(pairs, 40))

    def differ(x, y):
        return bool(x and y and x != y)

    expected = {
        tuple(sorted((a.id, b.id))) for a, b in combinations(active, 2)
        if set(a.anchors) & set(b.anchors)
        and (differ(set(a.target_refs), set(b.target_refs))
             or differ(board.independent_sources(a), board.independent_sources(b)))
        and a.id not in b.derived_from and b.id not in a.derived_from
        and sorted((a.id, b.id)) not in board.reconciled_pairs}
    every, total = board.unlinked_bridges(limit=10_000)
    assert len(expected) > 100
    assert total == len(every) == len(expected) and {tuple(b["claim_ids"]) for b in every} == expected
    top, same_total = board.unlinked_bridges()
    assert top == every[:20] and same_total == total
    assert board.unlinked_bridges(limit=0) == ([], total)


def test_sources_are_resolved_through_derivation_without_inventing_one():
    board = _board()
    assert _run_reconcile(ACTION, board, Caller(ANSWER)) == {"claims": 1, "reconciled": 1}
    second = Claim(kind="analysis", content="further", derived_from=["c4", "c3"])
    board.add_claim(second)
    assert second.source_id is None and board.find_claim("c4").source_id is None
    assert board.independent_sources(second) == {"s1", "s2", "s3"}
    assert board.independent_sources(Claim(kind="analysis", content="from nowhere")) == frozenset()


# --- snapshots ------------------------------------------------------------------------

def test_snapshot_round_trip():
    board = _board()
    board.add_constraints(["Use only 2024 figures."])
    _run_reconcile(ACTION, board, Caller(ANSWER))
    data = json.loads(json.dumps(board.to_dict()))
    restored = Board.from_dict(data)
    assert restored.to_dict() == data
    assert restored.reconciled_pairs == [["c1", "c2"]] and restored.find_claim("c4").derived_from == ["c1", "c2"]


def _v(part, key, value):
    def change(data):
        (data if part is None else data[part][0])[key] = value
    return change


@pytest.mark.parametrize("change", [
    _v("claims", "anchors", "acme"), _v("claims", "anchors", [""]), _v("claims", "anchors", [1]),
    _v("claims", "anchors", None), _v("claims", "derived_from", "c2"), _v("claims", "derived_from", [" "]),
    _v("claims", "source_id", 5), _v("claims", "superseded", "false"), _v("claims", "support_refs", [2]),
    _v("targets", "closure_basis", "c1"),
    _v(None, "constraints", ["not the user's words"]), _v(None, "constraints", [""]),
    _v(None, "constraints", "Compare"),
    _v(None, "reconciled_pairs", {}), _v(None, "reconciled_pairs", [["c1"]]),
    _v(None, "reconciled_pairs", [["c1", "c2", "c3"]]), _v(None, "reconciled_pairs", [["c2", "c1"]]),
    _v(None, "reconciled_pairs", [["c1", "c1"]]), _v(None, "reconciled_pairs", [["c1", 2]]),
    _v(None, "reconciled_pairs", [["c1", "c2"], ["c1", "c2"]])])
def test_malformed_fields_are_rejected(change):
    data = _board().to_dict()
    change(data)
    for strict in (True, False):
        with pytest.raises(ValueError, match="corrupt"):
            Board.from_dict(data, strict=strict)


@pytest.mark.parametrize("derived, error", [
    ({"c1": ["c9"]}, "missing claim"), ({"c1": ["c1"]}, "itself"),
    ({"c1": ["c2"], "c2": ["c3"], "c3": ["c1"]}, "cyclic")])
def test_derivation_must_be_an_acyclic_graph_of_known_claims(derived, error):
    data = _board().to_dict()
    for claim in data["claims"]:
        claim["derived_from"] = derived.get(claim["id"], [])
    with pytest.raises(ValueError, match=error):
        Board.from_dict(data)


def test_reconciled_pair_of_an_unknown_claim_is_rejected():
    with pytest.raises(ValueError, match="missing claim c9"):
        Board.from_dict({**_board().to_dict(), "reconciled_pairs": [["c1", "c9"]]})


def test_version_3_keeps_source_ids_and_cost():
    data = _board().to_dict()
    data["claims"][0]["source_doc"] = "a name no source has"
    data |= {"schema_version": 3, "cost_usd": 1.25}
    for key in ("constraints", "reconciled_pairs"):
        del data[key]
    for claim in data["claims"]:
        del claim["anchors"], claim["derived_from"]
    board = Board.from_dict(data)
    assert [c.source_id for c in board.claims] == ["s1", "s2", "s3"] and board.cost_usd == 1.25
    assert board.claims[0].anchors == [] and board.to_dict()["schema_version"] == SCHEMA_VERSION == 4


# --- invalidation -----------------------------------------------------------------------

@pytest.mark.parametrize("superseded", [False, True])
def test_a_lost_basis_reopens_targets_through_every_derived_conclusion(superseded):
    board = _board()
    board.add_target(Target(id="t4", need="depends on a conclusion of a conclusion"))
    board.add_claim(Claim(id="c4", kind="analysis", content="d1", derived_from=["c1", "c2"]))
    board.add_claim(Claim(id="c5", kind="analysis", content="d2", derived_from=["c4"], target_refs=["t4"]))
    for tid in ("t1", "t3", "t4"):
        board.resolve_target(tid, "closed", "answered")
    board.resolve_target("t2", "waived", "low value")

    changed = board.invalidate_claim("c1", superseded=superseded)
    assert changed == {"claims": ["c1", "c4", "c5"], "targets": ["t1", "t4"]}
    assert board.find_claim("c1").status == ("superseded" if superseded else "disputed")
    assert not board.find_claim("c4").active and not board.find_claim("c5").active
    assert [t.status for t in board.targets] == ["open", "waived", "closed", "open"]
    reopened = {e.detail["target_id"]: e.detail for e in board.events if e.kind == "reopen"}
    assert reopened["t1"]["closure_basis"] == ["c1"] and reopened["t4"]["closure_basis"] == ["c5"]
    assert reopened["t4"]["closed_because"] == "answered"
    assert "reopened_because" in board.target_card(board.find_target("t4"))
    # Closed again, the target rests on what still holds, never on a lost claim.
    board.add_claim(Claim(id="c6", content="new evidence", target_refs=["t1"]))
    for tid in ("t1", "t4"):
        board.resolve_target(tid, "closed", "answered otherwise")
    assert board.find_target("t1").claim_refs == ["c1", "c6"]
    assert board.find_target("t1").closure_basis == ["c6"] and board.find_target("t4").closure_basis == []
    assert board.reopen_candidates() == []  # the lost claims are no news either
    # So losing c1 a second time changes nothing, and losing c6 reopens.
    assert board.invalidate_claim("c1") == {"claims": [], "targets": []}
    assert board.find_target("t1").status == "closed"
    assert board.invalidate_claim("c6") == {"claims": ["c6"], "targets": ["t1"]}


def _analyze(board, during=lambda: None):
    def answer(prompt):
        during()
        return {"claims": [{"kind": "analysis", "content": "so it follows", "support_refs": ["c1", "c1", "c9"]}]}

    _run_analyze({"target_id": "t1"}, board, Caller(answer))
    return board.claims[-1]


def _audit(board, during=lambda: None):
    def answer(prompt):
        during()
        return {"cross_doc_findings": [
            {"kind": "calculation", "content": "so it follows", "support_refs": ["c1", "c1", "c9", "t1"]}]}

    blackboard_audit(Caller(answer), board)
    return board.claims[-1]


@pytest.mark.parametrize("superseded", [False, True])
@pytest.mark.parametrize("conclude", [_analyze, _audit])
def test_analyze_and_audit_conclusions_fall_with_their_evidence(conclude, superseded):
    board = _board()
    claim = conclude(board)
    assert claim.id == "c4" and claim.derived_from == ["c1"] and claim.active
    board.bind_claim("c4", ["t3"])
    board.resolve_target("t3", "closed", "answered")
    assert board.invalidate_claim("c1", superseded=superseded) == {"claims": ["c1", "c4"], "targets": ["t3"]}
    assert claim.status == "disputed" and board.find_target("t3").is_open


@pytest.mark.parametrize("conclude", [_analyze, _audit])
def test_a_conclusion_whose_evidence_fell_during_the_call_arrives_disputed(conclude):
    board = _board()
    claim = conclude(board, during=lambda: board.invalidate_claim("c1"))
    assert claim.id == "c4" and claim.status == "disputed"


def test_support_refs_alone_carry_an_invalidation():
    """As on boards saved before derived_from was recorded for every conclusion."""
    board = _board()
    board.add_claim(Claim(id="c4", kind="analysis", content="d1", support_refs=["c1"]))
    board.add_claim(Claim(id="c5", kind="analysis", content="d2", derived_from=["c4"], target_refs=["t3"]))
    board.resolve_target("t3", "closed", "answered")
    assert board.invalidate_claim("c1") == {"claims": ["c1", "c4", "c5"], "targets": ["t3"]}
    assert not board.confirm_claim("c4") and board.find_claim("c4").status == "disputed"


def test_verification_failure_goes_through_the_same_path():
    board = _board()
    board.add_claim(Claim(id="c4", kind="analysis", content="d", derived_from=["c1", "c2"], support_refs=["c1", "c2"]))
    board.resolve_target("t1", "closed", "done")
    caller = Caller({"verdicts": [
        {"claim_id": "c1", "verified": False}, {"claim_id": "c4", "verified": True}, {"claim_id": "c2", "verified": True}]})
    out = _run_verify({"claim_ids": ["c1", "c4", "c2"]}, board, caller)
    assert out == {"verified": 2, "disputed": 1, "reopened": 1}
    assert board.find_target("t1").is_open
    assert board.find_claim("c4").verified is False  # no verdict can outweigh a refuted parent
    assert board.find_claim("c2").verified is True
    assert "text of source 1" in caller.prompts[0].split("CLAIM c4")[1].split("CLAIM c2")[0]
    assert "text of source 2" in caller.prompts[0].split("CLAIM c4")[1].split("CLAIM c2")[0]


def test_a_nested_reconciliation_is_verified_against_every_source_beneath_it():
    board = _board()
    board.add_claim(Claim(id="c4", kind="comparison", content="1 and 2", derived_from=["c1", "c2"]))
    board.add_claim(Claim(id="c5", kind="analysis", content="again", support_refs=["c4", "c1"]))
    board.add_claim(Claim(id="c6", kind="comparison", content="all three", derived_from=["c5", "c3"]))
    caller = Caller({"verdicts": [{"claim_id": "c6", "verified": True}]})
    assert _run_verify({"claim_ids": ["c6"]}, board, caller) == {"verified": 1, "disputed": 0}
    for i in (1, 2, 3):
        assert caller.prompts[0].count(f"[doc{i}.txt]\ntext of source {i}") == 1
    assert "support c5: again" in caller.prompts[0]


# --- the reconcile action -----------------------------------------------------------------

def test_reconcile_records_one_derived_conclusion_for_both_targets():
    board = _board()
    caller = Caller(ANSWER)
    summary = execute_actions([dict(ACTION)], board, Caller("worker must not be asked"), smart_caller=caller)
    assert summary["reconciled"] == 1 and len(caller.prompts) == 1
    for text in ("fact 1", "quote 2", "doc1.txt", "acme corp", "question 2"):
        assert text in caller.prompts[0]
    claim = board.find_claim("c4")
    assert claim.derived_from == claim.support_refs == ["c1", "c2"] and claim.source_id is None
    assert claim.target_refs == ["t1", "t2"] and claim.anchors == ["acme corp"]
    assert board.reconciled_pairs == [["c1", "c2"]] and board.unlinked_bridges() == ([], 0)
    assert {c.id for c, _ in source_claims_for_hydration(board, claim)} == {"c1", "c2"}
    assert "c4" in [c["id"] for c in target_packet(board, board.find_target("t2"))["claims"]]


@pytest.mark.parametrize("change", [
    {"claim_ids": ["c1"]}, {"claim_ids": ["c1", "c1"]}, {"claim_ids": ["c1", "c9"]}, {"claim_ids": "c1"},
    {"claim_ids": None}, {"claim_ids": ["c1", 2]}, {"claim_ids": ["c1", "c3"]}, {"target_ids": ["t9"]}])
def test_invalid_requests_cost_no_call(change):
    board, caller = _board(), Caller(ANSWER)
    assert _run_reconcile({**ACTION, **change}, board, caller) == {"reconcile_refused": 1}
    assert caller.prompts == [] and board.reconciled_pairs == [] and len(board.claims) == 3


def test_inactive_and_already_reconciled_claims_cost_no_call():
    board = _board()
    _run_reconcile(ACTION, board, Caller(ANSWER))
    caller = Caller(ANSWER)
    assert "reconcile_refused" in _run_reconcile(ACTION, board, caller)
    board = _board()
    board.invalidate_claim("c2", superseded=True)
    assert "reconcile_refused" in _run_reconcile(ACTION, board, caller)
    assert caller.prompts == []


@pytest.mark.parametrize("answer", [
    "not json", [], {}, {"claim": "text"}, {"claim": {"kind": "comparison", "content": " "}},
    {"claim": {"kind": "comparison", "content": ["x"]}}, {"claim": {"kind": "made up", "content": "x"}},
    {"claim": {"content": "no kind"}}, {"claim": {"kind": "comparison", "content": "Already known."}}])
def test_malformed_and_duplicate_answers_leave_the_bridge_open(answer):
    board = _board()
    board.add_claim(Claim(kind="comparison", content="already  known."))
    assert _run_reconcile(ACTION, board, Caller(answer)) == {"reconcile_refused": 1}
    assert board.reconciled_pairs == [] and board.unlinked_bridges()[1] == 1 and len(board.claims) == 4


@pytest.mark.parametrize("confidence", [
    True, False, None, {}, {"value": 0.8}, [0.8], "high", "", "nan", float("nan"), float("inf"),
    -float("inf"), -0.1, 1.1, "2", 10 ** 400])
def test_malformed_confidence_leaves_the_bridge_open(confidence):
    board = _board()
    answer = {"claim": {**ANSWER["claim"], "confidence": confidence}}
    assert _run_reconcile(ACTION, board, Caller(answer)) == {"reconcile_refused": 1}
    assert board.reconciled_pairs == [] and board.unlinked_bridges()[1] == 1 and len(board.claims) == 3


@pytest.mark.parametrize("stated, kept", [({}, 0.6), ({"confidence": "0.7"}, 0.7),
                                          ({"confidence": 0}, 0.05), ({"confidence": 1}, 0.98)])
def test_valid_or_absent_confidence_is_accepted(stated, kept):
    board = _board()
    answer = {"claim": {"kind": "comparison", "content": "Both leases bind Acme.", **stated}}
    assert _run_reconcile(ACTION, board, Caller(answer)) == {"claims": 1, "reconciled": 1}
    assert board.claims[-1].confidence == kept


def test_a_repeated_input_is_no_reconciliation():
    board = _board()
    answer = {"claim": {"kind": "comparison", "content": " FACT  2 "}}
    assert _run_reconcile(ACTION, board, Caller(answer)) == {"reconcile_refused": 1}
    assert board.reconciled_pairs == [] and board.unlinked_bridges()[1] == 1 and len(board.claims) == 3


def test_conclusions_that_differ_only_after_a_long_prefix_are_both_kept():
    board, prefix = _board(), "the same long opening " * 20
    assert board.add_claim(Claim(kind="comparison", content=prefix + "ends in 40"))
    answer = {"claim": {"kind": "comparison", "content": prefix + "ends in 50"}}
    assert _run_reconcile(ACTION, board, Caller(answer)) == {"claims": 1, "reconciled": 1}
    assert not board.add_claim(Claim(kind="comparison", content=(prefix + "ends  in 50").upper()))


def test_a_failed_call_leaves_the_bridge_open():
    def fail(prompt):
        raise RuntimeError("provider down")

    board = _board()
    assert execute_actions([dict(ACTION)], board, Caller(fail))["failed"] == 1
    assert board.reconciled_pairs == [] and board.unlinked_bridges()[1] == 1


@pytest.mark.parametrize("superseded", [False, True])
def test_a_claim_lost_while_the_model_thinks_stops_the_commit(superseded):
    board = _board()
    board.resolve_target("t2", "closed", "done")

    def meanwhile(prompt):
        thread = threading.Thread(target=board.invalidate_claim, args=("c2",), kwargs={"superseded": superseded})
        thread.start()
        thread.join(10)
        assert not thread.is_alive()  # no lock is held during the call
        return ANSWER

    assert _run_reconcile(ACTION, board, Caller(meanwhile)) == {"reconcile_refused": 1}
    assert len(board.claims) == 3 and board.reconciled_pairs == []
    assert board.find_target("t2").is_open


def test_two_reconciliations_of_one_pair_commit_once():
    board, barrier, n = _board(), threading.Barrier(2, timeout=10), iter("ab")

    def answer(prompt):
        barrier.wait()  # both passed the first check
        return {"claim": {"kind": "comparison", "content": f"conclusion {next(n)}"}}

    summary = execute_actions([dict(ACTION), dict(ACTION)], board, Caller(answer))
    assert (summary["reconciled"], summary["reconcile_refused"]) == (1, 1)
    assert board.reconciled_pairs == [["c1", "c2"]] and len(board.claims) == 4


def test_disabled_utility_refuses_dispatch_and_is_never_offered():
    for metadata in ({"enabled_utilities": []}, {"enabled_utilities": None}):
        board, caller = _board(**metadata), Caller(ANSWER)
        assert not board.allows("reconcile")
        assert execute_actions([dict(ACTION)], board, caller)["jobs"] == 0
        assert caller.prompts == [] and any(e.kind == "action_refused" for e in board.events)
        decision = controller_decide(Caller(lambda p: {"actions": [ACTION]}), board, {})
        assert decision["actions"] == []
        controller = Caller({})
        controller_decide(controller, board, {})
        assert "reconcile" not in controller.prompts[0] and "UNLINKED BRIDGES" not in controller.prompts[0]
        assert board.unlinked_bridges()[1] == 1  # still measured


def test_controller_sees_the_true_total_and_may_reconcile():
    board = _board()
    board.add_constraints(["Use only 2024 figures."])
    for i in range(30):
        board.add_claim(Claim(content=f"more {i}", source_id=f"x{i}", target_refs=["t3"], anchors=["acme corp"]))
    total = board.unlinked_bridges()[1]
    caller = Caller({"actions": [ACTION]})
    assert controller_decide(caller, board, {})["actions"] == [ACTION]
    assert f"({total} in total, 20 shown)" in caller.prompts[0] and total > 400
    assert "- Use only 2024 figures." in caller.prompts[0]


# --- configuration ----------------------------------------------------------------------------

def test_utilities_are_parsed_strictly(monkeypatch):
    assert parse_utilities("none") == () and parse_utilities(" Cross_Silo, cross_silo") == ("cross_silo",)
    for bad in ("web_search", "cross-silo", "none,cross_silo", "", ","):
        with pytest.raises(ValueError, match="utilities"):
            parse_utilities(bad)
    monkeypatch.delenv("IRYS_UTILITIES", raising=False)
    assert LoopConfig.from_env().enabled_utilities == LoopConfig().enabled_utilities == ("cross_silo",)
    monkeypatch.setenv("IRYS_UTILITIES", "none")
    assert LoopConfig.from_env().enabled_utilities == ()
    assert LoopConfig.from_env(enabled_utilities=("cross_silo",)).enabled_utilities == ("cross_silo",)


@pytest.mark.parametrize("command", ["ask", "run"])
@pytest.mark.parametrize("env, flag, expected", [
    ("none", "cross_silo", ("cross_silo",)), ("cross_silo", "none", ()), ("none", None, ()),
    ("a typo", "none", ()), (None, None, ("cross_silo",))])
def test_the_flag_wins_over_the_environment(tmp_path, monkeypatch, command, env, flag, expected):
    from src.cli import main
    monkeypatch.setenv("IRYS_NO_DOTENV", "1")
    for name in ("IRYS_UTILITIES", "IRYS_WEB_SEARCH", "SWARM_WEB_SEARCH"):
        monkeypatch.delenv(name, raising=False)
    if env:
        monkeypatch.setenv("IRYS_UTILITIES", env)
    task_dir = tmp_path / "family" / "task"
    task_dir.mkdir(parents=True)
    (task_dir / "doc.txt").write_text("text")
    (task_dir / "task.json").write_text(json.dumps({"instructions": "x"}))
    seen = {}

    def fake_loop(*args, **kwargs):
        seen.update(kwargs)
        return {"answer": "answer", "metrics": {}}

    monkeypatch.setattr("src.providers.make_caller", lambda spec: object())
    monkeypatch.setattr("src.runner.make_caller", lambda spec: object())
    monkeypatch.setattr("src.loop.run_loop", fake_loop)
    monkeypatch.setattr("src.runner.run_loop", fake_loop)
    argv = ["ask", "q", "--docs", str(task_dir / "doc.txt")] if command == "ask" else ["run", str(task_dir)]
    argv += ["--worker-model", "offline", "--output", str(tmp_path / "out")]
    assert main(argv + (["--utilities", flag] if flag else [])) == 0
    assert seen["config"].enabled_utilities == expected
    assert seen["config"].web_search_enabled is False and "utilities" not in seen


# --- whole runs ----------------------------------------------------------------------------------

def _answer(prompt):
    """One read of each document, one reconciliation, then a refuted fact, then closure."""
    if "controller of an investigation" in prompt:
        round_no = int(prompt.split("ITERATION ")[1].split()[0])
        close = [{"target_id": t, "status": "closed", "reason": "answered"} for t in ("t1", "t2")]
        return [
            {"actions": [{"kind": "read", "source_id": s, "target_ids": [t]} for s, t in (("d1", "t1"), ("d2", "t2"))]},
            {"actions": [{"kind": "reconcile", "claim_ids": ["c1", "c2"]}]},
            {"target_updates": close, "converge": True, "actions": [{"kind": "verify", "claim_ids": ["c1", "c2"]}]},
            {"target_updates": close, "converge": True, "converge_reason": "answered"},
        ][round_no - 1]
    if "adversarially verifying" in prompt:
        first_doc = "c1" if "CLAIM c1 [observation]: The fee is 40" in prompt else "c2"
        return {"verdicts": [{"claim_id": c, "verified": c != first_doc} for c in ("c1", "c2")]}
    if "extracting evidence" in prompt:
        fact = "The fee is 40" if "The fee is 40" in prompt else "The fee is 50"
        return {"claims": [{"content": fact, "evidence": fact, "anchors": ["Lease Fee"]}]}
    if "reconciling claims" in prompt:
        return {"claim": {"kind": "contradiction", "content": "One lease says 40, the other 50."}}
    if "connecting extracted evidence" in prompt:
        return {"bindings": [{"claim_id": "c1", "target_ids": ["t1"]}, {"claim_id": "c2", "target_ids": ["t2"]}]}
    if "planning the final deliverable" in prompt:
        section = {"title": "Fees", "target_ids": ["t1", "t2"]}
        return {"files": [{"filename": f, "sections": [section]} for f in ("receipt.json", "receipt.md")]}
    if "planning how to answer" in prompt:
        return {"targets": [{"need": n, "materiality": "critical"} for n in ("first fee?", "second fee?")],
                "constraints": ["Compare the fees."]}
    if "writing ONE SECTION" in prompt or "coverage editor" in prompt:
        return "DELIVERABLE BODY"
    return {}


DELIVERABLES = {"data": "receipt.json", "report": "receipt.md"}


def _run(out, **config):
    documents = [Document(id=f"d{i}", name=f"{i}.txt", text=f"The fee is {fee}.", size_bytes=14)
                 for i, fee in ((1, 40), (2, 50))]
    task = Task(id="t", instruction="Compare the fees.", documents=documents, deliverables=DELIVERABLES)
    return run_loop(task, Caller(_answer), config=LoopConfig(max_iterations=6, **config), output_dir=out)


def test_whole_run_with_deliverables_named_like_the_receipt(tmp_path):
    result = _run(tmp_path)
    for name in ("receipt.json", "receipt.md"):
        assert "DELIVERABLE BODY" in (tmp_path / name).read_text(encoding="utf-8")
        assert "DELIVERABLE BODY" not in (tmp_path / "loop" / name).read_text(encoding="utf-8")
    assert {p.name for p in tmp_path.iterdir()} == {"loop", "receipt.json", "receipt.md"}
    receipt = json.loads((tmp_path / "loop" / "receipt.json").read_text(encoding="utf-8"))
    assert receipt == result["receipt"]
    assert receipt["stop_reason"].startswith("converged") and receipt["iterations"] == 4
    assert (receipt["sources_registered"], receipt["sources_verified"]) == (2, 1)
    # The refuted fact took the conclusion drawn from it down, and both closures.
    assert receipt["targets_reopened"] == ["t1", "t2"] and receipt["targets"]["closed"] == 2
    for target in result["board"].targets:  # the refuted fact and its conclusion regained no closure
        assert all(result["board"].find_claim(cid).active for cid in target.closure_basis)
        assert len(target.closure_basis) < len(target.claim_refs)
    assert (receipt["bridges_unlinked"], receipt["pairs_reconciled"]) == (0, 1)
    assert receipt["constraints"] == ["Compare the fees."]
    assert receipt["utilities_enabled"] == ["cross_silo"] and receipt["web_search_enabled"] is False
    assert receipt["tool_calls"] == [] and receipt["usage_known"] is True and receipt["tokens_total"] > 0
    assert receipt["cost_usd"] is None  # no price was given
    text = (tmp_path / "loop" / "receipt.md").read_text(encoding="utf-8")
    assert "- Sources registered: 2" in text and "- Cost usd: unknown" in text


def test_a_run_without_the_utility_reconciles_nothing(tmp_path):
    receipt = _run(tmp_path, enabled_utilities=())["receipt"]
    assert receipt["utilities_enabled"] == [] and receipt["pairs_reconciled"] == 0
    assert not any(e["kind"] == "reconcile" for e in map(
        json.loads, (tmp_path / "loop" / "events.jsonl").read_text(encoding="utf-8").splitlines()))


def test_utility_names_grant_neither_search_nor_tools(tmp_path):
    result = _run(tmp_path, enabled_utilities=("cross_silo", "web_search", "search", "tool"))
    assert not result["board"].allows("search") and not result["board"].allows("tool")


def test_runner_keeps_the_one_receipt_apart_from_the_deliverables(tmp_path, monkeypatch):
    from src.runner import run_single_task
    task_dir = tmp_path / "family" / "task"
    task_dir.mkdir(parents=True)
    (task_dir / "task.json").write_text(json.dumps({"instructions": "Compare the fees.", "deliverables": DELIVERABLES}))
    for i, fee in ((1, 40), (2, 50)):
        (task_dir / f"{i}.txt").write_text(f"The fee is {fee}.")

    def answer(prompt):  # real document ids are not known in advance
        reply = _answer(prompt)
        if "controller of an investigation" in prompt:
            ids = [line.split()[0] for line in prompt.splitlines() if line.startswith("doc")]
            reply = json.loads(json.dumps(reply).replace('"d1"', json.dumps(ids[0])).replace('"d2"', json.dumps(ids[1])))
        return reply

    monkeypatch.setattr("src.runner.make_caller", lambda spec: Caller(answer))
    monkeypatch.delenv("IRYS_WEB_SEARCH", raising=False)
    result = run_single_task(task_dir, tmp_path / "out", worker_model="offline", enabled_utilities=("cross_silo",))
    assert result.error is None
    run_dir = tmp_path / "out" / "family" / "task"
    assert sorted(p.name for p in (run_dir / "output").iterdir()) == ["receipt.json", "receipt.md"]
    assert "DELIVERABLE BODY" in (run_dir / "output" / "receipt.json").read_text(encoding="utf-8")
    assert [p.name for p in (run_dir / "state").iterdir()] == ["loop"]
    assert json.loads((run_dir / "state/loop/receipt.json").read_text())["pairs_reconciled"] == 1
    assert json.loads((run_dir / "status.json").read_text())["receipt"] == "state/loop/receipt.json"


@pytest.mark.parametrize("name", ["loop/receipt.json", "LOOP\\x.md", "./loop/x.md", "loop./x.md", "loop"])
def test_no_deliverable_may_enter_the_artifact_folder(name, tmp_path):
    task = Task(id="t", instruction="x", deliverables={"a": name},
                documents=[Document(id="d", name="d.txt", text="x", size_bytes=1)])
    with pytest.raises(ValueError, match="own artifacts"):
        run_loop(task, Caller({}), config=LoopConfig(), output_dir=tmp_path)


def test_a_failed_run_leaves_no_receipt_of_an_earlier_one(tmp_path):
    _run(tmp_path)
    task = Task(id="t", instruction="x", documents=[Document(id="d", name="d.txt", text="x", size_bytes=1)])

    def fail(prompt):
        raise RuntimeError("provider down")

    with pytest.raises(RuntimeError):
        run_loop(task, Caller(fail), config=LoopConfig(), output_dir=tmp_path)
    assert not list((tmp_path / "loop").glob("receipt.*"))


# --- closure review ------------------------------------------------------------------------------

def _disturbed():
    """t1 is closed on c1; then c4 is bound to it and contradicts c1."""
    board = _board()
    board.resolve_target("t1", "closed", "answered")
    board.add_claim(Claim(id="c4", content="not so", target_refs=["t1"], contradicts_refs=["c1"]))
    return board


def test_a_disturbance_is_described_exactly_and_stably():
    board = _disturbed()
    expected = {"target_id": "t1", "closure_revision": 1, "new_claim_ids": ["c4"], "disturbed_basis_ids": ["c1"],
                "contradicting_ids": ["c4"], "fingerprint": ("t1", 1, ("c4",), ("c1",), ("c4",))}
    found, = board.reopen_candidates()
    assert expected.items() <= found.items() and (found["new_claims"], found["disturbed_basis"]) == (1, 1)
    assert board.reopen_candidates() == [found]
    board.add_claim(Claim(id="c10", content="a", target_refs=["t1"]))
    board.add_claim(Claim(id="c0", content="b", target_refs=["t1"]))
    assert board.reopen_candidates()[0]["new_claim_ids"] == ["c0", "c10", "c4"]


def test_closing_a_closed_target_does_not_swallow_the_disturbance():
    board = _disturbed()
    before = board.unreviewed_disturbances()
    assert board.resolve_target("t1", "closed", "still answered") is False
    controller_decide(Caller({"target_updates": [{"target_id": "t1", "status": "closed"}], "converge": True}), board, {})
    assert board.unreviewed_disturbances() == before and board.find_target("t1").reason == "answered"


@pytest.mark.parametrize("status", ["blocked", "waived"])
def test_a_disturbed_closure_cannot_leave_the_review_by_another_status(status):
    board = _disturbed()
    before = board.unreviewed_disturbances()
    update = {"target_id": "t1", "status": status, "reason": "enough"}
    controller_decide(Caller({"target_updates": [update], "converge": True}), board, {})
    blackboard_audit(Caller({"waive": [{"target_id": "t1", "reason": "enough"}]}), board)
    target = board.find_target("t1")
    assert (target.status, target.reason, target.closure_basis) == ("closed", "answered", ["c1"])
    assert board.unreviewed_disturbances() == before
    assert [e.detail["status"] for e in board.events if e.kind == "resolution_refused"] == [status, "waived"]
    # Decided explicitly, it is a closed target like any other.
    controller_decide(Caller({"target_updates": [{**update, "status": "reaffirm"}, update]}), board, {})
    assert target.status == status


def test_controller_reaffirms_exactly_what_it_was_shown():
    board = _disturbed()
    caller = Caller({"target_updates": [{"target_id": "t1", "status": "reaffirm", "reason": "c4 is a draft"}]})
    assert controller_decide(caller, board, {})["reopened"] == 0
    prompt, = caller.prompts
    assert "new since closure: c4" in prompt and "disturbed basis: c1" in prompt and "reopen|reaffirm" in prompt
    assert board.find_target("t1").status == "closed" and board.find_target("t1").closure_basis == ["c1"]
    assert len(board.reopen_candidates()) == 1 and board.unreviewed_disturbances() == []
    controller_decide(caller, board, {})
    assert "DISTURBED" not in caller.prompts[1] and "reaffirm" not in caller.prompts[1]
    # Anything further is another disturbance, and the old decision does not cover it.
    board.add_claim(Claim(id="c5", content="nor so", target_refs=["t1"]))
    assert board.unreviewed_disturbances()[0]["new_claim_ids"] == ["c4", "c5"]


def test_controller_reopens_and_a_new_closure_is_another_revision():
    board = _disturbed()
    update = {"target_id": "t1", "status": "reopen", "reason": "c4 undermines it"}
    assert controller_decide(Caller({"target_updates": [update]}), board, {})["reopened"] == 1
    target = board.find_target("t1")
    assert target.is_open and target.reason == "c4 undermines it" and target.closure_basis == []
    board.resolve_target("t1", "closed", "answered with c4")
    # The contradiction is now within the basis; the earlier decision was about the earlier closure.
    assert board.unreviewed_disturbances()[0]["fingerprint"] == ("t1", 2, (), ("c1", "c4"), ("c1", "c4"))


@pytest.mark.parametrize("update", [
    {"target_id": "t2", "status": "reaffirm"}, {"target_id": "t9", "status": "reopen"},
    {"target_id": "t1", "status": "open"}, {"target_id": "t1", "status": "reviewed"}, {"status": "reaffirm"}, "t1"])
def test_nothing_but_a_valid_decision_reviews_a_disturbance(update):
    board = _disturbed()
    board.resolve_target("t2", "closed", "answered")  # closed, but undisturbed
    controller_decide(Caller({"target_updates": [update]}), board, {})
    controller_decide(Caller("no json"), board, {})
    assert [r["target_id"] for r in board.unreviewed_disturbances()] == ["t1"]
    assert board.reviewed_disturbances == set() and board.find_target("t2").status == "closed"


def test_a_decision_about_an_outdated_disturbance_is_refused():
    board = _disturbed()
    old = board.unreviewed_disturbances()[0]["fingerprint"]
    board.add_claim(Claim(id="c5", content="news", target_refs=["t1"]))
    assert board.review_closure(old, reopen=False, reason="") is False and board.reviewed_disturbances == set()


def test_reviews_survive_a_snapshot():
    board = _disturbed()
    assert board.review_closure(board.unreviewed_disturbances()[0]["fingerprint"], reopen=False, reason="ok")
    data = json.loads(json.dumps(board.to_dict()))
    restored = Board.from_dict(data)
    assert restored.reviewed_disturbances == board.reviewed_disturbances and restored.unreviewed_disturbances() == []
    assert restored.find_target("t1").closure_revision == 1
    for bad in (["t1"], [["t1", 1, [], []]], [["t1", True, [], [], []]], [["t9", 1, [], [], []]],
                [["t1", 1, ["c99"], [], []]], [["t1", 1, "c4", [], []]]):
        with pytest.raises(ValueError):
            Board.from_dict({**data, "reviewed_disturbances": bad})


def _contradiction(c1_contradicts=("c2",), c2_contradicts=()):
    """c1 (derived, bound to t1) and c2 (a separate fact) contradict in one direction or the other."""
    board = Board(instruction="x", metadata=ON)
    board.add_target(Target(id="t1", need="is it so", materiality="critical"))
    board.add_claim(Claim(id="c1", kind="analysis", content="derived view", target_refs=["t1"],
                          contradicts_refs=list(c1_contradicts)))
    board.add_claim(Claim(id="c2", content="a fact", contradicts_refs=list(c2_contradicts)))
    return board


@pytest.mark.parametrize("superseded", [False, True])
def test_an_inactive_contradicted_claim_no_longer_blocks_the_target(superseded):
    board = _contradiction()
    target = board.find_target("t1")
    assert "has_contradiction" in board.target_blockers(target)
    board.invalidate_claim("c2", superseded=superseded)
    assert "has_contradiction" not in board.target_blockers(target)


@pytest.mark.parametrize("superseded", [False, True])
@pytest.mark.parametrize("direction", ["c1_to_c2", "c2_to_c1"])
def test_an_inactive_claim_does_not_disturb_a_closure(direction, superseded):
    board = _contradiction(c1_contradicts=["c2"] if direction == "c1_to_c2" else [],
                           c2_contradicts=["c1"] if direction == "c2_to_c1" else [])
    board.resolve_target("t1", "closed", "answered")
    assert [r["target_id"] for r in board.reopen_candidates()] == ["t1"]
    board.invalidate_claim("c2", superseded=superseded)
    assert board.reopen_candidates() == []


def _reviewed_run(tmp_path, rounds, max_iterations=9, analysis=None):
    """Round 1 reads both documents. Round 2 closes t1 while a reconciliation is about to add c3 to it."""
    seen = []

    def answer(prompt):
        if "controller of an investigation" in prompt:
            seen.append(prompt)
            n = len(seen)
            if n == 1:
                return {"actions": [{"kind": "read", "source_id": d, "target_ids": ["t1"]} for d in ("d1", "d2")]}
            if n == 2:
                return {"target_updates": [{"target_id": "t1", "status": "closed", "reason": "answered"}],
                        "actions": [{"kind": "reconcile", "claim_ids": ["c1", "c2"]}], **rounds.get(2, {})}
            return rounds.get(n, rounds["else"])
        if "planning how to answer" in prompt:
            return {"targets": [{"need": "fee?", "materiality": "critical"}]}
        if analysis and "analytical work to close" in prompt:
            return analysis
        if "connecting extracted evidence" in prompt:
            return {"bindings": [{"claim_id": c, "target_ids": ["t1"]} for c in ("c1", "c2")]}
        return _answer(prompt)

    documents = [Document(id=f"d{i}", name=f"{i}.txt", text=f"The fee is {fee}.", size_bytes=14)
                 for i, fee in ((1, 40), (2, 50))]
    task = Task(id="t", instruction="Compare the fees.", documents=documents, deliverables=DELIVERABLES)
    result = run_loop(task, Caller(answer), config=LoopConfig(max_iterations=max_iterations), output_dir=tmp_path)
    return seen, result["board"]


CONVERGE = {"converge": True, "converge_reason": "answered"}


def _review(status):
    return {"target_updates": [{"target_id": "t1", "status": status, "reason": "considered"}], **CONVERGE}


def _kinds(board, *kinds):
    return [e.kind for e in board.events if e.kind in kinds]


def test_convergence_waits_for_one_review_of_a_disturbed_closure(tmp_path):
    seen, board = _reviewed_run(tmp_path, {2: CONVERGE, 3: _review("reaffirm"), "else": CONVERGE})
    assert len(seen) == board.iteration == 3 and board.stop_reason == "converged: answered"
    assert "CLOSURE REVIEW" in seen[2] and "new since closure: c3" in seen[2]
    assert _kinds(board, "closure_review_due", "closure_review", "closure_review_missed") == [
        "closure_review_due", "closure_review"]


def test_diminishing_returns_waits_too_and_a_reopened_question_is_pursued(tmp_path):
    seen, board = _reviewed_run(tmp_path, {
        5: {**_review("reopen"), "converge": False}, 7: {**_review("closed")}, "else": {}})
    assert "CLOSURE REVIEW" not in seen[3] and "CLOSURE REVIEW" in seen[4]
    # Reopening is progress, so the quiet rounds before it do not end the run at once.
    assert board.iteration == 7 and board.stop_reason.startswith("converged")
    assert board.find_target("t1").closure_basis == ["c1", "c2", "c3"]


@pytest.mark.parametrize("ignoring", [CONVERGE, {}, _review("closed")])
def test_a_review_that_never_comes_is_bounded_by_the_iterations(tmp_path, ignoring):
    seen, board = _reviewed_run(tmp_path, {2: ignoring, "else": ignoring}, max_iterations=6)
    assert len(seen) == board.iteration == 6
    assert len(board.unreviewed_disturbances()) == 1  # shown in every round since, decided in none
    assert board.stop_reason.startswith("max_iterations (6)")  # it did not converge, whatever was claimed
    assert board.stop_reason.endswith("unreviewed_disturbances (1)")
    if ignoring:
        assert _kinds(board, "closure_review_due", "closure_review_missed") == [
            *["closure_review_due"] * 4, "closure_review_missed"]


def test_an_undisturbed_run_gets_no_extra_round(tmp_path):
    seen, board = _reviewed_run(tmp_path, {2: {"actions": [], **CONVERGE}, "else": CONVERGE})
    assert len(seen) == 2 and board.stop_reason == "converged: answered"


ANALYSIS = {"claims": [{"kind": "analysis", "content": "The fees differ by 10.", "support_refs": ["c1", "c2"]}]}
UNDISTURBED = {2: {"actions": [], **CONVERGE}}


@pytest.fixture
def enrichment(monkeypatch):
    monkeypatch.setattr("src.loop.ANALYSIS_ENRICHMENT", True)
    monkeypatch.setattr("src.loop._ENRICHMENT_MIN_OBS", 2)


@pytest.mark.parametrize("decision", ["reaffirm", "reopen"])
def test_closures_disturbed_by_the_enrichment_are_reviewed_before_synthesis(tmp_path, enrichment, decision):
    seen, board = _reviewed_run(tmp_path, {**UNDISTURBED, 3: _review(decision), "else": _review("closed")},
                                analysis=ANALYSIS)
    assert "CLOSURE REVIEW" in seen[2] and "The fees differ by 10." in seen[2]
    assert len(seen) == board.iteration == (3 if decision == "reaffirm" else 4)
    assert board.unreviewed_disturbances() == [] and board.stop_reason == "converged: answered"
    assert _kinds(board, "analysis_enrichment_done", "closure_review_due", "closure_review", "stop") == [
        "stop", "analysis_enrichment_done", "closure_review_due", "closure_review", "stop"]


def test_an_enrichment_at_the_iteration_limit_is_not_called_convergence(tmp_path, enrichment):
    seen, board = _reviewed_run(tmp_path, {**UNDISTURBED, "else": CONVERGE}, max_iterations=2, analysis=ANALYSIS)
    assert len(seen) == 2 and _kinds(board, "closure_review_missed") == ["closure_review_missed"]
    assert board.stop_reason == "max_iterations (2); unreviewed_disturbances (1)"
    receipt = json.loads((tmp_path / "loop" / "receipt.json").read_text(encoding="utf-8"))
    assert receipt["stop_reason"] == board.stop_reason


def test_an_enrichment_that_finds_nothing_costs_no_round(tmp_path, enrichment):
    seen, board = _reviewed_run(tmp_path, {**UNDISTURBED, "else": CONVERGE}, analysis={"claims": []})
    assert len(seen) == 2 and board.stop_reason == "converged: answered"
