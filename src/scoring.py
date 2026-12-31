"""Task resolution and scoring with generation/judge custody separation."""
from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, runtime_checkable


@dataclass
class ScoreResult:
    score: float
    max_score: float
    all_pass: bool
    n_criteria: int
    n_passed: int
    criteria_results: list[dict]
    scorer_type: str
    judge_model: str | None = None


def validate_score_payload(payload: dict, task_id: str | None = None) -> None:
    label = f" for {task_id}" if task_id else ""
    if not isinstance(payload, dict) or not payload:
        raise ValueError(f"score payload{label} must be a non-empty JSON object")
    if "error" in payload:
        raise ValueError(f"score payload{label} contains an error")
    required = {
        "score", "max_score", "all_pass", "n_criteria", "n_passed",
        "criteria_results", "scorer_type",
    }
    missing = sorted(required - set(payload))
    if missing:
        raise ValueError(f"score payload{label} missing: {', '.join(missing)}")
    for key in ("score", "max_score", "n_criteria", "n_passed"):
        value = payload[key]
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError(f"score payload{label} has invalid {key}")
    if payload["n_criteria"] <= 0 or payload["max_score"] <= 0:
        raise ValueError(f"score payload{label} has invalid score totals")
    if payload["n_passed"] != payload["score"]:
        raise ValueError(f"score payload{label} has inconsistent score and pass count")
    if payload["n_criteria"] != payload["max_score"]:
        raise ValueError(f"score payload{label} has inconsistent criteria and maximum score")
    criteria = payload["criteria_results"]
    if not isinstance(criteria, list) or len(criteria) != payload["n_criteria"]:
        raise ValueError(f"score payload{label} has inconsistent criteria counts")
    if any(
        not isinstance(item, dict) or item.get("verdict") not in {"pass", "fail"}
        for item in criteria
    ):
        raise ValueError(f"score payload{label} has invalid criteria results")
    passed = sum(item["verdict"] == "pass" for item in criteria)
    if payload["n_passed"] != passed:
        raise ValueError(f"score payload{label} has inconsistent pass count")
    if not isinstance(payload["all_pass"], bool) or payload["all_pass"] != (
        payload["n_passed"] == payload["n_criteria"]
    ):
        raise ValueError(f"score payload{label} has inconsistent all_pass")
    if not isinstance(payload["scorer_type"], str) or not payload["scorer_type"].strip():
        raise ValueError(f"score payload{label} has invalid scorer_type")
    identity = payload.get("run_id", payload.get("task"))
    if task_id is not None and identity != task_id:
        raise ValueError(f"score payload{label} has missing or mismatched task identity")


@runtime_checkable
class Scorer(Protocol):
    def score_task(self, task_data: dict, run_dir: Path, **kwargs) -> ScoreResult: ...


@dataclass
class TaskSource:
    name: str
    type: str
    root: Path
    default_scorer: str | None = None


@dataclass
class ResolvedTask:
    task_id: str
    task_dir: Path
    source: TaskSource
    scorer_name: str


class TaskResolver:
    def __init__(self, manifest: dict):
        self._sources: dict[str, TaskSource] = {}
        self._manifest = manifest
        if "sources" in manifest:
            for source in manifest["sources"]:
                root = Path(os.path.expandvars(source["root"]))
                self._sources[source["name"]] = TaskSource(
                    name=source["name"],
                    type=source["type"],
                    root=root,
                    default_scorer=source.get("default_scorer"),
                )
        elif "bench_root" in manifest:
            root = Path(os.path.expandvars(manifest["bench_root"]))
            self._sources["harvey_lab"] = TaskSource(
                name="harvey_lab", type="harvey_lab", root=root,
                default_scorer="harvey",
            )

    @property
    def sources(self) -> dict[str, TaskSource]:
        return dict(self._sources)

    def resolve(self, task_entry: dict) -> ResolvedTask:
        task_id = task_entry["task_id"]
        source_name = task_entry.get("source")
        source = self._sources.get(source_name) if source_name else None
        if source_name and source is None:
            raise ValueError(f"Unknown source '{source_name}' for task {task_id}")
        if source is None and len(self._sources) == 1:
            source = next(iter(self._sources.values()))
        if source is None:
            for candidate in self._sources.values():
                if (candidate.root / "tasks" / task_id / "task.json").is_file():
                    source = candidate
                    break
        if source is None:
            raise ValueError(f"Task {task_id} not found in any source")
        task_dir = source.root / "tasks" / task_id
        return ResolvedTask(
            task_id=task_id,
            task_dir=task_dir,
            source=source,
            scorer_name=self._resolve_scorer(task_entry, task_dir, source),
        )

    @staticmethod
    def _resolve_scorer(task_entry: dict, task_dir: Path, source: TaskSource) -> str:
        task_json = task_dir / "task.json"
        if task_json.is_file():
            data = json.loads(task_json.read_text(encoding="utf-8-sig"))
            if data.get("scorer"):
                return data["scorer"]
        if source.default_scorer:
            return source.default_scorer
        if source.type == "harvey_lab":
            return "harvey"
        raise ValueError(
            f"Task {task_entry['task_id']}: no scorer specified in task.json, "
            f"no default_scorer on source '{source.name}', and source type "
            f"'{source.type}' has no implicit default."
        )


def load_manifest_for_scoring(
    results_dir: Path,
    manifest_override: Path | None = None,
    bench_root_override: Path | None = None,
) -> dict:
    if manifest_override and manifest_override.is_file():
        return json.loads(manifest_override.read_text(encoding="utf-8-sig"))
    persisted = results_dir / "manifest.json"
    if persisted.is_file():
        return json.loads(persisted.read_text(encoding="utf-8-sig"))
    bench_root = bench_root_override or os.getenv("HARVEY_BENCH_ROOT")
    if bench_root:
        return {"bench_root": str(bench_root)}
    raise RuntimeError(
        "Cannot determine scoring context. Provide --manifest, ensure results_dir "
        "has manifest.json, or set HARVEY_BENCH_ROOT."
    )


class HarveyLabScorer:
    def __init__(self, bench_root: Path, judge_model: str | None = None):
        self._bench_root = bench_root
        self._judge_model = judge_model or os.getenv("IRYS_JUDGE_MODEL", "").strip()
        if not self._judge_model:
            raise ValueError("Harvey scoring requires --judge-model or IRYS_JUDGE_MODEL")
        if str(bench_root) not in sys.path:
            sys.path.insert(0, str(bench_root))

    def score_task(self, task_data: dict, run_dir: Path, **kwargs) -> ScoreResult:
        from evaluation.judge import Judge
        from evaluation.scoring import score_rubric

        criteria = task_data.get("criteria", [])
        result = score_rubric(
            criteria=criteria,
            run_dir=run_dir,
            judge=Judge(model=self._judge_model),
            task_desc=task_data.get("title", ""),
            parallel=kwargs.get("concurrency", 1),
        )
        criteria_results = result.criteria_results
        n_passed = sum(cr.get("verdict") == "pass" for cr in criteria_results)
        return ScoreResult(
            score=result.score,
            max_score=result.max_score,
            all_pass=result.score == result.max_score,
            n_criteria=len(criteria),
            n_passed=n_passed,
            criteria_results=criteria_results,
            scorer_type="harvey",
            judge_model=self._judge_model,
        )


def extract_artifact_text(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix == ".docx":
        from docx import Document

        from docx.oxml.table import CT_Tbl
        from docx.oxml.text.paragraph import CT_P
        from docx.table import Table
        from docx.text.paragraph import Paragraph

        document = Document(str(path))
        parts = []
        table_index = 0

        def extract_table(table) -> None:
            nonlocal table_index
            table_index += 1
            parts.append(f"Table {table_index}")
            for row in table.rows:
                parts.append(" | ".join(cell.text for cell in row.cells))
                for cell in row.cells:
                    for nested in cell.tables:
                        extract_table(nested)

        for element in document.element.body.iterchildren():
            if isinstance(element, CT_P):
                parts.append(Paragraph(element, document).text)
            elif isinstance(element, CT_Tbl):
                extract_table(Table(element, document))
        return "\n".join(parts)
    if suffix == ".xlsx":
        from openpyxl import load_workbook

        workbook = load_workbook(str(path), read_only=True, data_only=False)
        try:
            parts = []
            for sheet in workbook.worksheets:
                parts.append(f"Sheet: {sheet.title}")
                for row in sheet.iter_rows(values_only=True):
                    parts.append(" | ".join("" if value is None else str(value) for value in row))
            return "\n".join(parts)
        finally:
            workbook.close()
    if suffix in {".md", ".txt", ".json"}:
        return path.read_text(encoding="utf-8-sig")
    raise ValueError(f"Unsupported artifact type: {path.name}")


def extract_artifacts(output_dir: Path) -> str:
    parts = []
    supported = {".docx", ".xlsx", ".md", ".txt", ".json"}
    for path in sorted(output_dir.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in supported:
            continue
        relative = path.relative_to(output_dir)
        lowered_name = relative.name.lower()
        if any(part.lower() in {"loop", "state"} for part in relative.parts[:-1]):
            continue
        if lowered_name.endswith(".json") and lowered_name.startswith(
            ("blackboard", "board_snapshot", "synthesis_packet")
        ):
            continue
        name = relative.as_posix()
        parts.append(f"--- {name} ---\n{extract_artifact_text(path)}")
    return "\n\n".join(parts)


def parse_judge_verdict(response: str) -> tuple[str, str]:
    lines = response.strip().splitlines()
    verdict = lines[0].strip() if lines else ""
    if verdict not in {"PASS", "FAIL"}:
        raise ValueError("Judge response must begin with exactly PASS or FAIL")
    return verdict.lower(), "\n".join(lines[1:]).strip()


class LLMJudgeScorer:
    def __init__(self, judge_model: str | None = None):
        self._judge_model = judge_model or os.getenv("IRYS_JUDGE_MODEL", "").strip()
        if not self._judge_model:
            raise ValueError("LLM judging requires --judge-model or IRYS_JUDGE_MODEL")

    def score_task(self, task_data: dict, run_dir: Path, **kwargs) -> ScoreResult:
        criteria = task_data.get("criteria", [])
        if not criteria:
            raise ValueError("LLMJudgeScorer requires 'criteria' in task.json")
        output_dir = run_dir / "output"
        if not output_dir.is_dir():
            results = [
                {
                    "title": criterion.get("title", f"criterion_{index}"),
                    "verdict": "fail",
                    "reasoning": "No output directory found",
                }
                for index, criterion in enumerate(criteria)
            ]
            return ScoreResult(
                score=0, max_score=len(criteria), all_pass=False,
                n_criteria=len(criteria), n_passed=0, criteria_results=results,
                scorer_type="llm_judge", judge_model=self._judge_model,
            )

        output_text = extract_artifacts(output_dir)
        from .providers import make_caller

        caller = make_caller(self._judge_model)
        criteria_results = []
        for index, criterion in enumerate(criteria):
            title = criterion.get("title", f"criterion_{index}")
            prompt = (
                "You are an evaluation judge. Assess whether the output meets the criterion.\n\n"
                f"CRITERION: {title}\n"
                f"DESCRIPTION: {criterion.get('description', '')}\n\n"
                f"OUTPUT:\n{output_text}\n\n"
                "Respond with PASS or FAIL as the entire first line, followed by "
                "brief reasoning on subsequent lines."
            )
            response = caller.complete(
                prompt, max_tokens=1024, temperature=0.0, json_mode=False
            ).text
            verdict, reasoning = parse_judge_verdict(response)
            criteria_results.append({
                "title": title, "verdict": verdict, "reasoning": reasoning,
            })
        n_passed = sum(item["verdict"] == "pass" for item in criteria_results)
        return ScoreResult(
            score=n_passed,
            max_score=len(criteria),
            all_pass=n_passed == len(criteria),
            n_criteria=len(criteria),
            n_passed=n_passed,
            criteria_results=criteria_results,
            scorer_type="llm_judge",
            judge_model=self._judge_model,
        )


class FileCheckScorer:
    def score_task(self, task_data: dict, run_dir: Path, **kwargs) -> ScoreResult:
        deliverables = task_data.get("deliverables", {})
        if not deliverables:
            raise ValueError("FileCheckScorer requires 'deliverables' in task.json")
        output_dir = run_dir / "output"
        criteria_results = []
        for key, filename in deliverables.items():
            expected = output_dir / filename
            exists = expected.is_file() and expected.stat().st_size > 0
            if exists:
                reasoning = f"{filename} exists ({expected.stat().st_size} bytes)"
            elif expected.exists():
                reasoning = f"{filename} exists but is empty"
            else:
                reasoning = f"{filename} not found in output/"
            criteria_results.append({
                "title": f"deliverable_{key}: {filename}",
                "verdict": "pass" if exists else "fail",
                "reasoning": reasoning,
            })
        n_passed = sum(item["verdict"] == "pass" for item in criteria_results)
        return ScoreResult(
            score=n_passed, max_score=len(deliverables),
            all_pass=n_passed == len(deliverables), n_criteria=len(deliverables),
            n_passed=n_passed, criteria_results=criteria_results,
            scorer_type="file_check",
        )


def create_scorer(
    scorer_name: str,
    bench_root: Path | None = None,
    judge_model: str | None = None,
) -> Scorer:
    if scorer_name == "harvey":
        if not bench_root:
            raise ValueError("HarveyLabScorer requires bench_root")
        return HarveyLabScorer(bench_root=bench_root, judge_model=judge_model)
    if scorer_name == "llm_judge":
        return LLMJudgeScorer(judge_model=judge_model)
    if scorer_name == "file_check":
        return FileCheckScorer()
    raise ValueError(
        f"Unknown scorer '{scorer_name}'. Available: file_check, harvey, llm_judge"
    )
