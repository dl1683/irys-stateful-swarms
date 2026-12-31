"""Synchronous MCP client over stdio, using only the standard library.

``MCPStdioClient`` talks newline-delimited JSON-RPC 2.0 to one server process.
``UtilityRegistry`` puts an operator allowlist in front of several servers.
``LatentAtlasSession`` runs a Latent Atlas server for one corpus and knows
which of its answers are verified evidence.
"""
from __future__ import annotations

import collections
import hashlib
import json
import logging
import os
import queue
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

logger = logging.getLogger(__name__)

PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18")
_MAX_FRAME_BYTES = 64 * 1024 * 1024
_STDERR_LINES = 200
_MAX_TOOL_PAGES = 1000
_BRIDGE_EXIT_S = 5.0
_DAEMON_STOP_S = 65.0

# What a child process needs to run at all. Credentials are never passed on.
_ENV_NAMES = frozenset("""
    PATH PATHEXT SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS
    HOME USERPROFILE HOMEDRIVE HOMEPATH USERNAME USER LOGNAME APPDATA LOCALAPPDATA PROGRAMDATA
    PROGRAMFILES PROGRAMFILES(X86) XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR
    TEMP TMP TMPDIR LANG LC_ALL LC_CTYPE TZ SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS
    HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY
""".split())


class MCPError(RuntimeError):
    """The server, the transport or the protocol failed."""


class MCPRemoteError(MCPError):
    """The server answered with a JSON-RPC error."""

    def __init__(self, code: Any, message: str):
        super().__init__(f"JSON-RPC error {code}: {message}")
        self.code = code


class MCPTimeout(MCPError):
    """No answer before the deadline."""


@dataclass
class ToolSpec:
    server: str
    name: str
    description: str
    input_schema: dict[str, Any]


@dataclass
class ToolResult:
    """``is_error`` is the tool's own failure; ``error`` alone is a protocol one."""

    ok: bool
    is_error: bool
    content_text: str
    structured: Any = None
    raw_blocks: list[dict[str, Any]] = field(default_factory=list)
    error: str | None = None


# --- Processes ---------------------------------------------------------------

def child_env(extra: Mapping[str, str] | None = None, *, keep: Sequence[str] = ()) -> dict[str, str]:
    """A small environment for a child process: no API keys, no session state."""
    names = _ENV_NAMES | {k.upper() for k in keep}
    env = {k: v for k, v in os.environ.items() if k.upper() in names}
    env.update(extra or {})
    return env


class ProcessGroupHandle:
    """A child process that ends together with everything it started.

    On Windows the child enters a Job Object before its first instruction
    runs; elsewhere it leads a session of its own. Both still reach the
    descendants after the child itself has exited, which a walk from parent to
    child cannot. With ``keep_children`` whatever the child starts is left alone.
    """

    def __init__(self, command: Sequence[str], *, keep_children: bool = False, **options: Any) -> None:
        self._keep_children = keep_children
        self._lock = threading.Lock()
        self._ended = False
        self._job = None
        if os.name != "nt":
            self.proc = subprocess.Popen(command, start_new_session=True, **options)
            return
        self._job = _create_job(keep_children)
        try:
            self.proc = subprocess.Popen(
                command, creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
                | 0x4, **options)  # CREATE_SUSPENDED: nothing can be started outside the job
        except BaseException:
            _kernel32().CloseHandle(self._job)
            raise
        try:
            _enter_job(self._job, int(self.proc._handle))
        except BaseException:
            self.terminate()
            raise

    def terminate(self) -> None:
        """Kill the child and its descendants. Safe to call more than once."""
        with self._lock:
            if not self._ended:
                self._ended = True
                if self._job is not None:
                    _kernel32().TerminateJobObject(self._job, 1)
                    _kernel32().CloseHandle(self._job)
                elif os.name != "nt" and not self._keep_children:
                    try:
                        os.killpg(self.proc.pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
        if self.proc.poll() is None:
            self.proc.kill()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass

    def contains(self, pid: int) -> bool:
        """Whether a running process was started, directly or not, by the child."""
        if self._ended:
            return False
        if self._job is not None:
            import ctypes
            kernel = _kernel32()
            handle = kernel.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
            if not handle:
                return False
            try:
                inside = ctypes.c_int(0)
                return bool(kernel.IsProcessInJob(handle, self._job, ctypes.byref(inside)) and inside.value)
            finally:
                kernel.CloseHandle(handle)
        for _ in range(16):  # a daemon has a session of its own, so go by its ancestors
            if pid == self.proc.pid:
                return True
            try:
                pid = int(subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True,
                                         timeout=10, stdin=subprocess.DEVNULL).stdout)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                return False
            if pid <= 1:
                return False
        return False


def _kernel32():
    import ctypes
    from ctypes import wintypes as w

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    for name, result, *arguments in (
            ("CreateJobObjectW", w.HANDLE, w.LPVOID, w.LPCWSTR),
            ("SetInformationJobObject", w.BOOL, w.HANDLE, ctypes.c_int, w.LPVOID, w.DWORD),
            ("AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE),
            ("IsProcessInJob", w.BOOL, w.HANDLE, w.HANDLE, w.LPVOID),
            ("TerminateJobObject", w.BOOL, w.HANDLE, w.UINT),
            ("OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD),
            ("WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD),
            ("CloseHandle", w.BOOL, w.HANDLE)):
        function = getattr(kernel, name)
        function.restype, function.argtypes = result, arguments
    return kernel


def _create_job(keep_children: bool):
    """A Job Object that kills its processes when its last handle closes, even if we crash."""
    import ctypes
    from ctypes import wintypes as w

    class Basic(ctypes.Structure):
        _fields_ = [("process_time", w.LARGE_INTEGER), ("job_time", w.LARGE_INTEGER), ("flags", w.DWORD),
                    ("min_set", ctypes.c_size_t), ("max_set", ctypes.c_size_t), ("processes", w.DWORD),
                    ("affinity", ctypes.c_size_t), ("priority", w.DWORD), ("scheduling", w.DWORD)]

    class Extended(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", ctypes.c_ulonglong * 6), ("memory", ctypes.c_size_t * 4)]

    kernel = _kernel32()
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = Extended()
    limits.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE
    if keep_children:
        limits.basic.flags |= 0x1000  # SILENT_BREAKAWAY_OK: children start outside the job
    if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        error = ctypes.WinError(ctypes.get_last_error())
        kernel.CloseHandle(job)
        raise error
    return job


def _enter_job(job, process: int) -> None:
    """Put a suspended process into the job, then let it run."""
    import ctypes
    from ctypes import wintypes as w

    if not _kernel32().AssignProcessToJobObject(job, process):
        raise ctypes.WinError(ctypes.get_last_error())
    resume = ctypes.WinDLL("ntdll").NtResumeProcess
    resume.restype, resume.argtypes = ctypes.c_long, [w.HANDLE]
    if resume(process) < 0:
        raise OSError("cannot resume the child process")


def _pid_alive(pid: int) -> bool:
    if os.name != "nt":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            pass
        return True
    import ctypes

    kernel = _kernel32()
    handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if not handle:
        return ctypes.get_last_error() == 5  # access denied: it exists
    try:
        return kernel.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT: still running
    finally:
        kernel.CloseHandle(handle)


def _wait_gone(pid: int, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while _pid_alive(pid):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)
    return True


# --- Client ------------------------------------------------------------------

class MCPStdioClient:
    """One MCP server process. Tool calls are serialized; all methods block."""

    def __init__(self, command: Sequence[str], *, name: str = "server",
                 env: Mapping[str, str] | None = None, cwd: str | os.PathLike | None = None,
                 init_timeout_s: float = 60.0, call_timeout_s: float = 300.0) -> None:
        self.command = [str(c) for c in command]
        self.name = name
        self.env = dict(env) if env is not None else child_env()
        self.cwd = cwd
        self.init_timeout_s = init_timeout_s
        self.call_timeout_s = call_timeout_s
        self.protocol_version: str | None = None
        self.server_info: dict[str, Any] = {}
        self.malformed_frames = 0
        self._proc: subprocess.Popen | None = None
        self._group: ProcessGroupHandle | None = None
        self._keep_children = False
        self._threads: list[threading.Thread] = []
        self._outbox: queue.Queue = queue.Queue()
        self._pending: dict[int, queue.Queue] = {}
        self._state = threading.Lock()  # guards _pending, _next_id, _down
        self._next_id = 0
        self._down: str | None = "not connected"
        self._call_lock = threading.RLock()
        self._tools: list[ToolSpec] | None = None
        self._tools_changed = threading.Event()
        self._stderr: collections.deque = collections.deque(maxlen=_STDERR_LINES)

    # lifecycle

    def connect(self) -> None:
        if self._proc is not None:
            raise MCPError(f"{self.name}: already connected")
        try:
            self._group = ProcessGroupHandle(
                self.command, keep_children=self._keep_children, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env, cwd=self.cwd)
        except OSError as exc:
            raise MCPError(f"{self.name}: cannot start: {exc}") from exc
        self._proc = self._group.proc
        self._outbox = queue.Queue()
        self._tools = None
        self._tools_changed.clear()
        self._down = None
        for target in (self._read_stdout, self._read_stderr, self._write_stdin):
            thread = threading.Thread(target=target, args=(self._proc,), daemon=True)
            thread.start()
            self._threads.append(thread)
        try:
            answer = self._request("initialize", {
                "protocolVersion": PROTOCOL_VERSIONS[0], "capabilities": {},
                "clientInfo": {"name": "mcp-stdio-client", "version": "1.0"},
            }, self.init_timeout_s)
            version = answer.get("protocolVersion")
            if version not in PROTOCOL_VERSIONS:
                raise MCPError(f"{self.name}: unsupported protocol version {version!r}")
            self.protocol_version = version
            self.server_info = answer.get("serverInfo") or {}
            self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
            self.list_tools(refresh=True)
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        """Close stdin, give the server time to exit, then kill what is left of its process tree."""
        proc, self._proc = self._proc, None
        if proc is None:
            return
        self._fail_pending("closed")
        self._outbox.put(None)  # the writer closes stdin
        try:
            proc.wait(timeout=_BRIDGE_EXIT_S)
        except subprocess.TimeoutExpired:
            pass
        try:
            self._before_kill()
        finally:
            self._group.terminate()
            self._group = None
        for thread in self._threads:
            thread.join(timeout=2)
        for stream, thread in zip((proc.stdout, proc.stderr, proc.stdin), self._threads):
            if not thread.is_alive():  # closing a pipe that is still being read would block
                try:
                    stream.close()
                except OSError:
                    pass
        self._threads = []

    def _before_kill(self) -> None:
        """Last chance for a subclass to end a descendant in an orderly way."""

    def __enter__(self):
        self.connect()
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    @property
    def stderr_tail(self) -> str:
        return "\n".join(self._stderr)

    # tools

    def list_tools(self, *, refresh: bool = False) -> list[ToolSpec]:
        with self._state:
            if self._down is not None:
                raise MCPError(f"{self.name}: {self._down}")
        with self._call_lock:
            if refresh or self._tools is None or self._tools_changed.is_set():
                self._tools_changed.clear()  # first: a change during the listing is seen next time
                try:
                    self._tools = self._fetch_tools()
                except BaseException:
                    self._tools_changed.set()
                    raise
            with self._state:
                if self._down is not None:
                    raise MCPError(f"{self.name}: {self._down}")
            return list(self._tools)

    def _fetch_tools(self) -> list[ToolSpec]:
        tools: dict[str, ToolSpec] = {}
        cursor, seen = None, set()
        deadline = time.monotonic() + self.init_timeout_s
        for _ in range(_MAX_TOOL_PAGES):
            page = self._request("tools/list", {"cursor": cursor} if cursor else {},
                                 max(0.0, deadline - time.monotonic()))
            if not isinstance(page.get("tools"), list):
                raise MCPError(f"{self.name}: malformed tools/list result")
            for t in page["tools"]:
                if isinstance(t, dict) and isinstance(t.get("name"), str) and t["name"]:
                    schema = t.get("inputSchema")
                    tools[t["name"]] = ToolSpec(
                        server=self.name, name=t["name"], description=str(t.get("description") or ""),
                        input_schema=schema if isinstance(schema, dict) else {})
            cursor = page.get("nextCursor")
            if not cursor:
                return list(tools.values())
            if cursor in seen:
                break
            seen.add(cursor)
        raise MCPError(f"{self.name}: tools/list pagination does not end")

    def call_tool(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        """Call a tool. Every failure is a ToolResult, never an exception."""
        try:
            with self._call_lock:
                answer = self._request(
                    "tools/call", {"name": name, "arguments": arguments}, self.call_timeout_s)
        except MCPError as exc:
            return ToolResult(ok=False, is_error=False, content_text="", error=str(exc))
        blocks = answer.get("content")
        blocks = [b for b in blocks if isinstance(b, dict)] if isinstance(blocks, list) else []
        text = "\n".join(str(b.get("text") or "") for b in blocks if b.get("type") == "text")
        is_error = answer.get("isError") is True
        return ToolResult(
            ok=not is_error, is_error=is_error, content_text=text,
            structured=answer.get("structuredContent"), raw_blocks=blocks,
            error=(text or "the tool reported an error") if is_error else None)

    def verified_evidence(self, name: str, arguments: dict[str, Any],
                          result: ToolResult) -> dict[str, Any] | None:
        """Source text this result proves, or None. An ordinary tool proves nothing."""
        return None

    # wire

    def _send(self, message: dict[str, Any]) -> None:
        self._outbox.put(json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode() + b"\n")

    def _request(self, method: str, params: dict[str, Any], timeout_s: float) -> dict[str, Any]:
        box: queue.Queue = queue.Queue(maxsize=1)
        try:
            with self._state:
                if self._down is not None:
                    raise MCPError(f"{self.name}: {self._down}")
                self._next_id += 1
                rid = self._next_id
                self._pending[rid] = box
            self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        except (TypeError, ValueError) as exc:
            with self._state:
                self._pending.pop(rid, None)
            raise MCPError(f"{self.name}: arguments are not JSON: {exc}") from exc
        try:
            answer = box.get(timeout=max(0.0, timeout_s))
        except queue.Empty:
            with self._state:
                self._pending.pop(rid, None)
            if method != "initialize":  # which must not be cancelled
                self._send({"jsonrpc": "2.0", "method": "notifications/cancelled",
                            "params": {"requestId": rid, "reason": "timeout"}})
            raise MCPTimeout(f"{self.name}: no answer to {method} within {timeout_s:g}s") from None
        if isinstance(answer, MCPError):
            raise answer
        if isinstance(error := answer.get("error"), dict):
            raise MCPRemoteError(error.get("code"), str(error.get("message") or ""))
        if not isinstance(answer.get("result"), dict):
            raise MCPError(f"{self.name}: malformed answer to {method}")
        return answer["result"]

    def _fail_pending(self, reason: str) -> None:
        with self._state:
            if self._down is None:
                self._down = reason
            waiting, self._pending = list(self._pending.values()), {}
        for box in waiting:
            box.put(MCPError(f"{self.name}: {reason}"))

    def _write_stdin(self, proc: subprocess.Popen) -> None:
        # A thread of its own: a server that stops reading must not hang a caller.
        try:
            while (frame := self._outbox.get()) is not None:
                proc.stdin.write(frame)
                proc.stdin.flush()
        except (OSError, ValueError):
            self._fail_pending("the server closed its input")
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    def _read_stderr(self, proc: subprocess.Popen) -> None:
        # Drained always, so that the server cannot block; only the tail is kept.
        while chunk := proc.stderr.readline(4096):
            self._stderr.append(chunk.decode("utf-8", "replace").rstrip())

    def _read_stdout(self, proc: subprocess.Popen) -> None:
        reason = "the server closed the connection"
        while line := proc.stdout.readline(_MAX_FRAME_BYTES + 1):
            if len(line) > _MAX_FRAME_BYTES:
                reason = "the server sent an oversized frame"
                break
            try:
                message = json.loads(line)
            except ValueError:
                message = None
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                if line.strip():
                    self.malformed_frames += 1
                continue
            self._receive(message)
        self._fail_pending(reason)

    def _receive(self, message: dict[str, Any]) -> None:
        method, rid = message.get("method"), message.get("id")
        if isinstance(method, str):
            if rid is None:
                if method == "notifications/tools/list_changed":
                    self._tools_changed.set()
            elif method == "ping":
                self._send({"jsonrpc": "2.0", "id": rid, "result": {}})
            else:
                self._send({"jsonrpc": "2.0", "id": rid,
                            "error": {"code": -32601, "message": "Method not found"}})
            return
        with self._state:  # an answer that comes after its deadline has no owner
            box = self._pending.pop(rid, None) if type(rid) is int else None
        if box is not None:
            box.put(message)


# --- Registry ----------------------------------------------------------------

class UtilityRegistry:
    """Tools the operator allows. Nothing is allowed unless named."""

    def __init__(
        self,
        servers: dict[str, MCPStdioClient] | None = None,
        *,
        allowlist: dict[str, set[str]] | None = None,
    ) -> None:
        self._servers: dict[str, MCPStdioClient] = {}
        self._allowed: dict[str, frozenset[str]] = {}
        self.errors: dict[str, str] = {}  # server -> why its tools could not be listed
        self._discovery_error: str | None = None  # the first of them, for good
        for server, client in (servers or {}).items():
            self.register(server, client, allowed_tools=(allowlist or {}).get(server))

    def register(self, server: str, client: MCPStdioClient, *,
                 allowed_tools: set[str] | None = None) -> None:
        if server in self._servers:
            raise ValueError(f"server {server!r} is already registered")
        if isinstance(allowed_tools, str):
            raise TypeError("allowed_tools must be a set of tool names")
        self._servers[server] = client
        self._allowed[server] = frozenset(allowed_tools or ())

    @property
    def discovery_error(self) -> str | None:
        """The first failure to list a server's tools, even if it answered again later."""
        return self._discovery_error

    def list_tools(self, *, refresh: bool = False) -> list[ToolSpec]:
        """Tools that are both advertised now and allowed."""
        tools = []
        for server, client in self._servers.items():
            if not self._allowed[server]:
                continue
            try:
                advertised = client.list_tools(refresh=refresh)
            except MCPError as exc:
                self.errors[server] = str(exc)
                if self._discovery_error is None:
                    self._discovery_error = f"{server}: {exc}"
                continue
            self.errors.pop(server, None)
            tools += [ToolSpec(server, t.name, t.description, t.input_schema)
                      for t in advertised if t.name in self._allowed[server]]
        return tools

    def check(self, server: str, name: str, arguments: Any) -> str | None:
        """Why this call is refused, or None."""
        if server not in self._servers or name not in self._allowed[server]:
            return f"{server}/{name} is not allowed by the operator"
        spec = next((t for t in self.list_tools() if (t.server, t.name) == (server, name)), None)
        if spec is None:
            return self.errors.get(server) or f"{server}/{name} is not advertised by the server"
        if not isinstance(arguments, dict):
            return "arguments must be an object"
        required = spec.input_schema.get("required")
        missing = [r for r in required if r not in arguments] if isinstance(required, list) else []
        if missing:
            return f"missing arguments: {', '.join(map(str, missing))}"
        known = spec.input_schema.get("properties")
        if spec.input_schema.get("additionalProperties") is False and isinstance(known, dict):
            unknown = [a for a in arguments if a not in known]
            if unknown:
                return f"unknown arguments: {', '.join(unknown)}"
        return None

    def call_tool(self, server: str, name: str, arguments: dict[str, Any]) -> ToolResult:
        if refusal := self.check(server, name, arguments):
            return ToolResult(ok=False, is_error=False, content_text="", error=f"refused: {refusal}")
        return self._servers[server].call_tool(name, arguments)

    def verified_evidence(self, server: str, name: str, arguments: dict[str, Any],
                          result: ToolResult) -> dict[str, Any] | None:
        client = self._servers.get(server)
        return client.verified_evidence(name, arguments, result) if client else None

    def close(self) -> None:
        """Close every server, even if one fails; then report the failures."""
        failures = []
        for server, client in self._servers.items():
            try:
                client.close()
            except Exception as exc:
                failures.append(f"{server}: {exc}")
        if failures:
            raise MCPError("; ".join(failures))


# --- Latent Atlas ------------------------------------------------------------

def _atlas_command() -> list[str]:
    raw = os.environ.get("IRYS_ATLAS_CMD", "").strip()
    if not raw:
        return [sys.executable, "-B", "-m", "atlas.entrypoint"]
    if raw.startswith("["):
        command = json.loads(raw)
        if not command or not all(isinstance(c, str) for c in command):
            raise ValueError("IRYS_ATLAS_CMD must be a non-empty JSON array of strings")
        return command
    return [part.strip('"') for part in shlex.split(raw, posix=os.name != "nt")]


class LatentAtlasSession(MCPStdioClient):
    """A Latent Atlas server for one corpus.

    The stdio server is a bridge to a background daemon that belongs to the
    index. Without ``index_dir`` the session creates an index of its own and
    owns the daemon. With one it is a guest and leaves the daemon running,
    unless the caller passes ``owned_daemon=True``. Ownership is then claimed
    with a file only one session can create, and bound to the very daemon this
    session started; ``connect`` fails if either is impossible. Only that
    daemon is ever stopped, and the claim is given up only once it is gone.
    """

    def __init__(self, corpus_dir: str | os.PathLike, index_dir: str | os.PathLike | None = None, *,
                 owned_daemon: bool | None = None, name: str = "atlas",
                 init_timeout_s: float = 120.0, call_timeout_s: float = 300.0) -> None:
        self.corpus_dir = Path(corpus_dir).resolve()
        if not self.corpus_dir.is_dir():
            raise ValueError(f"not a folder: {self.corpus_dir}")
        self._ephemeral = index_dir is None
        if index_dir is None:
            if owned_daemon is False:
                raise ValueError("a session with an index of its own always owns the daemon")
            if Path(tempfile.gettempdir()).resolve().is_relative_to(self.corpus_dir):
                raise ValueError("the corpus contains the temporary folder; pass index_dir")
            index = Path(tempfile.mkdtemp(prefix="atlas-index-")).resolve()
        else:
            index = Path(index_dir).resolve()
        if index.is_relative_to(self.corpus_dir) or self.corpus_dir.is_relative_to(index):
            if self._ephemeral:
                index.rmdir()
            raise ValueError("the corpus and the index must not contain each other")
        self.index_dir = index
        self.owned_daemon = self._ephemeral or bool(owned_daemon)
        self.daemon_terminated: bool | None = None  # None: there was nothing of ours to stop
        self._launched = False
        self._initialized = False
        self._claimed = False  # we created the owner file
        self._owned_daemon_identity: tuple | None = None
        self._atlas = _atlas_command()
        extra = {"CUDA_VISIBLE_DEVICES": "-1", "PYTHONDONTWRITEBYTECODE": "1"}
        path = [os.environ.get("IRYS_ATLAS_REPO", ""), os.environ.get("PYTHONPATH", "")]
        if any(path):
            extra["PYTHONPATH"] = os.pathsep.join(filter(None, path))
        env = child_env(extra, keep=[k for k in os.environ if k.upper().startswith("ATLAS_")])
        super().__init__(
            [*self._atlas, "mcp", str(self.corpus_dir), "--index", str(index), "--containers"],
            name=name, env=env, cwd=Path(sys.executable).parent,
            init_timeout_s=init_timeout_s, call_timeout_s=call_timeout_s)

    def _descriptor(self) -> dict[str, Any]:
        try:
            doc = json.loads((self.index_dir / "daemon.json").read_bytes())
        except (OSError, ValueError):
            return {}
        return doc if isinstance(doc, dict) else {}

    def connect(self) -> None:
        if self._group is not None:
            raise MCPError(f"{self.name}: already connected")
        if self.owned_daemon and not self._ephemeral:
            self._claim_index()
        self._keep_children = not self.owned_daemon  # a shared daemon outlives the bridge that started it
        self._initialized, self._owned_daemon_identity = False, None
        self._launched = True
        try:
            super().connect()  # closes the session if the handshake fails
            self._initialized = True
            if self.owned_daemon:
                self._bind_daemon()
        except BaseException:
            if self._launched:
                self.close()
            raise

    @property
    def _owner_file(self) -> Path:
        return self.index_dir / ".irys_owner.lock"

    def _claim_index(self) -> None:
        """Become the only owner of a supplied index, or raise.

        An owner file left by a crashed session is not taken over: telling it
        from a live one and replacing it cannot be done in one step.
        """
        self.index_dir.mkdir(parents=True, exist_ok=True)
        try:
            fd = os.open(self._owner_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            raise MCPError(f"{self.name}: the daemon for {self.index_dir} already has an owner. If that "
                           f"session is gone, delete {self._owner_file}") from None
        self._claimed = True
        try:
            with os.fdopen(fd, "w") as f:
                json.dump({"pid": os.getpid()}, f)
            running = _pid_of(self._descriptor())
            if running and _pid_alive(running):
                raise MCPError(f"{self.name}: the daemon for {self.index_dir} is already running, so this "
                               "session cannot own it")
        except BaseException:
            self._release_claim()
            raise

    def _release_claim(self) -> None:
        if self._claimed:
            self._claimed = False
            self._owner_file.unlink(missing_ok=True)

    def _release_claim_if_stopped(self) -> None:
        """Give the index up, unless our daemon still runs: it must not meet a second owner."""
        if self._owned_daemon_identity is None or not _pid_alive(self._owned_daemon_identity[0]):
            self._release_claim()

    def _bind_daemon(self) -> None:
        """Remember which daemon is ours: the one our own bridge started."""
        doc = self._descriptor()
        pid = _pid_of(doc)
        if not pid or not (self._ephemeral or self._group.contains(pid)):
            self.owned_daemon = self._ephemeral
            raise MCPError(f"{self.name}: the daemon for {self.index_dir} was not started by this session")
        self._owned_daemon_identity = _identity(doc)

    def close(self) -> None:
        if not self._launched:
            self._release_claim_if_stopped()
            self._remove_index()
            return
        self._launched = False
        half_started = self.owned_daemon and not self._initialized and self._group is not None
        if half_started:
            # The bridge may be starting the daemon right now: end both at
            # once rather than let the daemon outlive the bridge.
            doc = self._descriptor()
            pid = _pid_of(doc)
            if pid and self._group.contains(pid):
                self._owned_daemon_identity = _identity(doc)
            self._group.terminate()
        try:
            super().close()
            if half_started:
                self.daemon_terminated = self._stop_daemon()
            if self.daemon_terminated is False and self._owned_daemon_identity:
                self.daemon_terminated = _wait_gone(self._owned_daemon_identity[0], 5)
        finally:
            self._release_claim_if_stopped()
        if self.daemon_terminated is False:
            raise MCPError(f"{self.name}: the Atlas daemon for {self.index_dir} could not be stopped")
        self._remove_index()

    def _before_kill(self) -> None:
        if self.owned_daemon and self._initialized:
            self.daemon_terminated = self._stop_daemon()  # it saves its state when asked to stop

    def _stop_daemon(self) -> bool | None:
        """Stop our daemon and no other. None: there is none that is provably ours."""
        doc = self._descriptor()
        if self._owned_daemon_identity is None:
            if not self._ephemeral:
                return None
            deadline = time.monotonic() + (0 if os.name == "nt" else _BRIDGE_EXIT_S)
            while not doc and time.monotonic() < deadline:  # started, but not described yet
                time.sleep(0.1)
                doc = self._descriptor()
            if not _pid_of(doc):
                return None
            self._owned_daemon_identity = _identity(doc)  # nobody else knows this index
        pid = self._owned_daemon_identity[0]
        # `stop` addresses whichever daemon the index describes, so look again right before it.
        if _identity(self._descriptor()) != self._owned_daemon_identity:
            if _pid_alive(pid):
                logger.warning("%s: the index now describes another daemon; it is not stopped", self.name)
            return not _pid_alive(pid)
        if not _pid_alive(pid):
            return True
        stopped = False
        try:
            answer = subprocess.run(
                [*self._atlas, "stop", str(self.corpus_dir), "--index", str(self.index_dir),
                 "--expected-pid", str(pid)],
                env=self.env, cwd=self.cwd, stdin=subprocess.DEVNULL, capture_output=True,
                timeout=_DAEMON_STOP_S,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            stopped = answer.returncode == 0
            if not stopped:
                _warn_stop(_stop_refusal(answer.stderr), answer.returncode)
        except subprocess.TimeoutExpired:
            _warn_stop("stop_timeout", None)
        except OSError:
            _warn_stop("stop_failed", None)
        if _wait_gone(pid, 10 if stopped else 0):
            return True
        if os.name != "nt" and _identity(self._descriptor()) == self._owned_daemon_identity:
            try:  # on Windows the job ends it
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        return False

    def _remove_index(self) -> None:
        if not self._ephemeral:
            return
        for _ in range(20):  # Windows releases a dead process's files with a delay
            shutil.rmtree(self.index_dir, ignore_errors=True)
            if not self.index_dir.exists():
                return
            time.sleep(0.1)

    def call_tool(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        result = super().call_tool(name, arguments)
        if result.structured is None and result.content_text:
            try:  # Atlas answers with JSON as text
                result.structured = json.loads(result.content_text)
            except ValueError:
                pass
        return result

    def verified_evidence(self, name: str, arguments: dict[str, Any],
                          result: ToolResult) -> dict[str, Any] | None:
        """The exact opened text of ``atlas_open``. Maps, traces and previews are only leads."""
        doc = result.structured
        if name != "atlas_open" or not result.ok or not isinstance(doc, dict):
            return None
        text, pointer = doc.get("text"), doc.get("ptr_id")
        if (doc.get("verified") is not True or not isinstance(text, str) or not text.strip()
                or not pointer or pointer != arguments.get("ptr_id") or not doc.get("source_id")
                or doc.get("returned_span_sha256") != hashlib.sha256(text.encode()).hexdigest()):
            return None
        return {"text": text, "pointer": pointer, "source_id": str(doc["source_id"]),
                "locator": str(doc.get("locator") or ""), "sha256": doc["returned_span_sha256"]}


def _stop_refusal(stderr: bytes) -> str:
    """Why `atlas stop --expected-pid` failed, as one of a few fixed words."""
    text = stderr.decode("utf-8", "replace").lower()
    if "--expected-pid" in text and any(sign in text for sign in (
            "unrecognized argument", "unrecognised argument", "no such option", "unknown option",
            "unknown argument", "unexpected argument", "cannot check --expected-pid")):
        return "unsupported_flag"
    if any(sign in text for sign in (
            "not the expected process", "background process on record is", "no background process is on record",
            "identity_mismatch")):
        return "pid_or_instance_mismatch"
    return "stop_failed"


def _warn_stop(category: str, exit_code: int | None) -> None:
    """The output of the command is never logged: it may name private paths."""
    logger.warning("atlas stop --expected-pid failed: category=%s exit_code=%s", category, exit_code)


def _pid_of(descriptor: dict[str, Any]) -> int:
    pid = descriptor.get("pid")
    return pid if type(pid) is int and pid > 0 else 0


def _identity(descriptor: dict[str, Any]) -> tuple:
    """One daemon instance: a process id alone could have been given to another process."""
    return (_pid_of(descriptor), descriptor.get("instance_id"), descriptor.get("started_utc"))
