import json

from src.swarm import _execute_initial_reading
from src.swarm.blackboard import Blackboard
from src.swarm.models import DocumentStatus, ModelResult, Task
from src.swarm.section_index import build_section_index


class FakeCaller:
    def __init__(self):
        self.prompts = []

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        self.prompts.append(prompt)
        return ModelResult(text=json.dumps({"findings": []}), tokens_input=1, tokens_output=1,
                           tokens_total=2, model="fake", latency_ms=1)


def _read(text):
    index = build_section_index(text)
    names = [s.name for s in index.sections]
    doc = DocumentStatus(name="agreement.docx", text=text, section_index=index,
                         headings=names, sections_unread=list(names))
    blackboard = Blackboard(task_instruction="Review.")
    blackboard.documents = [doc]
    caller = FakeCaller()
    _execute_initial_reading(blackboard, Task(instruction="Review.", documents=[]), caller)
    sources = sorted(p.split("SOURCE:\n")[1].split("\n\nEXTRACTION RULES")[0] for p in caller.prompts)
    return doc, sources


# A Word table of contents as pandoc writes it, followed by the body.
AGREEMENT = """  **ARTICLE I**           **DEFINITIONS**

  Section 1.01            Defined Terms and Rules of Usage

  Section 1.02            Other Interpretive Provisions and Constructions

  **ARTICLE II**          **THE COMMITMENTS AND CREDIT EXTENSIONS**

  Section 2.01            The Loans Made Available to the Borrower

**ARTICLE I**

**DEFINITIONS**

**[Section 1.01 --- Defined Terms and Rules of Usage]{.underline}**

As used in this Agreement, the following terms have the following meanings.

**[Section 1.02 --- Other Interpretive Provisions and Constructions]{.underline}**

**ARTICLE II**

**THE COMMITMENTS AND CREDIT EXTENSIONS**

**[Section 2.01 --- The Loans Made Available to the Borrower]{.underline}**

Each Lender severally agrees to make loans to the Borrower.
"""


def test_contents_lines_are_not_sent_to_a_reader():
    doc, sources = _read(AGREEMENT)

    # Only the last contents line, which the body follows, is sent.
    assert len(sources) == 1
    assert sources[0].lstrip().startswith("Section 2.01")
    assert "Each Lender severally agrees" in sources[0]
    # Skipped headings are not left as unread work for later workers.
    assert doc.sections_unread == []


def test_clauses_written_once_are_still_read():
    one_line = "Section 9.07 Governing Law. This Agreement is governed by the laws of New York."
    heading_then_text = "Section 9.08 Notices\nNotices are given in writing to the address on the signature page."
    no_full_stop = "Section 9.09 Survival of the representations made by each Loan Party"

    _, sources = _read("\n".join([one_line, heading_then_text, no_full_stop]))

    assert [s.strip() for s in sources] == [one_line, heading_then_text, no_full_stop]
