"""Completion-only callers that use a vendor CLI's own login.

The CLIs are agents; here each is reduced to "prompt in, text out". A call
runs in an empty folder with a small environment and the prompt on stdin.
The isolation a call depends on is checked against the installed version
first, by running it and not only by reading its help, and the caller refuses
to work if it is not there. Every answer is checked again: one that contains
an action, or that does not confirm the isolation, is an error.

These callers cannot enforce ``max_tokens`` or ``temperature`` and do not
promise usage numbers, so they declare neither capability. Usage is reported
as known only when the CLI's own output contains it. No credential is read,
and API keys in the environment are not passed on.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Callable, Sequence

from ..mcp_client import ProcessGroupHandle, child_env
from ..models import ModelResult

logger = logging.getLogger(__name__)

_PROBE_TIMEOUT_S = 60
_JSON_INSTRUCTION = (
    "Respond ONLY with valid JSON. No markdown fences, no explanation, "
    "no text outside the JSON object.\n\n")

# Flags that make each CLI completion-only. The installed version must
# document every one of them.
_CODEX_FLAGS = (
    "--json", "--ephemeral", "--sandbox", "--color", "--skip-git-repo-check",
    "--ignore-user-config", "--ignore-rules", "--disable")
_CLAUDE_FLAGS = (
    "--output-format", "--verbose", "--tools", "--strict-mcp-config", "--disallowedTools",
    "--disable-slash-commands", "--no-session-persistence", "--setting-sources")

# Codex features that would let a model act, or let local setup reach the prompt.
_CODEX_DENIED = frozenset("""
    shell_tool unified_exec apps hooks plugins remote_plugin memories multi_agent goals sleep_tool
    browser_use browser_use_external computer_use in_app_browser image_generation view_image
    tool_suggest skill_mcp_dependency_install workspace_dependencies js_repl code_mode
""".split())
# Stays listed as enabled in some versions. It only selects how the shell tool
# runs, and that tool is off.
_CODEX_HARMLESS = frozenset({"unified_exec"})
# Codex rejects a key it does not know, so a version without one is refused.
_CODEX_CONFIG = (
    'web_search="disabled"', "project_doc_max_bytes=0", "features.shell_tool=false",
    "agents.enabled=false", "skills.include_instructions=false")
# Items a pure completion may contain. Anything else is an action.
_CODEX_INERT = frozenset({"agent_message", "reasoning", "error"})

# The Gemini CLI expands "/" commands and "@" file references inside a piped
# prompt, and has no documented switch for it. A version belongs here only
# after its source was read and running it as pure completion was proven.
_GEMINI_PROVEN_VERSIONS: frozenset[str] = frozenset()
_GEMINI_SETTINGS = {
    "tools": {"core": [], "allowed": []},
    "mcp": {"allowed": []}, "mcpServers": {},
    "hooksConfig": {"enabled": False},
}


class CLILoginError(RuntimeError):
    """The CLI is missing, is not safe to use, or failed.

    What a CLI prints can contain credentials, so none of it is repeated here:
    ``category`` and ``exit_code`` say what went wrong. The categories are
    exit_code, timeout, invalid_json, auth_required, rate_limited, cli_error.
    """

    def __init__(self, message: str, category: str = "cli_error", exit_code: int | None = None) -> None:
        super().__init__(message)
        self.category, self.exit_code = category, exit_code


class CLILoginCaller:
    supports_max_tokens = False
    supports_usage_accounting = False

    def __init__(self, kind: str, model: str | None = None, *,
                 command: Sequence[str] | None = None,
                 timeout_s: float | None = None, require_isolated: bool = True) -> None:
        self._binary, self._keep_env, prepare = {
            "codex-cli": ("codex", ("CODEX_HOME",), self._prepare_codex),
            "claude-cli": ("claude", ("CLAUDE_CONFIG_DIR",), self._prepare_claude),
            "gemini-cli": ("gemini", (), self._prepare_gemini),
        }[kind]
        if model is not None and not re.fullmatch(r"[A-Za-z0-9][\w.:/@\[\]-]*", model):
            raise ValueError(f"invalid model name {model!r}")
        self.kind = kind
        self.model = f"{kind}:{model}" if model else kind
        self._model = model
        self._require_isolated = require_isolated
        self.timeout_s = timeout_s or float(os.getenv("IRYS_CLI_TIMEOUT_S", "3600"))
        self._command = list(command) if command else resolve_cli(self._binary)
        self._args: list[str]
        self._parse: Callable[[str], tuple[str, int | None, int | None]]
        self._args, self._parse = prepare()

    # one call

    def complete(self, prompt: str, *, max_tokens: int = 8192,
                 temperature: float = 0.05, json_mode: bool = True) -> ModelResult:
        if self.kind == "gemini-cli" and ("@" in prompt or prompt.lstrip().startswith("/")):
            raise CLILoginError("gemini-cli would expand '@' or a leading '/' in this prompt")
        if self.kind == "codex-cli":
            self._check_codex_home()  # the file may have appeared since the start
        started = time.perf_counter()
        out = self._run(self._args, (_JSON_INSTRUCTION if json_mode else "") + prompt,
                        self.timeout_s)
        text, tokens_in, tokens_out = self._parse(out)
        text = text.strip()
        if not text:
            raise CLILoginError(f"{self.kind}: cli_error: empty answer")
        if json_mode:
            text = _checked_json(self.kind, text)
        known = tokens_in is not None and tokens_out is not None
        return ModelResult(
            text=text,
            tokens_input=tokens_in if known else None,
            tokens_output=tokens_out if known else None,
            tokens_total=tokens_in + tokens_out if known else None,
            usage_known=known,
            model=self.model,
            latency_ms=int((time.perf_counter() - started) * 1000),
        )

    def _run(self, args: Sequence[str], stdin: str, timeout_s: float) -> str:
        """Run the CLI in an empty folder; return stdout. Any failure raises."""
        code, out, err = self._execute(args, stdin, timeout_s)
        if code != 0:
            category = _category(err, "exit_code")
            raise CLILoginError(f"{self.kind}: {category} (exit code {code})", category, code)
        return out

    def _execute(self, args: Sequence[str], stdin: str, timeout_s: float) -> tuple[int, str, str]:
        """(exit code, stdout, stderr). The last two are for matching only, never for a message."""
        # The settings file sits beside the working folder, which stays empty.
        with tempfile.TemporaryDirectory(prefix="cli-login-", ignore_cleanup_errors=True) as tmp:
            cwd = Path(tmp) / "empty"
            cwd.mkdir()
            env = child_env({"NO_COLOR": "1", "CUDA_VISIBLE_DEVICES": "-1"}, keep=self._keep_env)
            if self.kind == "gemini-cli":
                settings = Path(tmp) / "settings.json"
                settings.write_text(json.dumps(_GEMINI_SETTINGS), encoding="utf-8")
                env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] = str(settings)
            try:
                group = ProcessGroupHandle(
                    [*self._command, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, cwd=cwd, env=env)
            except OSError as exc:
                raise CLILoginError(f"{self.kind}: cannot start: {exc.strerror}") from None
            proc = group.proc
            try:
                out, err = proc.communicate(stdin.encode("utf-8"), timeout=timeout_s)
            except subprocess.TimeoutExpired:
                raise CLILoginError(f"{self.kind}: timeout: no answer within {timeout_s:g}s", "timeout") from None
            finally:
                group.terminate()
                for pipe in (proc.stdout, proc.stderr):
                    pipe.close()
        return proc.returncode, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")

    # what each CLI needs

    def _require_flags(self, help_args: Sequence[str], flags: Sequence[str]) -> None:
        documented = self._run(help_args, "", _PROBE_TIMEOUT_S)
        missing = [f for f in flags if not re.search(re.escape(f) + r"(?![\w-])", documented)]
        if missing:
            raise CLILoginError(
                f"{self.kind}: the installed version cannot be isolated: it does not support "
                f"{', '.join(missing)}. Update it or use another provider")

    def _check_codex_home(self) -> None:
        """Codex adds the AGENTS.md of its home folder to every prompt.

        ``project_doc_max_bytes=0`` only covers project files, and no setting
        covers this one. The login lives in the same folder, so another home
        cannot be substituted without handling credentials.
        """
        home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        if not any((home / name).is_file() for name in ("AGENTS.md", "AGENTS.override.md")):
            return
        if self._require_isolated:
            raise CLILoginError(
                "codex-cli: cannot be isolated: it adds the AGENTS.md of its home folder to every prompt "
                "and has no switch against it. Set CODEX_HOME to a folder with a login and no AGENTS.md, "
                "or pass require_isolated=False")
        logger.warning("codex-cli adds the AGENTS.md of its home folder to every prompt. "
                       "Answers may be influenced by it")

    def _prepare_codex(self):
        self._check_codex_home()
        self._require_flags(["exec", "--help"], _CODEX_FLAGS)
        config = [part for setting in _CODEX_CONFIG for part in ("-c", setting)]
        features = self._codex_features(config)
        if "shell_tool" not in features:
            raise CLILoginError("codex-cli: the installed version cannot turn its shell tool off")
        off = [part for name in sorted(features.keys() & _CODEX_DENIED) for part in ("--disable", name)]
        # Ask the program itself what these switches leave enabled.
        features = self._codex_features([*config, *off])
        left = sorted(name for name in _CODEX_DENIED - _CODEX_HARMLESS if features.get(name, False))
        if left:
            raise CLILoginError(
                f"codex-cli: the installed version cannot be isolated: {', '.join(left)} cannot be turned off")
        return ["exec", "--json", "--ephemeral", "--sandbox", "read-only", "--color", "never",
                "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", *config, *off,
                *(["--model", self._model] if self._model else []), "-"], _parse_codex

    def _codex_features(self, options: Sequence[str]) -> dict[str, bool]:
        code, listed, _ = self._execute(["features", "list", *options], "", _PROBE_TIMEOUT_S)
        if code != 0:
            raise CLILoginError("codex-cli: the installed version cannot be isolated: it refuses the "
                                f"isolation settings (exit code {code})", "exit_code", code)
        return {words[0]: words[-1] == "true" for words in map(str.split, listed.splitlines()) if words}

    def _prepare_claude(self):
        self._require_flags(["--help"], _CLAUDE_FLAGS)
        args = ["-p", "--output-format", "json", "--verbose", "--tools", "", "--strict-mcp-config",
                "--disallowedTools", "mcp__*", "--disable-slash-commands",
                "--no-session-persistence", "--setting-sources"]
        # A version that reads this option refuses an unknown source, before any model call.
        code, _, err = self._execute([*args, "not-a-source"], "", _PROBE_TIMEOUT_S)
        if code == 0 or "setting source" not in err.lower():
            raise CLILoginError("claude-cli: the installed version cannot be isolated: it does not "
                                "act on --setting-sources")
        return [*args, "", *(["--model", self._model] if self._model else [])], _parse_claude

    def _prepare_gemini(self):
        version = None
        if _GEMINI_PROVEN_VERSIONS:  # otherwise the (slow) answer cannot matter
            found = re.search(r"\d+\.\d+\.\d+\S*", self._run(["--version"], "", _PROBE_TIMEOUT_S))
            version = found[0] if found else None
        if version is None or version not in _GEMINI_PROVEN_VERSIONS:
            raise CLILoginError(
                "gemini-cli: the installed version is not proven to run as pure completion: it "
                "expands '/' commands and '@' file references in the prompt. Use the gemini "
                "API provider instead")
        return ["-o", "json", "-e", "none",
                *(["-m", self._model] if self._model else [])], _parse_gemini


# --- Finding the program -----------------------------------------------------

def resolve_cli(binary: str) -> list[str]:
    """The argv prefix that starts a CLI without a shell.

    On Windows npm installs ``.cmd`` shims, which would hand the arguments to
    cmd.exe. The shim names its Node entry point; that is started directly.
    """
    found = shutil.which(binary)
    if found is None:
        raise CLILoginError(f"{binary} is not installed or not on PATH")
    path = Path(found)
    if os.name != "nt" or path.suffix.lower() == ".exe":
        return [str(path)]
    native = shutil.which(f"{binary}.exe")
    if native:
        return [native]
    shim = path.with_suffix(".cmd")
    if shim.is_file():
        entry = re.search(r'"%(?:~dp0|dp0%)\\?([^"%]+\.(?:js|cjs|mjs|exe))"',
                          shim.read_text(encoding="utf-8", errors="replace"))
        target = (shim.parent / entry[1]).resolve() if entry else None
        # "%dp0%\node.exe" is the shim looking for a private Node, not the entry point.
        if target is not None and target.name.lower() == "node.exe":
            entry = re.search(r'"%(?:~dp0|dp0%)\\?([^"%]+\.(?:js|cjs|mjs))"',
                              shim.read_text(encoding="utf-8", errors="replace"))
            target = (shim.parent / entry[1]).resolve() if entry else None
        if target is not None and target.is_file():
            if target.suffix.lower() == ".exe":
                return [str(target)]
            private = shim.parent / "node.exe"
            node = str(private) if private.is_file() else shutil.which("node.exe")
            if node:
                return [node, str(target)]
    raise CLILoginError(f"{binary}: no native program or Node entry point found behind {path.name}")


# --- Reading the answers -----------------------------------------------------

def _count(value) -> int | None:
    return value if type(value) is int and value >= 0 else None


def _load(kind: str, text: str):
    try:
        return json.loads(text)
    except ValueError:
        raise CLILoginError(f"{kind}: invalid_json: malformed JSON output", "invalid_json") from None


def _parse_codex(out: str) -> tuple[str, int | None, int | None]:
    """The last agent message and the usage of the completed turn (JSON lines)."""
    message, usage, done = "", {}, False
    for line in filter(str.strip, out.splitlines()):
        event = _load("codex-cli", line)
        if not isinstance(event, dict):
            raise CLILoginError("codex-cli: invalid_json: malformed JSON output", "invalid_json")
        kind = event.get("type")
        if kind == "turn.failed":
            detail = event.get("error")
            detail = detail.get("message") if isinstance(detail, dict) else detail
            category = _category(str(detail))
            raise CLILoginError(f"codex-cli: {category}: turn failed", category)
        if kind == "turn.completed":
            done = True
            usage = event.get("usage") if isinstance(event.get("usage"), dict) else {}
        item = event.get("item")
        if isinstance(item, dict):
            if item.get("type") not in _CODEX_INERT:
                raise CLILoginError(f"codex-cli: the model tried to act ({item.get('type')})")
            if kind == "item.completed" and item["type"] == "agent_message":
                message = str(item.get("text") or "")
    if not done:
        raise CLILoginError("codex-cli: the output ends before the turn was completed")
    return message, _count(usage.get("input_tokens")), _count(usage.get("output_tokens"))


def _parse_claude(out: str) -> tuple[str, int | None, int | None]:
    """The result, if the session itself reports that it had nothing to act with."""
    messages = _load("claude-cli", out)
    if not isinstance(messages, list) or not all(isinstance(m, dict) for m in messages):
        raise CLILoginError("claude-cli: invalid_json: malformed JSON output", "invalid_json")
    start = next((m for m in messages if m.get("type") == "system" and m.get("subtype") == "init"), {})
    for key in ("tools", "mcp_servers", "slash_commands"):
        if start.get(key) != []:
            raise CLILoginError(f"claude-cli: the session was not isolated ({key})")
    for message in messages:
        body = message.get("message")
        content = body.get("content") if isinstance(body, dict) else None
        for block in content if isinstance(content, list) else ():
            if isinstance(block, dict) and "tool" in str(block.get("type")):
                raise CLILoginError(f"claude-cli: the model tried to act ({block['type']})")
    data = next((m for m in reversed(messages) if m.get("type") == "result"), None)
    if not isinstance(data, dict) or not isinstance(data.get("result"), str):
        raise CLILoginError("claude-cli: invalid_json: malformed JSON output", "invalid_json")
    if data.get("is_error") or data.get("subtype", "success") != "success":
        category = _category(data["result"])
        raise CLILoginError(f"claude-cli: {category}: the CLI reported an error", category)
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    tokens_in = _count(usage.get("input_tokens"))
    if tokens_in is not None:  # cached input is reported apart
        tokens_in += sum(_count(usage.get(k)) or 0 for k in (
            "cache_creation_input_tokens", "cache_read_input_tokens"))
    return data["result"], tokens_in, _count(usage.get("output_tokens"))


def _parse_gemini(out: str) -> tuple[str, int | None, int | None]:
    data = _load("gemini-cli", out)
    if not isinstance(data, dict) or data.get("error") or not isinstance(data.get("response"), str):
        raise CLILoginError("gemini-cli: malformed or failed answer")
    try:
        counts = [m["tokens"] for m in data["stats"]["models"].values()]
        tokens_in = _count(sum(c["prompt"] for c in counts)) if counts else None
        tokens_out = _count(sum(c["candidates"] + c.get("thoughts", 0) for c in counts)) if counts else None
    except (KeyError, TypeError, AttributeError):
        tokens_in = tokens_out = None
    return data["response"], tokens_in, tokens_out


def _checked_json(kind: str, text: str) -> str:
    """The answer without a code fence, if it is JSON."""
    fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.S)
    text = fenced[1] if fenced else text
    try:
        json.loads(text)
    except ValueError:
        raise CLILoginError(f"{kind}: invalid_json: the answer is not valid JSON", "invalid_json") from None
    return text


_RATE_LIMITED = re.compile(r"rate.?limit|too many requests|\b429\b|quota|usage limit", re.I)
_AUTH_REQUIRED = re.compile(
    r"not (?:logged|signed) in|(?:log|sign)[ -]?in (?:failed|required|expired|again)|please (?:log|sign) ?in"
    r"|unauthori[sz]ed|\b401\b|authentication|invalid (?:api[ _-]?key|(?:\w+ )?token|credentials)"
    r"|(?:token|session|credentials?) (?:has |have |is )?expired", re.I)


def _category(diagnostic: str, otherwise: str = "cli_error") -> str:
    """What kind of failure a CLI's own words describe. The words themselves go no further."""
    if _RATE_LIMITED.search(diagnostic):
        return "rate_limited"
    return "auth_required" if _AUTH_REQUIRED.search(diagnostic) else otherwise
