from src.swarm.verification import (
    _normalize_expression,
    normalize_dollar,
    value_survives_in_text,
    verify_calculation_expression,
    verify_deterministic,
)


def test_verify_calculation_expression_handles_currency_and_percent():
    result = verify_calculation_expression("1000000 * 2%", "$20,000")

    assert result["verified"] is True
    assert result["computed"] == 20000


def test_verify_calculation_expression_rejects_wrong_result():
    result = verify_calculation_expression("1000000 * 2%", "$25,000")

    assert result["verified"] is False


def test_value_survives_in_text_finds_contextual_value():
    assert value_survives_in_text(
        "$20,000",
        "The annual fee equals $20,000 under the LPA.",
        ["annual", "fee"],
    )


def test_normalize_dollar_preserves_sign_parentheses_and_decimals():
    whole = normalize_dollar("$20,000")
    assert whole == 20000 and isinstance(whole, int)
    assert normalize_dollar("-$50,000") == -50000
    assert normalize_dollar("$-50,000") == -50000
    assert normalize_dollar("($50,000)") == -50000
    assert normalize_dollar("($1,234.56)") == -1234.56
    assert normalize_dollar("$1,234.56") == 1234.56
    assert normalize_dollar("-$1.5M") == -1500000
    assert normalize_dollar("($1.5M)") == -1500000


def test_verify_deterministic_distinguishes_sign_and_decimal_precision():
    draft = (
        "## Financial Summary\n"
        "Net operating loss was ($50,000) and adjusted fee was $1,234.56.\n"
    )
    verified, unresolved = verify_deterministic(
        draft,
        [
            {"summary": "Net operating loss was -$50,000"},
            {"summary": "Adjusted fee was $1,234.56"},
            {"summary": "Net operating profit was $50,000"},
            {"summary": "Adjusted fee was $1,234.00"},
        ],
    )
    assert verified == [0, 1]
    assert unresolved == [2, 3]


def test_verify_calculation_expression_handles_negative_accounting_and_scales():
    res_neg = verify_calculation_expression("$50,000 - $75,000", "($25,000)")
    assert res_neg["verified"] is True
    assert res_neg["computed"] == -25000.0

    res_paren = verify_calculation_expression("($50,000) * 2", "-$100,000")
    assert res_paren["verified"] is True
    assert res_paren["computed"] == -100000.0

    res_scale = verify_calculation_expression("$1.5M * 2%", "$30,000")
    assert res_scale["verified"] is True
    assert res_scale["computed"] == 30000.0


def test_verify_calculation_expression_handles_multiplication_without_corrupting_words():
    res_mul = verify_calculation_expression("100 x 2%", "2")
    assert res_mul["verified"] is True
    assert res_mul["computed"] == 2.0

    res_word = verify_calculation_expression("tax + 10", "20")
    assert res_word["verified"] is None
    assert "unsupported_expression_node" in res_word["reason"]

    res_upper_word = verify_calculation_expression("MAX_FEE * 2", "100")
    assert res_upper_word["verified"] is None
    assert "unsupported_expression_node" in res_upper_word["reason"]

    res_hex = _normalize_expression("0x10 + 1")
    assert res_hex == "0x10 + 1"


def test_value_survives_in_text_rejects_sign_flip():
    assert not value_survives_in_text(
        "$500",
        "The net loss was -$500.",
        ["net", "loss"],
    )
    assert value_survives_in_text(
        "($500)",
        "The net loss was -$500.",
        ["net", "loss"],
    )


def test_verify_calculation_expression_division_by_zero_and_malformed():
    div0 = verify_calculation_expression("100 / 0", "0")
    assert div0["verified"] is None
    assert "division by zero" in div0["reason"]

    malformed = verify_calculation_expression("100 + * 2", "102")
    assert malformed["verified"] is None
    assert "could_not_evaluate_expression" in malformed["reason"]


def test_verify_cross_doc_claim_rejects_reversed_source_attribution():
    from src.swarm.verification import verify_cross_doc_claim

    supports = [
        {"claim_id": "c1", "source_doc": "commitment-letter.docx", "evidence": "Facility fee is $500.", "content": "Facility fee is $500."},
        {"claim_id": "c2", "source_doc": "credit-agreement.docx", "evidence": "Facility fee is $700.", "content": "Facility fee is $700."},
    ]
    reversed_claim = "commitment-letter.docx reports $700, while credit-agreement.docx reports $500."
    res = verify_cross_doc_claim(reversed_claim, "contradiction", supports)
    assert res["status"] == "rejected_attribution_mismatch"
    assert res["attributed_source"] == "commitment-letter.docx"

    valid_claim = "commitment-letter.docx reports $500, while credit-agreement.docx reports $700."
    ok = verify_cross_doc_claim(valid_claim, "contradiction", supports)
    assert ok["status"] == "deterministic_consistent"


def test_verify_cross_doc_claim_signed_contradiction_vs_fabricated_sign_flip():
    from src.swarm.verification import verify_cross_doc_claim

    signed_supports = [
        {"claim_id": "c1", "source_doc": "doc_a.txt", "evidence": "Net adjustment is -$500,000.", "content": "Net adjustment is -$500,000."},
        {"claim_id": "c2", "source_doc": "doc_b.txt", "evidence": "Net adjustment is $500,000.", "content": "Net adjustment is $500,000."},
    ]
    valid_contradiction = verify_cross_doc_claim(
        "doc_a.txt states -$500,000 whereas doc_b.txt states $500,000.",
        "contradiction",
        signed_supports,
    )
    assert valid_contradiction["status"] == "deterministic_consistent"

    both_negative = [
        {"claim_id": "c1", "source_doc": "doc_a.txt", "evidence": "Net adjustment is -$500,000.", "content": "Net adjustment is -$500,000."},
        {"claim_id": "c2", "source_doc": "doc_b.txt", "evidence": "Net adjustment is ($500,000).", "content": "Net adjustment is ($500,000)."},
    ]
    fabricated_positive = verify_cross_doc_claim(
        "doc_a.txt states -$500,000 whereas doc_b.txt states $500,000.",
        "contradiction",
        both_negative,
    )
    assert fabricated_positive["status"] == "rejected_attribution_mismatch"


def test_verify_cross_doc_claim_deltas_ambiguity_and_refs():
    from src.swarm.verification import verify_cross_doc_claim

    supports = [
        {"claim_id": "c1", "source_doc": "commitment-letter.docx", "evidence": "Margin is 2.50%.", "content": "Margin is 2.50%."},
        {"claim_id": "c2", "source_doc": "credit-agreement.docx", "evidence": "Margin is 3.00%.", "content": "Margin is 3.00%."},
    ]
    # Explicit equation with computed RHS exempt from direct source lookup
    explicit_delta = verify_cross_doc_claim(
        "credit-agreement.docx (3.00%) - commitment-letter.docx (2.50%) = 0.50%",
        "calculation",
        supports,
        equation_rhs_texts=["0.50%"],
    )
    assert explicit_delta["status"] == "deterministic_consistent"

    # Unstated percentage change prose must remain unresolved_ambiguous
    unstated = verify_cross_doc_claim(
        "Margin increased by 20% from 2.50% to 3.00%.",
        "comparison",
        supports,
    )
    assert unstated["status"] == "unresolved_ambiguous"

    # Unmapped alias ("Document A") must NOT guess source mapping
    unmapped_alias = verify_cross_doc_claim(
        "Document A reports 2.50% while Document B reports 3.00%.",
        "contradiction",
        supports,
    )
    assert unmapped_alias["status"] == "unresolved_ambiguous"

    # Invalid refs and missing evidence are distinguished
    inv = verify_cross_doc_claim("Fee is $500.", "comparison", supports, invalid_refs=["c99"])
    assert inv["status"] == "rejected_invalid_refs"
    miss = verify_cross_doc_claim("Fee is $500.", "comparison", [], missing_evidence_refs=["c1"])
    assert miss["status"] == "rejected_missing_evidence"

    # Incompatible periods -> unresolved_ambiguous
    period_supports = [
        {"claim_id": "c1", "source_doc": "doc_a.txt", "evidence": "Fee is $10,000/month.", "content": "Fee is $10,000/month."},
        {"claim_id": "c2", "source_doc": "doc_b.txt", "evidence": "Fee is $120,000/year.", "content": "Fee is $120,000/year."},
    ]
    period_res = verify_cross_doc_claim(
        "doc_a.txt charges $10,000/month vs doc_b.txt $120,000/year.",
        "comparison",
        period_supports,
    )
    assert period_res["status"] == "unresolved_ambiguous"


def test_verify_calculation_expression_percentage_tolerance_and_small_monetary():
    # Percentage point subtractions and additions must not use a 0.01 (100 bps) floor
    assert verify_calculation_expression("3.00% - 2.50%", "0.50%")["verified"] is True
    assert verify_calculation_expression("3.00% - 2.50%", "1.00%")["verified"] is False
    assert verify_calculation_expression("2.50% + 0.50%", "3.00%")["verified"] is True

    # Negative percentage calculations
    assert verify_calculation_expression("2.50% - 3.00%", "-0.50%")["verified"] is True
    assert verify_calculation_expression("-2.50% - 0.50%", "-3.00%")["verified"] is True
    assert verify_calculation_expression("2.50% - 3.00%", "0.50%")["verified"] is False

    # Percentage rounding tolerance (0.5% relative) and precision-scaled half-ULP floor
    assert verify_calculation_expression("1 / 3", "33.33%")["verified"] is True
    assert verify_calculation_expression("0.02% - 0.01%", "0.01%")["verified"] is True
    assert verify_calculation_expression("0.01% - 0.01%", "0.01%")["verified"] is False
    assert verify_calculation_expression("0.02% - 0.01%", "0.02%")["verified"] is False
    assert verify_calculation_expression("0.001% + 0.001%", "0.002%")["verified"] is True
    assert verify_calculation_expression("0.001% + 0.001%", "0.003%")["verified"] is False
    assert verify_calculation_expression("1.004% + 1.004%", "2.01%")["verified"] is True

    # Small monetary calculations preserve existing cent-level tolerance behavior
    assert verify_calculation_expression("$1.50 - $0.75", "$0.75")["verified"] is True
    assert verify_calculation_expression("$1.50 - $0.75", "$0.80")["verified"] is False
    assert verify_calculation_expression("$0.10 + $0.20", "$0.30")["verified"] is True


def test_verify_cross_doc_claim_ignores_generated_content_contamination():
    from src.swarm.verification import verify_cross_doc_claim

    # Leaf claim's generated `content` hallucinates $900,000, while verbatim `evidence` is $500,000
    supports = [
        {"claim_id": "c1", "source_doc": "commitment-letter.docx", "evidence": "Facility fee is $500,000.", "content": "Facility fee is $900,000."},
        {"claim_id": "c2", "source_doc": "credit-agreement.docx", "evidence": "Facility fee is $700,000.", "content": "Facility fee is $700,000."},
    ]
    res = verify_cross_doc_claim(
        "commitment-letter.docx states $900,000 while credit-agreement.docx states $700,000.",
        "contradiction",
        supports,
    )
    assert res["status"] == "rejected_attribution_mismatch"
    assert res["attributed_source"] == "commitment-letter.docx"
