"""Shared contracts: model callers, documents, tasks and section indexes."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Protocol


@dataclass
class ModelResult:
    text: str
    tokens_input: int | None = None  # None when the provider did not report it
    tokens_output: int | None = None
    tokens_total: int | None = None
    usage_known: bool = False  # True only if the provider reported both counts
    model: str = ""
    latency_ms: int = 0
    finish_reason: str = "stop"
    provider_attempts: int = 1
    cost_usd: float | None = None


class ModelCaller(Protocol):
    """Completion interface. A caller that does not declare a capability does not have it."""

    supports_max_tokens: bool = False
    supports_usage_accounting: bool = False

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        ...


@dataclass
class Document:
    """A corpus document. With a ``_loader``, text is read on first access."""

    id: str
    name: str  # readable, corpus-relative posix path
    text: str = field(default="", repr=False)
    size_bytes: int = 0
    metadata: dict[str, Any] = field(default_factory=dict)
    structured: dict[str, Any] | None = None
    _loader: Callable[[], tuple[str, dict | None]] | None = field(
        default=None, repr=False, compare=False)


def _get_text(self: Document) -> str:
    loader = self._loader  # one read: another thread may finish loading meanwhile
    if loader is not None:
        self._text, self.structured = loader()
        self._loader = None
    return self._text


def _set_text(self: Document, value: str) -> None:
    self._text = value
    self._loader = None


# Attached after the dataclass is built, so that ``text`` stays an ordinary
# constructor argument with a default.
Document.text = property(_get_text, _set_text)  # type: ignore[assignment]


@dataclass
class Task:
    id: str
    instruction: str
    documents: list[Document] = field(default_factory=list)
    deliverables: dict[str, str] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class SectionRange:
    name: str
    start_char: int
    end_char: int
    level: int


@dataclass
class SectionIndex:
    sections: list[SectionRange] = field(default_factory=list)
