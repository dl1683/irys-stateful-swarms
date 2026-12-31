"""Model callers, chosen by spec, and optional operator-supplied pricing."""
from __future__ import annotations

import json
import os
import re
from functools import lru_cache
from pathlib import Path

from ..models import ModelCaller
from .budget import _amount, within_daily_cap

CLI_SPECS = ("codex-cli", "gemini-cli", "claude-cli")


def make_caller(spec: str, *, api_key: str | None = None, **kwargs) -> ModelCaller:
    """Build a caller from ``<cli>[:model]``, ``<provider>:<model>`` or a model name.

    CLI specs are resolved first: their names begin like model names do. With
    IRYS_DAILY_USD_CAP set, API callers are held to that cap (see ``budget``);
    a CLI runs on its own login and is not metered.
    """
    spec = (spec or "").strip()
    head, _, model = spec.partition(":")
    if head in CLI_SPECS:
        from .cli_login import CLILoginCaller
        if api_key is not None:
            raise ValueError(f"{head} uses the CLI's own login; it takes no API key")
        return CLILoginCaller(head, model.strip() or None, **kwargs)

    provider = head if model and head in ("anthropic", "openai", "gemini") else None
    if provider is None:
        model = spec
        if model.startswith("claude-"):
            provider = "anthropic"
        elif re.match(r"gpt-|o\d", model):
            provider = "openai"
        elif model.startswith("gemini-"):
            provider = "gemini"
    if provider == "anthropic":
        from .anthropic import AnthropicCaller
        return within_daily_cap(AnthropicCaller(model, api_key=api_key, **kwargs))
    if provider == "openai":
        from .openai import OpenAICaller
        return within_daily_cap(OpenAICaller(model, api_key=api_key, **kwargs))
    if provider == "gemini":
        from .gemini import GeminiCaller
        return within_daily_cap(GeminiCaller(model, api_key=api_key, **kwargs))
    raise ValueError(
        f"unknown model spec {spec!r}: use <provider>:<model> with provider anthropic, "
        f"openai or gemini, or one of {', '.join(CLI_SPECS)}")


def load_pricing_table() -> dict[str, tuple[float, float]]:
    """USD per million (input, output) tokens, from the JSON file IRYS_PRICING_FILE.

    Each entry is ``"model": [input, output]`` or
    ``"model": {"input": ..., "output": ...}``. Empty if the variable is unset.
    """
    path = os.getenv("IRYS_PRICING_FILE", "").strip()
    return dict(_read_pricing(path, Path(path).stat().st_mtime_ns)) if path else {}


@lru_cache(maxsize=4)
def _read_pricing(path: str, _mtime_ns: int) -> dict[str, tuple[float, float]]:
    data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("IRYS_PRICING_FILE must contain a JSON object")
    table = {}
    for model, entry in data.items():
        try:
            if isinstance(entry, dict):
                entry = (entry["input"], entry["output"])
            if not isinstance(entry, (list, tuple)):  # "00" would unpack into two free rates
                raise ValueError("not a pair of rates")
            price_in, price_out = entry
            table[model] = (_amount(price_in), _amount(price_out))
        except (KeyError, ValueError) as exc:
            raise ValueError(f"IRYS_PRICING_FILE: bad entry for {model!r}") from exc
    return table


def estimate_cost_usd(model: str, tokens_in: int | None, tokens_out: int | None) -> float | None:
    """Cost of a call, or None if its price or its usage is not known."""
    price = load_pricing_table().get(model)
    if price is None or tokens_in is None or tokens_out is None:
        return None
    return (tokens_in * price[0] + tokens_out * price[1]) / 1_000_000
