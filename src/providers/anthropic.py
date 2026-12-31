from __future__ import annotations

import os
import time
from functools import cached_property

import anthropic

from ..models import ModelResult
from .budget import AttemptHook


class AnthropicCaller:
    """ModelCaller implementation for Anthropic Claude models."""

    supports_max_tokens = True
    supports_usage_accounting = True
    supports_attempt_hook = True

    def __init__(self, model: str, api_key: str | None = None):
        key = api_key or os.environ.get("ANTHROPIC_API_KEY")
        self.client = anthropic.Anthropic(api_key=key)
        self.model = model

    @cached_property
    def _metered(self) -> anthropic.Anthropic:
        """The client for announced attempts: one call, one request on the wire.

        The SDK would retry, and follow a 307 or 308 with the same POST, unseen.
        """
        return self.client.with_options(
            max_retries=0, http_client=anthropic.DefaultHttpxClient(follow_redirects=False))

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True,
                 on_attempt: AttemptHook | None = None) -> ModelResult:
        system_parts = []
        if json_mode:
            system_parts.append(
                "Respond ONLY with valid JSON. No markdown fences, "
                "no explanation, no text outside the JSON object."
            )

        kwargs: dict = {
            "model": self.model,
            "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": prompt}],
        }
        if system_parts:
            kwargs["system"] = "\n".join(system_parts)

        client = self._metered if on_attempt else self.client
        last_err: Exception | None = None
        for attempt in range(5):
            settle = on_attempt() if on_attempt else None
            t0 = time.perf_counter()
            try:
                complete = False
                with client.messages.stream(**kwargs) as stream:
                    for event in stream:
                        complete = complete or event.type == "message_stop"
                    # A connection that just ends leaves a plausible message with partial usage.
                    response = stream.get_final_message() if complete else None
            except anthropic.RateLimitError as e:
                wait = min(60, 5 * (2 ** attempt))
                time.sleep(wait)
                last_err = e
                continue
            except anthropic.APIStatusError as e:
                if e.status_code in (500, 502, 503, 504, 529):
                    wait = min(60, 5 * (2 ** attempt))
                    time.sleep(wait)
                    last_err = e
                    continue
                raise
            except anthropic.APIConnectionError as e:
                wait = min(60, 5 * (2 ** attempt))
                time.sleep(wait)
                last_err = e
                continue
            if response is None or not response.stop_reason:
                last_err = ConnectionError("the stream ended before the message was complete")
                time.sleep(min(60, 5 * (2 ** attempt)))
                continue  # unsettled: what it cost is not known
            latency_ms = int((time.perf_counter() - t0) * 1000)

            usage = getattr(response, "usage", None)
            tokens_in = getattr(usage, "input_tokens", None)
            tokens_out = getattr(usage, "output_tokens", None)
            known = tokens_in is not None and tokens_out is not None
            if settle:
                settle(tokens_in, tokens_out)

            text = ""
            for block in response.content:
                if block.type == "text":
                    text += block.text
            text = text.strip()

            if not text and attempt < 4:
                last_err = ValueError("empty response")
                time.sleep(2)
                continue

            if getattr(response, "stop_reason", None) == "refusal":
                last_err = RuntimeError(
                    f"Anthropic refusal on {self.model}: {text[:200]}"
                )
                if attempt < 4:
                    time.sleep(2)
                    continue
                raise last_err

            finish = getattr(response, "stop_reason", "end_turn") or "end_turn"

            return ModelResult(
                text=text or "",
                tokens_input=tokens_in,
                tokens_output=tokens_out,
                tokens_total=tokens_in + tokens_out if known else None,
                usage_known=known,
                model=self.model,
                latency_ms=latency_ms,
                finish_reason=finish,
                provider_attempts=attempt + 1,
            )

        raise RuntimeError(f"Anthropic call failed after 5 retries: {last_err}")
