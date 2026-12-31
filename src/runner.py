from __future__ import annotations

import json
import os
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from docx import Document as DocxDocument
from docx.shared import Pt

from .ingestion import discover_documents
from .loop import LoopConfig, run_loop
from .models import Task
from .providers import make_caller


@dataclass
class RunResult:
    task_id: str
    score: float | None = None
    criteria_pass: int = 0
    criteria_total: int = 0
    tokens_used: int | None = None
    cost_usd: float | None = None
    wall_clock_seconds: float = 0.0
    deliverable_files: list[str] = field(default_factory=list)
    error: str | None = None


_GENERATION_METADATA_BLOCKLIST = frozenset({
    "task_id", "criteria", "match_criteria", "scorer", "scores",
    "criteria_results", "rubric", "rubrics", "gold", "gold_answer",
    "prior_score", "prior_scores", "scorer_config", "evaluator_metadata",
})


def _generation_metadata(task_data: dict, deliverables: dict) -> dict:
    return {
        "title": task_data.get("title", ""),
        "work_type": task_data.get("work_type", ""),
        "deliverables": deliverables,
    }


def _model_spec(explicit: str | None, *env_names: str) -> str | None:
    if explicit and explicit.strip():
        return explicit.strip()
    for name in env_names:
        value = os.getenv(name, "").strip()
        if value:
            return value
    return None


def _generation_documents(task_dir: Path, task_data: dict):
    docs_path = task_data.get("docs_path") or task_data.get("docs_dir")
    return discover_documents(
        task_dir,
        docs_path,
        allow_external_docs=task_data.get("allow_external_docs") is True,
    )


def _clear_deliverables(output_dir: Path) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    for path in output_dir.iterdir():
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()


def run_single_task(
    task_dir: Path,
    output_dir: Path,
    *,
    worker_model: str | None = None,
    synthesis_model: str | None = None,
    task_id: str | None = None,
    enabled_utilities: tuple[str, ...] | None = None,
) -> RunResult:
    """Run one task directory. ``enabled_utilities`` wins over IRYS_UTILITIES."""
    task_id = task_id or f"{task_dir.parent.name}/{task_dir.name}"
    started = time.perf_counter()
    task_json_path = task_dir / "task.json"
    if not task_json_path.is_file():
        return RunResult(task_id=task_id, error="task.json not found")

    try:
        task_data = json.loads(task_json_path.read_text(encoding="utf-8-sig"))
        deliverables = _deliverables_for_task(task_data)
        instruction = task_data.get("instructions", "")
        if not instruction and (task_dir / "instruction.md").is_file():
            instruction = (task_dir / "instruction.md").read_text(encoding="utf-8")
        if not instruction:
            return RunResult(task_id=task_id, error="no instruction found")

        documents = _generation_documents(task_dir, task_data)
        config = LoopConfig.from_env(enabled_utilities=enabled_utilities)
        if not documents and not config.web_search_enabled:
            return RunResult(task_id=task_id, error="no documents found")

        worker_spec = _model_spec(worker_model, "IRYS_WORKER_MODEL", "IRYS_MODEL")
        if not worker_spec:
            return RunResult(
                task_id=task_id,
                error="worker model spec required (--worker-model or IRYS_WORKER_MODEL)",
            )
        smart_spec = _model_spec(
            synthesis_model, "IRYS_SMART_MODEL", "IRYS_SYNTHESIS_MODEL"
        )

        worker_caller = make_caller(worker_spec)
        smart_caller = (
            make_caller(smart_spec)
            if smart_spec and smart_spec != worker_spec
            else worker_caller
        )
        out_dir = output_dir / task_id.replace("/", os.sep)
        output_subdir = out_dir / "output"
        state_dir = out_dir / "state"
        _clear_deliverables(output_subdir)
        (out_dir / "scores.json").unlink(missing_ok=True)
        state_dir.mkdir(parents=True, exist_ok=True)
        task = Task(
            id=f"generation-{uuid4().hex}",
            instruction=instruction,
            documents=documents,
            deliverables=deliverables,
            metadata=_generation_metadata(task_data, deliverables),
        )
        result = run_loop(
            task,
            worker_caller,
            smart_caller=smart_caller,
            config=config,
            output_dir=state_dir,
        )
        deliverable_files = _persist_loop_outputs(result, deliverables, output_subdir)
    except Exception as exc:
        return RunResult(task_id=task_id, error=f"loop error: {exc}")

    metrics = dict(result.get("metrics") or {})
    tokens_used = metrics.get("tokens_total")
    wall_clock = float(metrics.get("wall_seconds") or (time.perf_counter() - started))
    cost = metrics.get("cost_usd")
    metrics.update({
        "documents_read": len(documents),
        "input_tokens": metrics.get("tokens_input"),
        "output_tokens": metrics.get("tokens_output"),
        "total_tokens": tokens_used,
        "usage_known": bool(metrics.get("usage_known", False)),
        "cost_total_usd": cost,
        "wall_clock_seconds": wall_clock,
    })
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "metrics.json").write_text(
        json.dumps(metrics, indent=2, default=str), encoding="utf-8"
    )
    receipt = state_dir / "loop" / "receipt.json"  # written by the loop
    status = {
        "task_id": task_id,
        "status": "completed",
        "tokens_used": tokens_used,
        "tokens_input": metrics.get("tokens_input"),
        "tokens_output": metrics.get("tokens_output"),
        "usage_known": metrics["usage_known"],
        "cost_usd": cost,
        "wall_clock_seconds": wall_clock,
        "deliverable_files": deliverable_files,
        "receipt": receipt.relative_to(out_dir).as_posix() if receipt.is_file() else None,
    }
    (out_dir / "status.json").write_text(json.dumps(status, indent=2), encoding="utf-8")
    return RunResult(
        task_id=task_id,
        tokens_used=tokens_used,
        cost_usd=cost,
        wall_clock_seconds=wall_clock,
        deliverable_files=deliverable_files,
    )


def _persist_loop_outputs(
    result: dict[str, Any], deliverables: dict[str, str], output_dir: Path
) -> list[str]:
    files = dict(result.get("files") or {})
    if files:
        published = {}
        for filename, source_name in files.items():
            source = Path(source_name)
            destination = output_dir / filename
            destination.parent.mkdir(parents=True, exist_ok=True)
            if source.resolve() != destination.resolve():
                source.replace(destination)
            published[filename] = str(destination)
        result["files"] = published
        return sorted(published)
    answer = result.get("answer") or ""
    if not isinstance(answer, str) or not answer.strip():
        raise RuntimeError("loop returned no answer or files")
    return _write_deliverables(answer, deliverables, output_dir)


def _write_deliverables(
    deliverable: str | dict[str, str], deliverables_map: dict, output_dir: Path
) -> list[str]:
    output_dir.mkdir(parents=True, exist_ok=True)
    if not deliverables_map:
        _write_docx(output_dir / "output.docx", _content_for_file(deliverable, "output.docx"))
        return ["output.docx"]
    written = []
    for filename in deliverables_map.values():
        path = output_dir / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        content = _content_for_file(deliverable, filename)
        if path.suffix.lower() == ".docx":
            _write_docx(path, content)
        elif path.suffix.lower() == ".xlsx":
            _write_xlsx(path, content)
        else:
            path.write_text(content, encoding="utf-8")
        written.append(filename)
    return written


def _deliverables_for_task(task_data: dict) -> dict[str, str]:
    raw = task_data.get("deliverables", {})
    if not isinstance(raw, dict):
        return {}
    return {
        str(key): str(value)
        for key, value in raw.items()
        if isinstance(value, str) and value.strip()
    }


def _content_for_file(deliverable: str | dict[str, str], filename: str) -> str:
    if isinstance(deliverable, str):
        return deliverable
    if filename in deliverable:
        return deliverable[filename]
    stem = Path(filename).name
    if stem in deliverable:
        return deliverable[stem]
    available = ", ".join(sorted(deliverable)) or "<none>"
    raise KeyError(f"No synthesized content for {filename}; available files: {available}")


def _write_docx(path: Path, text: str) -> None:
    doc = DocxDocument()
    style = doc.styles["Normal"]
    style.font.size = Pt(11)
    style.font.name = "Calibri"
    for line in text.split("\n"):
        stripped = line.strip()
        if not stripped:
            doc.add_paragraph("")
        elif stripped.startswith("#### "):
            doc.add_heading(stripped[5:], level=4)
        elif stripped.startswith("### "):
            doc.add_heading(stripped[4:], level=3)
        elif stripped.startswith("## "):
            doc.add_heading(stripped[3:], level=2)
        elif stripped.startswith("# "):
            doc.add_heading(stripped[2:], level=1)
        elif stripped.startswith(("- ", "* ")):
            doc.add_paragraph(stripped[2:], style="List Bullet")
        elif re.match(r"^\d+[.)] ", stripped):
            doc.add_paragraph(re.sub(r"^\d+[.)] ", "", stripped), style="List Number")
        else:
            doc.add_paragraph(stripped)
    doc.save(str(path))


def _write_xlsx(path: Path, text: str) -> None:
    import openpyxl

    workbook = openpyxl.Workbook()
    current = workbook.active
    current.title = "Analysis"

    def ensure_sheet(name: str):
        nonlocal current
        title = re.sub(r"[\[\]\*\?/\\:]", " ", name).strip()[:31] or "Sheet"
        if title in workbook.sheetnames:
            current = workbook[title]
        elif not current._cells and current.title == "Analysis":
            current.title = title
        else:
            current = workbook.create_sheet(title)

    for line in text.split("\n"):
        stripped = line.strip()
        if not stripped:
            continue
        sheet_match = re.match(r"^#{1,3}\s*Sheet:\s*(.+)$", stripped, re.IGNORECASE)
        if sheet_match:
            ensure_sheet(sheet_match.group(1))
        elif not re.match(r"^\|?\s*:?-{3,}:?", stripped):
            cells = (
                [cell.strip() for cell in stripped.strip("|").split("|")]
                if stripped.count("|") >= 2
                else [stripped]
            )
            current.append(cells)
    workbook.save(str(path))
