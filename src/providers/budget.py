"""A daily spend cap in USD that every metered call reserves from before it is sent.

``IRYS_DAILY_USD_CAP`` turns it on: ``make_caller`` then wraps each API caller
in a ``BudgetedCaller``. All processes that use one ledger share one cap, per
UTC day. Every doubt is decided against spending: an unreadable ledger, a model
without a price or a request without a bound is refused, and an attempt whose
bill is not known keeps its worst case charged.

The worst case is as good as the price in ``IRYS_PRICING_FILE``: where a
provider has several rates for a model, give the highest.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from ..models import ModelCaller, ModelResult

logger = logging.getLogger(__name__)

CAP_VARIABLE = "IRYS_DAILY_USD_CAP"
LEDGER_VARIABLE = "IRYS_BUDGET_LEDGER"
# Called right before a request is sent; returns what to call with the billed token counts.
AttemptHook = Callable[[], Callable[[int | None, int | None], None]]
_ROOT = Path(__file__).resolve().parents[2]
_DEFAULT_LEDGER = "data_local/daily_spend_ledger.json"
_LOCK_WAIT_S = 30.0
_REPLACE_WAIT_S = 5.0
# What a caller and its provider may add to the prompt: a system message, roles, framing.
_OVERHEAD_TOKENS = 1024


class BudgetExceededError(RuntimeError):
    """The call was not sent: it might exceed the cap, or that cannot be ruled out."""


def daily_cap_usd() -> float | None:
    """The configured cap, None if there is none, or ValueError if it is no positive amount."""
    raw = os.environ.get(CAP_VARIABLE)
    if raw is None:
        return None
    try:
        return _positive(float(raw))
    except ValueError:
        raise ValueError(f"{CAP_VARIABLE} must be a finite number above 0") from None


def ledger_path() -> Path:
    """The one ledger, wherever the process was started: a relative path is relative to the checkout."""
    raw = os.environ.get(LEDGER_VARIABLE, "").strip() or _DEFAULT_LEDGER
    return (_ROOT / Path(raw).expanduser()).resolve()


def _utc_day() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _amount(value: Any) -> float:
    try:
        if type(value) in (int, float) and math.isfinite(value) and value >= 0:
            return float(value)
    except OverflowError:  # an integer beyond every float
        pass
    raise ValueError("not an amount")


def _positive(value: Any) -> float:
    if _amount(value) == 0:
        raise ValueError("not a positive amount")
    return float(value)


def _day(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ValueError("not a day")
    return value


def _unique_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """A JSON object, or ValueError if a key is repeated: json would keep only the last value."""
    found = dict(pairs)
    if len(found) != len(pairs):
        raise ValueError("a key is repeated")
    return found


def _cost(rates: tuple[float, float], tokens_in: int, tokens_out: int) -> float:
    """USD, at rates per million input and output tokens."""
    return _amount((tokens_in * rates[0] + tokens_out * rates[1]) / 1_000_000)


class DailySpendLedger:
    """Settled spend and open reservations per UTC day, in one JSON file.

    A reservation is on disk before its call is sent and leaves the file only
    when it is settled, so one that a crash orphaned stays charged. It holds
    the rates it was made at, and those are the rates it is settled at.
    """

    def __init__(self, path: str | os.PathLike, cap_usd: float) -> None:
        self.path = Path(path).resolve()
        self.cap_usd = _positive(cap_usd)

    def reserve(self, worst_case_usd: float, rates: tuple[float, float] | None = None) -> str:
        """Charge the worst case of one attempt to today. Returns the reservation's id.

        ``rates``: USD per million (input, output) tokens, which ``settle_usage`` needs.
        """
        reservation = {"worst_case_usd": _amount(worst_case_usd)}
        if rates is not None:
            reservation["input_rate"], reservation["output_rate"] = map(_amount, rates)
        worst = reservation["worst_case_usd"]
        with self._locked():
            data = self._read()
            day = _utc_day()
            used = self._used(data, day)
            if not used + worst <= self.cap_usd:
                raise BudgetExceededError(
                    f"daily spend cap: ${used:.4f} of ${self.cap_usd:.2f} is spent or reserved for {day} (UTC), "
                    f"and this attempt could cost ${worst:.4f}")
            reservation_id = uuid4().hex
            data["reservations"][reservation_id] = {"utc_day": day, **reservation}
            self._write(data)
        return reservation_id

    def settle(self, reservation_id: str, cost_usd: float) -> None:
        """Replace a reservation by the billed cost, on the day it was reserved for."""
        cost = _amount(cost_usd)
        self._settle(reservation_id, lambda reservation: cost)

    def settle_usage(self, reservation_id: str, tokens_in: int, tokens_out: int) -> None:
        """Settle by the billed tokens, at the rates the reservation was made at."""
        def cost_of(reservation: dict) -> float:
            if "input_rate" not in reservation:
                raise ValueError("this reservation has no rates")
            return _cost((reservation["input_rate"], reservation["output_rate"]), tokens_in, tokens_out)

        self._settle(reservation_id, cost_of)

    def _settle(self, reservation_id: str, cost_of: Callable[[dict], float]) -> None:
        with self._locked():
            data = self._read()
            reservation = data["reservations"].pop(reservation_id, None)
            if reservation is None:
                raise ValueError("this reservation is not open")
            cost, day = cost_of(reservation), reservation["utc_day"]
            data["spent"][day] = data["spent"].get(day, 0.0) + cost
            self._write(data)

    def used_usd(self, day: str | None = None) -> float:
        """Spent and reserved on a UTC day, today by default."""
        with self._locked():
            return self._used(self._read(), day or _utc_day())

    @staticmethod
    def _used(data: dict, day: str) -> float:
        return math.fsum([data["spent"].get(day, 0.0), *(
            r["worst_case_usd"] for r in data["reservations"].values() if r["utc_day"] == day)])

    @staticmethod
    def _reservation(raw: dict) -> dict:
        found = {"utc_day": _day(raw["utc_day"]), "worst_case_usd": _amount(raw["worst_case_usd"])}
        if "input_rate" in raw or "output_rate" in raw:  # both or neither
            found |= {key: _amount(raw[key]) for key in ("input_rate", "output_rate")}
        return found

    def _read(self) -> dict[str, dict]:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {"spent": {}, "reservations": {}}
        except (OSError, UnicodeDecodeError) as exc:
            raise BudgetExceededError(f"the spend ledger cannot be read ({type(exc).__name__})") from exc
        try:
            data = json.loads(raw, object_pairs_hook=_unique_keys)
            if data["version"] != 1:
                raise ValueError("unknown version")
            return {
                "spent": {_day(day): _amount(usd) for day, usd in data["spent"].items()},
                "reservations": {rid: self._reservation(r) for rid, r in data["reservations"].items()},
            }
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError) as exc:
            raise BudgetExceededError(
                "the spend ledger is corrupt; nothing is spent until it is repaired") from exc

    def _write(self, data: dict[str, dict]) -> None:
        temporary = self.path.with_name(f".{self.path.name}.{uuid4().hex}.tmp")
        try:
            with open(temporary, "w", encoding="utf-8") as f:
                json.dump({"version": 1, **data}, f, indent=1, sort_keys=True, allow_nan=False)
                f.flush()
                os.fsync(f.fileno())
            deadline = time.monotonic() + _REPLACE_WAIT_S
            while True:
                try:
                    os.replace(temporary, self.path)
                    return
                except PermissionError:  # Windows, while a scanner or a reader has the file open
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.02)
        except OSError as exc:
            raise BudgetExceededError(f"the spend ledger cannot be written ({type(exc).__name__})") from exc
        finally:
            temporary.unlink(missing_ok=True)

    @contextmanager
    def _locked(self) -> Iterator[None]:
        """Hold the ledger against every other thread and process.

        The lock file stays for good; what locks is the operating system's lock
        on it, which ends with its process, so a crash leaves nothing locked.
        """
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(self.path.with_name(self.path.name + ".lock"), os.O_RDWR | os.O_CREAT)
        except OSError as exc:
            raise BudgetExceededError(f"the spend ledger cannot be locked ({type(exc).__name__})") from exc
        try:
            deadline = time.monotonic() + _LOCK_WAIT_S
            while not _try_lock(fd):
                if time.monotonic() >= deadline:
                    raise BudgetExceededError("the spend ledger stayed locked by another process")
                time.sleep(0.01)
            try:
                yield
            finally:
                _unlock(fd)
        finally:
            os.close(fd)


if os.name == "nt":
    import msvcrt

    def _try_lock(fd: int) -> bool:
        os.lseek(fd, 0, os.SEEK_SET)
        try:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        except OSError:
            return False
        return True

    def _unlock(fd: int) -> None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
else:
    import fcntl

    def _try_lock(fd: int) -> bool:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return False
        return True

    def _unlock(fd: int) -> None:
        fcntl.flock(fd, fcntl.LOCK_UN)


class BudgetedCaller:
    """A caller whose every physical attempt is first reserved from the daily cap.

    The wrapped caller must announce its attempts (``supports_attempt_hook``):
    it calls ``on_attempt()`` right before each request it sends, with no
    retries hidden below that, and the function that returns with the token
    counts of a completed response. An attempt that ends in any other way may
    have been billed, so it keeps its worst case.
    """

    def __init__(self, caller: ModelCaller, ledger: DailySpendLedger) -> None:
        if getattr(caller, "supports_attempt_hook", False) is not True:
            raise ValueError("this caller does not announce its attempts, so its spend cannot be capped")
        self._caller = caller
        self._ledger = ledger
        self.model: str = caller.model
        self.supports_max_tokens = getattr(caller, "supports_max_tokens", False)
        self.supports_usage_accounting = getattr(caller, "supports_usage_accounting", False)

    def worst_case_usd(self, prompt: str, max_tokens: int) -> float:
        """What one attempt can cost at most, or BudgetExceededError if that has no bound."""
        return self._worst_case(self._tokens_in_bound(prompt, max_tokens), max_tokens)[0]

    def _tokens_in_bound(self, prompt: str, max_tokens: int) -> int:
        if self.supports_max_tokens is not True or type(max_tokens) is not int or max_tokens <= 0:
            raise BudgetExceededError("a request without a positive max_tokens has no bounded cost")
        # A token stands for one byte of text or more.
        return len(prompt.encode("utf-8", "surrogatepass")) + _OVERHEAD_TOKENS

    def _worst_case(self, tokens_in: int, tokens_out: int) -> tuple[float, tuple[float, float]]:
        """The cost of that many tokens at the current rates, and those rates."""
        from . import load_pricing_table  # the package imports this module
        try:
            rates = load_pricing_table()[self.model]
            return _cost(rates, tokens_in, tokens_out), rates
        except (OSError, KeyError, ValueError) as exc:  # no price, or no readable price list
            raise BudgetExceededError(f"no usable price for {self.model!r} in IRYS_PRICING_FILE") from exc

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        tokens_in_bound = self._tokens_in_bound(prompt, max_tokens)

        def on_attempt():
            # Priced anew each time: the rates may have changed since the last attempt.
            reservation_id = self._ledger.reserve(*self._worst_case(tokens_in_bound, max_tokens))
            return lambda tokens_in, tokens_out: self._settle(reservation_id, tokens_in, tokens_out)

        return self._caller.complete(prompt, max_tokens=max_tokens, temperature=temperature,
                                     json_mode=json_mode, on_attempt=on_attempt)

    def _settle(self, reservation_id: str, tokens_in: int | None, tokens_out: int | None) -> None:
        if not all(type(n) is int and n >= 0 for n in (tokens_in, tokens_out)):
            return  # usage not reported: the worst case stays charged
        try:
            self._ledger.settle_usage(reservation_id, tokens_in, tokens_out)
        except (BudgetExceededError, ValueError) as exc:
            # The answer is paid for and good. The next reservation meets a broken ledger.
            logger.warning("a call could not be settled and keeps its worst case charged: %s", exc)


def within_daily_cap(caller: ModelCaller) -> ModelCaller:
    """The caller, held to the daily cap if one is configured."""
    cap = daily_cap_usd()
    return caller if cap is None else BudgetedCaller(caller, DailySpendLedger(ledger_path(), cap))
