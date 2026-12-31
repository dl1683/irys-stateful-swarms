#!/usr/bin/env python3
"""Score DELTA answers against their binary criteria."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))

ROOT = Path(__file__).resolve().parent
TASKS_JSONL = ROOT / "data" / "tasks.jsonl"

JUDGE_SYSTEM = (
    "You are a legal evaluation judge. Apply the criterion exactly as written. "
    "The Dutch criterion is normative and the English text is a reference. "
    "Return only a JSON object with verdict (PASS or FAIL) and reasoning."
)


def load_tasks_index(path: Path = TASKS_JSONL) -> dict[str, dict]:
    index = {}
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                task = json.loads(line)
                index[task["task_id"]] = task
    return index


def load_answers(path: str | Path) -> list[dict]:
    with Path(path).open(encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def validate_answer_completeness(
    answers: list[dict], tasks: dict[str, dict], selected_task: str | None = None
) -> None:
    if not answers:
        raise ValueError("No DELTA answers selected")
    answer_ids = [str(answer.get("task_id", "")) for answer in answers]
    if any(not task_id for task_id in answer_ids):
        raise ValueError("Every DELTA answer must have a task_id")
    if len(answer_ids) != len(set(answer_ids)):
        raise ValueError("DELTA answers contain duplicate task IDs")
    expected = {selected_task} if selected_task else set(tasks)
    supplied = set(answer_ids)
    missing = sorted(expected - supplied)
    unknown = sorted(supplied - set(tasks))
    if missing or unknown or supplied != expected:
        details = []
        if missing:
            details.append(f"missing tasks: {', '.join(missing)}")
        if unknown:
            details.append(f"unknown tasks: {', '.join(unknown)}")
        if not details:
            details.append("answer set does not match selected tasks")
        raise ValueError(f"Incomplete DELTA answer set ({'; '.join(details)})")


def _build_user_msg(answer_text: str, criterion: dict) -> str:
    passing = criterion["pass_criteria"]
    return (
        f"## Answer\n\n{answer_text}\n\n"
        f"## Criterion {criterion['id']} ({criterion['type']})\n\n"
        f"Dutch (normative): {passing['nl']}\n\n"
        f"English (reference): {passing['en']}\n\n"
        "Does the answer meet this criterion?"
    )


def judge_criterion(caller, answer_text: str, criterion: dict, model: str) -> dict:
    response = caller.complete(
        f"{JUDGE_SYSTEM}\n\n{_build_user_msg(answer_text, criterion)}",
        max_tokens=512,
        temperature=0.0,
        json_mode=True,
    ).text.strip()
    result = json.loads(response)
    verdict = result.get("verdict")
    if verdict not in {"PASS", "FAIL"}:
        raise ValueError("DELTA judge verdict must be exactly PASS or FAIL")
    return {
        "criterion_id": criterion["id"],
        "type": criterion["type"],
        "verdict": verdict,
        "reasoning": str(result.get("reasoning", "")),
        "judge_model": model,
    }


def score_answer(
    caller,
    answer: dict,
    task: dict,
    judge_model: str,
    *,
    criteria_type: str | None = None,
) -> dict:
    criteria = task.get("criteria", [])
    if criteria_type:
        criteria = [criterion for criterion in criteria if criterion["type"] == criteria_type]
    if not criteria:
        raise ValueError(f"No criteria selected for {answer['task_id']}")
    answer_text = answer.get("answer", "")
    if not answer_text:
        raise ValueError(f"Empty answer for {answer['task_id']}")
    results = [
        judge_criterion(caller, answer_text, criterion, judge_model)
        for criterion in criteria
    ]
    passed = sum(result["verdict"] == "PASS" for result in results)
    by_type: dict[str, dict] = {}
    for result in results:
        aggregate = by_type.setdefault(result["type"], {"passed": 0, "total": 0})
        aggregate["total"] += 1
        aggregate["passed"] += result["verdict"] == "PASS"
    return {
        "task_id": answer["task_id"],
        "run": answer.get("run"),
        "system": answer.get("system"),
        "judge_model": judge_model,
        "criteria_results": results,
        "criteria_met": passed,
        "criteria_total": len(criteria),
        "criteria_pct": round(100.0 * passed / len(criteria), 1) if criteria else 0.0,
        "task_pass": bool(criteria) and passed == len(criteria),
        "by_type": {
            key: {
                **value,
                "pct": round(100.0 * value["passed"] / value["total"], 1),
            }
            for key, value in by_type.items()
        },
    }


def validate_resume_score(
    score: dict,
    *,
    expected_criteria: list[dict] | None = None,
) -> None:
    if not isinstance(score, dict) or not score:
        raise ValueError("DELTA resume score must be a non-empty object")
    if "error" in score:
        raise ValueError("DELTA resume score contains an error")
    task_id = score.get("task_id")
    if not isinstance(task_id, str) or not task_id.strip():
        raise ValueError("DELTA resume score requires a non-empty task_id")
    criteria = score.get("criteria_results")
    if not isinstance(criteria, list) or any(
        not isinstance(item, dict) or item.get("verdict") not in {"PASS", "FAIL"}
        for item in criteria
    ):
        raise ValueError(f"Invalid DELTA criteria results for {task_id}")
    for key in ("criteria_met", "criteria_total"):
        value = score.get(key)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError(f"Invalid {key} for {task_id}")
    if score["criteria_total"] <= 0 or len(criteria) != score["criteria_total"]:
        raise ValueError(f"Inconsistent criteria total for {task_id}")
    passed = sum(item["verdict"] == "PASS" for item in criteria)
    if score["criteria_met"] != passed:
        raise ValueError(f"Inconsistent criteria_met for {task_id}")
    if not isinstance(score.get("task_pass"), bool) or score["task_pass"] != (
        passed == score["criteria_total"]
    ):
        raise ValueError(f"Inconsistent task_pass for {task_id}")
    if expected_criteria is not None:
        expected_ids = [str(c.get("id", "")) for c in expected_criteria]
        actual_ids = [str(item.get("criterion_id", "")) for item in criteria]
        if len(actual_ids) != len(expected_ids) or set(actual_ids) != set(expected_ids):
            raise ValueError(
                f"DELTA resume score for {task_id} does not match expected criteria set "
                f"(got {len(actual_ids)}, expected {len(expected_ids)})"
            )


def load_existing_scores(
    path: Path,
    tasks: dict[str, dict] | None = None,
    *,
    criteria_type: str | None = None,
) -> set[str]:
    existing = set()
    if not path.is_file():
        return existing
    for line_number, line in enumerate(
        path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        if not line.strip():
            continue
        try:
            score = json.loads(line)
            expected_criteria = None
            if tasks is not None:
                tid = score.get("task_id")
                if not isinstance(tid, str) or tid not in tasks:
                    raise ValueError(f"Unknown task_id in DELTA resume score: {tid!r}")
                expected_criteria = tasks[tid].get("criteria", [])
                if criteria_type:
                    expected_criteria = [
                        c for c in expected_criteria if c.get("type") == criteria_type
                    ]
            validate_resume_score(score, expected_criteria=expected_criteria)
        except (json.JSONDecodeError, ValueError) as exc:
            raise ValueError(f"Invalid DELTA resume score on line {line_number}: {exc}") from exc
        task_id = score["task_id"]
        if task_id in existing:
            raise ValueError(f"Duplicate DELTA resume score for {task_id}")
        existing.add(task_id)
    return existing


def summarize(scores: list[dict]) -> None:
    met = sum(score["criteria_met"] for score in scores)
    total = sum(score["criteria_total"] for score in scores)
    passed = sum(score["task_pass"] for score in scores)
    print(f"Tasks: {len(scores)}; criteria: {met}/{total}; all-pass: {passed}/{len(scores)}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--answers", required=True)
    parser.add_argument("--output")
    parser.add_argument("--judge-model")
    parser.add_argument("--task")
    parser.add_argument("--criteria-type")
    args = parser.parse_args()
    if os.getenv("IRYS_NO_DOTENV", "").strip().lower() not in {"1", "true", "yes"}:
        from dotenv import load_dotenv

        load_dotenv(ROOT.parent.parent / ".env", override=False)
    judge_model = args.judge_model or os.getenv("IRYS_JUDGE_MODEL")
    if not judge_model:
        parser.error("--judge-model or IRYS_JUDGE_MODEL is required")

    from src.providers import make_caller

    tasks = load_tasks_index()
    answers = load_answers(args.answers)
    if args.task:
        answers = [answer for answer in answers if answer["task_id"] == args.task]
    validate_answer_completeness(answers, tasks, args.task)
    output = Path(args.output or f"results/scores_run{answers[0].get('run', 1)}.jsonl")
    output.parent.mkdir(parents=True, exist_ok=True)
    existing = load_existing_scores(output, tasks, criteria_type=args.criteria_type)
    caller = make_caller(judge_model)
    scores = []
    errors = []
    with output.open("a", encoding="utf-8") as handle:
        for answer in answers:
            task_id = answer["task_id"]
            if task_id in existing:
                continue
            try:
                if task_id not in tasks:
                    raise ValueError("task not found")
                score = score_answer(
                    caller, answer, tasks[task_id], judge_model,
                    criteria_type=args.criteria_type,
                )
                handle.write(json.dumps(score, ensure_ascii=False) + "\n")
                handle.flush()
                scores.append(score)
                print(f"OK {task_id}: {score['criteria_met']}/{score['criteria_total']}")
            except Exception as exc:
                errors.append((task_id, str(exc)))
                print(f"ERROR {task_id}: {exc}")
    if scores:
        summarize(scores)
    if errors:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
