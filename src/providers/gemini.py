from __future__ import annotations

import os
import queue
import threading
import time
from functools import cached_property

from google import genai
from google.genai import types as genai_types

from ..models import ModelResult
from .budget import AttemptHook


class GeminiCaller:
    """ModelCaller implementation for Google Gemini models."""

    supports_max_tokens = True
    supports_usage_accounting = True
    supports_attempt_hook = True

    def __init__(self, model: str, api_key: str | None = None):
        key = api_key or os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
        self._api_key = key
        timeout_ms = int(os.environ.get("GEMINI_TIMEOUT_MS", "180000"))
        self.timeout_s = max(1.0, timeout_ms / 1000)
        self.timeout_attempts = max(1, int(os.environ.get("GEMINI_TIMEOUT_ATTEMPTS", "1")))
        self._timeout_ms = timeout_ms
        self.client = self._new_client()
        self.model = model

    def _new_client(self, **options) -> genai.Client:
        http_options = genai_types.HttpOptions(timeout=self._timeout_ms, **options)
        if hasattr(genai_types, "HttpRetryOptions"):  # retries are ours alone, never the SDK's
            http_options.retry_options = genai_types.HttpRetryOptions(attempts=1)
        return (
            genai.Client(api_key=self._api_key, http_options=http_options)
            if self._api_key else genai.Client(http_options=http_options)
        )

    @cached_property
    def _metered(self) -> genai.Client:
        """The client for announced attempts: it would follow a 307 or 308 with the same POST, unseen."""
        return self._new_client(client_args={"follow_redirects": False})

    def _generate_content_with_timeout(
        self,
        prompt: str,
        config: genai_types.GenerateContentConfig,
        client: genai.Client | None = None,
    ):
        client = client or self.client
        result_queue: queue.Queue = queue.Queue(maxsize=1)

        def run() -> None:
            try:
                response = client.models.generate_content(
                    model=self.model,
                    contents=prompt,
                    config=config,
                )
            except Exception as exc:
                result_queue.put(("error", exc))
                return
            result_queue.put(("ok", response))

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        try:
            kind, value = result_queue.get(timeout=self.timeout_s)
        except queue.Empty as exc:
            raise TimeoutError(
                f"Gemini call exceeded {int(self.timeout_s)}s watchdog timeout"
            ) from exc
        if kind == "error":
            raise value
        return value

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True,
                 on_attempt: AttemptHook | None = None) -> ModelResult:
        config_kwargs: dict = {
            "temperature": temperature,
            "max_output_tokens": max_tokens,
        }
        if json_mode:
            config_kwargs["response_mime_type"] = "application/json"

        config = genai_types.GenerateContentConfig(**config_kwargs)

        client = self._metered if on_attempt else self.client
        last_err: Exception | None = None
        for attempt in range(5):
            settle = on_attempt() if on_attempt else None
            t0 = time.perf_counter()
            try:
                response = self._generate_content_with_timeout(prompt, config, client)
            except TimeoutError as e:
                last_err = e
                if attempt + 1 < self.timeout_attempts:
                    continue
                raise RuntimeError(f"Gemini call timed out after {attempt + 1} attempts: {e}") from e
            except Exception as e:
                msg = str(e).lower()
                if any(
                    k in msg
                    for k in (
                        "rate",
                        "429",
                        "504",
                        "503",
                        "502",
                        "500",
                        # intermittent provider-side 403s on new models are
                        # transient capacity denials, not real auth failures
                        "403",
                        "permission_denied",
                        "quota",
                        "resource",
                        "deadline",
                        "timeout",
                    )
                ):
                    wait = min(60, 5 * (2 ** attempt))
                    time.sleep(wait)
                    last_err = e
                    continue
                raise
            latency_ms = int((time.perf_counter() - t0) * 1000)

            usage = getattr(response, "usage_metadata", None)
            tokens_in = getattr(usage, "prompt_token_count", None)
            tokens_out = getattr(usage, "candidates_token_count", None)
            known = tokens_in is not None and tokens_out is not None
            if known:  # thinking is billed as output but counted apart
                tokens_out += getattr(usage, "thoughts_token_count", None) or 0
            if settle:
                settle(tokens_in, tokens_out)

            try:
                text = (response.text or "").strip()
            except ValueError:
                text = ""
            if not text and attempt < 4:
                last_err = ValueError("empty or blocked response")
                time.sleep(2)
                continue

            finish = "stop"
            candidates = getattr(response, "candidates", None)
            if candidates:
                fr = getattr(candidates[0], "finish_reason", None)
                if fr is not None:
                    finish = str(fr).rsplit(".", 1)[-1].lower()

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

        raise RuntimeError(f"Gemini call failed after 5 retries: {last_err}")
