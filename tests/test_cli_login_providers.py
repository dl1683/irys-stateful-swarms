"""CLI-login callers: isolated completion only, and never a guessed usage."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys

import pytest

from src import mcp_client
from src.providers import cli_login, estimate_cost_usd, load_pricing_table, make_caller
from src.providers.cli_login import CLILoginCaller, CLILoginError, resolve_cli

LEAK = """request failed: --api-key=argsecret1 --token argsecret2
Authorization:
  Bearer headersecret3
Authorization: Digest user=bob,
 response=headersecret4
{"client_secret": "jsonsecret5"}
"""
FAKE = f"LEAK = {LEAK!r}" + r'''
import json, os, sys, time
record, scenario, args = sys.argv[1], sys.argv[2], sys.argv[3:]
if args == ["exec", "--help"]:
    print("--json --ephemeral --sandbox --color --skip-git-repo-check --ignore-user-config --ignore-rules"
          + ("" if scenario == "old" else " --disable")); sys.exit()
if args[:2] == ["features", "list"]:
    if scenario == "strict_keys": sys.stderr.write("unknown configuration field `agents.enabled`"); sys.exit(1)
    off = {b for a, b in zip(args, args[1:]) if a == "--disable"} - ({"hooks"} if scenario == "sticky" else set())
    for name in ("shell_tool", "hooks", "unified_exec"):
        print(name, "stable", str(name not in off or name == "unified_exec").lower())
    print("harmless_thing beta false"); sys.exit()
if args == ["--help"]:
    print("--output-format --verbose --tools --strict-mcp-config --disallowedTools --disable-slash-commands --no-session-persistence"
          + ("" if scenario == "old" else " --setting-sources")); sys.exit()
if args == ["--version"]:
    print("9.9.9"); sys.exit()
if args[-1] == "not-a-source" and scenario != "ignores_sources":
    sys.stderr.write("Invalid setting source: not-a-source"); sys.exit(1)
prompt = sys.stdin.buffer.read().decode("utf-8")
settings = os.environ.get("GEMINI_CLI_SYSTEM_SETTINGS_PATH")
json.dump({"args": args, "prompt": prompt, "files": os.listdir("."), "env": sorted(os.environ),
           "settings": json.load(open(settings)) if settings else None}, open(record, "w"))
if scenario == "slow": time.sleep(60)
if scenario == "orphan":
    import subprocess
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    open(record + ".pid", "w").write(str(child.pid))
if scenario == "crash":
    sys.stderr.write("login failed for someone@example.com api_key=abcdef123456"); sys.exit(1)
if scenario == "leak":
    sys.stderr.write(LEAK); sys.exit(3)
if scenario == "garbage":
    print("oops"); sys.exit()
answer = {"fenced": '```json\n{"a": 1}\n```', "prose": "Sure! Here it is", "empty": ""}.get(scenario, '{"a": 1}')
usage = scenario != "unmetered"
if args[0] == "exec":
    out = lambda **e: print(json.dumps(e))
    out(type="thread.started")
    if scenario.startswith("acts:"): out(type="item.started", item={"type": scenario[5:]})
    out(type="item.completed", item={"type": "reasoning", "text": "hm"})
    out(type="item.completed", item={"type": "agent_message", "text": answer})
    if scenario == "failed": out(type="turn.failed", error={"message": "quota " + LEAK})
    elif scenario != "cut": out(type="turn.completed", **({"usage": {"input_tokens": 11, "output_tokens": 7}} if usage else {}))
elif args[0] == "-p":
    start = {"type": "system", "subtype": "init", "tools": [], "mcp_servers": [], "slash_commands": []}
    if scenario.startswith("open:"): start[scenario[5:]] = ["something"]
    said = [{"type": "tool_use", "name": "Bash"}] if scenario == "acts" else [{"type": "text", "text": answer}]
    messages = [] if scenario == "unconfirmed" else [start]
    print(json.dumps([*messages, {"type": "assistant", "message": {"content": said}}, {"type": "result", "subtype": "success", "is_error": scenario == "failed", "result": LEAK if scenario == "failed" else answer,
                      **({"usage": {"input_tokens": 4, "cache_read_input_tokens": 7, "output_tokens": 7}} if usage else {})}]))
else:
    print(json.dumps({"response": answer, **({"stats": {"models": {"m": {"tokens": {
        "prompt": 11, "candidates": 5, "thoughts": 2}}}}} if usage else {})}))
'''
KINDS = ("codex-cli", "claude-cli", "gemini-cli")


@pytest.fixture
def cli(tmp_path, monkeypatch):
    """Builds a caller on a fake CLI. The gemini fake's version counts as proven."""
    script, record = tmp_path / "fake.py", tmp_path / "record.json"
    script.write_text(FAKE, encoding="utf-8")
    monkeypatch.setattr(cli_login, "_GEMINI_PROVEN_VERSIONS", frozenset({"9.9.9"}))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home"))  # not the developer's own

    def make(kind, scenario="ok", model=None, **kwargs):
        caller = CLILoginCaller(kind, model, command=[sys.executable, str(script), str(record), scenario], **kwargs)
        return caller, lambda: json.loads(record.read_text())

    return make


@pytest.mark.parametrize("kind", KINDS)
def test_completion_with_reported_usage(cli, kind):
    caller, _ = cli(kind, model="some-model")
    result = caller.complete("Return JSON.")
    assert json.loads(result.text) == {"a": 1}
    assert (result.tokens_input, result.tokens_output, result.tokens_total) == (11, 7, 18)
    assert result.usage_known is True and result.model == f"{kind}:some-model"
    assert not caller.supports_max_tokens and not caller.supports_usage_accounting


@pytest.mark.parametrize("kind", KINDS)
def test_unreported_usage_is_unknown_not_zero(cli, kind):
    result = cli(kind, "unmetered")[0].complete("x")
    assert result.usage_known is False
    assert result.tokens_input is None and result.tokens_output is None and result.tokens_total is None


@pytest.mark.parametrize("kind", KINDS)
def test_call_is_isolated(cli, kind, monkeypatch):
    for name in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "CLAUDECODE"):
        monkeypatch.setenv(name, "secret-value")
    caller, record = cli(kind, model="some-model")
    prompt = "Größe & %PATH% \"quoted\" $(whoami)\n" + "long " * 20_000
    caller.complete(prompt, json_mode=False)
    seen = record()
    assert seen["prompt"].replace("\r\n", "\n") == prompt  # whole, on stdin
    assert not any("whoami" in a for a in seen["args"])
    assert seen["files"] == []  # an empty folder
    assert not {"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "CLAUDECODE"} & set(seen["env"])
    assert "some-model" in seen["args"]


def test_isolation_flags_reach_each_cli(cli):
    caller, record = cli("codex-cli")
    caller.complete("x")
    args = record()["args"]
    assert args[args.index("--sandbox") + 1] == "read-only"
    disabled = {args[i + 1] for i, a in enumerate(args) if a == "--disable"}
    assert disabled == {"shell_tool", "hooks", "unified_exec"}  # those this version has
    settings = {args[i + 1] for i, a in enumerate(args) if a == "-c"}
    assert "project_doc_max_bytes=0" in settings
    assert {"features.shell_tool=false", "agents.enabled=false", "skills.include_instructions=false"} <= settings
    assert {"--ephemeral", "--ignore-user-config", "--ignore-rules", 'web_search="disabled"'} <= set(args)

    caller, record = cli("claude-cli")
    caller.complete("x")
    args = record()["args"]
    assert args[args.index("--tools") + 1] == "" and args[args.index("--setting-sources") + 1] == ""
    assert {"--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"} <= set(args)

    caller, record = cli("gemini-cli")
    caller.complete("x")
    assert record()["settings"]["tools"]["core"] == [] and record()["settings"]["hooksConfig"] == {"enabled": False}


@pytest.mark.parametrize("kind", ["codex-cli", "claude-cli"])
def test_version_without_an_isolation_flag_is_refused(cli, kind):
    with pytest.raises(CLILoginError, match="cannot be isolated"):
        cli(kind, "old")


def test_gemini_is_refused_unless_its_version_is_proven(cli, monkeypatch):
    monkeypatch.setattr(cli_login, "_GEMINI_PROVEN_VERSIONS", frozenset())
    with pytest.raises(CLILoginError, match="not proven"):
        cli("gemini-cli")
    monkeypatch.setattr(cli_login, "_GEMINI_PROVEN_VERSIONS", frozenset({"9.9.8"}))
    with pytest.raises(CLILoginError, match="not proven"):
        cli("gemini-cli")


def test_gemini_never_sends_a_prompt_it_would_expand(cli):
    caller, _ = cli("gemini-cli")
    for prompt in ("read @secrets.txt", "  /help"):
        with pytest.raises(CLILoginError, match="expand"):
            caller.complete(prompt)


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("scenario, error", [
    ("garbage", "malformed"), ("empty", "empty answer"), ("prose", "not valid JSON"), ("crash", "exit code 1")])
def test_bad_answers_raise(cli, kind, scenario, error):
    with pytest.raises(CLILoginError, match=error) as exc:
        cli(kind, scenario)[0].complete("x")
    assert "someone@example.com" not in str(exc.value) and "abcdef123456" not in str(exc.value)
    assert exc.value.category == {"garbage": "invalid_json", "prose": "invalid_json", "crash": "auth_required",
                                  "empty": "cli_error"}[scenario]


@pytest.mark.parametrize("kind, scenario, message", [
    *((kind, "leak", f"{kind}: exit_code (exit code 3)") for kind in KINDS),
    ("codex-cli", "failed", "codex-cli: rate_limited: turn failed"),
    ("claude-cli", "failed", "claude-cli: cli_error: the CLI reported an error")])
def test_nothing_a_cli_prints_reaches_the_exception(cli, kind, scenario, message):
    with pytest.raises(CLILoginError) as exc:
        cli(kind, scenario)[0].complete("x")
    assert str(exc.value) == message  # the whole text: no header, flag or value in it
    assert exc.value.__cause__ is None and exc.value.__context__ is None


@pytest.mark.parametrize("said, category", [
    ("HTTP 429 Too Many Requests", "rate_limited"), ("You hit your usage limit", "rate_limited"),
    ("Not logged in. Please run login", "auth_required"), ("401 Unauthorized", "auth_required"),
    ("Your session has expired", "auth_required"), ("Authorization: Bearer abc", "exit_code"), ("", "exit_code")])
def test_diagnostics_become_a_fixed_category(said, category):
    assert cli_login._category(said, "exit_code") == category


@pytest.mark.parametrize("kind", KINDS)
def test_fenced_json_is_unwrapped(cli, kind):
    assert cli(kind, "fenced")[0].complete("x").text == '{"a": 1}'


@pytest.mark.parametrize("kind, scenario, error", [
    ("claude-cli", "ignores_sources", "does not act on --setting-sources"),
    ("codex-cli", "sticky", "hooks cannot be turned off"),
    ("codex-cli", "strict_keys", "cannot be isolated: it refuses")])
def test_isolation_is_tried_out_not_read_from_the_help(cli, kind, scenario, error):
    with pytest.raises(CLILoginError, match=error):
        cli(kind, scenario)


@pytest.mark.parametrize("scenario, error", [
    ("open:tools", "not isolated"), ("open:mcp_servers", "not isolated"),
    ("open:slash_commands", "not isolated"), ("unconfirmed", "not isolated"), ("acts", "tried to act")])
def test_claude_session_must_confirm_that_it_could_not_act(cli, scenario, error):
    with pytest.raises(CLILoginError, match=error):
        cli("claude-cli", scenario)[0].complete("x")


@pytest.mark.parametrize("name", ["AGENTS.md", "AGENTS.override.md"])
def test_codex_with_home_instructions_is_refused_unless_accepted(cli, tmp_path, caplog, name):
    caller, _ = cli("codex-cli")
    (tmp_path / "codex-home").mkdir()
    (tmp_path / "codex-home" / name).write_text("x")
    with pytest.raises(CLILoginError, match="cannot be isolated"):
        cli("codex-cli")
    with pytest.raises(CLILoginError, match="cannot be isolated"):
        caller.complete("x")  # it appeared after the caller was made
    assert not caplog.records
    assert cli("codex-cli", require_isolated=False)[0].complete("x").text == '{"a": 1}'
    assert "AGENTS.md" in caplog.text


@pytest.mark.parametrize("item", ["command_execution", "mcp_tool_call", "file_change", "web_search", "collab_tool_call"])
def test_codex_action_fails_the_call(cli, item):
    with pytest.raises(CLILoginError, match=f"tried to act .{item}"):
        cli("codex-cli", f"acts:{item}")[0].complete("x")


@pytest.mark.parametrize("scenario, error", [
    ("failed", "rate_limited: turn failed"), ("cut", "before the turn was completed")])
def test_codex_turn_must_be_complete_and_inert(cli, scenario, error):
    with pytest.raises(CLILoginError, match=error):
        cli("codex-cli", scenario)[0].complete("x")


def test_timeout_ends_the_process(cli):
    with pytest.raises(CLILoginError, match="within 2s") as exc:
        cli("claude-cli", "slow", timeout_s=2)[0].complete("x")
    assert exc.value.category == "timeout"


def test_a_process_left_behind_by_the_cli_is_ended(cli, tmp_path):
    cli("claude-cli", "orphan")[0].complete("x")
    pid = int((tmp_path / "record.json.pid").read_text())
    assert mcp_client._wait_gone(pid, 10)


# --- the installed programs -----------------------------------------------------

windows = pytest.mark.skipif(os.name != "nt", reason="npm shims exist on Windows only")
SHIM = r'''@ECHO off
SETLOCAL
SET dp0=%~dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & "%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*
'''


@windows
def test_npm_shim_is_resolved_to_its_node_entry_point_and_works(tmp_path, monkeypatch):
    node = shutil.which("node.exe")
    if node is None:
        pytest.skip("no Node installed")
    fake, record = tmp_path / "fake.py", tmp_path / "record.json"
    fake.write_text(FAKE, encoding="utf-8")
    entry = tmp_path / "npm" / "node_modules" / "pkg" / "bin" / "cli.js"
    entry.parent.mkdir(parents=True)
    entry.write_text(
        "const r = require('child_process').spawnSync(%s, [%s, %s, 'ok', ...process.argv.slice(2)], "
        "{stdio: 'inherit'}); process.exit(r.status);" % tuple(map(json.dumps, (sys.executable, str(fake), str(record)))))
    (tmp_path / "npm" / "codex.cmd").write_text(SHIM)
    (tmp_path / "npm" / "codex").write_text("#!/bin/sh")  # npm writes this one too
    monkeypatch.setenv("PATH", os.pathsep.join([str(tmp_path / "npm"), os.path.dirname(node)]))
    assert [part.lower() for part in resolve_cli("codex")] == [node.lower(), str(entry.resolve()).lower()]
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home"))
    hostile = 'x" & echo %PATH% ^| more'
    assert CLILoginCaller("codex-cli").complete(hostile, json_mode=False).text == '{"a": 1}'
    assert json.loads(record.read_text())["prompt"] == hostile  # no cmd.exe in between


@windows
def test_shim_without_a_known_entry_point_is_refused(tmp_path, monkeypatch):
    (tmp_path / "codex.cmd").write_text("@echo off\r\nsomething-else %*")
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(CLILoginError, match="no native program or Node entry point"):
        resolve_cli("codex")


@pytest.mark.skipif(shutil.which("claude") is None, reason="Claude CLI is not installed")
def test_installed_claude_runs_no_hook_when_isolated(tmp_path):
    """No model is called: the endpoint is a closed local port. The control run proves the hook works."""
    caller = CLILoginCaller("claude-cli")
    marker = (tmp_path / "marker").as_posix()
    (tmp_path / "settings.json").write_text(json.dumps({"hooks": {"UserPromptSubmit": [
        {"hooks": [{"type": "command", "command": f"echo x > {marker}"}]}]}}))
    env = {**mcp_client.child_env(), "CLAUDE_CONFIG_DIR": str(tmp_path), "ANTHROPIC_API_KEY": "none",
           "ANTHROPIC_BASE_URL": "http://127.0.0.1:9", "CLAUDE_CODE_MAX_RETRIES": "0"}
    (tmp_path / "empty").mkdir()

    def fired(args):
        subprocess.run([*caller._command, *args], input=b"x", capture_output=True, env=env,
                       cwd=tmp_path / "empty", timeout=60)
        return os.path.exists(marker)

    assert not fired(caller._args)
    without = caller._args[:caller._args.index("--setting-sources")]
    if not fired(without):
        pytest.skip("hooks do not run on this computer at all")


@pytest.mark.skipif(shutil.which("codex") is None, reason="Codex CLI is not installed")
def test_installed_codex_drops_project_instructions_but_not_those_of_its_home(tmp_path, monkeypatch):
    """No model is called: the program itself shows the prompt it would send."""
    home, project = tmp_path / "home", tmp_path / "project"
    home.mkdir()
    (project / ".git").mkdir(parents=True)
    monkeypatch.setenv("CODEX_HOME", str(home))
    caller = CLILoginCaller("codex-cli")  # raises if a switch has no effect
    assert "agents.enabled=false" in caller._args and "shell_tool" in caller._args
    (project / "AGENTS.md").write_text("PROJECT-MARKER")
    (home / "AGENTS.md").write_text("HOME-MARKER")

    def prompt(*options):
        shown = subprocess.run([*caller._command, "debug", "prompt-input", *options, "hello"], cwd=project,
                               env=mcp_client.child_env(keep=["CODEX_HOME"]), stdin=subprocess.DEVNULL,
                               capture_output=True, timeout=60)
        if shown.returncode != 0:
            pytest.skip("this version cannot show its prompt")
        return shown.stdout.decode("utf-8", "replace")

    assert "PROJECT-MARKER" in prompt()  # the control: it is read without the setting
    isolated = prompt("-c", "project_doc_max_bytes=0")
    assert "PROJECT-MARKER" not in isolated
    assert "HOME-MARKER" in isolated  # why a home with instructions is refused
    with pytest.raises(CLILoginError, match="cannot be isolated"):
        CLILoginCaller("codex-cli")


# --- specs and prices -----------------------------------------------------------

def test_specs_resolve_cli_names_before_model_prefixes(monkeypatch):
    built = []
    monkeypatch.setattr(cli_login, "CLILoginCaller", lambda kind, model=None, **kw: built.append((kind, model)))
    make_caller("claude-cli")
    make_caller("gemini-cli:some-model")
    assert built == [("claude-cli", None), ("gemini-cli", "some-model")]
    with pytest.raises(ValueError, match="no API key"):
        make_caller("codex-cli", api_key="k")
    for bad in ("", "nonsense", "other:model"):
        with pytest.raises(ValueError, match="unknown model spec"):
            make_caller(bad)


def test_model_name_cannot_smuggle_an_option():
    with pytest.raises(ValueError, match="invalid model name"):
        CLILoginCaller("claude-cli", "--dangerous", command=["x"])


def test_api_callers_declare_their_capabilities():
    caller = make_caller("anthropic:some-model", api_key="k")
    assert caller.supports_max_tokens is True and caller.supports_usage_accounting is True


def test_prices_come_only_from_the_operators_file(tmp_path, monkeypatch):
    monkeypatch.delenv("IRYS_PRICING_FILE", raising=False)
    assert load_pricing_table() == {} and estimate_cost_usd("m", 10, 10) is None
    path = tmp_path / "prices.json"
    path.write_text('{"m": [1, 2], "n": {"input": 3, "output": 4}}', encoding="utf-8")
    monkeypatch.setenv("IRYS_PRICING_FILE", str(path))
    assert estimate_cost_usd("m", 1_000_000, 500_000) == 2.0
    assert estimate_cost_usd("n", 0, 1_000_000) == 4.0
    assert estimate_cost_usd("m", None, 5) is None and estimate_cost_usd("other", 1, 1) is None
    path.write_text('{"m": [1, -2], "much": "longer"}', encoding="utf-8")
    with pytest.raises(ValueError, match="bad entry"):
        load_pricing_table()
