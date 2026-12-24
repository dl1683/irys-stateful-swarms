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
