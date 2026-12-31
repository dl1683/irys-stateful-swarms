#!/usr/bin/env python3
"""Run DeepResearch prompts through the loop and emit complete submissions."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))

from src.loop import LoopConfig, run_loop  # noqa: E402
from src.models import Task  # noqa: E402
from src.providers import make_caller  # noqa: E402
from src.web_search import render_citations  # noqa: E402

TASK_FILES = {
    "drb1": Path("data/prompt_data/query.jsonl"),
    "drb2": Path("tasks_and_rubrics.jsonl"),
}


def load_tasks(bench: str, bench_root: Path) -> list[dict]:
    tasks = []
    with (bench_root / TASK_FILES[bench]).open(encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            record = json.loads(line)
            key = record["id"] if bench == "drb1" else int(record["idx"])
            tasks.append({
                "key": key,
                "prompt": record["prompt"],
                "language": record.get("language", ""),
            })
    return tasks


def _prompt_sha(prompt: str) -> str:
    return hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:16]


def is_done(task: dict, task_dir: Path) -> bool:
    try:
        metrics = json.loads((task_dir / "metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return (
        metrics.get("prompt_sha") == _prompt_sha(task["prompt"])
        and (task_dir / "report.md").is_file()
    )


def _write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(text, encoding="utf-8")
    temporary.replace(path)


def _worker_spec() -> str:
    spec = os.getenv("IRYS_WORKER_MODEL") or os.getenv("IRYS_MODEL")
    if not spec:
        raise RuntimeError("Set IRYS_WORKER_MODEL before running DeepResearch")
    return spec


def run_task(task: dict, task_dir: Path) -> dict:
    task_dir.mkdir(parents=True, exist_ok=True)
    (task_dir / "metrics.json").unlink(missing_ok=True)
    worker_spec = _worker_spec()
    smart_spec = os.getenv("IRYS_SMART_MODEL") or os.getenv("IRYS_SYNTHESIS_MODEL")
    worker = make_caller(worker_spec)
    smart = make_caller(smart_spec) if smart_spec and smart_spec != worker_spec else worker
    generation = Task(
        id=f"generation-{uuid4().hex}",
        instruction=task["prompt"],
        metadata={"language": task.get("language", "")},
    )
    config = replace(LoopConfig.from_env(), web_search_enabled=True)
    started = time.perf_counter()
    result = run_loop(
        generation, worker, smart_caller=smart, config=config, output_dir=task_dir
    )
    report = result.get("answer") or ""
    if not report.strip():
        raise RuntimeError("empty deliverable")
    citations = result.get("citations") or []
    report = render_citations(report.strip(), citations)
    _write_atomic(task_dir / "sources.json", json.dumps(citations, indent=2))
    _write_atomic(task_dir / "report.md", report)
    metrics = {
        "key": task["key"],
        "prompt_sha": _prompt_sha(task["prompt"]),
        "wall_clock_seconds": time.perf_counter() - started,
        "references": len(citations),
        **(result.get("metrics") or {}),
    }
    _write_atomic(task_dir / "metrics.json", json.dumps(metrics, indent=2, default=str))
    return metrics


def emit_submission(
    bench: str,
    bench_root: Path,
    name: str,
    tasks: list[dict],
    work_dir: Path,
) -> int:
    done = [task for task in tasks if is_done(task, work_dir / str(task["key"]))]
    if len(done) != len(tasks):
        return len(done)
    reports = {
        task["key"]: (work_dir / str(task["key"]) / "report.md").read_text(encoding="utf-8")
        for task in done
    }
    if bench == "drb1":
        output = bench_root / "data/test_data/raw_data" / f"{name}.jsonl"
        _write_atomic(output, "".join(
            json.dumps({
                "id": task["key"], "prompt": task["prompt"],
                "article": reports[task["key"]],
            }, ensure_ascii=False) + "\n"
            for task in done
        ))
    else:
        output_dir = bench_root / "report" / name
        staging = work_dir / "_publish_staging"
        backup = work_dir / "_publish_backup"
        if staging.exists():
            shutil.rmtree(staging)
        if backup.exists():
            raise RuntimeError(f"previous publish left {backup}; restore it first")
        staging.mkdir(parents=True)
        for key, text in reports.items():
            (staging / f"idx-{key}.md").write_text(text, encoding="utf-8")
        output_dir.parent.mkdir(parents=True, exist_ok=True)
        if output_dir.exists():
            shutil.move(str(output_dir), str(backup))
        try:
            shutil.move(str(staging), str(output_dir))
        except Exception:
            if backup.exists() and not output_dir.exists():
                shutil.move(str(backup), str(output_dir))
            raise
        if backup.exists():
            shutil.rmtree(backup)
    return len(done)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bench", choices=sorted(TASK_FILES), required=True)
    parser.add_argument("--bench-root", type=Path, required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--ids", default="")
    parser.add_argument("--lang", choices=["en", "zh"])
    parser.add_argument("--work-dir", type=Path)
    parser.add_argument("-j", "--workers", type=int, default=1)
    args = parser.parse_args()
    if os.getenv("IRYS_NO_DOTENV", "").strip().lower() not in {"1", "true", "yes"}:
        from dotenv import load_dotenv

        load_dotenv(PROJECT_ROOT / ".env", override=False)

    bench_root = args.bench_root.resolve()
    work_dir = (args.work_dir or PROJECT_ROOT / "results" / "deepresearch"
                / args.bench / args.name).resolve()
    all_tasks = load_tasks(args.bench, bench_root)
    selected = all_tasks
    if args.ids:
        wanted = {int(value) for value in args.ids.split(",") if value.strip()}
        selected = [task for task in selected if task["key"] in wanted]
    if args.lang:
        selected = [task for task in selected if task["language"] == args.lang]
    todo = [task for task in selected if not is_done(task, work_dir / str(task["key"]))]
    failures = []

    def run_one(task):
        try:
            run_task(task, work_dir / str(task["key"]))
            return task["key"], None
        except Exception as exc:
            return task["key"], str(exc)

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(run_one, task) for task in todo]
        for future in as_completed(futures):
            key, error = future.result()
            if error:
                failures.append(key)
                print(f"ERROR {key}: {error}", flush=True)
            else:
                print(f"OK {key}", flush=True)
    completed = emit_submission(
        args.bench, bench_root, args.name, all_tasks, work_dir,
    )
    print(f"submission: {completed}/{len(all_tasks)} reports", flush=True)
    if failures or completed != len(all_tasks):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
