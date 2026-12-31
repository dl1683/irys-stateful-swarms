from __future__ import annotations

import os
import time
from functools import cached_property

import openai

from ..models import ModelResult
from .budget import AttemptHook


class OpenAICaller:
    """ModelCaller implementation for OpenAI models."""

    supports_max_tokens = True
    supports_usage_accounting = True
    supports_attempt_hook = True

    def __init__(self, model: str, api_key: str | None = None):
        key = api_key or os.environ.get("OPENAI_API_KEY")
        self.client = openai.OpenAI(api_key=key)
        self.model = model

    @cached_property
    def _metered(self) -> openai.OpenAI:
        """The client for announced attempts: one call, one request on the wire.

        The SDK would retry, and follow a 307 or 308 with the same POST, unseen.
        """
        return self.client.with_options(
            max_retries=0, http_client=openai.DefaultHttpxClient(follow_redirects=False))

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True,
                 on_attempt: AttemptHook | None = None) -> ModelResult:
        messages = [{"role": "user", "content": prompt}]
        kwargs: dict = {
            "model": self.model,
            "max_completion_tokens": max_tokens,
            "messages": messages,
        }
        if json_mode:
            kwargs["response_format"] = {"type": "json_object"}
            messages.insert(0, {
                "role": "system",
                "content": "Respond ONLY with valid JSON. No markdown fences, "
                           "no explanation, no text outside the JSON object.",
            })

        client = self._metered if on_attempt else self.client
        last_err: Exception | None = None
        for attempt in range(5):
            settle = on_attempt() if on_attempt else None
            t0 = time.perf_counter()
            try:
                response = client.chat.completions.create(**kwargs)
            except openai.RateLimitError as e:
                wait = min(60, 5 * (2 ** attempt))
                time.sleep(wait)
                last_err = e
                continue
            except openai.APIStatusError as e:
                if e.status_code in (500, 502, 503, 504, 529):
                    wait = min(60, 5 * (2 ** attempt))
                    time.sleep(wait)
                    last_err = e
                    continue
                raise
            except openai.APIConnectionError as e:
                wait = min(60, 5 * (2 ** attempt))
                time.sleep(wait)
                last_err = e
                continue
            latency_ms = int((time.perf_counter() - t0) * 1000)

            usage = response.usage
            tokens_in = getattr(usage, "prompt_tokens", None)
            tokens_out = getattr(usage, "completion_tokens", None)
            known = tokens_in is not None and tokens_out is not None
            if settle:
                settle(tokens_in, tokens_out)

            choice = response.choices[0] if response.choices else None
            text = (choice.message.content or "").strip() if choice else ""

            if not text and attempt < 4:
                last_err = ValueError("empty response")
                time.sleep(2)
                continue

            if choice and choice.finish_reason == "content_filter":
                last_err = RuntimeError(
                    f"OpenAI content filter on {self.model}: {text[:200]}"
                )
                if attempt < 4:
                    time.sleep(2)
                    continue
                raise last_err

            return ModelResult(
                text=text or "",
                tokens_input=tokens_in,
                tokens_output=tokens_out,
                tokens_total=tokens_in + tokens_out if known else None,
                usage_known=known,
                model=self.model,
                latency_ms=latency_ms,
                finish_reason=choice.finish_reason if choice else "stop",
                provider_attempts=attempt + 1,
            )

        raise RuntimeError(f"OpenAI call failed after 5 retries: {last_err}")
