# Science QA Benchmark Harness

Multi-document quantitative Science QA benchmark for comparing a single-pass baseline against **Irys Stateful Swarms** (`src.swarm.run_swarm`), reporting **accuracy** and **token usage per task**.

## Layout & Custody

- `data/tasks.jsonl`: generation inputs only (`task_id`, `domain`, `title`, `question`, `docs`) — no gold answers or scoring metadata.
- `data/gold.jsonl`: evaluation targets (`expected` numeric value, unit, and tolerance) kept separate from generation inputs.
- `run_science_qa.py`: uses the repository's configured caller (`SWARM_WORKER_MODEL` or `--model`) and unit-aware exact numeric scoring.

## Usage

```bash
# Offline smoke test
python benchmarks/science_qa/run_science_qa.py --mock

# Live comparison (using your configured provider environment)
SWARM_WORKER_MODEL=<your-model> python benchmarks/science_qa/run_science_qa.py --mode both
```

Outputs are written to `benchmarks/science_qa/results/science_qa_summary.json` and `science_qa_answers.jsonl`.
