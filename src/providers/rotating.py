from __future__ import annotations

import threading

from ..models import ModelCaller, ModelResult


class RotatingCaller:
    """Cycles between multiple ModelCallers in a repeating pattern of indexes.

    It has a capability only if every caller in the cycle has it.
    """

    def __init__(self, callers: list[ModelCaller],
                 pattern: list[int] | None = None):
        self._callers = callers
        self._pattern = pattern or list(range(len(callers)))
        self._idx = 0
        self._lock = threading.Lock()
        self.supports_max_tokens = all(
            getattr(c, "supports_max_tokens", False) for c in callers)
        self.supports_usage_accounting = all(
            getattr(c, "supports_usage_accounting", False) for c in callers)

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        with self._lock:
            caller_idx = self._pattern[self._idx % len(self._pattern)]
            self._idx += 1
        return self._callers[caller_idx].complete(
            prompt, max_tokens=max_tokens, temperature=temperature,
            json_mode=json_mode,
        )
