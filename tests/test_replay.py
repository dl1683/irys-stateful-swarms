import json
import subprocess
import sys

import pytest

from src.swarm.replay import inspect_snapshots, load_snapshot, render
from src.swarm.tracing import append_trace, iteration_event


def snapshot(iteration=1):
    return dict(iteration=iteration, documents=[dict(id="d1", name="contract.pdf", read_status="fully_read")],
                entries=[dict(id="e1", source=dict(document="contract.pdf"))],
                signals=[dict(id="s1", status="open", priority="critical")],
                total_tokens_used=10, token_budget=100)


def test_progression(tmp_path):
    first = snapshot()
    second = snapshot(2)
    second["signals"][0]["status"] = "addressed"
    for i, data in enumerate((first, second), 1):
        (tmp_path / f"blackboard_iter_{i}.json").write_text(json.dumps(data))
    rows = inspect_snapshots(tmp_path)
    assert rows[1]["signals"] == [dict(id="s1", **{"from": "open", "to": "addressed"})]
    assert not rows[1]["stalled"]
    assert "Iteration 2" in render(rows)


def test_stall_and_mismatch(tmp_path):
    data = snapshot()
    data["entries"][0]["source"]["document"] = "missing.pdf"
    for i in (1, 2):
        data["iteration"] = i
        (tmp_path / f"blackboard_iter_{i}.json").write_text(json.dumps(data))
    rows = inspect_snapshots(tmp_path)
    assert rows[1]["stalled"]
    assert rows[0]["provenance_mismatches"] == ["e1"]
    assert not rows[0]["deterministic_gate"]


@pytest.mark.parametrize("content", ['{"', "null", "{}", '{"iteration":1,"documents":[null],"entries":[],"signals":[]}'])
def test_invalid(tmp_path, content):
    path = tmp_path / "bad.json"
    path.write_text(content)
    with pytest.raises(ValueError):
        load_snapshot(path)


def test_empty_directory(tmp_path):
    with pytest.raises(ValueError):
        inspect_snapshots(tmp_path)


def test_trace_jsonl(tmp_path):
    event = iteration_event(2, ["e1"], ["e1", "e2"], {"s1": "open"},
                            {"s1": "addressed"}, [{"tokens": 20, "estimated_cost_usd": 0.1}])
    path = tmp_path / "trace.jsonl"
    append_trace(path, event)
    append_trace(path, event)
    assert len(path.read_text().splitlines()) == 2
    assert event["entries_added"] == 1
    assert event["estimated_cost_usd"] == 0.1


def test_cli(tmp_path):
    path = tmp_path / "snapshot.json"
    path.write_text(json.dumps(snapshot()))
    result = subprocess.run([sys.executable, "-m", "src.cli", "replay", str(path)],
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert "Iteration 1" in result.stdout
