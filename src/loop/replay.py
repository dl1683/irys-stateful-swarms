"""Offline inspection of persisted loop boards and local diagnostic traces."""
import json
from pathlib import Path


def load_board(path):
    from .state import Board

    try:
        data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict) or not all(k in data for k in ("sources", "claims", "targets", "events")):
            raise ValueError("expected a loop board snapshot")
        return Board.from_dict(data)
    except (OSError, ValueError, TypeError, KeyError) as exc:
        raise ValueError(f"{path}: {exc}") from exc


def summarize(board):
    return {
        "iteration": board.iteration,
        "claims": len(board.claims),
        "targets": {status: sum(t.status == status for t in board.targets)
                    for status in ("open", "closed", "waived", "blocked")},
        "sources": len(board.sources),
        "tokens": board.total_tokens_used if board.usage_known else None,
        "cost_usd": board.cost_usd if board.usage_known else None,
        "stop_reason": board.stop_reason,
    }


def replay(path):
    path = Path(path)
    files = list(path.glob("board_iter_*.json")) if path.is_dir() else [path]
    if not files:
        raise ValueError("No loop board snapshots found")
    boards = [(p, load_board(p)) for p in files]
    def order(pair):
        p, board = pair
        phase = 0 if p.stem.endswith("_seed") else 2 if p.stem.endswith("_final") else 1
        return board.iteration, phase, p.name
    boards.sort(key=order)
    rows = []
    previous_claims = set()
    previous_targets = {}
    for path, board in boards:
        claims = {c.id for c in board.claims}
        targets = {t.id: t.status for t in board.targets}
        row = summarize(board)
        row.update(file=path.name, claims_added=len(claims - previous_claims),
                   target_changes=[{"id": k, "from": previous_targets.get(k), "to": v}
                                   for k, v in sorted(targets.items())
                                   if previous_targets.get(k) != v])
        rows.append(row)
        previous_claims, previous_targets = claims, targets
    return rows


def render(rows):
    lines = ["Offline loop replay"]
    for row in rows:
        lines.append(f"Iteration {row['iteration']} [{row['file']}]")
        lines.append(f"  Claims {row['claims']} (+{row['claims_added']}); targets {row['targets']}")
        lines.append(f"  Tokens {row['tokens']}; cost USD {row['cost_usd']}; sources {row['sources']}")
        if row["stop_reason"]:
            lines.append(f"  Stop: {row['stop_reason']}")
    return "\n".join(lines)


def append_snapshot_trace(board, path):
    """Append a local snapshot summary. No model calls or changes to board state."""
    event = {"schema_version": 1, **summarize(board),
             "events": len(board.events)}
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(event, sort_keys=True, allow_nan=False) + "\n")
