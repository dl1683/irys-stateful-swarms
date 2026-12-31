# Science QA Benchmark Harness

Multi-document quantitative Science QA benchmark wired into the unified `EvalAdapter` (`src/evals/adapters.py`) and `src/loop/` runner, reporting **accuracy** and **token usage per task**.

## Layout & Custody

- `data/tasks.jsonl`: generation inputs only (`task_id`, `domain`, `title`, `question`, `docs`) — no gold answers or scoring metadata.
- `data/gold.jsonl`: evaluation targets (`expected` numeric value, unit, and tolerance) kept separate in `EvalTask.judge_data`.
- `ScienceQAEvalAdapter` (`src/evals/adapters.py`, `get_eval_adapter("science_qa", ...)`): subclasses `LoopEvalAdapter` (`src/loop/`) and scores via unit-aware exact numeric parsing (`ScoreResult`).

## Usage

```bash
# Offline smoke test
python benchmarks/science_qa/run_science_qa.py --mock

# Live comparison (using your configured provider environment)
SWARM_WORKER_MODEL=<your-model> python benchmarks/science_qa/run_science_qa.py --mode both
```

Outputs are written to `benchmarks/science_qa/results/science_qa_summary.json` and `science_qa_answers.jsonl`.
