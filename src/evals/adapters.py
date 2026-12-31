from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from hashlib import sha256
from typing import Any, Protocol, runtime_checkable
from uuid import uuid4


def _generation_id() -> str:
    return f"generation-{uuid4().hex}"

from ..loop import LoopConfig, run_loop
from ..models import Document, Task
from ..providers import make_caller
from ..runner import _clear_deliverables, _generation_documents, _persist_loop_outputs
from ..scoring import ScoreResult, create_scorer, validate_score_payload


@dataclass
class EvalTask:
    id: str
    generation: Task
    judge_data: dict[str, Any] = field(default_factory=dict, repr=False)

    @property
    def task(self) -> Task:
        return self.generation


@runtime_checkable
class EvalAdapter(Protocol):
    name: str

    def load_tasks(self) -> list[EvalTask]: ...

    def run_task(self, task: Task, output_dir: Path, **kwargs) -> dict[str, Any]: ...

    def score_task(
        self, task: EvalTask, run_dir: Path, **kwargs
    ) -> ScoreResult | dict[str, Any]: ...


class EvalBatchIncomplete(RuntimeError):
    def __init__(self, errors: dict[str, str]):
        self.errors = errors
        detail = "; ".join(f"{task_id}: {error}" for task_id, error in errors.items())
        super().__init__(f"Evaluation batch incomplete ({len(errors)} error(s)): {detail}")


class LoopEvalAdapter:
    name = "local"
    web_search = False

    def run_task(self, task: Task, output_dir: Path, **kwargs) -> dict[str, Any]:
        worker_spec = kwargs.get("worker_model")
        if not worker_spec:
            raise ValueError("worker_model is required")
        smart_spec = kwargs.get("smart_model")
        worker = kwargs.get("worker_caller") or make_caller(worker_spec)
        smart = kwargs.get("smart_caller")
        if smart is None:
            smart = make_caller(smart_spec) if smart_spec and smart_spec != worker_spec else worker
        config = kwargs.get("config") or LoopConfig.from_env()
        if self.web_search:
            config = replace(config, web_search_enabled=True)
        artifact_dir = output_dir / "output"
        state_dir = output_dir / "state"
        _clear_deliverables(artifact_dir)
        state_dir.mkdir(parents=True, exist_ok=True)
        result = run_loop(
            task, worker, smart_caller=smart, config=config, output_dir=state_dir
        )
        answer = result.get("answer") or ""
        files = dict(result.get("files") or {})
        if files:
            _persist_loop_outputs(result, task.deliverables, artifact_dir)
            files = dict(result["files"])
        else:
            if not isinstance(answer, str) or not answer.strip():
                raise RuntimeError("loop returned no answer or files")
            report = artifact_dir / "report.md"
            report.write_text(answer, encoding="utf-8")
            files = {"report.md": str(report)}
        return {
            "answer": answer,
            "files": files,
            "citations": result.get("citations") or [],
            "metrics": result.get("metrics") or {},
            "receipt": result.get("receipt") or {},
        }

    def score_task(self, task: EvalTask, run_dir: Path, **kwargs) -> ScoreResult:
        raise NotImplementedError


def _deliverables(data: dict) -> dict[str, str]:
    raw = data.get("deliverables", {})
    return {
        str(key): str(value)
        for key, value in raw.items()
        if isinstance(value, str) and value.strip()
    } if isinstance(raw, dict) else {}


def _generation_metadata(data: dict) -> dict:
    return {
        "title": data.get("title", ""),
        "work_type": data.get("work_type", ""),
        "deliverables": _deliverables(data),
    }


class LocalEvalAdapter(LoopEvalAdapter):
    name = "local"
    default_scorer = "llm_judge"

    def __init__(self, root: Path):
        self.root = Path(root)

    def load_tasks(self) -> list[EvalTask]:
        tasks = []
        for task_json in sorted((self.root / "tasks").rglob("task.json")):
            data = json.loads(task_json.read_text(encoding="utf-8-sig"))
            task_dir = task_json.parent
            task_id = task_dir.relative_to(self.root / "tasks").as_posix()
            instruction = data.get("instructions") or data.get("instruction") or ""
            if not instruction and (task_dir / "instruction.md").is_file():
                instruction = (task_dir / "instruction.md").read_text(encoding="utf-8")
            generation = Task(
                id=_generation_id(),
                instruction=instruction,
                documents=_generation_documents(task_dir, data),
                deliverables=_deliverables(data),
                metadata=_generation_metadata(data),
            )
            judge_data = {
                "task_data": data,
                "scorer": data.get("scorer", self.default_scorer),
            }
            tasks.append(EvalTask(task_id, generation, judge_data))
        return tasks

    def score_task(self, task: EvalTask, run_dir: Path, **kwargs) -> ScoreResult:
        scorer = create_scorer(
            task.judge_data["scorer"],
            bench_root=self.root,
            judge_model=kwargs.get("judge_model"),
        )
        return scorer.score_task(
            task.judge_data["task_data"], run_dir,
            concurrency=kwargs.get("concurrency", 1),
        )


class HarveyEvalAdapter(LocalEvalAdapter):
    name = "harvey"
    default_scorer = "harvey"


class DeltaEvalAdapter(LoopEvalAdapter):
    name = "delta"
    web_search = True

    def __init__(self, root: Path):
        self.root = Path(root)

    def _task_file(self) -> Path:
        nested = self.root / "data" / "tasks.jsonl"
        return nested if nested.is_file() else self.root / "tasks.jsonl"

    def load_tasks(self) -> list[EvalTask]:
        tasks = []
        with self._task_file().open(encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                data = json.loads(line)
                task_id = str(data["task_id"])
                prompt = data.get("prompt") or data.get("instruction") or ""
                if isinstance(prompt, dict):
                    instruction = prompt.get("nl") or prompt.get("en") or ""
                else:
                    instruction = str(prompt)
                generation = Task(
                    id=_generation_id(),
                    instruction=instruction,
                    metadata={"title": data.get("title", "")},
                )
                tasks.append(EvalTask(task_id, generation, {"task_data": data}))
        return tasks

    def score_task(self, task: EvalTask, run_dir: Path, **kwargs) -> ScoreResult:
        data = dict(task.judge_data["task_data"])
        data["criteria"] = [
            {
                "title": str(criterion.get("id", f"criterion_{index}")),
                "description": (
                    criterion.get("pass_criteria", {}).get("nl")
                    or criterion.get("description", "")
                ),
            }
            for index, criterion in enumerate(data.get("criteria", []))
        ]
        scorer = create_scorer("llm_judge", judge_model=kwargs.get("judge_model"))
        return scorer.score_task(data, run_dir)


class DeepResearchEvalAdapter(LoopEvalAdapter):
    name = "deepresearch"
    web_search = True

    def __init__(self, root: Path, *, bench: str = "drb1"):
        if bench not in {"drb1", "drb2"}:
            raise ValueError("DeepResearch bench must be drb1 or drb2")
        self.root = Path(root)
        self.bench = bench
        self.name = bench

    def load_tasks(self) -> list[EvalTask]:
        relative = (
            Path("data/prompt_data/query.jsonl")
            if self.bench == "drb1"
            else Path("tasks_and_rubrics.jsonl")
        )
        tasks = []
        with (self.root / relative).open(encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                data = json.loads(line)
                task_id = str(data["id"] if self.bench == "drb1" else data["idx"])
                generation = Task(
                    id=_generation_id(),
                    instruction=str(data["prompt"]),
                    metadata={"language": data.get("language", "")},
                )
                tasks.append(EvalTask(task_id, generation, {"task_data": data}))
        return tasks

    def score_task(self, task: EvalTask, run_dir: Path, **kwargs) -> ScoreResult:
        data = dict(task.judge_data["task_data"])
        if not data.get("criteria") and data.get("rubrics"):
            data["criteria"] = [
                {"title": f"criterion_{index}", "description": str(rubric)}
                for index, rubric in enumerate(data["rubrics"])
            ]
        scorer = create_scorer("llm_judge", judge_model=kwargs.get("judge_model"))
        return scorer.score_task(data, run_dir)


_SCIENCE_NUM_UNIT_RE = re.compile(
    r"(?<![A-Za-z0-9_.])(-?\d+(?:\.\d+)?)\s*(%|umol/min|ppm|nm|x|K)?(?![A-Za-z0-9_.])",
    re.IGNORECASE,
)


def extract_science_quantities(answer: str) -> list[tuple[float, str]]:
    """Extract (numeric_value, normalized_unit) pairs from model output."""
    norm = answer.replace(",", "")
    out: list[tuple[float, str]] = []
    for num_str, unit in _SCIENCE_NUM_UNIT_RE.findall(norm):
        try:
            out.append((float(num_str), (unit or "").lower()))
        except ValueError:
            continue
    return out


def match_science_target(quantities: list[tuple[float, str]], target: dict[str, Any]) -> bool:
    """Check whether a single expected (value, unit, tol) target is matched."""
    val = float(target["value"])
    tol = float(target.get("tol", 0.01))
    req_unit = str(target.get("unit", "")).lower()
    for q_val, q_unit in quantities:
        if abs(q_val - val) <= tol:
            if not req_unit or not q_unit or q_unit == req_unit:
                return True
    return False


class ScienceQAEvalAdapter(LoopEvalAdapter):
    name = "science_qa"
    web_search = False

    def __init__(self, root: Path):
        self.root = Path(root)

    def load_tasks(self) -> list[EvalTask]:
        tasks_path = self.root / "data" / "tasks.jsonl"
        gold_path = self.root / "data" / "gold.jsonl"
        gold_by_id: dict[str, dict[str, Any]] = {}
        if gold_path.is_file():
            with gold_path.open(encoding="utf-8") as handle:
                for line in handle:
                    if line.strip():
                        row = json.loads(line)
                        gold_by_id[str(row["task_id"])] = row
        tasks: list[EvalTask] = []
        with tasks_path.open(encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                data = json.loads(line)
                task_id = str(data["task_id"])
                docs = [
                    Document(
                        id=f"doc_{idx + 1}",
                        name=str(d["name"]),
                        text=str(d["text"]),
                    )
                    for idx, d in enumerate(data.get("docs", []))
                ]
                generation = Task(
                    id=_generation_id(),
                    instruction=(
                        f"{data['question']}\n"
                        "State final numerical values with units clearly."
                    ),
                    documents=docs,
                    metadata={
                        "title": data.get("title", ""),
                        "domain": data.get("domain", ""),
                    },
                )
                gold_row = gold_by_id.get(task_id, {})
                tasks.append(EvalTask(task_id, generation, {"gold": gold_row}))
        return tasks

    def score_task(self, task: EvalTask, run_dir: Path, **kwargs) -> dict[str, Any]:
        result = kwargs.get("result") or {}
        answer = result.get("answer") or ""
        if not answer:
            report = run_dir / "output" / "report.md"
            if report.is_file():
                answer = report.read_text(encoding="utf-8")
        gold = task.judge_data.get("gold") or {}
        expected = list(gold.get("expected") or [])
        quantities = extract_science_quantities(str(answer))
        criteria_results = []
        for idx, target in enumerate(expected):
            passed = match_science_target(quantities, target)
            criteria_results.append(
                {
                    "title": f"target_{idx + 1}",
                    "expected": target,
                    "verdict": "pass" if passed else "fail",
                }
            )
        n_criteria = len(criteria_results)
        n_passed = sum(1 for item in criteria_results if item["verdict"] == "pass")
        payload = asdict(
            ScoreResult(
                score=n_passed,
                max_score=n_criteria,
                all_pass=(n_criteria > 0 and n_passed == n_criteria),
                n_criteria=n_criteria,
                n_passed=n_passed,
                criteria_results=criteria_results,
                scorer_type="science_qa_numeric",
            )
        )
        payload["task"] = task.id
        return payload


def get_eval_adapter(name: str, root: Path, **kwargs) -> EvalAdapter:
    normalized = name.strip().lower()
    if normalized == "local":
        return LocalEvalAdapter(root)
    if normalized in {"harvey", "harvey_lab"}:
        return HarveyEvalAdapter(root)
    if normalized == "delta":
        return DeltaEvalAdapter(root)
    if normalized in {"science_qa", "scienceqa"}:
        return ScienceQAEvalAdapter(root)
    if normalized in {"deepresearch", "drb1", "drb2"}:
        bench = kwargs.get("bench") or ("drb2" if normalized == "drb2" else "drb1")
        return DeepResearchEvalAdapter(root, bench=bench)
    raise ValueError(f"Unknown evaluation adapter '{name}'")


def _write_batch_atomic(output_dir: Path, payload: dict[str, Any]) -> None:
    destination = output_dir / "batch.json"
    temporary = output_dir / f".batch.{uuid4().hex}.tmp"
    try:
        temporary.write_text(
            json.dumps(payload, indent=2, default=str), encoding="utf-8"
        )
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def run_eval_batch(
    adapter: EvalAdapter,
    output_dir: Path,
    *,
    worker_model: str | None = None,
    smart_model: str | None = None,
    score: bool = False,
    judge_model: str | None = None,
) -> list[dict[str, Any]]:
    output_dir.mkdir(parents=True, exist_ok=True)
    _write_batch_atomic(output_dir, {
        "adapter": adapter.name, "status": "incomplete", "tasks": [], "errors": {},
    })
    tasks = adapter.load_tasks()
    if not tasks:
        errors = {"<batch>": "adapter returned no tasks"}
        _write_batch_atomic(output_dir, {
            "adapter": adapter.name, "status": "incomplete", "tasks": [],
            "errors": errors,
        })
        raise EvalBatchIncomplete(errors)
    ids = [task.id for task in tasks]
    if len(ids) != len(set(ids)):
        raise ValueError("Evaluation adapter returned duplicate task IDs")
    results = []
    errors: dict[str, str] = {}
    for eval_task in tasks:
        safe_slug = eval_task.id.replace("/", "__")
        task_hash = sha256(eval_task.id.encode("utf-8")).hexdigest()[:8]
        run_dir = output_dir / f"{safe_slug}_{task_hash}"
        run_dir.mkdir(parents=True, exist_ok=True)
        try:
            generated = adapter.run_task(
                eval_task.generation,
                run_dir,
                worker_model=worker_model,
                smart_model=smart_model,
            )
            if not isinstance(generated, dict) or not (
                generated.get("answer") or generated.get("files")
            ):
                raise RuntimeError("adapter returned an incomplete generation result")
            record: dict[str, Any] = {"task_id": eval_task.id, "generation": generated}
            if score:
                scored = adapter.score_task(
                    eval_task, run_dir, result=generated, judge_model=judge_model
                )
                if scored is None or (isinstance(scored, dict) and not scored):
                    raise RuntimeError("adapter returned an incomplete score result")
                if not isinstance(scored, (ScoreResult, dict)):
                    raise RuntimeError("adapter returned an invalid score result")
                score_payload = asdict(scored) if isinstance(scored, ScoreResult) else scored
                validate_score_payload(score_payload)
                record["score"] = score_payload
            (run_dir / "result.json").write_text(
                json.dumps(record, indent=2, default=str), encoding="utf-8"
            )
            results.append(record)
        except Exception as exc:
            errors[eval_task.id] = str(exc)
            (run_dir / "error.json").write_text(
                json.dumps({"task_id": eval_task.id, "error": str(exc)}, indent=2),
                encoding="utf-8",
            )
    if errors or len(results) != len(tasks):
        missing = set(ids) - {item["task_id"] for item in results} - set(errors)
        for task_id in sorted(missing):
            errors[task_id] = "missing result"
        _write_batch_atomic(output_dir, {
            "adapter": adapter.name, "status": "incomplete", "tasks": results,
            "errors": errors,
        })
        raise EvalBatchIncomplete(errors)
    _write_batch_atomic(output_dir, {
        "adapter": adapter.name, "status": "complete", "tasks": results, "errors": {},
    })
    return results
