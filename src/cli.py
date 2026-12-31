from __future__ import annotations

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict
from datetime import datetime
from pathlib import Path


def _load_dotenv() -> None:
    if os.getenv("IRYS_NO_DOTENV", "").strip().lower() in {"1", "true", "yes"}:
        return
    from dotenv import load_dotenv

    load_dotenv(Path(__file__).resolve().parent.parent / ".env", override=False)


def _model_spec(explicit: str | None, *names: str) -> str | None:
    if explicit and explicit.strip():
        return explicit.strip()
    for name in names:
        value = os.getenv(name, "").strip()
        if value:
            return value
    return None


def _add_utilities(command: argparse.ArgumentParser) -> None:
    command.add_argument(
        "--utilities", metavar="NAMES",
        help="Comma-separated loop utilities (cross_silo), or none; overrides IRYS_UTILITIES. "
             "Never enables web search or tools",
    )


def _utilities(args) -> tuple[str, ...] | None:
    from .loop import parse_utilities

    return None if args.utilities is None else parse_utilities(args.utilities)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="irys", description="Stateful document analysis")
    sub = parser.add_subparsers(dest="command", required=True)

    replay = sub.add_parser("replay", help="Inspect saved loop boards offline")
    replay.add_argument("snapshot", type=Path, help="Board JSON or loop directory")

    ask = sub.add_parser("ask", help="Ask a question about documents")
    ask.add_argument("question")
    ask.add_argument("--docs", "-d", type=Path, required=True)
    ask.add_argument("--output", "-o", type=Path, default=Path("irys-output"))
    ask.add_argument("--format", "-f", choices=["text", "docx", "json"], default="text")
    ask.add_argument("--worker-model")
    ask.add_argument("--synthesis-model")
    ask.add_argument(
        "--no-reviewer", action="store_true",
        help="Accepted for compatibility; the loop has no reviewer stage",
    )
    ask.add_argument("--verbose", "-v", action="store_true")
    _add_utilities(ask)

    run = sub.add_parser("run", help="Run one task directory")
    run.add_argument("task_dir", type=Path)
    run.add_argument("--output", "-o", type=Path, default=Path("results"))
    run.add_argument("--worker-model")
    run.add_argument("--synthesis-model")
    _add_utilities(run)

    score = sub.add_parser("score", help="Score every completed task in a batch")
    score.add_argument("results_dir", type=Path)
    score.add_argument("--bench-root", type=Path)
    score.add_argument("--manifest", type=Path)
    score.add_argument("--scorer", choices=["harvey", "llm_judge", "file_check"])
    score.add_argument("--judge-model")
    score.add_argument("--concurrency", "-j", type=int, default=1)

    regress = sub.add_parser("regress", help="Run a manifest and reject incomplete batches")
    regress.add_argument("manifest", type=Path)
    regress.add_argument("--output", "-o", type=Path, default=Path("results"))
    regress.add_argument("--concurrency", "-j", type=int, default=1)
    regress.add_argument("--worker-model")
    regress.add_argument("--synthesis-model")

    evaluate = sub.add_parser("eval", help="Run a pluggable evaluation adapter")
    evaluate.add_argument("name", help="local, harvey, delta, drb1, or drb2")
    evaluate.add_argument("--root", type=Path, required=True)
    evaluate.add_argument("--output", "-o", type=Path, required=True)
    evaluate.add_argument("--worker-model")
    evaluate.add_argument("--synthesis-model")
    evaluate.add_argument("--judge-model")
    evaluate.add_argument("--score", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    _load_dotenv()
    try:
        if args.command == "replay":
            from .loop.replay import replay, render
            print(render(replay(args.snapshot)))
            return 0
        if args.command == "ask":
            return _cmd_ask(args)
        if args.command == "run":
            return _cmd_run(args)
        if args.command == "score":
            return _cmd_score(args)
        if args.command == "regress":
            return _cmd_regress(args)
        if args.command == "eval":
            return _cmd_eval(args)
    except KeyboardInterrupt:
        print("Interrupted.", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 1


def _cmd_ask(args) -> int:
    from .ingestion import SUPPORTED_EXTENSIONS, ingest_directory, ingest_file
    from .loop import LoopConfig, run_loop
    from .models import Task
    from .providers import make_caller

    config = LoopConfig.from_env(enabled_utilities=_utilities(args))
    docs_path = args.docs.expanduser().resolve()
    if not docs_path.exists():
        print(f"Error: {docs_path} does not exist", file=sys.stderr)
        return 1
    if docs_path.is_file():
        if docs_path.suffix.lower() not in SUPPORTED_EXTENSIONS:
            print(f"Error: unsupported file type {docs_path.suffix}", file=sys.stderr)
            return 1
        documents = [ingest_file(docs_path)]
    else:
        documents = ingest_directory(docs_path)
    if not documents:
        print(f"Error: no supported documents found in {docs_path}", file=sys.stderr)
        return 1

    worker_spec = _model_spec(args.worker_model, "IRYS_WORKER_MODEL", "IRYS_MODEL")
    if not worker_spec:
        print("Error: provide --worker-model or set IRYS_WORKER_MODEL", file=sys.stderr)
        return 1
    smart_spec = _model_spec(
        args.synthesis_model, "IRYS_SMART_MODEL", "IRYS_SYNTHESIS_MODEL"
    )
    worker = make_caller(worker_spec)
    smart = make_caller(smart_spec) if smart_spec and smart_spec != worker_spec else worker
    args.output.mkdir(parents=True, exist_ok=True)
    task = Task(
        id=f"ask-{int(time.time())}",
        instruction=args.question,
        documents=documents,
        metadata={"source": "cli-ask"},
    )
    if args.verbose:
        print(f"Loaded {len(documents)} document(s)")
    started = time.perf_counter()
    result = run_loop(
        task, worker, smart_caller=smart,
        config=config, output_dir=args.output,
    )
    content = result.get("answer") or ""
    if not content:
        raise RuntimeError("loop returned an empty answer")
    elapsed = time.perf_counter() - started
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    extension = {"text": "md", "docx": "docx", "json": "json"}[args.format]
    out_file = args.output / f"answer_{timestamp}.{extension}"
    if args.format == "docx":
        from .runner import _write_docx

        _write_docx(out_file, content)
    elif args.format == "json":
        out_file.write_text(json.dumps({
            "question": args.question,
            "answer": content,
            "documents": [document.name for document in documents],
            "metrics": result.get("metrics") or {},
            "wall_clock_seconds": elapsed,
        }, indent=2), encoding="utf-8")
    else:
        out_file.write_text(content, encoding="utf-8")
        print(content)
    print(f"Saved to {out_file}")
    return 0


def _cmd_run(args) -> int:
    from .runner import run_single_task

    result = run_single_task(
        args.task_dir, args.output,
        worker_model=args.worker_model,
        synthesis_model=args.synthesis_model,
        enabled_utilities=_utilities(args),
    )
    if result.error:
        print(f"FAILED: {result.error}", file=sys.stderr)
        return 1
    print(f"OK: {result.task_id}")
    print(f"Files: {', '.join(result.deliverable_files)}")
    return 0


def _cmd_regress(args) -> int:
    from .runner import run_single_task
    from .scoring import TaskResolver

    manifest = json.loads(args.manifest.read_text(encoding="utf-8-sig"))
    resolver = TaskResolver(manifest)
    entries = manifest.get("tasks", [])
    if not entries:
        print("Error: manifest contains no tasks", file=sys.stderr)
        return 1
    valid = []
    errors = []
    for entry in entries:
        try:
            resolved = resolver.resolve(entry)
            if not (resolved.task_dir / "task.json").is_file():
                raise ValueError("task.json not found")
            valid.append((entry["task_id"], resolved.task_dir))
        except Exception as exc:
            errors.append((entry.get("task_id", "<unknown>"), str(exc)))
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )

    def run_one(item):
        task_id, task_dir = item
        status_path = args.output / task_id.replace("/", os.sep) / "status.json"
        if status_path.is_file():
            status = json.loads(status_path.read_text(encoding="utf-8-sig"))
            if status.get("status") == "completed":
                return task_id, None
        result = run_single_task(
            task_dir, args.output, task_id=task_id,
            worker_model=args.worker_model,
            synthesis_model=args.synthesis_model,
        )
        return task_id, result.error

    with ThreadPoolExecutor(max_workers=max(1, args.concurrency)) as pool:
        futures = [pool.submit(run_one, item) for item in valid]
        for future in as_completed(futures):
            task_id, error = future.result()
            if error:
                errors.append((task_id, error))
            print(f"{'ERROR' if error else 'OK'}: {task_id}")
    if errors:
        for task_id, error in errors:
            print(f"ERROR: {task_id}: {error}", file=sys.stderr)
        print(f"Incomplete batch: {len(errors)} error(s)", file=sys.stderr)
        return 1
    print(f"Completed {len(valid)} tasks")
    return 0


def _run_directories(results_dir: Path) -> dict[str, Path]:
    runs = {}
    for root, dirs, files in os.walk(results_dir):
        if "output" not in dirs or "status.json" not in files:
            continue
        run_dir = Path(root)
        status = json.loads((run_dir / "status.json").read_text(encoding="utf-8-sig"))
        if status.get("status") == "completed":
            task_id = status.get("task_id") or run_dir.relative_to(results_dir).as_posix()
            runs[task_id] = run_dir
    return runs


def _cmd_score(args) -> int:
    from .scoring import (
        TaskResolver, create_scorer, load_manifest_for_scoring,
        validate_score_payload,
    )

    manifest = load_manifest_for_scoring(
        args.results_dir, manifest_override=args.manifest,
        bench_root_override=args.bench_root,
    )
    resolver = TaskResolver(manifest)
    runs = _run_directories(args.results_dir)
    expected = {entry["task_id"] for entry in manifest.get("tasks", [])}
    missing = sorted(expected - set(runs))
    errors = []
    for task_id in missing:
        if not (args.results_dir / task_id.replace("/", os.sep) / "scores.json").is_file():
            errors.append((task_id, "completed run directory not found"))
    scored = 0
    for task_id, run_dir in sorted(runs.items()):
        if expected and task_id not in expected:
            continue
        scores_path = run_dir / "scores.json"
        if scores_path.is_file():
            try:
                payload = json.loads(scores_path.read_text(encoding="utf-8-sig"))
                validate_score_payload(payload, task_id)
                scored += 1
            except (OSError, ValueError, TypeError) as exc:
                errors.append((task_id, f"invalid existing scores.json: {exc}"))
                print(f"ERROR: {task_id}: invalid existing scores.json: {exc}", file=sys.stderr)
            continue
        try:
            resolved = resolver.resolve({"task_id": task_id})
            task_data = json.loads(
                (resolved.task_dir / "task.json").read_text(encoding="utf-8-sig")
            )
            scorer_name = args.scorer or resolved.scorer_name
            bench_root = next(
                (source.root for source in resolver.sources.values()
                 if source.type == "harvey_lab"),
                None,
            )
            scorer = create_scorer(
                scorer_name, bench_root=bench_root, judge_model=args.judge_model
            )
            result = scorer.score_task(
                task_data, run_dir, concurrency=args.concurrency
            )
            scores = asdict(result)
            scores.update({"run_id": task_id, "task": task_id})
            validate_score_payload(scores, task_id)
            scores_path.write_text(json.dumps(scores, indent=2), encoding="utf-8")
            scored += 1
            print(f"OK: {task_id}: {result.n_passed}/{result.n_criteria}")
        except Exception as exc:
            errors.append((task_id, str(exc)))
            print(f"ERROR: {task_id}: {exc}", file=sys.stderr)
    if errors:
        print(f"Scoring incomplete: {len(errors)} error(s)", file=sys.stderr)
        return 1
    if expected and scored != len(expected):
        print(f"Scoring incomplete: {scored}/{len(expected)} tasks", file=sys.stderr)
        return 1
    if scored == 0:
        print("Error: no completed tasks found to score", file=sys.stderr)
        return 1
    print(f"Scored {scored} tasks")
    return 0


def _cmd_eval(args) -> int:
    from .evals import EvalBatchIncomplete, get_eval_adapter, run_eval_batch

    worker = _model_spec(args.worker_model, "IRYS_WORKER_MODEL", "IRYS_MODEL")
    smart = _model_spec(
        args.synthesis_model, "IRYS_SMART_MODEL", "IRYS_SYNTHESIS_MODEL"
    )
    judge = _model_spec(args.judge_model, "IRYS_JUDGE_MODEL")
    adapter = get_eval_adapter(args.name, args.root)
    try:
        results = run_eval_batch(
            adapter, args.output, worker_model=worker, smart_model=smart,
            score=args.score, judge_model=judge,
        )
    except EvalBatchIncomplete as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(f"Completed {len(results)} tasks with {adapter.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
