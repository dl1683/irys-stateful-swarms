"""MCP over stdio, the operator's tool policy, and tools inside a run."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from src import mcp_client
from src.loop import LoopConfig, run_loop
from src.loop.actions import execute_actions
from src.loop.control import _observations_text
from src.loop.state import Board, Target
from src.mcp_client import LatentAtlasSession, MCPError, MCPStdioClient, MCPTimeout, ToolResult, UtilityRegistry
from src.models import ModelResult, Task

SERVER = r'''
import json, os, subprocess, sys, time
sys.stdin.reconfigure(encoding="utf-8")
mode = sys.argv[1]
extra = False

def send(m):
    sys.stdout.write(json.dumps(m) + "\n"); sys.stdout.flush()

def tool(name, **schema):
    return {"name": name, "description": name + " tool", "inputSchema": {"type": "object", **schema}}

if mode == "exit":
    sys.stderr.write("no license\n"); sys.exit(3)
for line in sys.stdin:
    m = json.loads(line)
    method, rid = m.get("method"), m.get("id")
    ok = lambda r: send({"jsonrpc": "2.0", "id": rid, "result": r})
    if method == "initialize":
        if mode == "silent": continue
        if mode == "noisy":
            sys.stdout.write("starting up...\n[1, 2]\n\n")
            send({"jsonrpc": "2.0", "id": 900, "method": "ping"})
        ok({"protocolVersion": "1999-01-01" if mode == "old" else m["params"]["protocolVersion"],
            "serverInfo": {"name": "fake"}, "capabilities": {"tools": {}}})
    elif method == "tools/list":
        cursor = m["params"].get("cursor")
        if mode == "endless": ok({"tools": [], "nextCursor": "again"})
        elif cursor is None: ok({"tools": [tool("echo", required=["text"])], "nextCursor": "p2"})
        else: ok({"tools": [tool(n) for n in ["fail", "rpc", "hang", "die", "grow", "spawn", "env"] + ["late"] * extra]})
    elif method == "tools/call":
        name, args = m["params"]["name"], m["params"]["arguments"]
        text = lambda t, **kw: ok({"content": [{"type": "text", "text": t}], **kw})
        if name == "echo": text(args["text"], structuredContent={"echo": args["text"]})
        elif name == "fail": text("disk full", isError=True)
        elif name == "rpc": send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "bad call"}})
        elif name == "hang": pass
        elif name == "die": os._exit(1)
        elif name == "env": text(json.dumps(sorted(os.environ)))
        elif name == "spawn":
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
            text(str(child.pid))
        elif name == "grow":
            extra = True
            send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
            text("ok")
if mode == "stubborn":
    time.sleep(120)
'''


@pytest.fixture
def server(tmp_path):
    script = tmp_path / "server.py"
    script.write_text(SERVER, encoding="utf-8")
    clients = []

    def make(mode="normal", **kwargs):
        client = MCPStdioClient([sys.executable, str(script), mode], name="fake", **kwargs)
        clients.append(client)
        return client

    yield make
    for client in clients:
        client.close()


def _gone(pid, seconds=10):
    deadline = time.monotonic() + seconds
    while mcp_client._pid_alive(pid) and time.monotonic() < deadline:
        time.sleep(0.05)
    return not mcp_client._pid_alive(pid)


# --- client -------------------------------------------------------------------

def test_every_page_of_tools_is_listed_and_calls_return_structure(server):
    with server() as client:
        assert [t.name for t in client.list_tools()] == [
            "echo", "fail", "rpc", "hang", "die", "grow", "spawn", "env"]
        result = client.call_tool("echo", {"text": "héllo\nworld"})
        assert result.ok and result.content_text == "héllo\nworld"
        assert result.structured == {"echo": "héllo\nworld"}


def test_list_changed_refreshes_the_tools(server):
    with server() as client:
        assert "late" not in [t.name for t in client.list_tools()]
        client.call_tool("grow", {})
        assert "late" in [t.name for t in client.list_tools()]


def test_malformed_frames_are_counted_not_fatal(server):
    with server("noisy") as client:
        assert client.malformed_frames == 2
        assert client.call_tool("echo", {"text": "x"}).ok


def test_tool_failure_and_protocol_error_are_told_apart(server):
    with server() as client:
        failed = client.call_tool("fail", {})
        assert (failed.ok, failed.is_error, failed.error) == (False, True, "disk full")
        rejected = client.call_tool("rpc", {})
        assert (rejected.ok, rejected.is_error) == (False, False) and "bad call" in rejected.error
        assert not client.call_tool("echo", {"text": object()}).ok  # not JSON
        assert client.call_tool("echo", {"text": "still works"}).ok


def test_timeout_then_recovery(server):
    with server(call_timeout_s=0.5) as client:
        assert "within 0.5s" in client.call_tool("hang", {}).error
        client.call_timeout_s = 20
        assert client.call_tool("echo", {"text": "x"}).ok


def test_server_death_fails_the_call_at_once(server):
    with server(call_timeout_s=60) as client:
        started = time.monotonic()
        assert "closed" in client.call_tool("die", {}).error
        assert time.monotonic() - started < 20
        assert not client.call_tool("echo", {"text": "x"}).ok


def test_list_tools_uses_cache_while_connected_and_rejects_after_death_or_close(server, monkeypatch):
    client = server()
    client.connect()
    with monkeypatch.context() as patched:
        patched.setattr(client, "_fetch_tools", lambda: (_ for _ in ()).throw(AssertionError("refetched")))
        assert any(t.name == "echo" for t in client.list_tools())
    assert "closed" in client.call_tool("die", {}).error
    for refresh in (False, True):
        with pytest.raises(MCPError, match="closed"):
            client.list_tools(refresh=refresh)

    closed = server()
    closed.connect()
    assert any(t.name == "echo" for t in closed.list_tools())
    closed.close()
    for refresh in (False, True):
        with pytest.raises(MCPError, match="closed"):
            closed.list_tools(refresh=refresh)


def test_reconnect_after_close_restores_discovery_and_calls(server):
    client = server()
    client.connect()
    assert any(t.name == "echo" for t in client.list_tools())
    client.close()
    with pytest.raises(MCPError, match="closed"):
        client.list_tools()
    client.connect()
    assert any(t.name == "echo" for t in client.list_tools())
    assert client.call_tool("echo", {"text": "again"}).structured == {"echo": "again"}


def test_concurrent_close_and_list_tools_never_deadlocks(server):
    client = server()
    client.connect()
    barrier = threading.Barrier(2, timeout=5)

    def discover():
        barrier.wait()
        for _ in range(25):
            try:
                tools = client.list_tools(refresh=True)
                assert any(t.name == "echo" for t in tools)
            except MCPError:
                return

    def shutdown():
        barrier.wait()
        client.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_discover = pool.submit(discover)
        f_close = pool.submit(shutdown)
        f_discover.result(timeout=15)
        f_close.result(timeout=15)
    with pytest.raises(MCPError, match="closed"):
        client.list_tools()


@pytest.mark.parametrize("mode, error", [
    ("exit", "closed"), ("old", "unsupported protocol"), ("endless", "pagination")])
def test_failed_handshake_leaves_no_process(server, mode, error):
    client = server(mode)
    with pytest.raises(MCPError, match=error):
        client.connect()
    assert client._proc is None
    if mode == "exit":
        assert "no license" in client.stderr_tail


def test_silent_server_times_out(server):
    with pytest.raises(MCPTimeout):
        server("silent", init_timeout_s=0.5).connect()


def test_close_ends_a_stubborn_server_and_its_children(server, monkeypatch):
    monkeypatch.setattr(mcp_client, "_BRIDGE_EXIT_S", 0.5)
    client = server("stubborn")
    client.connect()
    child = int(client.call_tool("spawn", {}).content_text)
    pid = client._proc.pid
    client.close()
    assert _gone(pid) and _gone(child)


ORPHAN = """
import subprocess, sys
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(child.pid, flush=True)
"""


@pytest.mark.parametrize("keep", [False, True])
def test_a_grandchild_is_killed_after_its_parent_has_exited(keep):
    group = mcp_client.ProcessGroupHandle([sys.executable, "-c", ORPHAN], keep_children=keep,
                                          stdout=subprocess.PIPE)
    pid = 0
    try:
        with group.proc.stdout as out:
            pid = int(out.readline())
        group.proc.wait(timeout=30)
        assert group.proc.returncode == 0 and mcp_client._pid_alive(pid)  # an orphan now
        assert group.contains(os.getpid()) is False
        group.terminate()
        group.terminate()  # harmless
        if keep:
            time.sleep(0.3)
            assert mcp_client._pid_alive(pid)
        else:
            assert _gone(pid)
    finally:
        group.terminate()
        if pid and mcp_client._pid_alive(pid):
            os.kill(pid, 9)


def test_a_server_that_exits_by_itself_leaves_no_children(server):
    client = server()
    client.connect()
    child = int(client.call_tool("spawn", {}).content_text)
    client.close()  # this server ends as soon as its input closes
    assert _gone(child)


def test_child_gets_no_credentials(server, monkeypatch):
    monkeypatch.setenv("SOME_API_KEY", "secret-value")
    with server() as client:
        assert "SOME_API_KEY" not in json.loads(client.call_tool("env", {}).content_text)


# --- policy -------------------------------------------------------------------

def test_registry_denies_by_default_and_checks_arguments(server):
    with server() as client:
        assert UtilityRegistry({"fake": client}).list_tools() == []
        assert "not allowed" in UtilityRegistry({"fake": client}).call_tool("fake", "echo", {"text": "x"}).error
        registry = UtilityRegistry({"fake": client}, allowlist={"fake": {"echo", "ghost"}})
        assert [(t.server, t.name) for t in registry.list_tools()] == [("fake", "echo")]
        assert registry.call_tool("fake", "echo", {"text": "x"}).ok
        for args, error in (({}, "missing"), ([], "object"), (None, "object")):
            assert error in registry.call_tool("fake", "echo", args).error
        assert "not allowed" in registry.call_tool("fake", "fail", {}).error
        assert "not advertised" in registry.call_tool("fake", "ghost", {}).error
        assert "not allowed" in registry.call_tool("other", "echo", {"text": "x"}).error


def test_a_failed_discovery_is_remembered_after_the_server_recovers():
    class Flaky:
        failures = [MCPError("second"), MCPError("first")]

        def list_tools(self, *, refresh=False):
            if self.failures:
                raise self.failures.pop()
            return []

    registry = UtilityRegistry({"fake": Flaky()}, allowlist={"fake": {"echo"}})
    assert registry.discovery_error is None
    for errors in ({"fake": "first"}, {"fake": "second"}, {}):
        assert registry.list_tools() == [] and registry.errors == errors
        assert registry.discovery_error == "fake: first"


def test_registry_exposes_server_death_and_blocks_subsequent_calls(server):
    client = server()
    client.connect()
    registry = UtilityRegistry({"fake": client}, allowlist={"fake": {"echo", "die", "ghost"}})
    assert {t.name for t in registry.list_tools()} == {"echo", "die"}
    assert registry.errors == {} and registry.discovery_error is None

    assert "closed" in registry.call_tool("fake", "die", {}).error
    assert registry.list_tools() == []
    assert "closed" in registry.errors["fake"]
    assert registry.discovery_error.startswith("fake: ")

    blocked = registry.call_tool("fake", "echo", {"text": "x"})
    assert not blocked.ok and "closed" in blocked.error and "not advertised" not in blocked.error

    client.close()
    client.connect()
    assert {t.name for t in registry.list_tools()} == {"echo", "die"}
    assert registry.errors == {}
    assert "not advertised" in registry.call_tool("fake", "ghost", {}).error


# --- tools in a run -------------------------------------------------------------

class FactCaller:
    def __init__(self, fact):
        self.fact, self.prompts = fact, []

    def complete(self, prompt, **kwargs):
        self.prompts.append(prompt)
        claims = [{"content": self.fact, "evidence": self.fact, "section": ""}]
        return ModelResult(text=json.dumps({"claims": claims}), tokens_input=1, tokens_output=1, usage_known=True)


def _tool_board(utilities):
    board = Board(instruction="x", utilities=utilities, iteration=1)
    board.add_target(Target(id="t1", need="q", materiality="critical"))
    return board


def test_tool_output_is_an_observation_and_never_a_claim(server):
    with server() as client:
        board = _tool_board(UtilityRegistry({"fake": client}, allowlist={"fake": {"echo", "fail"}}))
        caller = FactCaller("The fee is 40 dollars")
        call = {"kind": "tool", "server": "fake", "name": "echo",
                "arguments": {"text": "The fee is 40 dollars"}, "target_ids": ["t1"]}
        summary = execute_actions([dict(call), {**call, "name": "fail", "arguments": {}},
                                   {**call, "name": "die"}], board, caller)
        assert board.claims == [] and board.sources == [] and caller.prompts == []
        assert (summary["tool_calls"], summary["tool_failures"], summary["new_observations"]) == (3, 2, 1)
        by_name = {o["name"]: o for o in board.observations}
        assert by_name["echo"]["structured"] == {"echo": "The fee is 40 dollars"}
        assert by_name["fail"]["is_error"] and "not allowed" in by_name["die"]["error"]
        shown = _observations_text(board)
        assert "The fee is 40 dollars" in shown and "FAILED: disk full" in shown
        # Asking the same again is not progress.
        assert execute_actions([dict(call)], board, caller)["new_observations"] == 0
        board.iteration = 5
        assert "The fee is 40 dollars" not in _observations_text(board).replace(
            json.dumps(call["arguments"]), "")


def test_tool_action_is_refused_without_tools():
    board = _tool_board(None)
    execute_actions([{"kind": "tool", "server": "a", "name": "b", "arguments": {}}], board, None)
    assert board.observations == [] and any(e.kind == "action_refused" for e in board.events)


def test_controller_is_offered_only_allowed_tools(server):
    prompts = []

    class Caller:
        def complete(self, prompt, *, json_mode=True, **kwargs):
            text = "Body text."
            if json_mode:
                text = "{}"
                if "controller of an investigation" in prompt:
                    prompts.append(prompt)
                    text = json.dumps({"actions": [{"kind": "tool", "server": "fake", "name": "echo",
                                                    "arguments": {"text": "lead"}}]} if len(prompts) == 1 else
                                      {"target_updates": [{"target_id": "t1", "status": "waived", "reason": "r"}],
                                       "converge": True})
            return ModelResult(text=text, tokens_input=1, tokens_output=1, usage_known=True)

    with server() as client:
        registry = UtilityRegistry({"fake": client}, allowlist={"fake": {"echo"}})
        with pytest.raises(Exception):  # no evidence was found, so there is nothing to write
            run_loop(Task(id="t", instruction="x"), Caller(), utilities=registry,
                     config=LoopConfig(max_iterations=2))
    assert "fake/echo" in prompts[0] and "fake/fail" not in prompts[0]
    assert "- search {" not in prompts[0]
    assert "TOOL OBSERVATIONS" in prompts[1] and "lead" in prompts[1]


# --- Latent Atlas ---------------------------------------------------------------

TEXT = "The fee is 40 dollars."


def _opened(**change):
    doc = {"ptr_id": "p1", "source_id": "a/terms.txt", "locator": "L1", "text": TEXT, "verified": True,
           "returned_span_sha256": hashlib.sha256(TEXT.encode()).hexdigest(), **change}
    return ToolResult(ok=True, is_error=False, content_text=json.dumps(doc), structured=doc)


@pytest.fixture
def session(tmp_path):
    corpus, index = tmp_path / "corpus", tmp_path / "index"
    corpus.mkdir()
    return LatentAtlasSession(corpus, index)


def test_only_an_opened_and_hash_checked_passage_is_evidence(session):
    good = session.verified_evidence("atlas_open", {"ptr_id": "p1"}, _opened())
    assert good["text"] == TEXT and good["pointer"] == "p1"
    for name in ("atlas_map", "atlas_trace"):
        assert session.verified_evidence(name, {"ptr_id": "p1"}, _opened()) is None
    assert session.verified_evidence("atlas_open", {"ptr_id": "p2"}, _opened()) is None
    for change in ({"verified": False}, {"verified": "true"}, {"text": "The fee is 90 dollars."},
                   {"text": " "}, {"source_id": ""}, {"returned_span_sha256": None}):
        assert session.verified_evidence("atlas_open", {"ptr_id": "p1"}, _opened(**change)) is None


def test_opened_passage_grounds_claims_and_a_preview_does_not(session, monkeypatch):
    registry = UtilityRegistry({"atlas": session}, allowlist={"atlas": {"atlas_map", "atlas_open"}})
    monkeypatch.setattr(registry, "check", lambda *a: None)
    monkeypatch.setattr(session, "call_tool", lambda name, args: _opened())
    board, caller = _tool_board(registry), FactCaller("The fee is 40 dollars")
    action = {"kind": "tool", "server": "atlas", "arguments": {"ptr_id": "p1"}, "target_ids": ["t1"]}
    execute_actions([{**action, "name": "atlas_map"}], board, caller)
    assert board.claims == [] and board.sources == []
    execute_actions([{**action, "name": "atlas_open"}], board, caller)
    source = board.sources[0]
    assert (source.kind, source.path, source.text()) == ("tool", "p1", TEXT)
    assert [c.source_id for c in board.claims] == [source.id]
    assert board.claims[0].target_refs == ["t1"]
    assert board.observations[1]["source_id"] == source.id


def test_corpus_and_index_must_be_apart(tmp_path):
    corpus = tmp_path / "corpus"
    corpus.mkdir()
    for index in (corpus, corpus / "index", tmp_path):
        with pytest.raises(ValueError, match="contain each other"):
            LatentAtlasSession(corpus, index)
    with pytest.raises(ValueError, match="not a folder"):
        LatentAtlasSession(tmp_path / "missing")


def test_atlas_that_cannot_start_leaves_nothing_behind(tmp_path, monkeypatch):
    monkeypatch.setenv("IRYS_ATLAS_CMD", json.dumps([str(tmp_path / "no-such-program")]))
    corpus = tmp_path / "corpus"
    corpus.mkdir()
    session = LatentAtlasSession(corpus)
    with pytest.raises(MCPError, match="cannot start"):
        session.connect()
    assert not session.index_dir.exists()


FAKE_ATLAS = r"""
import json, os, pathlib, subprocess, sys, time, uuid
verb, index = sys.argv[1], pathlib.Path(sys.argv[sys.argv.index("--index") + 1])
path = index / "daemon.json"
def alive():
    return path.exists() and not (index / "stopping").exists()
if verb == "daemon":
    index.mkdir(parents=True, exist_ok=True)
    tmp = index / "daemon.tmp"
    tmp.write_text(json.dumps({"pid": os.getpid(), "instance_id": str(uuid.uuid4()), "started_utc": "now"}))
    tmp.replace(path)
    while not (index / "stopping").exists(): time.sleep(0.02)
    time.sleep(0.3)  # still saving when `stop` has already returned
    (index / "claimed_at_exit").write_text(str((index / ".irys_owner.lock").exists()))
    sys.exit()
if verb == "stop":
    expected_pid = int(sys.argv[sys.argv.index("--expected-pid") + 1]) if "--expected-pid" in sys.argv else None
    current = json.loads(path.read_text()) if path.exists() else {}
    if expected_pid is None or current.get("pid") != expected_pid:
        sys.exit(1)
    with open(index / "stops", "a") as f: f.write("x")
    (index / "expected_pid_at_stop").write_text(str(expected_pid))
    (index / "claimed_at_stop").write_text(str((index / ".irys_owner.lock").exists()))
    (index / "stopping").write_text("")
    sys.exit()
if not alive():
    how = {"creationflags": 0x208} if os.name == "nt" else {"start_new_session": True}
    subprocess.Popen([sys.executable, __file__, "daemon", "--index", str(index)], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **how)
    while not path.exists(): time.sleep(0.02)
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m: continue
    result = {"tools": []} if m["method"] == "tools/list" else {
        "protocolVersion": m["params"].get("protocolVersion"), "serverInfo": {}, "capabilities": {}}
    if os.environ.get("ATLAS_FAKE_SILENT"): continue
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}), flush=True)
"""


@pytest.fixture
def fake_atlas(tmp_path, monkeypatch):
    """Sessions on a stand-in for Atlas with a real, detached daemon process."""
    script, folder, pids = tmp_path / "fake_atlas.py", tmp_path / "corpus", []
    script.write_text(FAKE_ATLAS, encoding="utf-8")
    folder.mkdir()
    monkeypatch.setenv("IRYS_ATLAS_CMD", json.dumps([sys.executable, str(script)]))

    class Session(LatentAtlasSession):
        def connect(self):
            super().connect()
            pids.append(self._descriptor()["pid"])

    yield lambda index=None, **kwargs: Session(folder, index, **kwargs)
    for pid in pids:
        if mcp_client._pid_alive(pid):
            os.kill(pid, 9)


def test_owner_stops_the_daemon_it_started(fake_atlas, tmp_path):
    index = tmp_path / "index"
    with fake_atlas(index, owned_daemon=True) as session:
        doc = session._descriptor()
        assert session._owned_daemon_identity == (doc["pid"], doc["instance_id"], doc["started_utc"])
        assert (index / ".irys_owner.lock").exists()
    assert session.daemon_terminated is True and _gone(doc["pid"])
    assert (index / "stops").read_text() == "x"  # asked first, not just killed
    assert (index / "expected_pid_at_stop").read_text() == str(doc["pid"])
    assert not (index / ".irys_owner.lock").exists()


def test_the_claim_is_held_until_the_daemon_has_exited(fake_atlas, tmp_path):
    index = tmp_path / "index"
    with fake_atlas(index, owned_daemon=True):
        pass
    assert (index / "claimed_at_stop").read_text() == (index / "claimed_at_exit").read_text() == "True"
    assert not (index / ".irys_owner.lock").exists()


def test_the_claim_is_kept_while_the_daemon_cannot_be_stopped(fake_atlas, tmp_path, monkeypatch):
    index = tmp_path / "index"
    session = fake_atlas(index, owned_daemon=True)
    session.connect()
    with monkeypatch.context() as stuck:
        stuck.setattr(mcp_client, "_pid_alive", lambda pid: True)
        stuck.setattr(mcp_client, "_wait_gone", lambda pid, seconds: False)
        with pytest.raises(MCPError, match="could not be stopped"):
            session.close()
        session.close()  # asking again does not give it up either
        assert (index / ".irys_owner.lock").exists()
    assert _gone(session._owned_daemon_identity[0])
    session.close()
    assert not (index / ".irys_owner.lock").exists()


def test_a_daemon_started_without_us_cannot_be_owned(fake_atlas, tmp_path):
    index = tmp_path / "index"
    session = fake_atlas(index, owned_daemon=True)
    daemon = subprocess.Popen([*session._atlas, "daemon", "--index", str(index)])
    try:
        while not session._descriptor():
            assert daemon.poll() is None
            time.sleep(0.02)
        with pytest.raises(RuntimeError, match="already running"):
            session.connect()
        assert daemon.poll() is None and not (index / "stops").exists()
        assert not (index / ".irys_owner.lock").exists()
    finally:
        daemon.kill()
        daemon.wait()


def test_sessions_without_an_index_never_share_one(fake_atlas):
    with fake_atlas() as first, fake_atlas() as second:
        assert first.index_dir != second.index_dir and first.owned_daemon and second.owned_daemon
        assert first._owned_daemon_identity != second._owned_daemon_identity
    assert first.daemon_terminated and second.daemon_terminated
    assert not first.index_dir.exists() and not second.index_dir.exists()


def test_only_one_of_many_concurrent_callers_becomes_the_owner(fake_atlas, tmp_path):
    index, barrier, refused = tmp_path / "index", threading.Barrier(6), []
    sessions = [fake_atlas(index, owned_daemon=True) for _ in range(6)]

    def connect(session):
        barrier.wait()
        try:
            session.connect()
            return session
        except RuntimeError as exc:
            refused.append(str(exc))

    with ThreadPoolExecutor(6) as pool:
        owners = [s for s in pool.map(connect, sessions) if s]
    assert len(owners) == 1 and len(refused) == 5 and all("already has an owner" in e for e in refused)
    pid = owners[0]._owned_daemon_identity[0]
    for session in sessions:
        if session is not owners[0]:
            session.close()
    assert mcp_client._pid_alive(pid) and (index / ".irys_owner.lock").exists()
    owners[0].close()
    assert _gone(pid)


def test_a_guest_starts_and_leaves_a_shared_daemon_that_cannot_be_claimed(fake_atlas, tmp_path):
    index = tmp_path / "index"
    with fake_atlas(index) as guest:
        pid = guest._descriptor()["pid"]
    assert guest.owned_daemon is False and guest.daemon_terminated is None
    time.sleep(0.3)
    assert mcp_client._pid_alive(pid) and not (index / "stops").exists()
    with pytest.raises(RuntimeError, match="already running"):
        fake_atlas(index, owned_daemon=True).connect()
    assert mcp_client._pid_alive(pid) and not (index / ".irys_owner.lock").exists()


def test_a_daemon_that_is_not_the_bound_one_is_never_stopped(fake_atlas, tmp_path, caplog):
    index = tmp_path / "index"
    session = fake_atlas(index, owned_daemon=True)
    session.connect()
    own = session._owned_daemon_identity[0]
    # Another daemon has taken over the index; this test's own process stands in for it.
    (index / "daemon.json").write_text(json.dumps({"pid": os.getpid(), "instance_id": "other"}))
    session.close()
    assert not (index / "stops").exists() and "describes another daemon" in caplog.text
    assert _gone(own) or os.name != "nt"


def test_a_daemon_someone_else_started_in_between_is_not_bound(fake_atlas, tmp_path, monkeypatch):
    index = tmp_path / "index"
    with fake_atlas(index) as guest:
        pid = guest._descriptor()["pid"]
        session = fake_atlas(index, owned_daemon=True)
        monkeypatch.setattr(session, "_claim_index", lambda: None)  # it appeared just after the check
        with pytest.raises(RuntimeError, match="not started by this session"):
            session.connect()
        assert session._owned_daemon_identity is None
    assert mcp_client._pid_alive(pid) and not (index / "stops").exists()


def test_a_failed_start_of_an_owner_leaves_no_daemon_and_no_claim(fake_atlas, tmp_path, monkeypatch):
    monkeypatch.setenv("ATLAS_FAKE_SILENT", "1")
    index = tmp_path / "index"
    session = fake_atlas(index, owned_daemon=True, init_timeout_s=3)
    with pytest.raises(MCPTimeout):
        session.connect()
    assert _gone(session._descriptor()["pid"]) and not (index / ".irys_owner.lock").exists()


LEGACY_STOP = r"""
if verb == "stop" and "--expected-pid" in sys.argv:
    with open(index / "refused_stops", "a") as f: f.write("x")
    sys.exit("usage: atlas stop [--index INDEX] corpus\natlas: error: unrecognized arguments: "
             "--expected-pid " + sys.argv[-1] + " in /private/place")
"""


def test_an_atlas_without_expected_pid_is_reported_and_never_stopped_unguarded(fake_atlas, tmp_path, caplog):
    script, index = tmp_path / "fake_atlas.py", tmp_path / "index"
    script.write_text(FAKE_ATLAS.replace('if verb == "stop":', LEGACY_STOP + 'if verb == "stop":'), encoding="utf-8")
    session = fake_atlas(index, owned_daemon=True)
    session.connect()
    pid = session._owned_daemon_identity[0]
    try:
        session.close()
    except MCPError:
        pass  # whether the kill that follows is seen in time is another matter
    assert (index / "refused_stops").read_text() == "x" and not (index / "stops").exists()
    assert [r.getMessage() for r in caplog.records] == [
        "atlas stop --expected-pid failed: category=unsupported_flag exit_code=1"]
    assert _gone(pid)


@pytest.mark.parametrize("stderr, category", [
    (b"atlas: error: unrecognized arguments: --expected-pid 7", "unsupported_flag"),
    (b"not stopped: the background process is of an older version, which cannot check --expected-pid.",
     "unsupported_flag"),
    (b"not stopped: the background process on record is 8, not 7.", "pid_or_instance_mismatch"),
    (b"not stopped: the background process is not the expected process 7.", "pid_or_instance_mismatch"),
    (b"not stopped: no background process is on record here", "pid_or_instance_mismatch"),
    (b"error: unrecognized arguments: --other", "stop_failed"),
    (b"\xff secret", "stop_failed"), (b"", "stop_failed"),
])
def test_stop_refusals_are_reduced_to_fixed_categories(stderr, category):
    assert mcp_client._stop_refusal(stderr) == category


@pytest.mark.parametrize("error, category", [
    (subprocess.TimeoutExpired(["secret"], 1, stderr=b"secret"), "stop_timeout"), (OSError("secret"), "stop_failed")])
def test_a_stop_that_never_answers_is_reported_without_its_output(fake_atlas, tmp_path, monkeypatch, caplog,
                                                                   error, category):
    session = fake_atlas(tmp_path / "index", owned_daemon=True)
    session.connect()

    def run(*args, **kwargs):
        raise error

    with monkeypatch.context() as patched:
        patched.setattr(mcp_client.subprocess, "run", run)
        try:
            session.close()
        except MCPError:
            pass
    assert [r.getMessage() for r in caplog.records] == [
        f"atlas stop --expected-pid failed: category={category} exit_code=None"]


# A run against the real program: set IRYS_ATLAS_REPO (a checkout) or IRYS_ATLAS_CMD.
real_atlas = pytest.mark.skipif(
    not (os.getenv("IRYS_ATLAS_REPO") or os.getenv("IRYS_ATLAS_CMD")), reason="no Latent Atlas configured")


def _files(folder: Path):
    return {p.relative_to(folder).as_posix(): p.read_bytes() for p in folder.rglob("*") if p.is_file()}


@pytest.fixture
def corpus(tmp_path):
    folder = tmp_path / "corpus"
    (folder / "a").mkdir(parents=True)
    (folder / "a" / "terms.txt").write_text("The annual service fee is 40 dollars.\n", encoding="utf-8")
    (folder / "notes.md").write_text("# Notes\n\nThe pilot ended in March.\n", encoding="utf-8")
    return folder


def _pointers(value):
    if isinstance(value, dict):
        if isinstance(value.get("ptr_id"), str):
            yield value["ptr_id"]
        for v in value.values():
            yield from _pointers(v)
    elif isinstance(value, list):
        for v in value:
            yield from _pointers(v)


@real_atlas
def test_real_atlas_owned_session(corpus):
    before = _files(corpus)
    session = LatentAtlasSession(corpus)
    with session:
        tools = {t.name: t for t in session.list_tools()}
        assert {"atlas_map", "atlas_open"} <= tools.keys()
        pid = session._descriptor()["pid"]
        assert mcp_client._pid_alive(pid)
        required = tools["atlas_map"].input_schema.get("required") or []
        mapped = session.call_tool("atlas_map", {k: "annual service fee" for k in required})
        assert mapped.ok, mapped.error
        assert session.verified_evidence("atlas_map", {}, mapped) is None
        pointers = list(dict.fromkeys(_pointers(mapped.structured)))
        assert pointers, mapped.content_text[:2000]
        evidence = [session.verified_evidence("atlas_open", {"ptr_id": p}, session.call_tool("atlas_open", {"ptr_id": p}))
                    for p in pointers]
        assert any(e and "40 dollars" in e["text"] for e in evidence)
    assert session.daemon_terminated is True and not mcp_client._pid_alive(pid)
    assert not session.index_dir.exists()
    assert _files(corpus) == before


@real_atlas
def test_real_atlas_shared_daemon_survives_a_guest(corpus, tmp_path):
    index = tmp_path / "index"
    host = LatentAtlasSession(corpus, index, owned_daemon=True)
    with host:
        pid = host._descriptor()["pid"]
        with pytest.raises(RuntimeError, match="already has an owner"):
            LatentAtlasSession(corpus, index, owned_daemon=True).connect()
        guest = LatentAtlasSession(corpus, index)
        with guest:
            assert guest.list_tools()
        assert guest.daemon_terminated is None and mcp_client._pid_alive(pid)
        assert host.list_tools(refresh=True)
    assert host.daemon_terminated is True and not mcp_client._pid_alive(pid)
