# Numeric Verification Benchmark

Standalone, zero-LLM-cost benchmark for deterministic numerical parsing, sign conservation, monetary scale normalization, and arithmetic verification in `src/swarm/verification.py` and `src/loop/actions.py`.

## Directory Layout

- `data/cases.jsonl` — 57 ground-truth evaluation cases across 14 categories and 6 code surfaces.
- `run_numeric_eval.py` — Benchmark runner supporting multi-repetition latency measurement (`--warmups`, `--reps`).
- `compare_runs.py` — Compares baseline and modified JSON outputs, computing regressions and improvements.
- `results/baseline_df49048.json` — Raw baseline output from clean upstream commit `df4904836f9132288ecc110192798d59ab00f943`.
- `results/modified_local.json` — Raw output from the modified implementation.

## Dataset Format

Each line in `data/cases.jsonl` is a JSON object with:

- `id`: Unique case identifier.
- `category`: One of 14 numerical/verification categories (e.g., `negative_monetary`, `accounting_notation`, `decimal_precision`, `kmb_normalization`, `sign_mismatch`, `division_by_zero`, `hexadecimal`).
- `surface`: Target function under test (`verify_deterministic`, `value_survives_in_text`, `verify_calculation_expression`, `normalize_expression`, `digits_conserved`, or `run_verify`).
- `input`: Function-specific inputs. For `run_verify`, a deterministic `FakeCaller` supplies `llm_verdict` to test whether the deterministic arithmetic gate overrides permissive LLM approvals.
- `expected`: Independently specified ground-truth outcome (`true`, `false`, `null`, or exact normalized expression string).
- `rationale`: Explanation of the expected outcome.

## Reproducing Baseline vs. Modified Runs

Run from the repository root (`irys-stateful-swarms/`):

```powershell
# 1. Baseline (clean upstream commit df49048)
git worktree add --detach ../irys-baseline df49048
python benchmarks/numeric_verification/run_numeric_eval.py `
  --repo-root ../irys-baseline `
  --out benchmarks/numeric_verification/results/baseline_df49048.json `
  --warmups 2 --reps 20
git worktree remove ../irys-baseline

# 2. Modified working tree
python benchmarks/numeric_verification/run_numeric_eval.py `
  --repo-root . `
  --out benchmarks/numeric_verification/results/modified_local.json `
  --warmups 2 --reps 20

# 3. Compare results
python benchmarks/numeric_verification/compare_runs.py `
  --baseline benchmarks/numeric_verification/results/baseline_df49048.json `
  --modified benchmarks/numeric_verification/results/modified_local.json
```

## Interpreting the Output

- `accuracy`: Fraction of all 57 cases where `actual == expected` and no exception occurred.
- `binary_confusion` (`tp`, `fp`, `tn`, `fn`), `precision`, `recall`, `false_acceptance_rate` (`FP / (FP + TN)`), `false_rejection_rate` (`FN / (FN + TP)`): Computed strictly over the 47 boolean-expected cases; non-binary (`null` and normalized-string) cases are tracked in `accuracy` and `by_category` without polluting binary confusion metrics.
- `latency_stats`: Suite-level mean, median, standard deviation, min, max, and per-case mean across `--reps` timed runs after `--warmups` warmup passes.
- `regression_count`: Cases that passed in the baseline and failed in the modified run.
- `improvement_count`: Cases that failed in the baseline and passed in the modified run.
