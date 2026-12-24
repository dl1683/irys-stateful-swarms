"""Regression tests for contradiction entry indexing and Signal serialization."""

from src.swarm.blackboard import Blackboard
from src.swarm.models import Entry, EntrySource, Signal, WorkerRecord, gen_entry_id, reset_id_counters


def test_staged_contradiction_entry_is_indexed_and_unique() -> None:
    reset_id_counters()
    board = Blackboard(task_instruction="Verify contradiction entry indexing")
    first = Entry(
        id=gen_entry_id(),
        type="observation",
        content="Vendor guarantees zero data retention.",
        source=EntrySource("a.md", "ZDR", "zero data retention"),
        created_by=WorkerRecord("w1", "reader", 1),
        confidence=0.85,
    )
    second = Entry(
        id=gen_entry_id(),
        type="observation",
        content="Statute mandates one-year log retention.",
        source=EntrySource("b.md", "Rule 8(3)", "minimum period of one year"),
        created_by=WorkerRecord("w2", "reader", 2),
        confidence=0.92,
        contradicts_entries=[first.id],
    )
    board.add_entry(first)
    board.add_entry(second)

    conflicts = [e for e in board.entries if e.type == "contradiction"]
    assert len(conflicts) == 1
    conflict = conflicts[0]
    assert conflict.id in board._entry_index
    assert board.find_entry(conflict.id) is conflict
    assert first.status == "disputed"
    assert second.status == "disputed"


def test_signal_to_dict_preserves_iteration_created() -> None:
    sig = Signal(
        id="s1",
        type="contradiction_resolution",
        content="Resolve conflict between e2 and e1",
        origin_entry="e2",
        priority="critical",
        status="open",
        iteration_created=3,
    )
    serialized = sig.to_dict()
    assert serialized["iteration_created"] == 3
    assert serialized["type"] == "contradiction_resolution"
