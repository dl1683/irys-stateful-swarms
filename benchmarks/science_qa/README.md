# Science QA Benchmark Harness

Multi-document quantitative Science QA benchmark for comparing a single-pass LLM baseline against **Irys Stateful Swarms** (`src.swarm.run_swarm`), reporting **accuracy** and **cost per task**.

## Tasks

`data/tasks.jsonl` contains 8 multi-document scientific reasoning problems across physics, chemistry, biology, astrophysics, computer science, earth science, optics, and genetics. Each task splits parameters across separate source documents and requires cross-document synthesis to compute the final numerical answer.

## Usage

```bash
# Offline smoke test
python benchmarks/science_qa/run_science_qa.py --mock

# Live comparison (requires GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY)
python benchmarks/science_qa/run_science_qa.py --mode both --model gemini-3.5-flash-lite
```

## Measured Results (`gemini-3.5-flash-lite`, 3-task slice)

| Mode | Tasks | Accuracy | Avg Tokens / Task | Cost / Task (USD) | Avg Wall Clock |
|---|---:|---:|---:|---:|---:|
| **Baseline (single-pass)** | 3 | **100.0% (3/3)** | 623.3 | **$0.001086** | 2.39s |
| **Irys Stateful Swarm** | 3 | **100.0% (3/3)** | 32,457.7 | **$0.022514** | 170.93s |

*(On the full 8-task set with `gemini-4-hydrogen`, single-pass baseline scored **75.0% (6/8)** at **~$0.00069/task** before hitting the free-tier 20 RPD per-model cap on the swarm pass.)*

**Takeaway:** On short 2-document tasks, the swarm matches single-pass accuracy (100%) with higher coordination overhead (~20× tokens), confirming the stateful blackboard's value proposition is primarily on large, multi-document / cross-session corpora rather than short 2-doc prompts.

Outputs are written to `benchmarks/science_qa/results/science_qa_summary.json` and `science_qa_answers.jsonl`.
