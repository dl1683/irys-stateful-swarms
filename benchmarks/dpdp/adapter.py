"""EvalAdapter entry point for the multi-document DPDP compliance benchmark.

Inherits custody-separated task loading, loop execution, and fail-loud
``LLMJudgeScorer`` evaluation directly from ``src.evals.LocalEvalAdapter``
with zero modifications to ``src/``.
"""
from __future__ import annotations

from pathlib import Path

from src.evals.adapters import EvalAdapter, LocalEvalAdapter

DPDP_ROOT = Path(__file__).resolve().parent


class DPDPEvalAdapter(LocalEvalAdapter):
    """Multi-document Indian DPDP Act, 2023 & Rules, 2025 benchmark adapter."""

    name = "dpdp"
    default_scorer = "llm_judge"

    def __init__(self, root: Path | None = None):
        super().__init__(Path(root) if root is not None else DPDP_ROOT)


def load_dpdp_adapter(root: Path | None = None) -> EvalAdapter:
    """Return a custody-enforced ``DPDPEvalAdapter`` instance."""
    return DPDPEvalAdapter(root=root)
