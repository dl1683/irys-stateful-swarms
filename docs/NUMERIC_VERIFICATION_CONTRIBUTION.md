# Deterministic Numeric and Calculation Verification Improvements

## 1. Executive Summary

This document details an upstream contribution to `dl1683/irys-stateful-swarms` addressing deterministic numerical parsing, sign conservation, monetary scale normalization, and arithmetic verification in `src/swarm/verification.py` and `src/loop/actions.py`.

On a 57-case ground-truth numerical verification corpus (`benchmarks/numeric_verification/data/cases.jsonl`) comparing clean upstream `df49048` against the modified implementation under identical conditions (Python 3.14.7, 2 warmups, 20 timed repetitions):

- **Accuracy**: `56.14%` (`32/57`) -> **`100.00%` (`57/57`)**
- **False Acceptance Rate (47 binary cases)**: `66.67%` (`14` FP) -> **`0.00%` (`0` FP)**
- **False Rejection Rate (47 binary cases)**: `30.77%` (`8` FN) -> **`0.00%` (`0` FN)**
- **Improvements / Regressions**: **`25` improvements, `0` regressions**
- **Targeted pytest suite**: **`62 passed`** in `0.34s`

---

## 2. Project Background

`irys-stateful-swarms` implements two Python document-analysis architectures over shared blackboard state:

1. **Traditional Swarm (`src/swarm/`)**: A 20-step phase-ordered pipeline (`run_swarm` in `src/swarm/__init__.py`) using `Blackboard` (`DocumentStatus`, `Entry`, `Signal`) with deterministic completeness verification in `src/swarm/verification.py`.
2. **Convergence-Driven Loop (`src/loop/`)**: A target-closing control loop (`run_loop` in `src/loop/__init__.py`) using `Board` (`Source`, `Claim`, `Target`, `Obligation`/`Unit`) where extracted claims pass deterministic quote and digit-conservation gates in `src/loop/actions.py` (`_ingest_claims`) and are later verified in `_run_verify`.

Before this contribution, `src/swarm/verification.py` already provided `DOLLAR_PATTERN`, `normalize_dollar`, `verify_deterministic`, `value_survives_in_text`, and `verify_calculation_expression` (used by `src/swarm/derived_work.py` and synthesis verification), and `src/loop/actions.py` already enforced `_digits_conserved` during `_ingest_claims`. However, `FAILURE_ANALYSIS.md` documented that numerical precision was a primary failure mode (0% pass rate on tasks expecting negative values, and 100% of OfficeQA Pro failures being numeric).

---

## 3. Original Engineering Problems

| Defect | Original Behavior & Root Cause | Reproducible Input | Expected | Baseline |
|---|---|---|---|---|
| **Negative & accounting monetary loss** | `DOLLAR_PATTERN` and `normalize_dollar` did not match leading `-` or `($...)`, and `value_survives_in_text` ran substring matching before `normalize_dollar`. | `draft: "Net income was ($50,000)"`, `summary: "Net income was $50,000"` | `False` | `True` (false accept) |
| **Decimal truncation** | `normalize_dollar` cast `int(float(s))`, truncating cents (`$1.99` -> `1`). | `draft: "Settlement is $1.99"`, `summary: "Settlement is $1.00"` | `False` | `True` (false accept) |
| **Blind `x`/`X` replacement** | `_normalize_expression` ran `.replace("x", "*").replace("X", "*")`, corrupting words and hex literals. | `"0x10 + 1"`, `"fixed_cost + tax"` | `"0x10 + 1"`, `"fixed_cost + tax"` | `"0*10 + 1"`, `"fi*ed_cost + ta*"` |
| **Missing `($...)` & `K`/`M`/`B` in expressions** | `_normalize_expression` stripped `$` without converting `($...)` to `(-...)` and did not expand `K`/`M`/`B`. | `"$1.5M * 2%"` vs `"$30,000"` | `True` | `None` (syntax error) |
| **Sign-blind, scale-rigid `_digits_conserved`** | `_digits_conserved` only checked unsigned `_digit_runs` subset inclusion. | `"gain $500"` vs `"loss -$500"`; `"fee $1.5M"` vs `"fee $1,500,000"` | `False`; `True` | `True`; `False` |
| **No deterministic arithmetic gate in `_run_verify`** | `_run_verify` delegated `calculation` claims solely to an LLM, allowing wrong equations and `100 / 0 = 0` to pass. | `Claim(kind="calculation", content="Ratio = 100 / 0 = 0")` with `llm_verdict=True` | `verified=False` | `verified=True` |

---

## 4. Contribution Objectives

1. Support negative (`-$500`, `$-500`) and accounting-parenthesized (`($500)`) monetary notation while rejecting sign flips.
2. Preserve decimal precision in `normalize_dollar` without breaking existing integer callers.
3. Fix `_normalize_expression` to handle `x`/`X` multiplication safely, `($...)` negatives, and `K`/`M`/`B` scale suffixes.
4. Add sign awareness and explicit monetary scale equivalence (`$1.5M` <-> `$1,500,000`) to `_digits_conserved` while preserving strictness for non-monetary tokens (`0.15M` vs `$150,000`).
5. Integrate deterministic arithmetic verification into `src/loop/actions.py:_run_verify` so invalid or zero-division `calculation` claims cannot be approved by an LLM.

---

## 5. Technical Implementation

### `src/swarm/verification.py`
- **`DOLLAR_PATTERN` (`_DOLLAR_CORE`)**: Matches `($...)`, `- $...`, `$-...`, and unsigned `$...` / `... USD` / `... dollars` expressions using balanced parentheses so parenthetical prose like `(including $50,000 escrow)` is not misclassified as negative.
- **`normalize_dollar(raw: str) -> int | float | None`**: Parses accounting parentheses, leading/trailing `-`, `dollars`/`USD`, and `K`/`M`/`B` suffixes; returns `int` for whole numbers and `round(val, 6)` `float` for fractional values.
- **`_dollar_present_in_text`**: Compares normalized values within `1e-6` tolerance.
- **`_normalize_expression`**: Converts `($...)` to `(-...)` prior to `$` removal, expands `K`/`M`/`B` suffixes, and replaces `x`/`X` with `*` only between numeric/parenthesized operands (`(?<=[0-9%.)])(?:\s+[xX]\s+|(?<!\b0)[xX])(?=[0-9$(-])`).
- **`_parse_numeric_value` & `value_survives_in_text`**: Supports parenthesized negative values and evaluates normalized monetary values before substring fallback.

### `src/loop/actions.py`
- **`_digits_conserved` (`_pair_conserved`, `_dollar_matches`, `_negative_non_dollar_values`, `_digit_runs_outside_spans`)**: Enforces sign conservation across monetary (`DOLLAR_PATTERN`) and non-monetary (`-15%`) numbers, while exempting digit runs inside `DOLLAR_PATTERN` spans that match a monetary expression of identical sign and value in the target text.
- **`_run_verify` & `_extract_arithmetic_equations`**: Extracts explicit `<expr> = <expected>` arithmetic equations from `calculation` claims (excluding hex literals like `0x10`), evaluates them with `verify_calculation_expression`, and deterministically refutes mismatches or division by zero (`verified = False`, `confidence <= 0.15`, `calc_verify_failed` event) before LLM source-grounding runs.

---

## 6. Before and After Examples

| Input | Original Behavior | Improved Behavior |
|---|---|---|
| `-$500` vs `$500` (`_digits_conserved` / `value_survives_in_text`) | Incorrectly accepted (`True`) | Rejected (`False`) |
| `($500)` vs `-$500` (`_digits_conserved` / `value_survives_in_text`) | Rejected (`False`) | Accepted (`True`) |
| `$1.99` vs `$1.00` (`verify_deterministic`) | Truncated to `1 == 1` (`True`) | Rejected (`False`) |
| `$1.5M` vs `$1,500,000` (`_digits_conserved`) | Rejected (`False`) | Accepted (`True`) |
| `100 / 0 = 0` (`_run_verify` with permissive LLM) | Approved (`True`) | Deterministically rejected (`False`) |
| `0x10 + 1` (`_normalize_expression`) | Corrupted to `0*10 + 1` | Preserved (`0x10 + 1`) |

---

## 7. Architecture Diagrams

### Diagram A: Original Verification Architecture

```mermaid
flowchart LR
    Doc["Document Text"] --> Ingest["_ingest_claims"]
    Ingest --> Digits["Unsigned _digits_conserved (digit-run subset)"]
    Digits --> Board["Board Claim"]
    Board --> Verify["_run_verify (LLM only)"]
    Board --> Synth["verify_deterministic (int-truncated normalize_dollar)"]
```

### Diagram B: Improved Verification Architecture

```mermaid
flowchart TD
    Ev["Document Evidence"] --> Extract["Claim Extraction (_ingest_claims)"]
    Extract --> Norm["Numeric Normalization (DOLLAR_PATTERN + normalize_dollar)"]
    Norm --> SignScale["Sign & Scale Validation (_digits_conserved)"]
    SignScale -->|Admitted| Board["Board Claim"]
    Board -->|"kind == calculation with explicit '=' eq"| Arith["Deterministic Arithmetic Validation (_run_verify -> verify_calculation_expression)"]
    Board -->|"Other claims / no explicit eq"| LLM["LLM Source-Grounding Verification"]
    Arith -->|"Mismatch or Div-by-Zero"| Reject["Rejected Claim (verified=False, conf<=0.15)"]
    Arith -->|"Arithmetic OK"| LLM
    LLM --> Final["Verified or Rejected Claim"]
```

### Diagram C: Benchmark Methodology

```mermaid
flowchart LR
    BaseCheckout["Clean Upstream Checkout (df49048 worktree)"] --> RunBase["run_numeric_eval.py (2 warmups, 20 reps)"]
    ModCheckout["Modified Implementation (fix/deterministic-numeric-verification)"] --> RunMod["run_numeric_eval.py (2 warmups, 20 reps)"]
    RunBase --> BaseJson["results/baseline_df49048.json"]
    RunMod --> ModJson["results/modified_local.json"]
    BaseJson --> Compare["compare_runs.py"]
    ModJson --> Compare
    Compare --> Report["Metrics, Confusion Matrix & Regression Report"]
```

---

## 8. Benchmark Methodology

- **Dataset**: `benchmarks/numeric_verification/data/cases.jsonl` (57 cases, 14 categories, 0 duplicate IDs, SHA-256 `92a9b03caf60b91ab2aa951068777d6c8afe41732d23c389bacf3ce7f04f4e4f`). Expected outcomes (`26` True, `21` False, `7` None, `3` normalized strings) were specified independently of implementation outputs.
- **Isolation**: Baseline ran against a detached `git worktree` at `df4904836f9132288ecc110192798d59ab00f943` (`git_dirty: false`); modified ran against the working tree (`git_dirty: true`) with identical Python `3.14.7`, dataset, warmups (`2`), and repetitions (`20`).
- **Limitations**: Evaluates deterministic verification primitives directly without live LLM API calls (`_run_verify` cases use a deterministic `FakeCaller` to test gate enforcement).

---

## 9. Benchmark Results

### Summary & Binary Confusion Matrix (47 Boolean Cases)

| Metric | Baseline (`df49048`) | Modified | Delta |
|---|---:|---:|---:|
| Total Cases | 57 | 57 | — |
| Correct Classifications | 32 / 57 | 57 / 57 | +25 |
| Overall Accuracy | 56.14% | 100.00% | +43.86 pp |
| Binary Confusion (`TP / FP / TN / FN`) | `18 / 14 / 7 / 8` | `26 / 0 / 21 / 0` | -14 FP, -8 FN |
| Precision | 0.5625 | 1.0000 | +0.4375 |
| Recall | 0.6923 | 1.0000 | +0.3077 |
| False Acceptance Rate (FPR) | 66.67% | 0.00% | -66.67 pp |
| False Rejection Rate (FNR) | 30.77% | 0.00% | -30.77 pp |
| Suite Latency Mean / Median (20 reps) | 1.3394 / 1.2512 ms | 2.0851 / 2.0245 ms | +0.7457 ms |
| Suite Latency Stdev / Min / Max | 0.2177 / 1.2028 / 2.0956 ms | 0.1441 / 1.9591 / 2.4542 ms | — |
| Per-Case Mean Latency | 0.0235 ms | 0.0366 ms | +0.0131 ms |
| Regressions | — | **0** | — |

Evaluation was conducted on a purpose-built dataset of 57 numerical verification cases. Results measure deterministic verification performance, not general-purpose LLM accuracy. Modified implementation latency increased by approximately 55.7%, while all 57 targeted cases were classified correctly.

### Per-Category Accuracy

| Category | Total | Baseline | Modified |
|---|---:|---:|---:|
| `accounting_notation` | 4 | 50.00% (2/4) | 100.00% (4/4) |
| `arithmetic_correctness` | 5 | 80.00% (4/5) | 100.00% (5/5) |
| `decimal_precision` | 4 | 50.00% (2/4) | 100.00% (4/4) |
| `division_by_zero` | 3 | 33.33% (1/3) | 100.00% (3/3) |
| `evidence_grounding` | 4 | 100.00% (4/4) | 100.00% (4/4) |
| `false_accept_reject` | 4 | 50.00% (2/4) | 100.00% (4/4) |
| `hexadecimal` | 3 | 33.33% (1/3) | 100.00% (3/3) |
| `kmb_normalization` | 5 | 20.00% (1/5) | 100.00% (5/5) |
| `malformed_expression` | 4 | 100.00% (4/4) | 100.00% (4/4) |
| `negative_monetary` | 4 | 50.00% (2/4) | 100.00% (4/4) |
| `negative_multiplication` | 6 | 66.67% (4/6) | 100.00% (6/6) |
| `positive_monetary` | 3 | 66.67% (2/3) | 100.00% (3/3) |
| `sign_mismatch` | 5 | 20.00% (1/5) | 100.00% (5/5) |
| `variable_x` | 3 | 66.67% (2/3) | 100.00% (3/3) |

---

## 10. Regression Testing

- **`tests/test_calculation_verification.py`**: Added `test_normalize_dollar_preserves_sign_parentheses_and_decimals`, `test_verify_deterministic_distinguishes_sign_and_decimal_precision`, `test_verify_calculation_expression_handles_negative_accounting_and_scales`, `test_verify_calculation_expression_handles_multiplication_without_corrupting_words`, `test_value_survives_in_text_rejects_sign_flip`, `test_verify_calculation_expression_division_by_zero_and_malformed`.
- **`tests/test_loop_claim_integrity.py`**: Added `test_digits_conserved_monetary_scale_and_sign_awareness`, `test_run_verify_handles_leading_negative_and_division_by_zero`, `test_run_verify_deterministically_refutes_incorrect_calculation`, `test_run_verify_allows_correct_calculation_to_proceed_to_llm_check` (preserving `test_digits_conserved_strictness` untouched).

---

## 11. Engineering Trade-offs

- **Deterministic overhead**: Per-case mean latency increased from `0.0235 ms` to `0.0366 ms` (`+0.0131 ms/case`), negligible relative to LLM calls.
- **Percentage handling**: `_digits_conserved` (`src/loop/actions.py`) enforces sign conservation on negative percentages (`-15%` vs `15%`), whereas `PERCENT_PATTERN` in `src/swarm/verification.py` remains unsigned.
- **Explicit equations only**: `_extract_arithmetic_equations` only checks explicit `<expr> = <expected>` equations on `calculation` claims; prose-only calculations without `=` rely on LLM verification.
- **Floating-point tolerance**: `normalize_dollar` rounds fractional values to 6 decimal places and `_dollar_present_in_text` / `_pair_conserved` compare within `1e-6`.
- **Live benchmark validation**: End-to-end Harvey LAB / OfficeQA Pro runs were not executed locally (no `GEMINI_API_KEY` or external corpora).

---

## 12. Reproduction Instructions

```powershell
# Clone fork and configure remotes
git clone https://github.com/x2ankit/irys-stateful-swarms.git
cd irys-stateful-swarms
git remote add upstream https://github.com/dl1683/irys-stateful-swarms.git
git fetch origin
git fetch upstream
git checkout -b fix/deterministic-numeric-verification

# Reproduce benchmark comparison
git worktree add --detach ..\irys-baseline df49048
python benchmarks/numeric_verification/run_numeric_eval.py --repo-root ..\irys-baseline --out benchmarks/numeric_verification/results/baseline_df49048.json --warmups 2 --reps 20
git worktree remove ..\irys-baseline
python benchmarks/numeric_verification/run_numeric_eval.py --repo-root . --out benchmarks/numeric_verification/results/modified_local.json --warmups 2 --reps 20
python benchmarks/numeric_verification/compare_runs.py --baseline benchmarks/numeric_verification/results/baseline_df49048.json --modified benchmarks/numeric_verification/results/modified_local.json

# Run targeted and offline-compatible test suites
python -m pytest tests/test_calculation_verification.py tests/test_loop_claim_integrity.py tests/test_verifier_fixtures.py tests/test_derived_work.py -v
python -m pytest -q --ignore=tests/test_gemini_timeout.py --ignore=tests/test_ingestion_text.py --ignore=tests/test_sectioned_synthesis.py --ignore=tests/test_mcp_server.py
```

---

## 13. Contribution Summary

Irys already possessed `DOLLAR_PATTERN`, `normalize_dollar`, `verify_deterministic`, `value_survives_in_text`, `verify_calculation_expression`, `_digits_conserved`, and `_run_verify`. This contribution did not invent that architecture; it fixed sign-handling, decimal-truncation, expression-normalization, and monetary-scale defects within those existing primitives and wired `verify_calculation_expression` into `_run_verify`.

---

## 14. Final Validation Status

- **Implemented**: Yes (`src/swarm/verification.py`, `src/loop/actions.py`).
- **Tested**: Yes (62/62 targeted pytest cases passed; 485/491 offline-compatible pytest cases passed, 6 pre-existing `pdfplumber`-missing failures, 3 skipped).
- **Benchmarked**: Yes (57-case ground-truth corpus, 2 warmups + 20 reps).
- **Independently verified**: Yes (clean `df49048` worktree baseline vs. modified working tree).
- **Not yet validated**: Live LLM benchmarks (Harvey LAB, OfficeQA Pro), skipped optional-dependency test modules (`test_gemini_timeout.py`, `test_ingestion_text.py`, `test_sectioned_synthesis.py`, `test_mcp_server.py`), and `packages/blackboard-mcp` (`npm test`).

---

## 15. Upstream Contribution Information

- **Proposed PR Title**: `fix(verification): add sign-aware, scale-normalized numeric and calculation verification`
- **Commit Message**: `fix(verification): add sign-aware, scale-normalized numeric and calculation checks`
- **Technical Summary**: Fixes negative/accounting monetary parsing, decimal preservation, `x`/`X` expression normalization, monetary scale equivalence in `_digits_conserved`, and deterministic arithmetic gating in `_run_verify`.
- **Testing Summary**: 62/62 targeted tests passed; 57/57 benchmark cases passed (up from 32/57 on `df49048`, 0 regressions).
- **Known Limitations**: Unsigned `PERCENT_PATTERN` in `verify_deterministic`; explicit `=`-equation requirement in `_run_verify`; no live-LLM benchmark run.
