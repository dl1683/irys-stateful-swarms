"""LLM call helpers for the loop — one place for call mechanics.

Every call goes through call_json/call_text so usage is always tracked on
the board and every call is visible in the event log.
"""
from __future__ import annotations

import json
import re
from typing import Any

from .state import Board


def _call(caller, board: Board, prompt: str, *, kind: str, max_tokens: int | None,
          temperature: float, json_mode: bool):
    """One accounted, logged call. Without max_tokens the run's default applies."""
    result = caller.complete(
        prompt, max_tokens=max_tokens or board.max_output_tokens,
        temperature=temperature, json_mode=json_mode,
    )
    known = board.record_usage(result)
    tokens_in = result.tokens_input if known else None
    tokens_out = result.tokens_output if known else None
    parsed = parse_json(result.text) if json_mode else None
    detail = {
        "finish_reason": getattr(result, "finish_reason", "stop") or "stop",
        "provider_attempts": getattr(result, "provider_attempts", 1) or 1,
        "usage_known": known,
    }
    if json_mode:
        detail["parsed"] = parsed is not None
    board.log(
        kind,
        f"{kind} call ({result.model}, "
        + (f"{tokens_in + tokens_out} tok)" if known else "usage not reported)"),
        detail=detail, model=result.model,
        tokens=tokens_in + tokens_out if known else 0,
        tokens_in=tokens_in or 0, tokens_out=tokens_out or 0,
    )
    return parsed if json_mode else result.text


def call_json(caller, board: Board, prompt: str, *, kind: str,
              max_tokens: int | None = None, temperature: float = 0.1) -> Any:
    """Call the model expecting JSON. Returns parsed object or None."""
    return _call(caller, board, prompt, kind=kind, max_tokens=max_tokens,
                 temperature=temperature, json_mode=True)


def call_text(caller, board: Board, prompt: str, *, kind: str,
              max_tokens: int = 16384, temperature: float = 0.2) -> str:
    """Call the model expecting prose. Returns text ('' on failure)."""
    return _call(caller, board, prompt, kind=kind, max_tokens=max_tokens,
                 temperature=temperature, json_mode=False)


def parse_json(text: str) -> Any:
    """Robustly parse JSON from model output (fences, preambles, trailing junk)."""
    if not text:
        return None
    text = text.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    # First balanced object or array
    for open_ch, close_ch in (("{", "}"), ("[", "]")):
        start = text.find(open_ch)
        if start == -1:
            continue
        depth = 0
        in_str = False
        escape = False
        for i in range(start, len(text)):
            ch = text[i]
            if escape:
                escape = False
                continue
            if ch == "\\":
                escape = True
                continue
            if ch == '"':
                in_str = not in_str
                continue
            if in_str:
                continue
            if ch == open_ch:
                depth += 1
            elif ch == close_ch:
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(text[start:i + 1])
                    except json.JSONDecodeError:
                        break
    return None
