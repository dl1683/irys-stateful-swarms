"""Which checks broke between two scored runs, is it more than luck, and which change did it?

Method from Unsaid (MIT), https://github.com/Sudarsh3301/unsaid
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path


def _stop(message: str):
    """Exit 2 for unusable input, so CI never reads it as damage (exit 1)."""
    print(message, file=sys.stderr)
    sys.exit(2)


def _warn(message: str):
    print(message, file=sys.stderr)


def load(path: str) -> tuple[dict, set]:
    """Return {(task, check): (verdict, title, reason)} and the judge models."""
    p, checks, judges, tasks, errors = Path(path), {}, set(), set(), 0
    if not p.exists():
        _stop(f"Cannot find {path}")
    try:
        if p.is_dir():
            texts = [f.read_text(encoding="utf-8-sig") for f in sorted(p.rglob("scores.json"))]
        else:
            texts = p.read_text(encoding="utf-8-sig").split("\n")
        for row in (json.loads(t) for t in texts if t.strip()):
            task = isinstance(row, dict) and (row.get("task") or row.get("task_id"))
            if not task or not isinstance(row.get("criteria_results"), list):
                _stop(f"{path}: no task or no criteria_results. Give a results folder after "
                      "`python -m src.cli score`, or a DELTA scores .jsonl")
            if task in tasks:
                _stop(f"{path} has {task} 2 times. Give 1 run at a time")
            tasks.add(task)
            judges.add(row.get("judge_model"))
            seen = Counter()
            for i, c in enumerate(row["criteria_results"]):
                verdict, why = str(c.get("verdict")).lower(), str(c.get("reasoning") or "")
                name = str(c.get("criterion_id") or c.get("id") or c.get("title") or f"check {i + 1}")
                seen[name] += 1  # counted before a check is left out, so a name means the same check in each run
                if verdict not in ("pass", "fail") or why.startswith("Judge error"):
                    errors += 1  # the judge failed, not the swarm
                    continue
                if seen[name] > 1:
                    name += f" #{seen[name]}"
                checks[task, name] = verdict, str(c.get("title") or c.get("type") or ""), " ".join(why.split())
    except (OSError, ValueError, AttributeError, TypeError) as e:
        _stop(f"{path}: cannot read scores: {e}")
    if not checks:
        _stop(f"{path}: no scored checks. Score this run first")
    if errors:
        _warn(f"{path}: {errors} checks left out, the judge gave no verdict")
    return checks, judges - {None}


def overall_luck(nets: list[int]) -> float:
    """Exact sign-flip test on the net change of each task (checks in a task move together)."""
    ways = {0: 1}
    for net in filter(None, nets):
        new = Counter()
        for total, count in ways.items():
            new[total + net] += count
            new[total - net] += count
        ways = new
    seen = abs(sum(nets))
    return sum(c for total, c in ways.items() if abs(total) >= seen) / sum(ways.values())


def _mean(values: list[int]) -> float:
    return round(sum(values) / max(1, len(values)), 1)


def decide(keys, base, new, again, undo) -> tuple[str | None, float, dict]:
    """The change to take back (or None), how many return by luck, and how many return per undo."""
    broke = [k for k in keys if (base[k][0], new[k][0]) == ("pass", "fail")]
    back = lambda run: sum(run[k][0] == "pass" for k in broke)
    luck = _mean([back(run) for run in again])
    came = {name: _mean([back(run) for run in runs]) for name, runs in undo.items()}
    top = sorted(came, key=lambda n: -came[n])
    # take back = it restores half of the broken checks, 1.5 times as many as the next change and as luck, and 3 more
    rival = max([luck] + [came[n] for n in top[1:]])
    clear = top and came[top[0]] * 2 >= len(broke) and came[top[0]] >= 1.5 * rival and came[top[0]] >= rival + 3
    return (top[0] if clear else None), luck, came


def compare(base_path: str, new_path: str, again_paths=(), undo_paths=(), base_again_paths=()) -> dict:
    """undo_paths is a list of (name, run path). Returns the whole result as plain data."""
    judges, loaded = set(), []

    def get(path):
        checks, found = load(path)
        judges.update(found)
        loaded.append((path, checks))
        return checks

    base, new = get(base_path), get(new_path)
    again, base_again, undo = [get(p) for p in again_paths], [get(p) for p in base_again_paths], {}
    for name, path in undo_paths:
        undo.setdefault(name, []).append(get(path))
    if len(judges) > 1:
        _stop(f"These runs have different judges: {', '.join(sorted(judges))}. Score them with the same --judge-model")
    not_scored = {}
    for path, run in loaded[1:]:
        lost = sorted({t for t, _ in base} - {t for t, _ in run})
        if lost:
            not_scored[path] = lost
            _warn(f"Not scored in {path}: {', '.join(lost)}")
    both = [k for k in base if k in new]
    if not both:
        _stop("The 2 runs have no check in common")

    broke = [k for k in both if (base[k][0], new[k][0]) == ("pass", "fail")]
    fixed = [k for k in both if (base[k][0], new[k][0]) == ("fail", "pass")]
    lost_by = Counter(t for t, _ in broke)
    tasks = sorted({t for t, _ in both})
    # Repeats count too. The task is the unit: 1 weak answer can fail many of its checks at once
    olds, news = [base, *base_again], [new, *again]
    shared = [k for k in both if all(k in run for run in olds + news)]
    passed = lambda runs, t: sum(run[k][0] == "pass" for run in runs for k in shared if k[0] == t)
    nets = [passed(news, t) * len(olds) - passed(olds, t) * len(news) for t in tasks]
    p = overall_luck(nets)
    damage = p < 0.05 and sum(nets) < 0
    mean = lambda runs: round(sum(passed(runs, t) for t in tasks) / len(runs), 1)
    result = {
        "tasks": len(tasks), "checks": len(both), "broke": len(broke), "better": len(fixed),
        "failing_before": sum(base[k][0] == "fail" for k in both),
        "failing_after": sum(new[k][0] == "fail" for k in both),
        "runs": [len(olds), len(news)], "passed_before": mean(olds), "passed_after": mean(news),
        "p": p, "damage": damage, "not_scored": not_scored,
        "broken": [{"task": t, "check": c, "title": new[t, c][1], "reason": new[t, c][2]} for t, c in broke],
        "luck": None, "undo": {}, "broke_compared": None, "verdict": None,
    }
    if not broke or not undo:
        if again and broke:
            keys = [k for k in both if all(k in run for _, run in loaded)]
            in_all = set(keys)
            result.update(broke_compared=sum(k in in_all for k in broke),
                          luck=decide(keys, base, new, again, {})[1])
        result["verdict"] = ("damage is bigger than luck. To find the cause, use --again and --undo"
                             if damage else "too few tasks changed to rule out luck, 6 or more are needed"
                             if sum(map(bool, nets)) < 6 and sum(nets) < 0 else "nothing beyond luck")
        return result

    # the verdict compares the same checks in every run: a check that a run lacks would look like less luck, or less harm
    keys = [k for k in both if all(k in run for _, run in loaded)]
    in_all = set(keys)
    broke = [k for k in broke if k in in_all]
    result["broke_compared"] = len(broke)
    if len(keys) < len(both):
        _warn(f"{len(both) - len(keys)} checks are missing in a repeat or undo run. The verdict uses the other {len(keys)}.")
    if not broke:
        result["verdict"] = "not clear yet. No broken check is in every run"
        return result
    guilty, luck, came = decide(keys, base, new, again, undo)
    left = {n: sum(sum(run[k][0] == "fail" for k in keys) for run in runs) / len(runs) for n, runs in undo.items()}
    result.update(luck=luck, undo={n: {"came_back": came[n], "failing": left[n]} for n in undo})
    why = "not clear yet. Do not guess, run more tasks or repeats"
    if guilty:  # 1 cut-off document can break 30 checks: the verdict must hold without the task that carries it most
        top = max(lost_by, key=lambda t: sum(run[k][0] == "pass" for run in undo[guilty] for k in broke if k[0] == t))
        rest = [k for k in keys if k[0] != top]
        if not any(k[0] != top for k in broke) or decide(rest, base, new, again, undo)[0] != guilty:
            guilty, why = None, f"not clear yet. It depends on 1 task: {top}"
        elif left[guilty] >= sum(new[k][0] == "fail" for k in keys):
            guilty, why = None, f"{guilty} broke these checks, but it repairs as many others. Your call"
    result["verdict"] = f"take back {guilty}" if guilty else why
    return result


def report(r: dict):
    print(f"{r['tasks']} tasks, {r['checks']} checks. {r['broke']} broke, {r['better']} got better. "
          f"Failing: {r['failing_before']} -> {r['failing_after']}.")
    print(f"Passed on average: {r['passed_before']:g} -> {r['passed_after']:g} ({r['runs'][0]} and {r['runs'][1]} runs). "
          f"Chance that this is luck: p={r['p']:.4g}.")
    by_task = {}
    for b in r["broken"]:
        by_task.setdefault(b["task"], []).append(b)
    for task, items in sorted(by_task.items(), key=lambda x: (-len(x[1]), x[0])):
        print(f"\n{task}: {len(items)} broke")
        for b in items[:5]:
            title = "" if b["title"] in ("", b["check"]) else " " + b["title"]
            print(f"  {b['check']}{title}: {b['reason'][:160]}")
        if len(items) > 5:
            print(f"  and {len(items) - 5} more")
    print()
    if r["luck"] is not None:
        print(f"Change nothing, run again: {r['luck']:g} of {r['broke_compared']} broken checks come back by luck")
    for name, u in r["undo"].items():
        print(f"Undo {name}: {u['came_back']:g} come back, {u['failing']:g} failing")
    print(f"Verdict: {r['verdict']}.")


def main(args):
    """Exit 1 only when damage is bigger than luck, 2 for unusable input, else 0."""
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    if any("=" not in u for u in args.undo):
        _stop("--undo needs NAME=RUN")
    if args.undo and not args.again:
        _stop("--undo needs --again: checks also come back by luck")
    r = compare(args.base, args.new, args.again, [u.split("=", 1) for u in args.undo], args.base_again)
    if args.json:
        print(json.dumps(r, indent=2, ensure_ascii=False))
    else:
        report(r)
    sys.exit(1 if r["damage"] else 0)
