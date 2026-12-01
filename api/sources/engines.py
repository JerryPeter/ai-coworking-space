"""Installed CLI coding engines as office "agents" (GET /api/engines). Read-only, no shell.

Which engines: the `cli_engines` list of the agents config (api/sources/team.py validates it), so a new
engine shows up by adding a config entry, without code changes.

Per engine:
  installed  `bin` resolves to an executable file: an absolute or ~/ path, else a PATH lookup
             (plus ~/.local/bin and ~/.npm-global/bin, common user install dirs that a service PATH
             often lacks).
  version    the ONLY execution of an engine: `<bin> --version` (allowlisted args, see team.py), no
             shell, stdin closed, minimal allowlisted environment (probe_env: never the service's
             token or any other variable from .env), 5 s watchdog that kills the whole process group,
             output parsed to a version number. Cached per (path, mtime) for VERSION_TTL, failures too.
             Only the authenticated GET /api/engines probes; the public feed never runs anything.
  status     working  a live process matches (one pass over /proc/*/cmdline, argv elements only)
             idle     installed, no matching process
             offline  not installed
             unknown  installed but /proc unreadable
  builtin    "claude" / "opencode": status from the existing scanners' classifiers (claude_tool.py:
             `claude -p` = working; opencode.py: `opencode run|agent` = working, serve/pty/TUI =
             standby, reported here as idle), so the existing tool orbs keep their meaning.

Never read: engine config files, credentials, sessions or environment of other processes.
Never pass on: this service's environment (API token, .env values); see probe_env.
"""
import os
import re
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path

from api.sources import claude_tool, opencode, team

VERSION_TTL = 600.0       # seconds a probed version (or a failed probe) is reused
VERSION_TIMEOUT = 5.0     # seconds before the version probe's process group is killed
OUTPUT_CAP = 200          # bytes of probe output that are parsed at all (the rest is discarded)
EXTRA_DIRS = ("~/.local/bin", "~/.npm-global/bin")
RUNTIMES = {"node", "nodejs", "bun", "deno"}
# Never count these processes (our own version probe, help screens).
DEFAULT_IGNORE = {"--version", "-version", "-v", "-V", "--help", "-h"}
STATUSES = ("working", "idle", "offline", "unknown")
# The version probe's environment: copied from ours only when set (HOME: config lookup of node CLIs,
# LANG/LC_ALL: output encoding, TMPDIR: scratch files), PATH rebuilt by search_path(), plus fixed values.
# Nothing else is ever inherited, so the API token and every other .env value stay in this process.
PROBE_ENV_PASS = ("HOME", "LANG", "LC_ALL", "TMPDIR")
PROBE_ENV_FIXED = {"TERM": "dumb", "NO_COLOR": "1", "CI": "1"}
PROBE_ENV_KEYS = frozenset((*PROBE_ENV_PASS, "PATH", *PROBE_ENV_FIXED))

_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_VERSION = re.compile(r"(?<![\w.])v?(\d+\.\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.]+)?)(?![\w])")
_vlock = threading.Lock()
_vcache: dict = {}        # (path, mtime_ns, args) -> (monotonic time, version | None)
_klocks: dict = {}        # same key -> lock held while that key is being probed


# ------------------------------------------------------------------ install + version
def search_path(path_env: str | None = None) -> str:
    """PATH used for lookups and for the probe: ours (or `path_env`) plus the user install dirs."""
    dirs = (path_env if path_env is not None else os.environ.get("PATH", "")).split(os.pathsep)
    dirs += [os.path.expanduser(d) for d in EXTRA_DIRS]
    return os.pathsep.join(dict.fromkeys(d for d in dirs if d))


def probe_env(source=None) -> dict[str, str]:
    """Allowlisted environment of the version probe (see PROBE_ENV_*). `source` defaults to os.environ."""
    src = os.environ if source is None else source
    env = {k: src[k] for k in PROBE_ENV_PASS if src.get(k)}
    env["PATH"] = search_path(src.get("PATH", ""))
    env.update(PROBE_ENV_FIXED)
    return env


def resolve_bin(binv: str, path_env: str | None = None) -> str | None:
    """Absolute path of an executable file for `bin`, or None (not installed)."""
    if "/" in binv or binv.startswith("~"):
        p = os.path.expanduser(binv)
        return p if os.path.isabs(p) and os.path.isfile(p) and os.access(p, os.X_OK) else None
    return shutil.which(binv, path=search_path(path_env))


def parse_version(text: str) -> str | None:
    """First version-looking token of the first lines (`opencode v2.3.2` -> 2.3.2), else None.
    Raw output is never returned, so a noisy or unexpected banner can't leak anything."""
    for line in _ANSI.sub("", text).splitlines()[:4]:
        m = _VERSION.search(line)
        if m:
            return m.group(1)[:40]
    return None


def run_version(path: str, args: list[str], timeout: float | None = None) -> str | None:
    """Run `<path> <args>` (no shell, own process group, stdin closed, allowlisted env only);
    kill the group on timeout."""
    timeout = VERSION_TIMEOUT if timeout is None else timeout
    env = probe_env()
    try:
        p = subprocess.Popen([path, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, start_new_session=True, close_fds=True, env=env)
    except OSError:
        return None
    try:
        out, _ = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            p.communicate(timeout=1)
        except subprocess.TimeoutExpired:  # a grandchild escaped the group and holds the pipe
            p.kill()
        return None
    return parse_version(out[:OUTPUT_CAP].decode("utf-8", "replace"))


def version_of(path: str, args: list[str], now: float | None = None,
               runner=None) -> str | None:
    """Cached version probe; the cache key includes the file's mtime, so an upgrade is seen at once."""
    runner = runner or run_version
    try:
        mtime = os.stat(path).st_mtime_ns
    except OSError:
        return None
    key = (path, mtime, tuple(args))
    with _vlock:                       # one probe per key at a time; other keys probe in parallel
        klock = _klocks.setdefault(key, threading.Lock())
    with klock:
        now = time.monotonic() if now is None else now
        hit = _vcache.get(key)
        if hit and now - hit[0] < VERSION_TTL:
            return hit[1]
        ver = runner(path, args)
        with _vlock:
            if len(_vcache) > 64:
                _vcache.clear()
                _klocks.clear()
            _vcache[key] = (now, ver)
        return ver


def clear_cache() -> None:
    with _vlock:
        _vcache.clear()
        _klocks.clear()


# ------------------------------------------------------------------ process scan
def _prog(p: str) -> str:
    b = os.path.basename(p)
    return b[:-4] if b.lower().endswith(".exe") else b


def matches(argv: list[str], names: list[str], ignore: list[str] | None = None,
            real: str | None = None, _rp: dict | None = None) -> bool:
    """True when the process *program* is the engine: argv[0] (or the script behind a node/bun
    runtime) has a basename in `names`, contains a `names` entry that has a "/" (path substring,
    e.g. "node_modules/some-cli/"), or is an absolute path whose realpath equals `real` (the resolved
    engine binary, which catches every npm alias symlink without matching generic basenames).
    Shells that merely mention the engine (`bash -c 'x ...'`) never match, and processes with an
    ignored argument (version probe, --help, ...) don't count."""
    if not argv:
        return False
    base = {n for n in names if "/" not in n}
    subs = [n for n in names if "/" in n]
    rp = _rp if _rp is not None else {}

    def hit(p: str) -> bool:
        if _prog(p) in base or any(s in p for s in subs):
            return True
        if real and os.path.isabs(p):
            if p not in rp:
                rp[p] = os.path.realpath(p)
            return rp[p] == real
        return False

    if hit(argv[0]):
        args = argv[1:]
    elif _prog(argv[0]) in RUNTIMES:
        i = next((k for k in range(1, len(argv)) if not argv[k].startswith("-")), None)
        if i is None or not hit(argv[i]):
            return False
        args = argv[i + 1:]
    else:
        return False
    skip = DEFAULT_IGNORE | set(ignore or ())
    return not any(a in skip for a in args)


def read_procs(proc_root: Path = Path("/proc")) -> list[tuple[int, list[str]]] | None:
    """[(pid, argv)] for every readable process, or None when proc_root itself is unreadable."""
    try:
        entries = [e for e in os.listdir(proc_root) if e.isdigit()]
    except OSError:
        return None
    out = []
    for pid in entries:
        try:
            raw = (Path(proc_root) / pid / "cmdline").read_bytes()
        except OSError:
            continue  # exited or not ours to read
        out.append((int(pid), [a.decode("utf-8", "replace") for a in raw.split(b"\0") if a]))
    return out


def _scan(e: dict, procs: list, path: str | None = None, rp: dict | None = None) -> tuple[str, list[int], str, str]:
    """(status-if-installed, pids, detail, detail_code) for one engine from a pre-read process list.
    `detail` is English for API readers; the UI localizes `detail_code` (+ process_count) instead.
    Builtins reuse the existing scanners' classifiers (claude_tool.py / opencode.py), not a copy."""
    if e["builtin"] == "claude":
        pids = sorted(p for p, a in procs if claude_tool._is_claude_print(a))
        if pids:
            return "working", pids, f"{len(pids)} live `claude -p` process(es)", "claude_working"
        return "idle", pids, "installed, no `claude -p` process", "claude_idle"
    if e["builtin"] == "opencode":
        kinds = [(p, opencode._classify(a)) for p, a in procs]
        working = sorted(p for p, k in kinds if k == "working")
        standby = sorted(p for p, k in kinds if k == "standby")
        if working:
            return ("working", sorted(working + standby), f"{len(working)} `opencode run|agent` process(es)",
                    "opencode_working")
        if standby:
            return ("idle", standby, f"standby: {len(standby)} OpenCode process(es) (serve/pty/tui), no run",
                    "opencode_standby")
        return "idle", [], "installed, no OpenCode process", "opencode_idle"
    real = os.path.realpath(path) if path else None
    pids = sorted(p for p, a in procs if matches(a, e["process_match"], e["process_ignore"], real, rp))
    if pids:
        return "working", pids, f"{len(pids)} live process(es)", "working"
    return "idle", pids, "installed, no running process", "idle"


# ------------------------------------------------------------------ public functions
def detect(configs: list[dict], proc_root: Path = Path("/proc"), path_env: str | None = None,
           runner=None, probe: bool = True) -> list[dict]:
    """Full engine records (authenticated API). Order = config order.

    probe=False (public feed): runs nothing and reads no version at all (version stays None, the public
    payload doesn't carry it); install state and the /proc scan only."""
    procs = read_procs(proc_root)
    paths = [resolve_bin(e["bin"], path_env) for e in configs]
    versions: dict[int, str | None] = {}
    if probe:
        # Probe versions in parallel: a cold cache costs one VERSION_TIMEOUT at most, not one per engine.
        jobs = [threading.Thread(target=lambda i=i, p=p: versions.__setitem__(
            i, version_of(p, configs[i]["version_args"], runner=runner)), daemon=True)
            for i, p in enumerate(paths) if p is not None]
        for j in jobs:
            j.start()
        for j in jobs:
            j.join(VERSION_TIMEOUT + 3)
    rp: dict = {}
    out = []
    for i, e in enumerate(configs):
        path = paths[i]
        rec = {
            "id": e["id"], "name": e["name"], "kind": "cli_engine", "builtin": e["builtin"],
            "installed": path is not None, "version": None, "status": "offline",
            "detail": f"`{e['bin']}` not found or not executable", "detail_code": "not_installed",
            "process_count": 0, "pids": [],
            "bin_path": path, "color": e["color"], "glyph": e["glyph"], "shape": e["shape"],
        }
        if path is not None:
            rec["version"] = versions.get(i)
            if procs is None:
                rec.update(status="unknown", detail=f"{proc_root} unreadable", detail_code="proc_unreadable")
            else:
                st, pids, detail, code = _scan(e, procs, path, rp)
                rec.update(status=st, pids=pids, process_count=len(pids), detail=detail, detail_code=code)
        out.append(rec)
    return out


def engines() -> list[dict]:
    return detect(team.load_team()["cli_engines"])
