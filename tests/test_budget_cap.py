"""The daily spend cap. Every SDK request here ends in a fake transport: nothing is sent or spent."""
import json
import math
import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest

from src.models import ModelResult
from src.providers import budget, make_caller
from src.providers.budget import BudgetedCaller, BudgetExceededError, DailySpendLedger

ROOT = Path(__file__).resolve().parents[1]
DAY = "2026-01-31"


@pytest.fixture(autouse=True)
def _today(monkeypatch):
    monkeypatch.setattr(budget, "_utc_day", lambda: DAY)


@pytest.fixture
def ledger(tmp_path):
    return DailySpendLedger(tmp_path / "ledger.json", 10)


@pytest.fixture
def prices(tmp_path, monkeypatch):
    """One dollar per token, in or out, for model "m"."""
    path = tmp_path / "prices.json"
    path.write_text(json.dumps({"m": [1e6, 1e6]}))
    monkeypatch.setenv("IRYS_PRICING_FILE", str(path))
    monkeypatch.setattr(budget, "_OVERHEAD_TOKENS", 0)
    return path


class Inner:
    """Makes one attempt per scripted outcome: (tokens in, tokens out), or an exception."""
    supports_max_tokens = supports_usage_accounting = supports_attempt_hook = True
    model = "m"

    def __init__(self, *outcomes, ledger=None):
        self.outcomes, self.ledger, self.seen = outcomes, ledger, []

    def complete(self, prompt, *, on_attempt, **kwargs):
        for outcome in self.outcomes:
            settle = on_attempt()
            self.seen.append(self.ledger.used_usd() if self.ledger else None)
            if isinstance(outcome, BaseException):
                raise outcome
            settle(*outcome)
        return ModelResult(text="ok", model="m")


# --- configuration ---

@pytest.mark.parametrize("raw", ["", " ", "0", "-1", "nan", "inf", "-inf", "ten", "$15", "1e999"])
def test_a_cap_that_is_no_positive_amount_is_refused(monkeypatch, raw):
    # os.environ cannot hold an empty value on every system
    monkeypatch.setattr(budget.os, "environ", {**os.environ, budget.CAP_VARIABLE: raw})
    with pytest.raises(ValueError, match="IRYS_DAILY_USD_CAP"):
        make_caller("openai:m", api_key="k")


@pytest.mark.parametrize("cap", [0, -1, math.nan, math.inf, True, "5", None])
def test_a_ledger_needs_a_positive_cap(tmp_path, cap):
    with pytest.raises(ValueError):
        DailySpendLedger(tmp_path / "l.json", cap)


def test_there_is_one_ledger_wherever_the_process_starts(tmp_path, monkeypatch):
    monkeypatch.delenv("IRYS_BUDGET_LEDGER", raising=False)
    monkeypatch.chdir(tmp_path)
    assert budget.ledger_path() == ROOT / "data_local" / "daily_spend_ledger.json"
    monkeypatch.setenv("IRYS_BUDGET_LEDGER", "data_local/x/../other.json")
    assert budget.ledger_path() == ROOT / "data_local" / "other.json"
    monkeypatch.setenv("IRYS_BUDGET_LEDGER", str(tmp_path / "l.json"))
    assert budget.ledger_path() == (tmp_path / "l.json").resolve()


@pytest.mark.parametrize("provider", ["openai", "anthropic", "gemini"])
def test_api_callers_are_wrapped_exactly_when_a_cap_is_set(tmp_path, monkeypatch, provider):
    monkeypatch.delenv(budget.CAP_VARIABLE, raising=False)
    assert not isinstance(make_caller(f"{provider}:m", api_key="k"), BudgetedCaller)
    monkeypatch.setenv(budget.CAP_VARIABLE, "15")
    monkeypatch.setenv(budget.LEDGER_VARIABLE, str(tmp_path / "l.json"))
    caller = make_caller(f"{provider}:m", api_key="k")
    assert isinstance(caller, BudgetedCaller) and caller.model == "m"
    assert caller.supports_max_tokens is True and caller.supports_usage_accounting is True


def test_capabilities_are_forwarded_and_the_hook_is_required(ledger):
    inner = Inner()
    inner.supports_usage_accounting = False
    assert BudgetedCaller(inner, ledger).supports_usage_accounting is False
    inner.supports_attempt_hook = False
    with pytest.raises(ValueError, match="announce"):
        BudgetedCaller(inner, ledger)


# --- the ledger ---

def test_reservations_count_until_settled(ledger):
    first = ledger.reserve(6)
    with pytest.raises(BudgetExceededError):
        ledger.reserve(4.01)
    second = ledger.reserve(4)  # exactly up to the cap
    ledger.settle(first, 1)
    ledger.settle(second, 0.5)
    assert ledger.used_usd() == 1.5
    with pytest.raises(ValueError, match="not open"):
        ledger.settle(first, 0)
    assert json.loads(ledger.path.read_text()) == {"version": 1, "spent": {DAY: 1.5}, "reservations": {}}
    assert sorted(p.name for p in ledger.path.parent.iterdir()) == ["ledger.json", "ledger.json.lock"]


def test_a_call_across_midnight_is_settled_on_the_day_it_was_reserved(ledger, monkeypatch):
    late = ledger.reserve(9)
    monkeypatch.setattr(budget, "_utc_day", lambda: "2026-02-01")
    ledger.reserve(9)  # a new day has a cap of its own
    ledger.settle(late, 2)
    assert ledger.used_usd(DAY) == 2 and ledger.used_usd() == 9


def _doc(**changes):
    return json.dumps({"version": 1, "spent": {}, "reservations": {}, **changes})


@pytest.mark.parametrize("content", [
    "", "{", "[]", "null", "{}", _doc(version=2), _doc(spent=[]), _doc(spent={DAY: -5}), _doc(spent={DAY: "0"}),
    _doc(spent={DAY: math.nan}), _doc(spent={DAY: True}), _doc(spent={"today": 1}), _doc(reservations={"r": {}}),
    _doc(reservations={"r": {"utc_day": DAY, "worst_case_usd": None}}), _doc(spent={DAY: 10 ** 400}),
    _doc(reservations={"r": {"utc_day": DAY, "worst_case_usd": 1, "input_rate": 1}}),
    _doc(reservations={"r": {"utc_day": DAY, "worst_case_usd": 1, "input_rate": 1, "output_rate": False}}),
    # A repeated key, of which json keeps the last: at the top, a day, a reservation and a field of one.
    '{"version": 1, "spent": {"%s": 9}, "reservations": {}, "spent": {}}' % DAY,
    '{"version": 1, "spent": {"%s": 9, "%s": 0}, "reservations": {}}' % (DAY, DAY),
    '{"version": 1, "spent": {}, "reservations": {"r": {"utc_day": "%s", "worst_case_usd": 9}, '
    '"r": {"utc_day": "%s", "worst_case_usd": 0}}}' % (DAY, DAY),
    '{"version": 1, "spent": {}, "reservations": {"r": {"utc_day": "%s", "worst_case_usd": 9, '
    '"worst_case_usd": 0}}}' % DAY])
def test_a_corrupt_ledger_stops_all_spending_and_is_left_alone(ledger, content):
    ledger.path.write_text(content)
    for action in (lambda: ledger.reserve(0.01), lambda: ledger.settle("r", 0), ledger.used_usd):
        with pytest.raises(BudgetExceededError, match="corrupt"):
            action()
    assert ledger.path.read_text() == content


def test_an_unreadable_ledger_stops_all_spending(tmp_path):
    (tmp_path / "ledger.json").mkdir()
    with pytest.raises(BudgetExceededError, match="cannot be read"):
        DailySpendLedger(tmp_path / "ledger.json", 5).reserve(1)


def test_a_reservation_that_cannot_be_stored_is_refused(ledger, monkeypatch):
    def fail(*args):
        raise PermissionError("in use")

    monkeypatch.setattr(budget, "_REPLACE_WAIT_S", 0.05)
    monkeypatch.setattr(budget.os, "replace", fail)
    with pytest.raises(BudgetExceededError, match="cannot be written"):
        ledger.reserve(1)
    assert not list(ledger.path.parent.glob("*.tmp"))


def test_replacing_the_file_is_retried_while_windows_has_it_open(ledger, monkeypatch):
    replace, failures = os.replace, [PermissionError(), PermissionError()]

    def flaky(*args):
        if failures:
            raise failures.pop()
        replace(*args)

    monkeypatch.setattr(budget.os, "replace", flaky)
    ledger.reserve(1)
    assert ledger.used_usd() == 1 and failures == []


def test_a_ledger_that_stays_locked_is_refused(ledger, monkeypatch):
    monkeypatch.setattr(budget, "_LOCK_WAIT_S", 0.05)
    other = DailySpendLedger(ledger.path, 10)
    with ledger._locked(), pytest.raises(BudgetExceededError, match="locked"):
        other.reserve(1)
    other.reserve(1)


RACER = """
import sys
from concurrent.futures import ThreadPoolExecutor
from src.providers.budget import BudgetExceededError, DailySpendLedger
def attempt(_):
    try:
        return bool(DailySpendLedger(sys.argv[1], 10).reserve(1))
    except BudgetExceededError as exc:
        assert "daily spend cap" in str(exc), exc
        return False
print("ready", flush=True)
sys.stdin.readline()
with ThreadPoolExecutor(4) as pool:
    print(sum(pool.map(attempt, range(8))))
"""


def test_processes_and_threads_together_never_pass_the_cap(ledger):
    racers = [subprocess.Popen([sys.executable, "-c", RACER, str(ledger.path)], cwd=ROOT, text=True,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE) for _ in range(4)]
    for racer in racers:
        assert racer.stdout.readline().strip() == "ready"
    for racer in racers:
        racer.stdin.write("go\n")
        racer.stdin.flush()
    won = [int(racer.communicate(timeout=60)[0]) for racer in racers]
    assert sum(won) == 10  # of 32 attempts, exactly what the cap allows


def test_a_process_that_dies_leaves_its_charge_and_no_lock(ledger):
    code = ("import os, sys; from src.providers import budget; "
            f"budget._utc_day = lambda: {DAY!r}; ledger = budget.DailySpendLedger(sys.argv[1], 10); "
            "ledger.reserve(7); held = ledger._locked(); held.__enter__(); os._exit(3)")
    assert subprocess.run([sys.executable, "-c", code, str(ledger.path)], cwd=ROOT).returncode == 3
    assert ledger.used_usd() == 7
    with pytest.raises(BudgetExceededError):
        ledger.reserve(4)


# --- the caller ---

def test_each_attempt_is_reserved_before_it_is_made_and_settled_after(ledger, prices):
    inner = Inner((1, 1), (2, 1), ledger=ledger)
    BudgetedCaller(inner, ledger).complete("abc", max_tokens=4)
    assert inner.seen == [7, 2 + 7]  # the worst case of 3 bytes and 4 tokens, on top of what was billed
    assert ledger.used_usd() == 5


@pytest.mark.parametrize("outcome", [TimeoutError("slow"), RuntimeError("reset"), KeyboardInterrupt()])
def test_an_attempt_that_may_have_been_billed_keeps_its_worst_case(ledger, prices, outcome):
    with pytest.raises(type(outcome)):
        BudgetedCaller(Inner((1, 0), outcome), ledger).complete("abc", max_tokens=4)
    assert ledger.used_usd() == 8


def test_repeated_timeouts_run_into_the_cap(ledger, prices):
    caller = BudgetedCaller(Inner(TimeoutError("slow")), ledger)
    with pytest.raises(TimeoutError):
        caller.complete("abc", max_tokens=4)
    with pytest.raises(BudgetExceededError):
        caller.complete("abc", max_tokens=4)
    assert ledger.used_usd() == 7


@pytest.mark.parametrize("usage", [(None, None), (3, None), (-1, 2), (True, 1), (1.5, 1)])
def test_unknown_usage_keeps_the_worst_case(ledger, prices, usage):
    BudgetedCaller(Inner(usage), ledger).complete("abc", max_tokens=4)
    assert ledger.used_usd() == 7


def test_a_ledger_that_breaks_meanwhile_costs_no_answer(ledger, prices, caplog):
    inner = Inner((1, 1))
    caller = BudgetedCaller(inner, ledger)
    reserve = ledger.reserve
    ledger.reserve = lambda *args: (reserve(*args), ledger.path.write_text("{"))[0]
    assert caller.complete("abc", max_tokens=4).text == "ok" and "could not be settled" in caplog.text
    ledger.reserve = reserve
    with pytest.raises(BudgetExceededError, match="corrupt"):
        caller.complete("abc", max_tokens=4)


@pytest.mark.parametrize("max_tokens", [None, 0, -1, math.inf, 5.0, True, "8"])
def test_a_request_without_a_bound_is_refused(ledger, prices, max_tokens):
    inner = Inner((1, 1))
    with pytest.raises(BudgetExceededError, match="max_tokens"):
        BudgetedCaller(inner, ledger).complete("abc", max_tokens=max_tokens)
    inner.supports_max_tokens = False  # it would ignore the bound
    with pytest.raises(BudgetExceededError, match="max_tokens"):
        BudgetedCaller(inner, ledger).complete("abc", max_tokens=5)
    assert inner.seen == [] and not ledger.path.exists()


@pytest.mark.parametrize("table", [
    None, "", "{", '{"other": [1, 1]}', '{"m": [1]}', "missing",
    # Each of these could be unpacked or converted into rates, some of them free.
    '{"m": "00"}', '{"m": [false, false]}', '{"m": [1, true]}', '{"m": ["0", "0"]}', '{"m": [1, 1, 1]}',
    '{"m": [-1, 1]}', '{"m": [NaN, 1]}', '{"m": [1, Infinity]}', '{"m": [1%s, 1]}' % ("0" * 400), '{"m": null}',
    '{"m": {"input": 1}}', '{"m": {"input": false, "output": false}}', '{"m": {"input": "0", "output": "0"}}'])
def test_a_model_without_a_usable_price_is_refused(ledger, prices, monkeypatch, table):
    if table is None:
        monkeypatch.delenv("IRYS_PRICING_FILE")
    elif table == "missing":
        prices.unlink()
    else:
        prices.write_text(table)
    inner = Inner((1, 1))
    with pytest.raises(BudgetExceededError, match="no usable price"):
        BudgetedCaller(inner, ledger).complete("abc", max_tokens=1)
    assert inner.seen == []


@pytest.mark.parametrize("entry", [[1e6, 0], {"input": 1e6, "output": 0}])
def test_both_forms_of_a_price_are_understood(ledger, prices, entry):
    prices.write_text(json.dumps({"m": entry}))  # a rate of zero is one if it is written as a number
    assert BudgetedCaller(Inner(), ledger).worst_case_usd("abc", 4) == 3


def test_an_attempt_is_settled_at_the_rates_it_was_reserved_at(ledger, prices):
    """The price file changes while the first attempt is on its way, and vanishes during the second."""
    seen = []

    class Repriced(Inner):
        def complete(self, prompt, *, on_attempt, **kwargs):
            for change in (lambda: prices.write_text('{"m": [2000000, 0]}'), prices.unlink):
                settle = on_attempt()
                seen.append([(r["worst_case_usd"], r["input_rate"], r["output_rate"])
                             for r in json.loads(ledger.path.read_text())["reservations"].values()])
                change()
                os.path.exists(prices) and os.utime(prices, ns=(1, 1))  # surely another file version
                settle(1, 1)
                seen.append(ledger.used_usd())
            return ModelResult(text="ok", model="m")

    BudgetedCaller(Repriced(), ledger).complete("abc", max_tokens=1)
    assert seen == [[(4, 1e6, 1e6)], 2, [(6, 2e6, 0)], 2 + 2]


def test_usage_cannot_settle_a_reservation_without_rates(ledger):
    reservation = ledger.reserve(3)
    with pytest.raises(ValueError, match="no rates"):
        ledger.settle_usage(reservation, 0, 0)
    assert ledger.used_usd() == 3


def test_the_input_bound_counts_bytes(ledger, prices):
    caller = BudgetedCaller(Inner(), ledger)
    assert caller.worst_case_usd("\u4f60\u597d", 1) == 7 and caller.worst_case_usd("\ud800", 1) == 4


# --- the real SDKs, down to the transport ---

USAGE = {"openai": {"usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}, "id": "x",
                    "object": "chat.completion", "created": 1, "model": "m",
                    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}]},
         "gemini": {"candidates": [{"content": {"role": "model", "parts": [{"text": "ok"}]}, "finishReason": "STOP"}],
                    "usageMetadata": {"promptTokenCount": 2, "candidatesTokenCount": 1}}}
EVENTS = [
    {"type": "message_start", "message": {"id": "x", "type": "message", "role": "assistant", "content": [], "model": "m",
                                          "stop_reason": None, "stop_sequence": None,
                                          "usage": {"input_tokens": 2, "output_tokens": 0}}},
    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
    {"type": "content_block_stop", "index": 0},
    {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 1}},
    {"type": "message_stop"}]


def _good(provider, request, events=EVENTS):
    if provider != "anthropic":
        return httpx.Response(200, json=USAGE[provider], request=request)
    body = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)
    return httpx.Response(200, text=body, headers={"content-type": "text/event-stream"}, request=request)


@pytest.mark.parametrize("provider", ["openai", "anthropic", "gemini"])
def test_every_request_on_the_wire_has_its_own_reservation(tmp_path, monkeypatch, prices, provider):
    """Two failures, then an answer: three requests, two worst cases kept and one bill."""
    path, open_at_send = tmp_path / "l.json", []

    def send(self, request):
        open_at_send.append(len(json.loads(path.read_text())["reservations"]))
        n = len(open_at_send)
        if n == 1:
            return httpx.Response(503, json={"error": {"message": "503 busy"}}, request=request)
        if n == 2:
            raise httpx.ReadTimeout("timeout", request=request)
        return _good(provider, request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
    monkeypatch.setattr(f"src.providers.{provider}.time.sleep", lambda seconds: None)
    monkeypatch.setenv(budget.CAP_VARIABLE, "100")
    monkeypatch.setenv(budget.LEDGER_VARIABLE, str(path))
    result = make_caller(f"{provider}:m", api_key="k").complete("abc", max_tokens=4, json_mode=False)
    assert (result.text, result.provider_attempts, result.tokens_total) == ("ok", 3, 3)
    assert open_at_send == [1, 2, 3]
    assert DailySpendLedger(path, 100).used_usd() == 7 + 7 + 3


@pytest.mark.parametrize("provider", ["openai", "anthropic", "gemini"])
def test_no_request_is_sent_past_the_cap(tmp_path, monkeypatch, prices, provider):
    sent = []

    def send(self, request):
        sent.append(request)
        return httpx.Response(503, json={"error": {"message": "503 busy"}}, request=request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
    monkeypatch.setattr(f"src.providers.{provider}.time.sleep", lambda seconds: None)
    monkeypatch.setenv(budget.CAP_VARIABLE, "15")
    monkeypatch.setenv(budget.LEDGER_VARIABLE, str(tmp_path / "l.json"))
    with pytest.raises(BudgetExceededError, match="daily spend cap"):
        make_caller(f"{provider}:m", api_key="k").complete("abc", max_tokens=4, json_mode=False)
    assert len(sent) == 2  # twice 7 of 15 dollars; the third attempt was never made


@pytest.mark.parametrize("status", [307, 308])
@pytest.mark.parametrize("provider", ["openai", "anthropic", "gemini"])
def test_a_redirect_never_replays_a_request(tmp_path, monkeypatch, prices, provider, status):
    sent = []

    def send(self, request):
        sent.append(request)
        if len(sent) == 1:
            return httpx.Response(status, headers={"location": str(request.url)}, json={}, request=request)
        return _good(provider, request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)
    monkeypatch.setenv(budget.CAP_VARIABLE, "100")
    monkeypatch.setenv(budget.LEDGER_VARIABLE, str(tmp_path / "l.json"))
    with pytest.raises(Exception, match=str(status)):
        make_caller(f"{provider}:m", api_key="k").complete("abc", max_tokens=4, json_mode=False)
    assert len(sent) == 1 and DailySpendLedger(tmp_path / "l.json", 100).used_usd() == 7


@pytest.mark.parametrize("events", [
    [], EVENTS[:1], EVENTS[:3], EVENTS[:-1], [e for e in EVENTS if e["type"] != "message_delta"]],
    ids=["empty", "only started", "mid text", "no message_stop", "no stop_reason"])
def test_a_stream_that_just_ends_is_not_an_answer_and_keeps_its_worst_case(tmp_path, monkeypatch, prices, events):
    streams = [events, EVENTS]
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request",
                        lambda self, request: _good("anthropic", request, streams.pop(0)))
    monkeypatch.setattr("src.providers.anthropic.time.sleep", lambda seconds: None)
    monkeypatch.setenv(budget.CAP_VARIABLE, "100")
    monkeypatch.setenv(budget.LEDGER_VARIABLE, str(tmp_path / "l.json"))
    result = make_caller("anthropic:m", api_key="k").complete("abc", max_tokens=4, json_mode=False)
    assert (result.text, result.provider_attempts, streams) == ("ok", 2, [])
    assert DailySpendLedger(tmp_path / "l.json", 100).used_usd() == 7 + 3
