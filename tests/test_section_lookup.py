"""A worker must get the section it asks for, or be told that it did not."""
from types import SimpleNamespace

import pytest

from src.loop.actions import _run_verify
from src.loop.state import Board, Claim, Source
from src.section_index import build_section_index, resolve_section_text

CONTRACT = """This Agreement is made between Alpha Inc. and Beta LLC on January 5, 2020.

ARTICLE I
DEFINITIONS
1.01 Terms. The following terms shall have the meanings given below in this Agreement.
1.02 Notices. Notices are sent by post to the address on the first page.
ARTICLE II
SERVICES
2.01 Work. Alpha does the work.
ARTICLE IX
MISCELLANEOUS
9.07 Governing Law. This Agreement is governed by the laws of New Jersey.
9.08 Assignment. Neither party may assign this Agreement without consent.
"""


def _get(name, text=CONTRACT, **kw):
    return resolve_section_text(text, build_section_index(text), name, **kw)


@pytest.mark.parametrize("name", ["all", "Full Document", ""])
def test_all_means_the_whole_document_not_shall(name):
    assert _get(name) == CONTRACT


def test_article_includes_its_numbered_clauses():
    text = _get("ARTICLE IX")
    assert text.startswith("ARTICLE IX") and "New Jersey" in text and "9.08 Assignment" in text
    assert "1.01 Terms" not in text


def test_article_ix_is_not_article_i():
    assert _get("Article IX - Miscellaneous").startswith("ARTICLE IX")


@pytest.mark.parametrize("name", ["9.07", "§ 9.07", "9.07 Governing Law", "Section 9.07(a)"])
def test_section_number_is_found(name):
    text = _get(name)
    assert text.startswith("9.07") and "9.08" not in text


def test_several_sections_are_all_returned():
    text = _get("ARTICLE I and ARTICLE IX")
    assert "1.01 Terms" in text and "New Jersey" in text and "2.01 Work" not in text
    text = _get("Sections 1.02, 9.08")
    assert "1.02 Notices" in text and "9.08 Assignment" in text and "9.07" not in text


def test_a_missing_one_of_several_is_named():
    text = _get("Sections 1.02 and 7.77")
    assert text.startswith("[Not found: 7.77.]\n1.02 Notices")


def test_a_section_inside_a_requested_article_is_not_repeated():
    assert _get("Article IX, Section 9.07").count("New Jersey") == 1


def test_contents_page_does_not_hide_the_section():
    text = "ARTICLE I\nARTICLE II\nARTICLE IX\nArticle 1 is a summary line.\n" + CONTRACT
    assert "1.01 Terms" in _get("ARTICLE I", text)


def test_number_must_start_the_heading():
    text = "## Rates 3.5 percent cap\nSome rates.\n## 3.5 Termination\nEither party may end this.\n"
    assert _get("Section 3.5", text).startswith("## 3.5 Termination")


def test_near_match_is_named():
    assert _get("Governing Law").startswith("[Closest heading: '9.07 Governing Law.")


def test_unknown_section_says_so():
    text = _get("Schedule Z")
    assert text.startswith("[Section 'Schedule Z' was not found") and "Alpha Inc." in text


def test_cut_text_says_so():
    assert _get("all", "x" * 30000).startswith("[First 24000 of 30000 characters.]\nxxx")


def test_section_number_is_not_an_exhibit_number():
    text = "Exhibit 10.2\nSUPPLY AGREEMENT\n10.1 Term. Two years.\n10.2 Renewal. One more year.\n"
    assert _get("Section 10.2", text).startswith("10.2 Renewal")
    assert _get("Exhibit 10.2", text).startswith("Exhibit 10.2")


AGREEMENT_AND_APPENDIX = """ARTICLE II PAYMENT
2.1 Fees
The buyer pays 100 dollars.
EXHIBIT A SUPPORT
2.1 Response Times
The seller answers within four hours, every day of the year.
"""


@pytest.mark.parametrize("wanted", ["2.1", "Section 2.1"])
def test_same_number_in_agreement_and_appendix_returns_both_and_says_so(wanted):
    got = _get(wanted, AGREEMENT_AND_APPENDIX)
    note, _, body = got.partition("\n")
    assert "2 times" in note and "ARTICLE II PAYMENT" in note and "EXHIBIT A SUPPORT" in note
    assert "100 dollars" in body and "four hours" in body


def test_same_whole_number_in_agreement_and_appendix_returns_both():
    text = "SECTION 2. PAYMENT\nTen dollars.\nEXHIBIT A\nSECTION 2. SUPPORT\nFour hours.\n"
    got = _get("Section 2", text)
    assert "2 times" in got and "Ten dollars" in got and "Four hours" in got


@pytest.mark.parametrize("wanted, heading", [("Section 2", "SECTION 2. PAYMENT"), ("Payment", "SECTION 2. PAYMENT")])
def test_near_match_skips_the_contents_page(wanted, heading):
    text = "SECTION 2. PAYMENT 4\nSECTION 3. TERM 5\nSECTION 2. PAYMENT\nTen dollars.\nSECTION 3. TERM\nOne year.\n"
    assert _get(wanted, text) == f"[Closest heading: {heading!r}.]\n{heading}\nTen dollars.\n"


@pytest.mark.parametrize("indent", [" " * 300, "#" + " " * 300])
def test_deeply_indented_heading_is_found(indent):
    assert "Ten dollars" in _get("Section 2.1", f"{indent}2.1 Fees\nTen dollars.\n")


def test_one_line_clause_is_not_dropped_for_a_longer_one():
    text = "ARTICLE II PAYMENT\n2.1 Fees are 100 dollars.\nEXHIBIT A SUPPORT\n2.1 Response Times\nFour hours.\n"
    got = _get("2.1", text)
    assert "100 dollars" in got and "Four hours" in got and "2 times" in got


def test_contents_entry_is_not_counted_as_a_second_section():
    text = "1.1 Term 3\n2.1 Fees 4\nARTICLE I TERM\n1.1 Term\nTen years.\nARTICLE II PAYMENT\n2.1 Fees\n100 dollars.\n"
    got = _get("Section 2.1", text)
    assert got.startswith("2.1 Fees\n100 dollars.")


@pytest.mark.parametrize("appendix", ["2.1 Rent is 9", "2.1 Rent is payable monthly\nOn the first day."])
def test_one_line_clause_is_not_taken_for_a_contents_entry(appendix):
    got = _get("2.1", f"ARTICLE II RENT\n2.1 Rent is 5\n2.2 Tax\nTax is extra.\nEXHIBIT A\n{appendix}\n")
    assert "2 times" in got and "Rent is 5" in got and appendix in got


@pytest.mark.parametrize("wanted, missing", [
    ("Articles I and IX", "ix"), ("Section 9.07 and 5", "5"), ("Section 9.07 indemnity", "indemnity"),
    ("Section 9.07 and the indemnity clause", "indemnity"),
])
def test_a_part_of_the_request_that_was_not_used_is_named(wanted, missing):
    assert _get(wanted).startswith(f"[Not found: {missing}.]")


@pytest.mark.parametrize("first", ["2.1 Fees\nFees survive termination.", "2.1 Fees due on termination.\nSee below.",
                                   "2.1 Termination Fees\nTen dollars."])
def test_second_section_is_not_hidden_by_a_mention_in_the_first(first):
    text = f"{first}\n2.5 Termination\nEither party may end this.\n"
    assert _get("Section 2.1 and Termination", text).startswith("[Not found: termination.]")


@pytest.mark.parametrize("title, separator", [
    ("Fees due on termination.", "/"), ("Fees due on termination.", "-"), ("Termination Fees", "/"),
])
def test_second_section_after_another_separator_is_not_hidden(title, separator):
    text = f"2.1 {title}\nSee below.\n2.5 Termination\nEither party may end this.\n"
    assert _get(f"Section 2.1 {separator} Termination", text).startswith("[Not found: termination.]")


def test_title_shared_with_another_section_is_not_reported_as_missing():
    text = "2.1 Fees\nTen dollars.\n3.1 Fees\nTwenty dollars.\n"
    assert _get("Section 2.1 Fees", text) == "2.1 Fees\nTen dollars.\n"


def test_listed_number_is_not_excused_by_a_number_in_the_first_heading():
    assert _get("Sections 2.1 and 9", "2.1 Fees are due within 9 days.\n2.2 Tax\n").startswith("[Not found: 9.]")


@pytest.mark.parametrize("wanted", [
    "2.1 Fees and Taxes", "Section 2.1 (Taxes)", "ARTICLE II - PAYMENT", "ARTICLE II, 2.1 Fees",
])
def test_words_of_the_title_are_not_reported_as_missing(wanted):
    text = "ARTICLE II\nPAYMENT\n2.1 Fees and Taxes\nTen dollars.\nEXHIBIT A\nSupport.\n"
    assert not _get(wanted, text).startswith("[")


@pytest.mark.parametrize("wanted", ["Sections 1.01-9.07", "Section 1.01 to Section 9.07"])
def test_range_is_not_read_as_a_complete_answer(wanted):
    assert _get(wanted).startswith("[Ranges are not expanded")


def test_every_heading_finds_itself():
    text = ("# \u5b9a\u7fa9\nTerms.\n# \u5b9a\u7fa9 A\nMore terms.\n"
            "SCHEDULE 1 (Part 1)\nPrices.\nSCHEDULE 1 (Part 2)\nDates.\n" + CONTRACT)
    index = build_section_index(text)
    for section in index.sections:
        got = resolve_section_text(text, index, section.name)
        assert got.startswith(text[section.start_char:section.end_char]), section.name


def test_same_heading_with_different_text_returns_both():
    got = _get("2.1 Fees", "ARTICLE II\n2.1 Fees\n100 dollars.\nEXHIBIT A\n2.1 Fees\n200 dollars.\n")
    assert "2 times" in got and "100 dollars" in got and "200 dollars" in got


@pytest.mark.parametrize("wanted, text, expected", [
    ("Document", "Intro.\n# Document\nIts own text.\n", "# Document\nIts own"),  # a real heading, not "everything"
    ("pricing terms", "# Pricing: Terms\nTen dollars.\n", "# Pricing: Terms"),
    ("2.1", "Section 2.1 Fees\nTen dollars.\n", "Section 2.1 Fees"),
    ("Exhibit B, Dates", "Schedule B\nPrices.\nExhibit B\nDates.\n", "Exhibit B\nDates."),
    ("Exhibits B and A", "Exhibit B\nThis is a list.\n", "[Not found: a.]\nExhibit B"),
    ("our Governing Law clause", "# Governing\nOne.\n# Governing Law\nTwo.\n", "[Closest heading: 'Governing Law'.]"),
    ("the $9.07 fee", CONTRACT, "[Section 'the $9.07 fee' was not found."),
])
def test_right_heading_is_chosen(wanted, text, expected):
    assert _get(wanted, text).startswith(expected)


# A Word contract as pandoc writes it: a contents table, then bold and underlined headings.
WORD_CONTRACT = """  **ARTICLE II**          **THE LOANS**

  Section 2.05            Fees

  Section 2.06            Interest

  **ARTICLE III**         **\\[RESERVED\\]**

**[ARTICLE II --- THE LOANS]{.underline}**

**[Section 2.05 --- Fees]{.underline}**

The Borrower pays an agency fee as set forth in the Fee Letter.

**[Section 2.06 --- Interest]{.underline}**

Each loan bears interest at a floating rate.

**[ARTICLE III --- \\[RESERVED\\]]{.underline}**

**9.1 Standing.** The Borrower is validly existing.

***9.2 Notices***

Notices are sent by post.
"""


@pytest.mark.parametrize("wanted, heading, text", [
    ("Section 2.05", "**[Section 2.05", "Fee Letter"),
    ("Section 2.06 - Interest", "**[Section 2.06", "floating rate"),
    ("**[Section 2.06 --- Interest]{.underline}**", "**[Section 2.06", "floating rate"),
    ("Article II", "**[ARTICLE II ", "Fee Letter"),
    ("9.1", "**9.1 Standing.**", "validly existing"),
    ("Notices", "[Closest heading: '9.2 Notices'.]\n***9.2 Notices***", "by post"),
])
def test_bold_and_underlined_headings_are_found(wanted, heading, text):
    got = _get(wanted, WORD_CONTRACT)
    assert got.startswith(heading) and text in got
    assert "Section 2.05            Fees" not in got  # the contents table


def test_marks_are_left_out_of_the_section_name():
    names = [s.name for s in build_section_index(WORD_CONTRACT).sections]
    assert names[-4:] == ["Section 2.06 --- Interest", "ARTICLE III --- \\[RESERVED\\]",
                          "9.1 Standing. The Borrower is validly existing.", "9.2 Notices"]


def test_bold_and_underlined_heading_ends_the_section_before_it():
    assert "Interest" not in _get("Section 2.05", WORD_CONTRACT)
    assert "RESERVED" not in _get("Article II", WORD_CONTRACT)


@pytest.mark.parametrize("line", ["* Section 5 applies.", "[Section 5 is omitted.]", "\\*\\*Section 5 is new."])
def test_other_markup_does_not_make_a_heading(line):
    assert [s.name for s in build_section_index(f"# Terms\n{line}\n").sections] == ["Terms"]


def test_verifier_is_told_when_the_source_text_is_cut():
    text = "2.1 Fees\n" + "x" * 11_000
    board = Board(instruction="check the fees")
    board.add_source(Source(id="s0", name="contract.txt", _doc=SimpleNamespace(text=text)))
    board.add_claim(Claim(kind="observation", content="Fees apply", source_doc="contract.txt", source_section="2.1"))
    prompts = []

    def complete(prompt, **kw):
        prompts.append(prompt)
        return SimpleNamespace(text='{"verdicts": []}', tokens_input=0, tokens_output=0, tokens_total=0, model="fake")

    _run_verify({"claim_ids": [board.claims[0].id]}, board, SimpleNamespace(complete=complete))
    assert "SOURCE TEXT:\n[First 10000 of 11009 characters.]\n2.1 Fees\n" in prompts[0]


@pytest.mark.parametrize("text", ["", "  \n\t "])
@pytest.mark.parametrize("name", ["", "Section 4", "all"])
def test_document_without_text_yields_nothing(text, name):
    assert resolve_section_text(text, build_section_index(text), name) == ""
