#!/usr/bin/env python3
"""DeepResearch Bench I / II adapter — format conversion only.

Runs each benchmark prompt through the existing no-document research path
(``run_swarm`` with ``SWARM_WEB_SEARCH=1``: the swarm plans its own web
searches) and writes the report in the benchmark's submission layout:

  drb1  ->  <bench-root>/data/test_data/raw_data/<name>.jsonl   {id, prompt, article}
  drb2  ->  <bench-root>/report/<name>/idx-<N>.md

Generation sees ONLY the task prompt. DRB-II task records also carry
evaluator-only data (rubrics, blocked references); ``load_tasks`` whitelists
``idx``/``prompt``/``language`` and never reads anything else.

Model routing comes from the usual SWARM_* environment variables (.env).

Usage:
  python benchmarks/deepresearch/run_drb.py --bench drb1 \
      --bench-root ../deep_research_bench --name irys --ids 51,58,66
  python benchmarks/deepresearch/run_drb.py --bench drb2 \
      --bench-root ../DeepResearch-Bench-II --name irys --lang en -j 4
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT))

from dotenv import load_dotenv  # noqa: E402

from src.runner import make_caller  # noqa: E402
from src.swarm import run_swarm  # noqa: E402
from src.swarm.models import Task  # noqa: E402

TASK_FILES = {
    "drb1": Path("data/prompt_data/query.jsonl"),
    "drb2": Path("tasks_and_rubrics.jsonl"),
}


def load_tasks(bench: str, bench_root: Path) -> list[dict]:
    """Return [{key, prompt, language}] — the only fields generation may see."""
    tasks = []
    with open(bench_root / TASK_FILES[bench], encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            rec = json.loads(line)
            key = rec["id"] if bench == "drb1" else int(rec["idx"])
            tasks.append({"key": key, "prompt": rec["prompt"],
                          "language": rec.get("language", "")})
    return tasks


_ENTRY_ID = re.compile(r"\be\d+\b")
_PAREN = r"[^()（）\n]*(?:[(（][^()（）\n]*[)）][^()（）\n]*)*"
_MARKERS = re.compile(
    r"(?P<src>[ \t]*[(（](?:Sources?|URLs?)\s*[:：]" + _PAREN + r"[)）])"
    r"|(?P<md>\[(?P<text>[^\]\n]+)\]\((?P<url>https?://(?:[^\s()]|\([^\s()]*\))+)\))"
    r"|(?P<ent>[ \t]*\[e\d+(?:\s*,\s*e\d+)*\](?:[ \t]*[,;][ \t]*\[e\d+(?:\s*,\s*e\d+)*\])*)"
)


def web_sources(entries) -> dict:
    """{"titles": {url: title}, "entries": {entry_id: url}} for web-pinned entries.

    Only URLs the swarm pinned to pages it actually fetched can become references.
    """
    titles: dict[str, str] = {}
    entry_urls: dict[str, str] = {}
    for e in entries:
        url = str(e.source.document or "") if e.source else ""
        if url.startswith(("http://", "https://")):
            titles.setdefault(url, (e.source.section or "").strip() or url)
            entry_urls[e.id] = url
    return {"titles": titles, "entries": entry_urls}


def render_citations(report: str, titles: dict[str, str],
                     entry_urls: dict[str, str]) -> str:
    """Turn source markers into numbered [n] citations + a References list.

    Handles "(Source: <url>...)" (half- or full-width), markdown links and
    internal entry IDs. Markers pointing anywhere other than a fetched page
    are dropped; numbering follows first use in the text.
    """
    numbers: dict[str, int] = {}
    by_length = sorted(titles, key=len, reverse=True)

    def cite(urls: list[str]) -> str:
        refs = []
        for url in urls:
            n = numbers.setdefault(url, len(numbers) + 1)
            if n not in refs:
                refs.append(n)
        return "".join(f"[{n}]" for n in refs)

    def urls_in(text: str) -> list[str]:
        found = []
        for url in by_length:  # longest first, so a prefix URL can't steal a match
            i = text.find(url)
            if i >= 0:
                found.append((i, url))
                text = text.replace(url, " " * len(url))
        return [u for _, u in sorted(found)]

    def replace(m: re.Match) -> str:
        if m.group("md"):
            url = m.group("url")
            return f"{m.group('text')} {cite([url])}" if url in titles else m.group("text")
        if m.group("src"):
            c = cite(urls_in(m.group("src")))
        else:
            c = cite([entry_urls[i] for i in _ENTRY_ID.findall(m.group("ent"))
                      if i in entry_urls])
        return f" {c}" if c else ""

    body = _MARKERS.sub(replace, report)
    if not numbers:
        return body
    refs = "\n".join(f"[{n}] {titles[u]}. {u}" for u, n in numbers.items())
    return f"{body.rstrip()}\n\n## References\n\n{refs}\n"


def _prompt_sha(prompt: str) -> str:
    return hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:16]


def is_done(task: dict, task_dir: Path) -> bool:
    """Complete = report.md present and metrics.json written for this prompt."""
    try:
        m = json.loads((task_dir / "metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return (m.get("prompt_sha") == _prompt_sha(task["prompt"])
            and (task_dir / "report.md").is_file())


def _write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def run_task(task: dict, task_dir: Path) -> dict:
    """Run one prompt through the swarm; persist report + metrics in task_dir."""
    # No reset_id_counters(): ids are process-global and tasks may run in
    # threads (same as `cli batch`); resetting would collide concurrent boards.
    task_dir.mkdir(parents=True, exist_ok=True)
    (task_dir / "metrics.json").unlink(missing_ok=True)

    w_model = os.environ["SWARM_WORKER_MODEL"]
    s_model = os.getenv("SWARM_SYNTHESIS_MODEL", w_model)
    r_model = os.getenv("SWARM_REVIEWER_MODEL", "")
    worker = make_caller(w_model)
    synth = make_caller(s_model) if s_model != w_model else worker
    reviewer = make_caller(r_model) if r_model else None

    t0 = time.perf_counter()
    deliverable, board = run_swarm(
        Task(instruction=task["prompt"], documents=[], metadata={},
             output_dir=str(task_dir)),
        worker, synthesis_caller=synth, reviewer_caller=reviewer,
    )
    elapsed = time.perf_counter() - t0
    report = deliverable if isinstance(deliverable, str) else "\n\n".join(
        deliverable.values())
    report = report.strip()
    if not report:
        raise RuntimeError("empty deliverable")

    sources = web_sources(board.entries)
    _write_atomic(task_dir / "sources.json", json.dumps(sources, indent=1))
    _write_atomic(task_dir / "report_raw.md", report)
    report = render_citations(report, sources["titles"], sources["entries"])
    _write_atomic(task_dir / "report.md", report)
    metrics = {
        "key": task["key"],
        "prompt_sha": _prompt_sha(task["prompt"]),
        "wall_clock_seconds": round(elapsed, 1),
        "iterations": board.iteration,
        "entries": len(board.entries),
        "tokens_input": board.tokens_input,
        "tokens_output": board.tokens_output,
        "usage_by_model": board.cost_by_model,
        "pinned_sources": len(sources["titles"]),
        "references": len(set(re.findall(r"^\[(\d+)\] ", report, re.MULTILINE))),
    }
    _write_atomic(task_dir / "metrics.json", json.dumps(metrics, indent=2))
    return metrics


def emit_submission(bench: str, bench_root: Path, name: str, tasks: list[dict],
                    work_dir: Path, *, allow_partial: bool = False) -> int:
    """Publish the submission from completed tasks in work_dir.

    ``tasks`` is the FULL benchmark list. Unless ``allow_partial`` (smoke
    tests), nothing is written until every task is complete, so a failed or
    partial rerun never touches an existing submission. Returns #completed.
    """
    done = [t for t in tasks if is_done(t, work_dir / str(t["key"]))]
    if len(done) < len(tasks) and not allow_partial:
        return len(done)
    reports = {t["key"]: (work_dir / str(t["key"]) / "report.md").read_text(encoding="utf-8")
               for t in done}
    if bench == "drb1":
        out = bench_root / "data/test_data/raw_data" / f"{name}.jsonl"
        _write_atomic(out, "".join(
            json.dumps({"id": t["key"], "prompt": t["prompt"], "article": reports[t["key"]]},
                       ensure_ascii=False) + "\n" for t in done))
    else:
        # The evaluator treats every folder under report/ as a system, so
        # staging and backup live in work_dir, never next to the submission.
        out_dir = bench_root / "report" / name
        staging, backup = work_dir / "_publish_staging", work_dir / "_publish_backup"
        if staging.exists():
            shutil.rmtree(staging)
        staging.mkdir(parents=True)
        for key, text in reports.items():
            (staging / f"idx-{key}.md").write_text(text, encoding="utf-8")
        if backup.exists():
            raise RuntimeError(f"previous publish left {backup}; restore or remove it first")
        out_dir.parent.mkdir(parents=True, exist_ok=True)
        if out_dir.exists():
            shutil.move(str(out_dir), str(backup))
        try:
            shutil.move(str(staging), str(out_dir))
        except Exception:
            if backup.exists() and not out_dir.exists():
                shutil.move(str(backup), str(out_dir))
            raise
        if backup.exists():
            shutil.rmtree(backup)
    return len(done)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--bench", choices=sorted(TASK_FILES), required=True)
    p.add_argument("--bench-root", type=Path, required=True)
    p.add_argument("--name", required=True, help="submission/system name")
    p.add_argument("--ids", default="", help="comma-separated task ids/idx to run")
    p.add_argument("--lang", choices=["en", "zh"], default=None)
    p.add_argument("--work-dir", type=Path, default=None)
    p.add_argument("-j", "--workers", type=int, default=1)
    p.add_argument("--allow-partial", action="store_true",
                   help="publish even if some tasks are missing (smoke tests only)")
    args = p.parse_args()
    load_dotenv(PROJECT_ROOT / ".env")
    os.environ["SWARM_WEB_SEARCH"] = "1"

    bench_root = args.bench_root.resolve()
    work_dir = (args.work_dir or PROJECT_ROOT / "results" / "deepresearch"
                / args.bench / args.name).resolve()
    all_tasks = load_tasks(args.bench, bench_root)
    tasks = all_tasks
    if args.ids:
        wanted = {int(x) for x in args.ids.split(",") if x.strip()}
        tasks = [t for t in tasks if t["key"] in wanted]
    if args.lang:
        tasks = [t for t in tasks if t["language"] == args.lang]

    todo = [t for t in tasks if not is_done(t, work_dir / str(t["key"]))]
    print(f"{args.bench}: {len(tasks)} selected, {len(tasks) - len(todo)} already done, "
          f"work dir {work_dir}", flush=True)

    failed = []

    def _one(t):
        try:
            m = run_task(t, work_dir / str(t["key"]))
            return t["key"], (f"ok {m['wall_clock_seconds']}s {m['iterations']} iters "
                              f"{m['references']} refs")
        except Exception as e:  # keep the batch going; the task stays undone
            traceback.print_exc()
            failed.append(t["key"])
            return t["key"], f"ERROR {e}"

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        for fut in as_completed([pool.submit(_one, t) for t in todo]):
            key, msg = fut.result()
            print(f"  [{key}] {msg}", flush=True)

    n = emit_submission(args.bench, bench_root, args.name, all_tasks, work_dir,
                        allow_partial=args.allow_partial)
    state = ("COMPLETE" if n == len(all_tasks) else
             "PARTIAL, published for smoke only" if args.allow_partial else
             "PARTIAL, nothing published")
    print(f"submission: {n}/{len(all_tasks)} reports ({state})", flush=True)
    if failed:
        print(f"failed: {sorted(failed)}", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
