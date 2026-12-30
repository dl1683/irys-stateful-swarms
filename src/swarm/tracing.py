"""JSONL trace events. Callers supply measured values and configured estimates."""
import json
from pathlib import Path


def append_trace(path, event):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(event, sort_keys=True, allow_nan=False) + "\n")


def iteration_event(iteration, before_entries, after_entries, before_signals, after_signals, workers):
    transitions = [{"id": key, "from": before_signals.get(key), "to": value}
                   for key, value in sorted(after_signals.items())
                   if before_signals.get(key) != value]
    return {"schema_version": 1, "iteration": iteration,
            "entries_added": len(set(after_entries) - set(before_entries)),
            "signal_transitions": transitions,
            "stalled": not (set(after_entries) - set(before_entries)) and any(v == "open" for v in after_signals.values()),
            "workers": workers,
            "tokens": sum(w.get("tokens", 0) for w in workers),
            "estimated_cost_usd": (sum(w["estimated_cost_usd"] for w in workers) if all(w.get("estimated_cost_usd") is not None for w in workers) else None)}

def worker_metrics(worker):
    import os
    def rate(name):
        return float(os.environ.get(name, "0"))
    cost = (worker.tokens_input * rate("SWARM_INPUT_USD_PER_MILLION")
            + worker.tokens_output * rate("SWARM_OUTPUT_USD_PER_MILLION")) / 1_000_000
    return {"id": worker.worker_id, "model": worker.model,
            "latency_ms": getattr(worker, "latency_ms", None),
            "input_tokens": worker.tokens_input, "output_tokens": worker.tokens_output,
            "tokens": worker.tokens_used,
            "estimated_cost_usd": cost if "SWARM_INPUT_USD_PER_MILLION" in os.environ
            and "SWARM_OUTPUT_USD_PER_MILLION" in os.environ else None}

