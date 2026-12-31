import json

import pytest

from src.loop.state import Board, Target
from src.loop.replay import append_snapshot_trace, load_board, replay, render


def test_board_replay(tmp_path):
    board = Board(instruction="Compare", output_dir=str(tmp_path))
    board.targets.append(Target(id="t1", need="Compare"))
    board.snapshot("seed")
    board.iteration = 1
    board.targets[0].status = "closed"
    board.snapshot("final")
    rows = replay(tmp_path / "loop")
    assert rows[1]["target_changes"] == [{"id": "t1", "from": "open", "to": "closed"}]
    assert "Iteration 1" in render(rows)


def test_trace(tmp_path):
    board = Board(instruction="Test", unmetered_calls=1)
    path = tmp_path / "trace.jsonl"
    append_snapshot_trace(board, path)
    event = json.loads(path.read_text())
    assert event["tokens"] is None
    assert event["cost_usd"] is None
    assert event["schema_version"] == 1


@pytest.mark.parametrize("content", ['{"', "null", "{}", '{"sources":[],"claims":[],"targets":[],"events":[]}'])
def test_bad_board(tmp_path, content):
    path = tmp_path / "bad.json"
    path.write_text(content)
    with pytest.raises(ValueError):
        load_board(path)


def test_invalid_reference(tmp_path):
    board = Board(instruction="Test").to_dict()
    board["claims"] = [{"id": "c1", "source_id": "missing"}]
    path = tmp_path / "board.json"
    path.write_text(json.dumps(board))
    with pytest.raises(ValueError):
        load_board(path)
