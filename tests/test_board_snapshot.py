"""Board snapshots: round trip, migration of older schemas, rejection."""
import json
import tempfile
from pathlib import Path

import pytest

from src.loop.state import SCHEMA_VERSION, Board, Claim, Event, Source, Target


def _make_board() -> Board:
    """Build a board with representative entities of every type."""
    b = Board(instruction="analyze the contract", metadata={"task_id": "t42"})
    b.add_source(Source(id="s1", name="contract.pdf", path="/docs/contract.pdf",
                        kind="document", size_bytes=50000, read_status="read",
                        relevance="definite", relevance_reason="primary doc"))
    b.add_source(Source(id="s2", name="addendum.docx", path="/docs/addendum.docx",
                        kind="document", size_bytes=12000, read_status="unread",
                        relevance="likely"))
    b.add_target(Target(id="t1", need="identify key obligations",
                        materiality="critical", claim_refs=["c1", "c2"],
                        created_iteration=1, proposed_by="seed"))
    b.add_target(Target(id="t2", need="compare pricing terms",
                        materiality="high", status="closed", reason="covered",
                        claim_refs=["c3"], resolved_iteration=3,
                        closure_basis=["c3"]))
    b.add_claim(Claim(id="c1", kind="observation", content="payment due in 30 days",
                      source_id="s1", source_doc="contract.pdf", source_section="Section 4",
                      evidence="Net 30 terms", source_span=(1200, 1350),
                      target_refs=["t1"], confidence=0.9, iteration=1,
                      created_by="read"))
    b.add_claim(Claim(id="c2", kind="analysis", content="payment terms are standard",
                      support_refs=["c1"], target_refs=["t1"],
                      confidence=0.8, iteration=2, created_by="analyze"))
    b.add_claim(Claim(id="c3", kind="observation", content="price is $100/unit",
                      source_id="s1", source_doc="contract.pdf", source_section="Section 2",
                      target_refs=["t2"], confidence=0.95, iteration=1,
                      created_by="read", verified=True))
    b.iteration = 4
    b.total_tokens_used = 150000
    b.tokens_input = 120000
    b.tokens_output = 30000
    b.token_budget = 500000
    b.cost_by_model = {"m1": {"input": 100000, "output": 25000, "total": 125000, "calls": 8}}
    b.log("controller", "iter 4: decided", detail={"actions": ["read"]})
    b.log("action_summary", "iter 4: 2 claims", detail={"claims": 2})
    return b


# --- from_dict roundtrip tests ---

class TestTargetFromDict:
    def test_roundtrip(self):
        t = Target(id="t1", need="Q", materiality="high", status="closed",
                   reason="done", claim_refs=["c1", "c2"],
                   created_iteration=1, resolved_iteration=3,
                   proposed_by="seed", closure_basis=["c1"])
        t2 = Target.from_dict(t.to_dict())
        assert t2.id == "t1"
        assert t2.need == "Q"
        assert t2.materiality == "high"
        assert t2.status == "closed"
        assert t2.resolved_iteration == 3
        assert t2.closure_basis == ["c1"]

    def test_defaults(self):
        t = Target.from_dict({})
        assert t.status == "open"
        assert t.materiality == "medium"
        assert t.resolved_iteration is None


class TestSourceFromDict:
    def test_roundtrip(self):
        s = Source(id="s1", name="doc.pdf", path="/tmp/doc.pdf",
                   kind="document", size_bytes=5000,
                   read_status="read", relevance="definite",
                   relevance_reason="primary")
        s2 = Source.from_dict(s.to_dict())
        assert s2.id == "s1"
        assert s2.size_bytes == 5000
        assert s2.read_status == "read"
        assert s2._doc is None
        assert s2._section_index is None

    def test_defaults(self):
        s = Source.from_dict({})
        assert s.kind == "document"
        assert s.read_status == "unread"
        assert s.relevance == "unknown"


class TestEventFromDict:
    def test_roundtrip(self):
        e = Event(iteration=3, kind="controller", summary="decided",
                  detail={"actions": ["read"]}, model="m1",
                  tokens=500, tokens_in=400, tokens_out=100)
        e2 = Event.from_dict(e.to_dict())
        assert e2.iteration == 3
        assert e2.kind == "controller"
        assert e2.detail == {"actions": ["read"]}
        assert e2.tokens_in == 400

    def test_defaults(self):
        e = Event.from_dict({})
        assert e.kind == ""
        assert e.tokens == 0


# --- Board.from_dict tests ---

class TestBoardFromSnapshot:
    def test_full_roundtrip(self):
        """All entities survive a to_dict→from_dict cycle."""
        orig = _make_board()
        data = orig.to_dict()
        restored = Board.from_dict(data)

        assert restored.instruction == orig.instruction
        assert restored.metadata == orig.metadata
        assert restored.iteration == orig.iteration
        assert restored.total_tokens_used == orig.total_tokens_used
        assert restored.tokens_input == orig.tokens_input
        assert restored.tokens_output == orig.tokens_output
        assert restored.token_budget == orig.token_budget
        assert restored.cost_by_model == orig.cost_by_model
        assert len(restored.sources) == len(orig.sources)
        assert len(restored.claims) == len(orig.claims)
        assert len(restored.targets) == len(orig.targets)
        assert len(restored.events) == len(orig.events)

    def test_indices_rebuilt(self):
        """Runtime indices work after restore."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data)

        assert b.find_claim("c1") is not None
        assert b.find_claim("c1").content == "payment due in 30 days"
        assert b.find_target("t1") is not None
        assert b.find_target("t1").need == "identify key obligations"
        assert b.find_source("s1") is not None

    def test_counters_reconstructed(self):
        """ID counters pick up after the highest existing ID."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data)

        assert b._claim_counter == 3
        assert b._target_counter == 2

        new_claim = Claim(kind="analysis", content="unique new insight")
        b.add_claim(new_claim)
        assert new_claim.id == "c4"

        new_target = Target(need="new question")
        b.add_target(new_target)
        assert new_target.id == "t3"

    def test_dedup_preserved(self):
        """Content dedup index rebuilt — duplicates rejected after restore."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data)

        dup = Claim(kind="observation", content="payment due in 30 days",
                    source_id="s1", source_doc="contract.pdf", source_span=(1200, 1350))
        assert b.add_claim(dup) is False

    def test_metadata_override(self):
        """metadata_override replaces snapshot metadata."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data, metadata_override={"new_key": "val"})
        assert b.metadata == {"new_key": "val"}

    @pytest.mark.parametrize("part, key, error", [
        ("claims", "target_refs", "missing target"), ("claims", "support_refs", "missing claim"),
        ("claims", "contradicts_refs", "missing claim"), ("targets", "claim_refs", "missing claim"),
        ("targets", "closure_basis", "missing claim")])
    def test_dangling_reference_rejected_by_default(self, part, key, error):
        data = _make_board().to_dict()
        data[part][0][key] = ["nonexistent"]
        with pytest.raises(ValueError, match=error):
            Board.from_dict(data)
        assert len(Board.from_dict(data, strict=False).claims) == 3  # only on request

    def test_missing_source_rejected_by_default(self):
        data = _make_board().to_dict()
        data["claims"][0]["source_id"] = "s_nonexistent"
        with pytest.raises(ValueError, match="missing source"):
            Board.from_dict(data)
        data = _make_board().to_dict()
        data["observations"] = [{"id": "obs1", "source_id": "s_nonexistent"}]
        with pytest.raises(ValueError, match="missing source"):
            Board.from_dict(data)

    @pytest.mark.parametrize("strict", [True, False])
    @pytest.mark.parametrize("part", ["claims", "sources", "targets", "observations"])
    def test_empty_and_duplicate_ids_rejected(self, part, strict):
        board = _make_board()
        for _ in range(2):
            board.add_observation({"server": "s"})
        data = board.to_dict()
        Board.from_dict(data, strict=strict)
        first = data[part][0]["id"]
        for bad, error in ((first, "twice"), ("", "without an id"), (" ", "without an id"), (None, "without an id")):
            data[part][1]["id"] = bad
            with pytest.raises(ValueError, match=error):
                Board.from_dict(data, strict=strict)

    @pytest.mark.parametrize("verified", [None, True, False])
    def test_verdict_survives(self, verified):
        data = _make_board().to_dict()
        data["claims"][0]["verified"] = verified
        assert Board.from_dict(data).claims[0].verified is verified

    @pytest.mark.parametrize("verified", [0, 1, 0.0, "false", "", []])
    def test_verdict_that_is_not_a_boolean_rejected(self, verified):
        data = _make_board().to_dict()
        data["claims"][0]["verified"] = verified
        with pytest.raises(ValueError, match="corrupt"):
            Board.from_dict(data)

    def test_json_roundtrip(self):
        """Snapshot survives JSON serialization (the real persistence path)."""
        orig = _make_board()
        data = orig.to_dict()
        json_str = json.dumps(data, indent=2, default=str)
        loaded = json.loads(json_str)
        b = Board.from_dict(loaded, strict=True)
        assert len(b.claims) == 3
        assert b.find_claim("c1").source_span == (1200, 1350)

    def test_file_roundtrip(self):
        """Full file write→read→restore cycle."""
        orig = _make_board()
        with tempfile.TemporaryDirectory() as td:
            orig.output_dir = td
            orig.snapshot("test")
            path = Path(td) / "loop" / f"board_iter_{orig.iteration}_test.json"
            assert path.exists()
            data = json.loads(path.read_text(encoding="utf-8"))
            assert data["schema_version"] == SCHEMA_VERSION
            assert data["metadata"] == {"task_id": "t42"}
            b = Board.from_dict(data, strict=True, output_dir=td)
            assert b.output_dir == td
            assert len(b.claims) == 3

    def test_schema_v1_compat(self):
        """Snapshots without schema_version or events still load."""
        data = {
            "instruction": "old task",
            "iteration": 2,
            "stop_reason": "",
            "sources": [],
            "claims": [],
            "targets": [],
            "obligations": [],
            "units": [],
            "total_tokens_used": 1000,
            "tokens_input": 800,
            "tokens_output": 200,
            "token_budget": 100000,
            "cost_by_model": {},
        }
        b = Board.from_dict(data)
        assert b.instruction == "old task"
        assert b.iteration == 2
        assert len(b.events) == 0
        assert b.metadata == {}

    def test_bind_claim_works_after_restore(self):
        """bind_claim uses restored indices correctly."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data)
        new_claim = Claim(kind="observation", content="unique finding xyz")
        b.add_claim(new_claim)
        changed = b.bind_claim(new_claim.id, ["t1"])
        assert changed is True
        assert new_claim.id in b.find_target("t1").claim_refs

    def test_resolve_target_works_after_restore(self):
        """resolve_target uses restored indices correctly."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data)
        assert b.resolve_target("t1", "closed", "fully answered") is True
        assert b.find_target("t1").status == "closed"

    def test_events_restored(self):
        """Events roundtrip through snapshot."""
        orig = _make_board()
        data = orig.to_dict()
        b = Board.from_dict(data)
        assert len(b.events) == 2
        assert b.events[0].kind == "controller"
        assert b.events[1].kind == "action_summary"

    @pytest.mark.parametrize("data", [{}, {"schema_version": 1}, {"instruction": "x"}])
    def test_empty_snapshot_rejected(self, data):
        with pytest.raises(ValueError, match="corrupt board snapshot: no "):
            Board.from_dict(data)

    def test_web_text_and_observations_survive(self):
        """Neither exists anywhere but on the board."""
        b = Board(instruction="x")
        b.add_source(Source(id="web_1", name="https://a.example/", kind="web", title="A",
                            requested_url="https://short.example/", web_text="page text"))
        b.add_observation({"server": "s", "name": "n", "ok": True, "arguments": {}})
        r = Board.from_dict(json.loads(json.dumps(b.to_dict())))
        web = r.find_source("web_1")
        assert (web.text(), web.title, web.requested_url) == ("page text", "A", "https://short.example/")
        assert r.observations == b.observations


class TestMigration:
    def _v2(self):
        data = _make_board().to_dict()
        for claim in data["claims"]:
            del claim["source_id"]
        for key in ("observations", "unmetered_calls", "cost_usd"):
            del data[key]
        return {**data, "schema_version": 2,
                "metadata": {"task_id": "t42", "contract_enabled": True},
                "obligations": [{"id": "o1", "text": "list all terms"}],
                "units": [{"id": "u1", "name": "net 30", "obligation_ref": "o1"}]}

    def test_v2_claims_gain_source_ids_and_lose_the_contract_plane(self):
        data = self._v2()
        b = Board.from_dict(data, strict=True)
        assert b.find_claim("c1").source_id == "s1"
        assert b.find_claim("c2").source_id is None  # derived, had no source
        assert b.source_of(b.find_claim("c1")).name == "contract.pdf"
        assert b.metadata == {"task_id": "t42"}
        assert b.cost_usd is None  # unknown, not free
        out = b.to_dict()
        assert out["schema_version"] == SCHEMA_VERSION
        assert "obligations" not in out and "units" not in out
        assert "obligations" in data  # the input is not modified

    def test_v2_ambiguous_name_stays_unresolved(self):
        """Two sources of one name: guessing would attach the wrong evidence."""
        data = self._v2()
        data["sources"][1]["name"] = "contract.pdf"
        b = Board.from_dict(data)
        claim = b.find_claim("c1")
        assert claim.source_id is None and b.source_of(claim) is None

    @pytest.mark.parametrize("version", [SCHEMA_VERSION + 1, 0, "2", None, 2.0])
    def test_unknown_version_rejected(self, version):
        with pytest.raises(ValueError, match="schema"):
            Board.from_dict({**_make_board().to_dict(), "schema_version": version})

    @pytest.mark.parametrize("change", [
        {"claims": "x"}, {"sources": [1]}, {"iteration": "many"}, {"token_budget": None}])
    def test_corrupt_payload_rejected(self, change):
        with pytest.raises(ValueError, match="corrupt"):
            Board.from_dict({**_make_board().to_dict(), **change})

    @pytest.mark.parametrize("strict", [True, False])
    @pytest.mark.parametrize("change", [
        *({"instruction": v} for v in (None, 5, ["x"], {"a": 1})),
        *({"cost_usd": v} for v in (True, False, float("nan"), float("inf"), -float("inf"), "1.5", 10 ** 400)),
        *({"cost_by_model": {"m1": {"input": v}}} for v in (True, float("nan"), float("inf")))])
    def test_instruction_and_costs_are_not_coerced(self, change, strict):
        with pytest.raises(ValueError, match="corrupt"):
            Board.from_dict({**_make_board().to_dict(), **change}, strict=strict)

    @pytest.mark.parametrize("cost", [None, 0, 1.25])
    def test_valid_cost_survives(self, cost):
        assert Board.from_dict({**_make_board().to_dict(), "cost_usd": cost}).cost_usd == cost

    @pytest.mark.parametrize("source_id", ["", "   "])
    def test_empty_source_id_rejected(self, source_id):
        data = _make_board().to_dict()
        data["claims"][0]["source_id"] = source_id
        with pytest.raises(ValueError, match="corrupt.*source_id"):
            Board.from_dict(data)

    def test_missing_part_and_non_object_rejected(self):
        data = _make_board().to_dict()
        del data["claims"]
        for bad in (data, [], None):
            with pytest.raises(ValueError, match="corrupt"):
                Board.from_dict(bad)
