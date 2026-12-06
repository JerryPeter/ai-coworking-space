"""Installed CLI coding engines as office "agents" (GET /api/engines). Read-only, no shell.

Which engines (registry()): the built-in catalog (api/sources/engine_catalog.py) of known CLI coding agents,
found by discovery on this host, plus the optional `cli_engines` config (override / pin / hide, validated by
api/sources/team.py). A known CLI shows up by installing it, an unknown one by adding a pinned config entry.

Discovery: catalog command names looked up with shutil.which() on the PATH dirs + EXTRA_DIRS +
cli_discovery.extra_dirs only, each dir checked by safe_dir() (world-writable dirs, dirs under a
world-writable non-sticky ancestor and world-writable binaries are skipped). No shell, no directory
walk, nothing executed. Cached (DISCOVERY_TTL, invalidated when a discovery dir's mtime changes) and
single-flight (_dlock); the public feed (registry(refresh=False)) may refill a cold or expired cache with
this same stat-only scan, but never probes a version and never exposes paths.

Per engine:
  installed  `bin` resolves to an executable file: an absolute or ~/ path, else a PATH lookup
             (plus ~/.local/bin and ~/.npm-global/bin, common user install dirs that a service PATH
             often lacks).
  version    the ONLY execution of an engine: `<bin> --version` (allowlisted args, see team.py), no
             shell, stdin closed, minimal allowlisted environment (probe_env: never the service's
             token or any other variable from .env; telemetry/update checks switched off), cwd =
             HOME (probe_cwd, never the service directory), 5 s watchdog that kills the whole process group,
             at most OUTPUT_CAP bytes ever read from the pipe, child always reaped and pipe closed,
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
import select
import shutil
import signal
import stat
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from api.sources import claude_tool, opencode, team

VERSION_TTL = 600.0       # seconds a probed version (or a failed probe) is reused
# Seconds before the version probe's process group is killed. 10 s, not 5: `commandcode --version` measured
# 6.67 s on a cold module cache under load (normally ~2 s), which showed the version as unknown.
VERSION_TIMEOUT = 10.0
OUTPUT_CAP = 200          # bytes of probe output that are ever read (the probe is killed after that)
EXTRA_DIRS = ("~/.local/bin", "~/.npm-global/bin")
RUNTIMES = {"node", "nodejs", "bun", "deno"}
# Never count these processes (our own version probe, help screens).
DEFAULT_IGNORE = {"--version", "-version", "-v", "-V", "--help", "-h"}
STATUSES = ("working", "idle", "offline", "unknown")
# The version probe's environment: copied from ours only when set (HOME: config lookup of node CLIs,
# LANG/LC_ALL: output encoding, TMPDIR: scratch files), PATH rebuilt by search_path(), plus fixed values.
# Nothing else is ever inherited, so the API token and every other .env value stay in this process.
PROBE_ENV_PASS = ("HOME", "LANG", "LC_ALL", "TMPDIR")
# Telemetry / update-check switches (R-4, documented by each vendor, ignored by the others): a bare
# `commandcode --version` otherwise posts a device fingerprint to its backend; DO_NOT_TRACK=1 is the
# one verified to bring that to zero connections, the rest are defence in depth.
PROBE_ENV_FIXED = {
    "TERM": "dumb", "NO_COLOR": "1", "CI": "1",
    "DO_NOT_TRACK": "1",                                  # commandcode, claude
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",      # claude: autoupdate, telemetry, error reports
    "OPENCODE_DISABLE_AUTOUPDATE": "1",                   # opencode
    "AGY_CLI_DISABLE_AUTO_UPDATE": "true",                # agy
    "CMD_LOCAL_ONLY": "1",                                # commandcode: no backend traffic at all
    "COMMANDCODE_SKIP_UPDATES": "1",                      # commandcode: skip the auto-updater
}                                                         # (https://commandcode.ai/docs/settings)
PROBE_ENV_KEYS = frozenset((*PROBE_ENV_PASS, "PATH", *PROBE_ENV_FIXED))

_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_VERSION = re.compile(r"(?<![\w.])v?(\d+\.\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.]+)?)(?![\w])")
_vlock = threading.Lock()
_vcache: dict = {}        # (path, mtime_ns, args) -> (monotonic time, version | None)
_klocks: dict = {}        # same key -> lock held while that key is being probed
DISCOVERY_TTL = 600.0     # seconds a discovery result is reused (while no discovery dir changed)
_dlock = threading.Lock()
_dcache: dict = {"at": 0.0, "wall": None, "sig": None, "found": None, "skipped": []}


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


def probe_cwd(env: dict[str, str]) -> str:
    """Working directory of the version probe: the probe's HOME, never this service's directory (a CLI
    started inside the dashboard repo would read its git context). "/" when HOME is unset or missing."""
    home = env.get("HOME", "")
    return home if os.path.isabs(home) and os.path.isdir(home) else "/"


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


def _read_capped(fd: int, cap: int, deadline: float) -> tuple[bytes, bool]:
    """Read at most `cap` bytes from `fd` until EOF, the cap, or `deadline` (monotonic).
    Returns (data, timed_out). Never buffers more than `cap` bytes (R-1)."""
    buf = bytearray()
    poller = select.poll()
    poller.register(fd, select.POLLIN | select.POLLHUP | select.POLLERR)
    while len(buf) < cap:
        left = deadline - time.monotonic()
        if left <= 0:
            return bytes(buf), True
        if not poller.poll(left * 1000):
            continue  # loop re-checks the deadline
        chunk = os.read(fd, cap - len(buf))
        if not chunk:  # EOF: every writer (the whole group) closed the pipe
            break
        buf += chunk
    return bytes(buf), False


def _reap(p: subprocess.Popen) -> None:
    """Kill what is left of the probe's process group, close the pipe and reap the child (R-2).
    killpg runs before the reap, while the unreaped leader still holds the pid, so the group id can't
    have been reused by an unrelated process. Also kills background grandchildren of a probe that exited."""
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except OSError:
        pass  # group already gone
    if p.stdout is not None:
        p.stdout.close()
    try:
        p.wait(timeout=1)
    except subprocess.TimeoutExpired:  # uninterruptible (D state): reap it in the background
        threading.Thread(target=p.wait, daemon=True).start()


def run_version(path: str, args: list[str], timeout: float | None = None) -> str | None:
    """Run `<path> <args>` (no shell, own process group, stdin closed, allowlisted env only).
    Reads at most OUTPUT_CAP bytes while the probe runs; on timeout, cap or any error the group is killed,
    the pipe closed and the child reaped (no zombie, no open fd). Timeout -> None."""
    timeout = VERSION_TIMEOUT if timeout is None else timeout
    env = probe_env()
    try:
        p = subprocess.Popen([path, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, start_new_session=True, close_fds=True, env=env,
                             cwd=probe_cwd(env))
    except OSError:
        return None
    try:
        assert p.stdout is not None  # stdout=PIPE
        out, timed_out = _read_capped(p.stdout.fileno(), OUTPUT_CAP, time.monotonic() + timeout)
    except OSError:
        return None
    finally:
        _reap(p)
    if timed_out:
        return None
    return parse_version(out.decode("utf-8", "replace"))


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


def cached_version(path: str | None, args: list[str]) -> str | None:
    """Last probed version for (path, args) from the cache only: ignores the TTL and never runs anything
    (token monitor must not add probes). None when the binary was never probed at its current mtime."""
    if not path:
        return None
    try:
        mtime = os.stat(path).st_mtime_ns
    except OSError:
        return None
    with _vlock:
        hit = _vcache.get((path, mtime, tuple(args)))
    return hit[1] if hit else None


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
        # Only GET /api/engines (authenticated, sync handler -> threadpool) runs this path, so on a cold or
        # expired cache (VERSION_TTL) that one request can wait up to VERSION_TIMEOUT (+3 s join slack).
        # Token monitor and public feed use probe=False / cached_version() and never wait for a probe.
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
            "origin": e.get("origin", "config"),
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


# ------------------------------------------------------------------ discovery
def safe_dir(path: str) -> tuple[str | None, str]:
    """(realpath, "ok") when `path` is a directory fit for discovery, else (None, reason).

    A symlinked dir is judged by its target. Rejected: "relative" (not an absolute path: would depend on
    the cwd), "missing", "not_dir", "world_writable" (the dir itself is writable by anyone, sticky or not),
    "insecure_parent" (an ancestor is world-writable without the sticky bit, so anyone could swap the
    dir). Only os.path.realpath / os.stat; never lists or executes anything."""
    if not os.path.isabs(path):
        return None, "relative"
    real = os.path.realpath(path)
    try:
        st = os.stat(real)
    except OSError:
        return None, "missing"
    if not stat.S_ISDIR(st.st_mode):
        return None, "not_dir"
    if st.st_mode & stat.S_IWOTH:
        return None, "world_writable"
    if not _parents_safe(real):
        return None, "insecure_parent"
    return real, "ok"


def _parents_safe(real: str) -> bool:
    """No ancestor of the (already resolved) path is world-writable without the sticky bit."""
    cur = os.path.dirname(real)
    while True:
        try:
            mode = os.stat(cur).st_mode
        except OSError:
            return False
        if mode & stat.S_IWOTH and not mode & stat.S_ISVTX:
            return False
        parent = os.path.dirname(cur)
        if parent == cur:
            return True
        cur = parent


def _safe_file(path: str) -> bool:
    """The resolved binary is a regular file, not world-writable, and its dir passes safe_dir()."""
    real = os.path.realpath(path)
    try:
        st = os.stat(real)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_mode & stat.S_IWOTH:
        return False
    return safe_dir(os.path.dirname(real))[0] is not None


def discovery_dirs(path_env: str | None = None, extra_dirs=()) -> list[str]:
    """Candidate dirs: search_path() (PATH + EXTRA_DIRS) + cli_discovery.extra_dirs, de-duplicated."""
    dirs = search_path(path_env).split(os.pathsep) + [os.path.expanduser(d) for d in extra_dirs]
    return list(dict.fromkeys(d for d in dirs if d))


def discover(catalog: list[dict], path_env: str | None = None, extra_dirs=(),
             hidden=()) -> tuple[dict[str, str], list[dict]]:
    """({engine id: absolute bin path}, skipped dirs [{"dir", "reason"}]) for the catalog engines found
    on the safe discovery dirs. Per engine the first candidate of `bins` that shutil.which() resolves to a
    file passing _safe_file() wins. No shell, no directory listing, never executes anything."""
    safe, skipped = [], []
    for d in discovery_dirs(path_env, extra_dirs):
        real, reason = safe_dir(d)
        if real is None:
            skipped.append({"dir": d, "reason": reason})
        elif real not in safe:
            safe.append(real)
    joined = os.pathsep.join(safe)
    found: dict[str, str] = {}
    for e in catalog:
        if e["id"] in hidden or not joined:
            continue
        for name in e.get("bins") or ():
            if not name or "/" in name:
                continue
            p = shutil.which(name, path=joined)
            if p and _safe_file(p):
                found[e["id"]] = os.path.abspath(p)
                break
    return found, skipped


def _mtime(d: str) -> int | None:
    try:
        return os.stat(d).st_mtime_ns
    except OSError:
        return None


def _discovered(catalog: list[dict], disc: dict, hidden: set, path_env: str | None,
                now: float | None = None) -> dict[str, str]:
    """Cached discover(). Reused while younger than DISCOVERY_TTL and the signature (every discovery dir's
    mtime, extra_dirs, hidden ids, catalog candidates) is unchanged: installing or removing a CLI changes
    its dir's mtime, so new installs show up without waiting for the TTL. The check and the scan both run
    under _dlock: N concurrent callers on a cold cache (e.g. public /live requests after a restart) trigger
    exactly one discover(), the others wait and reuse its result."""
    now = time.monotonic() if now is None else now
    dirs = discovery_dirs(path_env, disc.get("extra_dirs") or ())
    sig = (tuple((d, _mtime(d)) for d in dirs), tuple(disc.get("extra_dirs") or ()), tuple(sorted(hidden)),
           tuple((e["id"], tuple(e.get("bins") or ())) for e in catalog))
    with _dlock:
        c = _dcache
        if c["found"] is not None and c["sig"] == sig and now - c["at"] < DISCOVERY_TTL:
            return dict(c["found"])
        found, skipped = discover(catalog, path_env, disc.get("extra_dirs") or (), hidden)
        c.update(at=now, wall=time.time(), sig=sig, found=found, skipped=skipped)
        return dict(found)


def clear_discovery_cache() -> None:
    with _dlock:
        _dcache.update(at=0.0, wall=None, sig=None, found=None, skipped=[])


def _final(e: dict, **upd) -> dict:
    """Engine config as detect() consumes it (+ origin); internal config flags dropped."""
    rec = {k: v for k, v in e.items() if k not in ("pinned", "hidden", "bins")}
    rec.update(upd)
    return rec


def registry(team_cfg: dict | None = None, *, refresh: bool = True, path_env: str | None = None,
             proc_root: Path = Path("/proc"), catalog=None) -> list[dict]:
    """Final, validated engine configs (input of detect()), each with origin "config" | "catalog".

      1. `cli_engines` entries (not hidden) in config order: pinned ones always, overrides only when
         discovery found the CLI (bin = the discovered path);
      2. discovered catalog engines that config doesn't list, in catalog order;
      3. builtin used once across the list (a later duplicate becomes a generic engine);
      4. more than team.ENGINE_MAX: config entries are kept first, then discovered engines with a live
         process (one /proc pass, only when over the cap), then the rest in catalog order; the kept ones
         stay in list order.
    Discovered engines always come from _discovered(): the cached result while it is fresh (DISCOVERY_TTL,
    signature unchanged), else one new stat-only discover() (shutil.which + stat/realpath, never runs
    anything), single-flight under _dlock so concurrent callers share one scan. refresh=False (public feed)
    takes the same path, so a cold cache after a restart is filled by the first public request instead of
    showing pinned entries only; it is kept as a parameter for call-site compatibility. Callers on the
    public path must still use detect(..., probe=False) (no version probe) and expose no paths.
    cli_discovery.enabled=false: config entries only (overrides resolve their first catalog command on PATH,
    like a pinned bare command)."""
    t = team_cfg if team_cfg is not None else team.load_team()
    conf = t.get("cli_engines") or []
    disc = t.get("cli_discovery") or {"enabled": True, "extra_dirs": []}
    hidden = {e["id"] for e in conf if e.get("hidden")}
    visible = [e for e in conf if not e.get("hidden")]
    if not disc.get("enabled", True):
        return [_final(e, origin="config") for e in visible]
    cat = team.catalog_engines(catalog)
    found = _discovered(cat, disc, hidden, path_env)     # stat-only, cached, single-flight (any `refresh`)
    out = []
    for e in visible:
        if e.get("pinned", True):
            out.append(_final(e, origin="config"))
        elif e["id"] in found:
            out.append(_final(e, origin="config", bin=found[e["id"]]))
    conf_ids = {e["id"] for e in conf}
    out += [_final(c, bin=found[c["id"]]) for c in cat if c["id"] in found and c["id"] not in conf_ids]
    used: set = set()
    for e in out:
        if e.get("builtin"):
            if e["builtin"] in used:
                e["builtin"] = None
            else:
                used.add(e["builtin"])
    if len(out) > team.ENGINE_MAX:
        procs = read_procs(proc_root) or []
        rp: dict = {}
        cfg_part = [i for i, e in enumerate(out) if e["origin"] == "config"]
        disc_part = [i for i, e in enumerate(out) if e["origin"] != "config"]
        live = [i for i in disc_part if _scan(out[i], procs, out[i]["bin"], rp)[0] == "working"]
        rest = [i for i in disc_part if i not in live]
        keep = set((cfg_part + live + rest)[:team.ENGINE_MAX])
        out = [e for i, e in enumerate(out) if i in keep]
    return out


def discovery_info() -> dict:
    """Discovery state for the authenticated GET /api/engines (bin paths are exposed there anyway)."""
    enabled = (team.load_team().get("cli_discovery") or {}).get("enabled", True)
    with _dlock:
        c = dict(_dcache)
    at = c["wall"]
    return {
        "enabled": bool(enabled),
        "cached_at": datetime.fromtimestamp(at, timezone.utc).replace(microsecond=0).isoformat() if at else None,
        "found": sorted(c["found"] or {}),
        "skipped": [dict(s) for s in c["skipped"]],
    }


def engines() -> list[dict]:
    return detect(registry())
