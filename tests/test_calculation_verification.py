import pytest

from src.swarm.verification import (
    _safe_eval_numeric_expr,
    normalize_dollar,
    value_survives_in_text,
    verify_calculation_expression,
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


def test_normalize_dollar_preserves_precision_scales_signs_and_bare_numbers():
    assert normalize_dollar("$20,000") == 20000
    assert isinstance(normalize_dollar("$20,000"), int)
    assert normalize_dollar("$12.50") == 12.5
    assert normalize_dollar("$1.99") == 1.99
    assert normalize_dollar("$1.15M") == 1150000
    assert isinstance(normalize_dollar("$1.15M"), int)
    assert normalize_dollar("$500 thousand") == 500000
    assert normalize_dollar("$1,500M") == 1500000000
    assert normalize_dollar("100,000 USD") == 100000
    assert normalize_dollar("-500 dollars") == -500
    assert normalize_dollar("-$50,000") == -50000
    assert normalize_dollar("$-50,000") == -50000
    assert normalize_dollar("($50,000)") == -50000
    assert normalize_dollar("($1.5M)") == -1500000
    # Bare number backward compatibility
    assert normalize_dollar("1,500") == 1500
    assert normalize_dollar("0.25") == 0.25
    # Malformed and non-finite inputs
    assert normalize_dollar("inf") is None
    assert normalize_dollar("nan") is None
    assert normalize_dollar("$1,00") is None
    assert normalize_dollar("$1.2.3") is None
    assert normalize_dollar("$500 monthly") is None
    assert normalize_dollar("$" + "9" * 500) is None


def test_verify_calculation_expression_decimals_cents_and_accounting_negatives():
    res_dec = verify_calculation_expression("1 / 4", "0.25")
    assert res_dec["verified"] is True
    assert res_dec["expected"] == 0.25

    res_cents = verify_calculation_expression("10.5 * 1.1", "$11.55")
    assert res_cents["verified"] is True
    assert res_cents["expected"] == 11.55

    res_acct_expr = verify_calculation_expression("($50,000) + $75,000", "$25,000")
    assert res_acct_expr["verified"] is True
    assert res_acct_expr["computed"] == 25000.0

    res_acct_exp = verify_calculation_expression("50000 - 75000", "($25,000)")
    assert res_acct_exp["verified"] is True
    assert res_acct_exp["expected"] == -25000.0

    res_scaled = verify_calculation_expression("$1.5M x 2%", "$30,000")
    assert res_scaled["verified"] is True
    assert res_scaled["computed"] == 30000.0


def test_verify_calculation_expression_rejects_malformed_nonfinite_bool_and_hex():
    assert verify_calculation_expression("0x10 + 5", "5")["verified"] is None
    assert verify_calculation_expression("0x10 + 5", "21")["verified"] is None
    assert verify_calculation_expression("0b101 + 1", "6")["verified"] is None
    assert verify_calculation_expression("True + True", "2")["verified"] is None
    with pytest.raises(ValueError):
        _safe_eval_numeric_expr("True + True")

    assert verify_calculation_expression("1e40 ** 10", "1")["verified"] is None
    assert verify_calculation_expression("1e308 * 10", "100")["verified"] is None
    assert verify_calculation_expression("(-2) ** 0.5", "1")["verified"] is None
    assert verify_calculation_expression(None, "1")["verified"] is None
    assert verify_calculation_expression("4", "Q4 2025: $20,000")["verified"] is None
    assert verify_calculation_expression("150", "100 + 50")["verified"] is None


def test_verify_calculation_expression_tolerance_and_sub_dollar_rounding():
    # Small percentage and zero tolerance (no 0.01 floor false positives)
    assert verify_calculation_expression("1 / 1000", "1%")["verified"] is False
    assert verify_calculation_expression("100 * 0.0001", "1%")["verified"] is True
    assert verify_calculation_expression("0.1 + 0.2 - 0.3", "0")["verified"] is True
    assert verify_calculation_expression("1 / 100", "0")["verified"] is False

    # Sub-dollar currency cases under uniform max(1e-9, abs(expected) * 0.005)
    assert verify_calculation_expression("1 / 4", "$0.25")["verified"] is True
    assert verify_calculation_expression("0.10 + 0.20", "$0.30")["verified"] is True
    assert verify_calculation_expression("1 / 3", "$0.33")["verified"] is False


def test_value_survives_in_text_canonical_boundaries_and_context():
    assert not value_survives_in_text("$500", "The fee is $500,000.")
    assert not value_survives_in_text("$500", "The fee is $500M.")
    assert not value_survives_in_text("$500", "The fee is $500Mfoo.")
    assert not value_survives_in_text("$500", "The fee is $500abc.")
    assert not value_survives_in_text("$500", "Net loss is -$500.")
    assert not value_survives_in_text("5%", "Market share is 15%.")
    assert not value_survives_in_text("15%", "Market share is 15%ish.")
    assert not value_survives_in_text("15%", "Market share is 15 percentish.")
    assert not value_survives_in_text("0.25", "Balance is $0.")
    assert not value_survives_in_text("25", "The fee is $25.")
    assert not value_survives_in_text("25", "The rate is 25%.")

    # Context terms enforced across reformatted dollar equivalents
    assert not value_survives_in_text("$20,000", "The penalty is $20K.", ["annual", "fee"])
    assert value_survives_in_text("$20,000", "The annual fee is $20K.", ["annual", "fee"])

    assert value_survives_in_text("13.9%", "Combined share is 13.90 percent.", ["share"])
    assert value_survives_in_text("1,500", "There are 1500 units remaining.", ["units"])

    # Scientific notation matching consistency and boundaries
    assert value_survives_in_text("1e3", "The count is 1e3.")
    assert value_survives_in_text("1e3", "The count is 1000.")
    assert value_survives_in_text("1,000", "The count is 1e3.")
    assert value_survives_in_text("1.5e6", "Total exposure is 1.5e6.", ["exposure"])
    assert value_survives_in_text("-2.5e-4", "Adjustment is -2.5e-4.", ["adjustment"])
    assert value_survives_in_text("-2.5e-4", "Adjustment is -0.00025.", ["adjustment"])
    assert not value_survives_in_text("1e-3", "Adjustment is -1e-3.")
    assert not value_survives_in_text("1e3", "Code is 1e3abc.")
    assert not value_survives_in_text("1", "Code is 1e3.")
    assert not value_survives_in_text("1e999999999", "Value is inf.")
