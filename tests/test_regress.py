"""Tests for the regress command: two scored runs, luck tests and the undo verdict."""

from __future__ import annotations

import json
import sys

import pytest

from src.cli import main
from src.regress import load, overall_luck


def _write(path, fails=(), tasks=8, checks=6, judge="j", reason="niet gevonden in artikel 6:162 BW, één keer ✓"):
    """One DELTA-style .jsonl run. fails = {(task, check)}."""
    rows = [{
        "task_id": f"area/t{t}", "judge_model": judge,
        "criteria_results": [
            {"criterion_id": f"C-{c}", "verdict": "FAIL" if (t, c) in fails else "PASS", "reasoning": reason}
            for c in range(checks)
        ],
    } for t in range(tasks)]
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows), encoding="utf-8")
    return str(path)


def _run(monkeypatch, capsys, *argv):
    monkeypatch.setattr(sys, "argv", ["irys", "regress", *argv, "--json"])
    with pytest.raises(SystemExit) as stop:
        main()
    out = capsys.readouterr().out
    return stop.value.code, json.loads(out) if out else None


def test_luck():
    assert overall_luck([-1] * 6) == pytest.approx(2 / 64)
    assert overall_luck([0, 0]) == 1.0


def test_noise_exits_0_and_damage_exits_1(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl", fails={(0, 0)})
    noise = _write(tmp_path / "noise.jsonl", fails={(1, 0)})
    bad = _write(tmp_path / "bad.jsonl", fails={(t, c) for t in range(8) for c in range(3)})

    code, r = _run(monkeypatch, capsys, base, noise)
    assert code == 0 and r["verdict"] == "nothing beyond luck"
    code, r = _run(monkeypatch, capsys, base, bad)
    assert code == 1 and r["damage"] and r["broke"] == 23


def test_one_weak_answer_is_not_damage(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl")
    new = _write(tmp_path / "new.jsonl", fails={(0, c) for c in range(6)})
    code, r = _run(monkeypatch, capsys, base, new)
    assert code == 0 and r["broke"] == 6 and r["p"] == 1.0


def test_few_tasks_are_never_called_clean(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl", tasks=5)
    new = _write(tmp_path / "new.jsonl", tasks=5, fails={(t, c) for t in range(5) for c in range(5)})
    code, r = _run(monkeypatch, capsys, base, new)
    assert code == 0 and r["verdict"].startswith("too few tasks changed")


def test_repeats_of_both_versions_count(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl")
    lucky = _write(tmp_path / "lucky.jsonl", fails={(t, 0) for t in range(4)})
    bad = _write(tmp_path / "bad.jsonl", fails={(t, c) for t in range(8) for c in range(2)})
    assert _run(monkeypatch, capsys, base, lucky)[0] == 0
    code, r = _run(monkeypatch, capsys, base, lucky, "--base-again", base, "--again", bad, "--again", bad)
    assert code == 1 and r["runs"] == [2, 3] and r["passed_after"] < r["passed_before"]


def test_undo_names_the_change(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl")
    bad = {(t, c) for t in range(6) for c in range(3)}
    new = _write(tmp_path / "new.jsonl", fails=bad)
    fixed = _write(tmp_path / "fixed.jsonl")

    code, r = _run(monkeypatch, capsys, base, new, "--again", new,
                   "--undo", f"model={fixed}", "--undo", f"prompt={new}")
    assert code == 1 and r["verdict"] == "take back model" and r["luck"] == 0


def test_verdict_must_not_depend_on_1_task(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl")
    new = _write(tmp_path / "new.jsonl", fails={(0, c) for c in range(6)} | {(1, 0)})
    fixed = _write(tmp_path / "fixed.jsonl")

    code, r = _run(monkeypatch, capsys, base, new, "--again", new, "--undo", f"model={fixed}")
    assert r["verdict"] == "not clear yet. It depends on 1 task: area/t0"


def test_unusable_input_exits_2(tmp_path, monkeypatch, capsys):
    base = _write(tmp_path / "base.jsonl")
    other = _write(tmp_path / "other.jsonl", judge="k")

    assert _run(monkeypatch, capsys, base, other) == (2, None)
    assert _run(monkeypatch, capsys, base, str(tmp_path / "missing")) == (2, None)
    assert _run(monkeypatch, capsys, base, base, "--undo", f"model={base}") == (2, None)


def test_load_folder_leaves_judge_errors_out(tmp_path):
    for name, reason in (("a", "ok"), ("b", "Judge error: timeout")):
        folder = tmp_path / "fam" / name
        folder.mkdir(parents=True)
        (folder / "scores.json").write_text(json.dumps({
            "task": f"fam/{name}", "judge_model": "j",
            "criteria_results": [{"title": "x", "verdict": "pass"},
                                 {"title": "x", "verdict": "fail", "reasoning": reason}],
        }), encoding="utf-8")

    checks, judges = load(str(tmp_path))
    assert set(checks) == {("fam/a", "x"), ("fam/a", "x #2"), ("fam/b", "x")}
    assert judges == {"j"}
