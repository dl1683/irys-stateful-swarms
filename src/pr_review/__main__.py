"""python -m src.pr_review <pull request URL or diff file>"""
from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

from ..cli import _load_dotenv
from ..providers.gemini import GeminiCaller
from .diff import added_lines, load_diff
from .swarm import load_board, review, save_board, to_markdown


def main() -> int:
    parser = argparse.ArgumentParser(prog="pr-review-swarm")
    parser.add_argument("source", help="GitHub pull request URL or .diff file")
    parser.add_argument("--state", type=Path, default=Path(".pr-review"))
    parser.add_argument("--model", default="gemini-3.1-flash-lite")
    args = parser.parse_args()
    _load_dotenv()

    files = added_lines(load_diff(args.source))
    if not files:
        print("No added lines found. Nothing was reviewed.", file=sys.stderr)
        return 1
    key = hashlib.sha256(args.source.rstrip("/").encode()).hexdigest()[:16]
    board_path = args.state / f"{key}.json"
    board = load_board(board_path)
    report = review(files, board, GeminiCaller(model=args.model))
    print(to_markdown(report))
    if report.errors:  # keep the last complete state
        return 1
    save_board(board, board_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
