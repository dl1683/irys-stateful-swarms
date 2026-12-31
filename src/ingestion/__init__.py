from __future__ import annotations

import hashlib
import logging
import re
from pathlib import Path
from typing import Callable

from ..models import Document
from .docx import read_docx
from .pdf import read_pdf
from .xlsx import read_xlsx
from .pptx import read_pptx
from .text import read_text
from .eml import read_eml

SUPPORTED_EXTENSIONS = {
    ".txt", ".md", ".json",
    ".docx", ".xlsx", ".pptx",
    ".pdf", ".eml",
}

_READERS = {
    ".docx": read_docx,
    ".xlsx": read_xlsx,
    ".pptx": read_pptx,
    ".pdf": read_pdf,
    ".eml": read_eml,
}

LAZY_THRESHOLD = 50

logger = logging.getLogger(__name__)

# Files that belong to the evaluation of a task, never to its sources.
_TASK_FILES = frozenset({"task.json", "instruction.md", "status.json", "scores.json", "batch.json"})
# Names are compared word by word ("Goldstein" is not "gold"), with "_" between the words.
_EVAL_PHRASE = (r"rubrics?|match_?criteria|ground_?truths?|(answer|scoring)_?keys?|judge_?only"
                r"|(gold(en)?|reference|expected|model)_?answers?|gold(en)?_?(standard|labels?|set)")
_EVAL_STRONG = re.compile(rf"(?:^|_)(?:{_EVAL_PHRASE})(?:_|$)")
_EVAL_WORD = re.compile(
    rf"(?:^|_)(?:{_EVAL_PHRASE}|gold|criteria|judg(es?|ing)|scor(es?|ed|er|ing)|eval(s|uat\w*)?)(?:_|$)")
_EVAL_NAME = re.compile(
    rf"{_EVAL_PHRASE}|gold(en)?|criteria|judge(_(notes?|prompts?))?"
    r"|scores?|scoring|(scoring|grading)_(rubrics?|criteria|reports?)|eval(s|_.*|uation|uator)?")
_DATA_EXTENSIONS = frozenset({".json", ".md", ".txt"})


def _words(name: str) -> str:
    """The words of a name in lower case, joined by "_", without version and other numbers."""
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)
    words = (re.sub(r"(?:(?<![a-z])v)?\d+$", "", w) for w in re.split(r"[^a-z0-9]+", name.lower()))
    return "_".join(filter(None, words))


def _is_eval_file(relative: Path, *, declared: bool) -> bool:
    """Whether a file name marks judge-only material.

    Rubrics and gold answers are data or text files, so for those one telling
    word in the name is enough. An Office, PDF or mail file is only excluded
    if its whole name says so, or, lying loose in the task folder, if it names
    a rubric or an answer key: "judge-smith-order.docx" and
    "selection-criteria.docx" are evidence.
    """
    stem = _words(relative.stem)
    if relative.name.lower() in _TASK_FILES or _EVAL_NAME.fullmatch(stem):
        return True
    if any(_EVAL_NAME.fullmatch(_words(part)) for part in relative.parts[:-1]):
        return True
    if relative.suffix.lower() in _DATA_EXTENSIONS:
        return bool(_EVAL_WORD.search(stem))
    return not declared and bool(_EVAL_STRONG.search(stem))


def _identity(path: Path, root: Path | None) -> tuple[str, str]:
    """(stable id, readable name), both from the corpus-relative posix path.

    Two files with the same name in different folders are different documents,
    and an id does not depend on where the corpus is mounted.
    """
    name = path.relative_to(root).as_posix() if root is not None else path.name
    return f"doc_{hashlib.sha256(name.encode('utf-8')).hexdigest()[:12]}", name


def ingest_file(path: Path, root: Path | None = None) -> Document:
    doc = _make_lazy_doc(path, root)
    doc.text  # read now
    return doc


def _make_lazy_doc(path: Path, root: Path | None = None) -> Document:
    suffix = path.suffix.lower()
    doc_id, name = _identity(path, root)
    reader = _READERS.get(suffix, read_text)
    return Document(
        id=doc_id,
        name=name,
        size_bytes=path.stat().st_size,
        metadata={"extension": suffix, "path": str(path)},
        _loader=lambda: reader(path),
    )


def ingest_directory(directory: Path, *, lazy: bool = False,
                     admit: Callable[[Path], bool] | None = None) -> list[Document]:
    paths = sorted(
        p for p in directory.rglob("*")
        if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS
        and (admit is None or admit(p))
    )
    make = _make_lazy_doc if lazy or len(paths) > LAZY_THRESHOLD else ingest_file
    return [make(p, directory) for p in paths]


def discover_documents(task_dir: Path, docs_path: str | None = None, *,
                       allow_external_docs: bool = False) -> list[Document]:
    """The source documents of a task, and nothing its judge uses.

    Evaluation files (task.json, scores, rubrics, gold answers) are left out
    wherever they lie, and so is a link that leads out of the folder. A
    ``docs_path`` outside the task folder is an error unless the caller allows
    external documents.
    """
    root = task_dir.resolve()

    def admit(path: Path, base: Path, *, declared: bool = True) -> bool:
        real = path.resolve()
        if not real.is_relative_to(base):
            reason = "leads out of the document folder"
        elif any(_is_eval_file(p, declared=declared) for p in (path.relative_to(base), real.relative_to(base))):
            reason = "looks like evaluation material"
        else:
            return True
        logger.warning("not ingested, %s: %s", reason, path.name)
        return False

    if docs_path:
        # Relative paths are relative to the task directory, not the CWD.
        chosen = (root / docs_path).resolve()
        inside = chosen.is_relative_to(root)
        if not inside and not allow_external_docs:
            raise ValueError("docs_path escapes task_dir; allow_external_docs=True is needed to permit it")
        if chosen.is_dir():
            if chosen != root and _is_eval_file(chosen.relative_to(root) if inside else Path(chosen.name),
                                                declared=True):
                raise ValueError(f"docs_path names evaluation material: {chosen.name}")
            return ingest_directory(chosen, admit=lambda p: admit(p, chosen, declared=chosen != root))
        if chosen.is_file():
            if _is_eval_file(chosen.relative_to(root) if inside else Path(chosen.name), declared=True):
                raise ValueError(f"docs_path names evaluation material: {chosen.name}")
            return [ingest_file(chosen)]
    for subdir_name in ("source_documents", "input_documents", "documents", "docs"):
        subdir = root / subdir_name
        if subdir.is_dir():
            base = subdir.resolve()
            if not base.is_relative_to(root) and not allow_external_docs:
                raise ValueError(f"{subdir_name} leads out of the task folder")
            return ingest_directory(base, admit=lambda p: admit(p, base))
    return [
        ingest_file(p, root)
        for p in sorted(root.iterdir())
        if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS
        and p.name.lower() not in _TASK_FILES and admit(p, root, declared=False)
    ]
