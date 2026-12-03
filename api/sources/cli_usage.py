"""Token usage of the CLI coding engines (Claude Code, OpenCode, Command Code, Antigravity) + OpenClaw card.

Reads each engine's LOCAL usage files read-only and returns aggregates only. Never returned: message text,
titles, absolute paths, cwd, project folder names, session ids, account uuids, full emails, secrets.
SQLite sources are opened `mode=ro` + `PRAGMA query_only` + an authorizer that allows reading only the
tables (and for Antigravity only the columns) listed below, so tables holding credentials can't be read.
Parsed files are cached per (path, size, mtime_ns); see get_cli_usage().

Hardening (security review t_8e7d1ef2): a usage_source path must resolve inside HOME and inside the kind's
ALLOWED_ROOTS, otherwise the default path is used; symlinked files/dirs are never followed; enumeration stops
at the time budget or after MAX_FILES*4 candidates; numbers go through api.sources.sanitize (finite, capped,
timestamps 2000..now+1 day) and model/provider/account strings through its validators; one engine failing
(including OverflowError) yields a read_error card instead of failing the endpoint.
"""
import datetime as dt
import bisect
import json
import os
import re
import sqlite3
import threading
import time
import urllib.parse
from pathlib import Path

from api.sources import sanitize

MAX_FILES = 500                      # newest jsonl files parsed per engine
MAX_SCAN = MAX_FILES * 4             # candidate files enumerated per engine before giving up (truncated=true)
MAX_LINE_BYTES = 4 * 1024 * 1024     # longer jsonl lines are skipped before json.loads (skipped_lines)
MAX_FILE_BYTES = 64 * 1024 * 1024    # larger files are skipped (truncated=true)
TIME_BUDGET_S = 10.0                 # total parse budget per call (truncated=true when hit)
OPENCODE_ROW_LIMIT = 50000
AGY_LOG_BYTES = 2 * 1024 * 1024      # tail of each Antigravity log read for the model id
AGY_LOG_FILES = 20                   # stop after this many logs that mention a model
AGY_LOG_SCAN_MAX = 200               # newest NON-/usage logs looked at (recent logs often carry no model line)
AGY_LOG_TOTAL_BYTES = 16 * 1024 * 1024
AGY_LOG_CONSIDER_MAX = 2000          # newest *.log entries classified at all (bounds the /usage-log filter)
AGY_USAGE_LOG_MAX = 128 * 1024       # only logs up to this size can be a headless /usage run (they are ~10-40 KB)
AGY_CLASSIFY_BYTES = 32 * 1024 * 1024  # read budget of the /usage-log filter per scan (cached results are free)
AGY_COMPANION_S = 10                 # `agy --version` log written <= this many seconds before a /usage log
JSON_FILE_MAX = 32 * 1024 * 1024     # ~/.claude.json, settings, openclaw.json

DEFAULT_PATHS = {
    "claude_code": "~/.claude/projects",
    "opencode": "~/.local/share/opencode/opencode.db",
    "commandcode": "~/.commandcode/projects",
    "antigravity": "~/.gemini/antigravity-cli",
}
# usage_source.path (custom or default) must resolve to one of these roots of its kind (and inside HOME).
ALLOWED_ROOTS = {
    "claude_code": ("~/.claude",),
    "opencode": ("~/.local/share/opencode", "~/.local/state/opencode"),
    "commandcode": ("~/.commandcode",),
    "antigravity": ("~/.gemini/antigravity-cli",),
}
SOURCE_SUFFIX = {"claude_code": "/**/*.jsonl", "opencode": "", "commandcode": "/*/*.jsonl",
                 "antigravity": "/conversation_summaries.db"}
COST_KIND = {"claude_code": "estimate", "opencode": "reported", "commandcode": "reported", "antigravity": None}
OPENCODE_TABLES = ("session_message", "session_v2")
AGY_TABLES = ("conversation_summaries",)
AGY_COLUMNS = ("conversation_id", "step_count", "last_modified_time")
OPENCLAW = {"id": "openclaw", "name": "OpenClaw", "color": {"dark": "#EF4444", "light": "#B91C1C"},
            "glyph": "OC", "shape": "box"}
_AGY_MODEL = re.compile(r"\bmodel[\"'=: ]{1,4}([a-z][a-z0-9.\-]{3,60})")
_AGY_MODEL_SKIP = {"override", "resolved"}
# Headless print-mode run of the /usage slash command (written by `hermes usage --provider antigravity-oauth`).
_AGY_USAGE_MARK = re.compile(rb"Print mode: running slash command /usage\b")
_AGY_LOG_NAME = re.compile(r"^cli-(\d{8}_\d{6})\.log$")
_agy_usage_cache: dict = {}          # (path, size, mtime_ns) -> is a /usage log
COUNTERS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")

_lock = threading.Lock()
_fcache: dict = {}   # (parser name, path) -> (stat key, parsed result)


class _Budget(Exception):
    """Time budget exhausted mid-file; the partial file is not cached."""


def mask_email(email) -> str | None:
    """alice@example.com -> a***@example.com (None for anything that isn't a plain email <= 120 chars)."""
    if sanitize.email(email) is None:
        return None
    local, domain = email.split("@")
    return f"{local[0]}***@{domain}"


def _expand(p: str, home: Path) -> Path:
    return home / p[2:] if p.startswith("~/") else Path(p)


def contained_source(kind: str, p, home: Path) -> Path | None:
    """Resolved usage path when it stays inside HOME and inside one of ALLOWED_ROOTS[kind] after resolving
    symlinks and "..", else None (relative paths, "/", other folders, links pointing out of the root)."""
    roots = ALLOWED_ROOTS.get(kind)
    if not roots or not isinstance(p, str) or not p or "\0" in p or not (p.startswith("~/") or p.startswith("/")):
        return None
    try:
        home_r = Path(home).resolve()
        target = _expand(p, Path(home)).resolve()
        allowed = [_expand(r, Path(home)).resolve() for r in roots]
    except (OSError, RuntimeError, ValueError):
        return None
    if not target.is_relative_to(home_r) or target == home_r:
        return None
    return target if any(target.is_relative_to(r) and r.is_relative_to(home_r) for r in allowed) else None


def _display(p: str) -> str:
    """Path shown to the UI: the generic "~/..." form only, never an absolute path."""
    return p if p.startswith("~/") else "(custom path)"


def _stat_key(*paths: Path):
    out = []
    for p in paths:
        try:
            st = p.stat()
            out.append((st.st_size, st.st_mtime_ns))
        except OSError:
            out.append(None)
    return tuple(out)


def _cached(name: str, path: Path, key, fn):
    """fn(path) once per (path, size, mtime_ns); _Budget/OSError propagate and are not cached."""
    ck = (name, str(path))
    with _lock:
        hit = _fcache.get(ck)
    if hit and hit[0] == key:
        return hit[1]
    res = fn(path)
    with _lock:
        if len(_fcache) > 4096:
            _fcache.clear()
        _fcache[ck] = (key, res)
    return res


def clear_cache() -> None:
    with _lock:
        _fcache.clear()


def _ts(v) -> float | None:
    """ISO string (Z / +00:00, ns precision allowed) or epoch s/ms -> epoch seconds within
    2000-01-01 .. now + 1 day; NaN/Infinity/overflow/out-of-range -> None."""
    f = sanitize.real(v)
    if f is not None:
        return sanitize.epoch(f / 1000.0 if f > 1e11 else f)
    if not isinstance(v, str) or not v or len(v) > 64:
        return None
    s = v.strip().replace(" ", "T", 1).replace("Z", "+00:00")
    m = re.match(r"^(.*T\d\d:\d\d:\d\d)(\.\d+)?(.*)$", s)
    if m and m.group(2):
        s = m.group(1) + m.group(2)[:7] + m.group(3)   # fromisoformat takes <= 6 fraction digits
    try:
        d = dt.datetime.fromisoformat(s)
        if d.tzinfo is None:
            d = d.replace(tzinfo=dt.timezone.utc)
        return sanitize.epoch(d.timestamp())
    except (ValueError, OverflowError):
        return None


_int = sanitize.count     # finite, > 0, <= 10^12, else 0
_num = sanitize.money     # finite, >= 0, <= 10^9, else None
_model = sanitize.ident   # ^[A-Za-z0-9._:/@*+-]{1,80}$, else None


def _read_json(path: Path) -> dict | None:
    try:
        if path.stat().st_size > JSON_FILE_MAX:
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _lines(path: Path, needles: tuple, deadline: float):
    """Lines of a jsonl file that contain one of `needles` (cheap prefilter before json.loads). A line longer
    than MAX_LINE_BYTES is never held in memory whole: it is drained in chunks and yielded as b"" so the
    parser counts it as a skipped (unparseable) line."""
    with path.open("rb") as f:
        n = 0
        while True:
            raw = f.readline(MAX_LINE_BYTES + 1)
            if not raw:
                return
            n += 1
            if n % 2000 == 0 and time.monotonic() > deadline:
                raise _Budget()
            if len(raw) > MAX_LINE_BYTES:
                while raw and not raw.endswith(b"\n"):       # drain the rest of the oversized line
                    raw = f.readline(MAX_LINE_BYTES)
                    if time.monotonic() > deadline:
                        raise _Budget()
                yield b""
            elif any(x in raw for x in needles):
                yield raw


def _msg(ts, model, provider, inp, out, cr, cw, cost, session) -> dict:
    return {"ts": ts, "model": model, "provider": provider, "input_tokens": inp, "output_tokens": out,
            "cache_read_tokens": cr, "cache_write_tokens": cw, "cost": cost, "session": session}


def _parse_claude_file(path: Path, deadline: float) -> dict:
    """{msgs: {message id: rec} (last line wins), costs: {session: max totalCostUSD}, skipped}."""
    msgs, costs, skipped = {}, {}, 0
    for n, raw in enumerate(_lines(path, (b'"usage"', b'"cost-state"'), deadline)):
        try:
            d = json.loads(raw)
        except ValueError:
            skipped += 1
            continue
        if not isinstance(d, dict):
            skipped += 1
            continue
        sid = d.get("sessionId") if isinstance(d.get("sessionId"), str) else None
        if d.get("type") == "cost-state":
            c = _num(d.get("totalCostUSD"))
            if sid and c is not None:
                costs[sid] = max(costs.get(sid, 0.0), c)
            continue
        m = d.get("message")
        if d.get("type") != "assistant" or not isinstance(m, dict) or not isinstance(m.get("usage"), dict):
            continue
        if m.get("model") == "<synthetic>":
            continue
        model = _model(m.get("model"))
        ts = _ts(d.get("timestamp"))
        if ts is None:
            continue
        u = m["usage"]
        mid = m.get("id") if isinstance(m.get("id"), str) else d.get("requestId")
        mid = mid if isinstance(mid, str) else f"{path.name}:{n}"
        msgs[mid] = _msg(ts, model, "anthropic", _int(u.get("input_tokens")), _int(u.get("output_tokens")),
                         _int(u.get("cache_read_input_tokens")), _int(u.get("cache_creation_input_tokens")),
                         None, sid)
    return {"msgs": msgs, "costs": costs, "skipped": skipped}


def _parse_commandcode_file(path: Path, deadline: float) -> dict:
    """{msgs: {key: rec}, skipped}; the session is the file (its name is never returned)."""
    msgs, skipped = {}, 0
    for n, raw in enumerate(_lines(path, (b'"usage"',), deadline)):
        try:
            d = json.loads(raw)
        except ValueError:
            skipped += 1
            continue
        u = d.get("usage") if isinstance(d, dict) else None
        if not isinstance(u, dict):
            continue
        ts = _ts(d.get("timestamp"))
        if ts is None:
            continue
        model = _model(d.get("model"))
        provider = _model(model.split("/", 1)[0]) if model and "/" in model else None
        key = d.get("id") if isinstance(d.get("id"), str) else f"{path}:{n}"
        msgs[key] = _msg(ts, model, provider, _int(u.get("inputTokens")), _int(u.get("outputTokens")),
                         _int(u.get("cacheReadTokens")), _int(u.get("cacheWriteTokens")),
                         _num(u.get("costUsd")), str(path))
    return {"msgs": msgs, "skipped": skipped}


def _authorizer(tables: tuple, columns: tuple | None):
    """Allow SELECT/functions and SQLITE_READ of `tables` (and `columns`) only; everything else is denied."""
    def auth(action, a1, a2, _db, _trigger):
        if action == sqlite3.SQLITE_READ:
            if a1 not in tables or (columns is not None and a2 not in columns):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        if action in (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_FUNCTION):
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY
    return auth


def _open_ro(path: Path, tables: tuple, columns: tuple | None = None) -> sqlite3.Connection:
    """Read-only connection (mode=ro + query_only) restricted by the table/column authorizer."""
    uri = "file:" + urllib.parse.quote(str(path)) + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=2.0, check_same_thread=False)
    try:
        con.execute("PRAGMA query_only = ON")
        con.set_authorizer(_authorizer(tables, columns))
    except sqlite3.Error:
        con.close()
        raise
    return con


def _parse_opencode_db(path: Path) -> dict:
    """Assistant rows of session_message -> {msgs, skipped}."""
    msgs, skipped = {}, 0
    con = _open_ro(path, OPENCODE_TABLES)
    try:
        rows = con.execute("SELECT id, session_id, time_created, data FROM session_message "
                           "WHERE type = 'assistant' ORDER BY time_created DESC LIMIT ?",
                           (OPENCODE_ROW_LIMIT,)).fetchall()
    finally:
        con.close()
    for rid, sid, created, data in rows:
        try:
            d = json.loads(data) if isinstance(data, (str, bytes)) else None
        except ValueError:
            d = None
        if not isinstance(d, dict):
            skipped += 1
            continue
        tok = d.get("tokens") if isinstance(d.get("tokens"), dict) else {}
        cache = tok.get("cache") if isinstance(tok.get("cache"), dict) else {}
        m = d.get("model") if isinstance(d.get("model"), dict) else {}
        model = m.get("id") or d.get("modelID")
        provider = m.get("providerID") or d.get("providerID")
        t = d.get("time") if isinstance(d.get("time"), dict) else {}
        ts = _ts(created) or _ts(t.get("created"))
        if ts is None:
            skipped += 1
            continue
        # reasoning tokens are billed as output, so they count as output here
        msgs[str(rid)] = _msg(ts, _model(model), _model(provider),
                              _int(tok.get("input")), _int(tok.get("output")) + _int(tok.get("reasoning")),
                              _int(cache.get("read")), _int(cache.get("write")), _num(d.get("cost")),
                              str(sid))
    return {"msgs": msgs, "skipped": skipped}


def _parse_agy_db(path: Path) -> dict:
    """{convs: [(ts, steps)]} from conversation_summaries (id/step_count/last_modified_time only)."""
    con = _open_ro(path, AGY_TABLES, AGY_COLUMNS)
    try:
        rows = con.execute("SELECT conversation_id, step_count, last_modified_time "
                           "FROM conversation_summaries LIMIT 50000").fetchall()
    finally:
        con.close()
    return {"convs": [(_ts(lm), _int(steps)) for _cid, steps, lm in rows]}


def _agy_log_ts(name: str) -> float | None:
    """cli-YYYYMMDD_HHMMSS.log -> epoch seconds (local time), else None."""
    m = _AGY_LOG_NAME.match(name)
    if not m:
        return None
    try:
        return time.mktime(time.strptime(m.group(1), "%Y%m%d_%H%M%S"))
    except (ValueError, OverflowError):
        return None


def _agy_is_usage_log(path: Path, size: int, mtime_ns: int) -> bool:
    """True when the log was written by a headless `agy -p /usage` run (the Token Monitor's own account-limit
    fetch through `hermes usage --provider antigravity-oauth`). Such a log never carries the model in use, so it is
    skipped and does not count towards AGY_LOG_SCAN_MAX (rev3 N1). Only small logs are classified (a /usage
    run is ~10-40 KB); the answer is cached per (path, size, mtime)."""
    if size > AGY_USAGE_LOG_MAX:
        return False
    key = (str(path), size, mtime_ns)
    hit = _agy_usage_cache.get(key)
    if hit is not None:
        return hit
    try:
        with path.open("rb") as f:
            is_usage = _AGY_USAGE_MARK.search(f.read(AGY_USAGE_LOG_MAX)) is not None
    except OSError:
        return False
    if len(_agy_usage_cache) > 4096:
        _agy_usage_cache.clear()
    _agy_usage_cache[key] = is_usage
    return is_usage


def _agy_models(logdir: Path) -> tuple[str | None, list[str]]:
    """Model ids from the newest Antigravity logs (regex tokens only, tail of each file). Symlinked log
    dirs/files are skipped (R4). Logs of headless `/usage` runs, and the `agy --version` log hermes writes
    seconds before each of them, are ignored so dashboard polling never hides the real model (rev3 N1)."""
    if logdir.is_symlink() or not logdir.is_dir():
        return None, []
    try:
        with os.scandir(logdir) as it:
            ents = []
            for e in it:
                if e.name.endswith(".log") and not e.is_symlink() and e.is_file(follow_symlinks=False):
                    st = e.stat(follow_symlinks=False)
                    ents.append((st.st_mtime, st.st_size, st.st_mtime_ns, e.name, Path(e.path)))
        ents.sort(key=lambda x: x[0], reverse=True)
        ents = ents[:AGY_LOG_CONSIDER_MAX]
    except OSError:
        return None, []
    usage_ts, files, budget = [], [], AGY_CLASSIFY_BYTES
    for mtime, size, mtime_ns, name, p in ents:
        is_usage = budget > 0 and _agy_is_usage_log(p, size, mtime_ns)
        budget -= min(size, AGY_USAGE_LOG_MAX)
        if is_usage:
            usage_ts.append(_agy_log_ts(name) or mtime)
            continue
        files.append((name, mtime, size, p))
    usage_ts.sort()

    def companion(name: str, mtime: float, size: int) -> bool:
        """Small log started <= AGY_COMPANION_S before a /usage log = that call's `agy --version` pre-step."""
        t = _agy_log_ts(name) or mtime
        i = bisect.bisect_left(usage_ts, t)
        return size <= AGY_USAGE_LOG_MAX and i < len(usage_ts) and usage_ts[i] - t <= AGY_COMPANION_S

    files = [p for name, mtime, size, p in files if not companion(name, mtime, size)][:AGY_LOG_SCAN_MAX]
    counts: dict = {}
    active, hits, budget = None, 0, AGY_LOG_TOTAL_BYTES
    for p in files:
        if hits >= AGY_LOG_FILES or budget <= 0:
            break
        try:
            with p.open("rb") as f:
                size = f.seek(0, os.SEEK_END)
                f.seek(max(0, size - AGY_LOG_BYTES))
                text = f.read(min(AGY_LOG_BYTES, budget)).decode("utf-8", "replace")
        except OSError:
            continue
        budget -= len(text)
        found = [m for m in _AGY_MODEL.findall(text)
                 if m not in _AGY_MODEL_SKIP and (re.search(r"\d", m) or "-" in m) and _model(m)]
        hits += bool(found)
        for m in found:
            counts[m] = counts.get(m, 0) + 1
        if active is None and found:
            active = found[-1]        # newest file's last mention = the model in use
    others = sorted((m for m in counts if m != active), key=lambda m: -counts[m])
    return active, others


def _enum_jsonl(root: Path, recursive: bool, start_ts: float, deadline: float) -> tuple[list, bool]:
    """[(mtime_ns, size, path)] of regular *.jsonl files touched since start_ts: anywhere under root
    (recursive) or exactly root/*/*.jsonl. Symlinked files and dirs are never followed (R4). Stops at the
    deadline or after MAX_SCAN candidates -> (found, truncated)."""
    found, stack, seen, visited = [], [(str(root), 0)], 0, 0
    while stack:
        d, depth = stack.pop()
        if time.monotonic() > deadline:
            return found, True
        try:
            with os.scandir(d) as it:
                for e in it:
                    visited += 1
                    if visited % 256 == 0 and time.monotonic() > deadline:
                        return found, True
                    if e.is_symlink():
                        continue
                    if e.is_dir(follow_symlinks=False):
                        if recursive or depth == 0:
                            stack.append((e.path, depth + 1))
                        continue
                    if not e.name.endswith(".jsonl") or not (recursive or depth == 1) \
                            or not e.is_file(follow_symlinks=False):
                        continue
                    seen += 1
                    if seen > MAX_SCAN:
                        return found, True
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if st.st_mtime >= start_ts:
                        found.append((st.st_mtime_ns, st.st_size, Path(e.path)))
        except OSError:
            continue
    return found, False


def _jsonl_files(root: Path, pattern: str, parser, name: str, start_ts: float, deadline: float):
    """Parse the newest jsonl files touched since start_ts -> (results oldest-first, truncated)."""
    found, truncated = _enum_jsonl(root, pattern.startswith("**"), start_ts, deadline)
    found.sort(key=lambda x: x[0], reverse=True)
    truncated = truncated or len(found) > MAX_FILES
    results = []
    for mtime_ns, size, p in found[:MAX_FILES]:
        if size > MAX_FILE_BYTES:
            truncated = True
            continue
        if time.monotonic() > deadline:
            truncated = True
            break
        try:
            results.append(_cached(name, p, ((size, mtime_ns),), lambda q: parser(q, deadline)))
        except _Budget:
            truncated = True
            break
        except OSError:
            continue
    results.reverse()                      # oldest first: a newer file's copy of a message wins
    return results, truncated


def _collect_claude(root: Path, home: Path, start_ts: float, deadline: float) -> dict:
    if not root.is_dir():
        return {"reason_code": "not_found"}
    results, truncated = _jsonl_files(root, "**/*.jsonl", _parse_claude_file, "claude", start_ts, deadline)
    msgs, costs = {}, {}
    for r in results:
        msgs.update(r["msgs"])
        for sid, c in r["costs"].items():
            costs[sid] = max(costs.get(sid, 0.0), c)
    settings = _read_json(home / ".claude" / "settings.json") or {}
    env = settings.get("env") if isinstance(settings.get("env"), dict) else {}
    model = settings.get("model") or env.get("ANTHROPIC_MODEL")
    oauth = (_read_json(home / ".claude.json") or {}).get("oauthAccount")
    account = None
    if isinstance(oauth, dict):
        account = {"plan": _model(oauth.get("organizationType"), 40), "billing": _model(oauth.get("billingType"), 40),
                   "seat_tier": _model(oauth.get("seatTier"), 40), "org": sanitize.name(oauth.get("organizationName")),
                   "email_masked": mask_email(oauth.get("emailAddress"))}
    return {"msgs": list(msgs.values()), "costs": costs, "truncated": truncated,
            "skipped": sum(r["skipped"] for r in results), "account": account,
            "model": _model(model), "provider": "anthropic"}


def _collect_commandcode(root: Path, home: Path, start_ts: float, deadline: float) -> dict:
    if not root.is_dir():
        return {"reason_code": "not_found"}
    results, truncated = _jsonl_files(root, "*/*.jsonl", _parse_commandcode_file, "commandcode",
                                      start_ts, deadline)
    msgs = {}
    for r in results:
        msgs.update(r["msgs"])
    cfg = _read_json(home / ".commandcode" / "config.json") or {}
    model, provider = cfg.get("model"), cfg.get("provider")
    return {"msgs": list(msgs.values()), "truncated": truncated, "skipped": sum(r["skipped"] for r in results),
            "model": _model(model), "provider": _model(provider)}


def _collect_opencode(path: Path, home: Path, start_ts: float, deadline: float) -> dict:
    if path.is_symlink() or not path.is_file():
        return {"reason_code": "not_found"}
    wal = path.with_name(path.name + "-wal")      # WAL writes don't touch the main file's mtime
    r = _cached("opencode", path, _stat_key(path, wal), _parse_opencode_db)
    from api.sources import usage   # lazy: keeps this module importable on its own
    om = usage.opencode_model(home / ".local" / "state" / "opencode" / "model.json")
    return {"msgs": list(r["msgs"].values()), "skipped": r["skipped"], "model": _model(om.get("model")),
            "provider": _model(om.get("provider")),
            "truncated": len(r["msgs"]) + r["skipped"] >= OPENCODE_ROW_LIMIT}


def _collect_antigravity(root: Path, home: Path, start_ts: float, deadline: float) -> dict:
    db = root / "conversation_summaries.db"
    if db.is_symlink() or not db.is_file():
        return {"reason_code": "not_found"}
    wal = db.with_name(db.name + "-wal")
    r = _cached("antigravity", db, _stat_key(db, wal), _parse_agy_db)
    convs = [(ts, steps) for ts, steps in r["convs"] if ts is not None and ts >= start_ts]
    model, others = _agy_models(root / "log")
    last = max((ts for ts, _ in r["convs"] if ts is not None), default=None)
    return {"msgs": [], "tokens_available": False, "reason_code": "no_token_data", "model": model,
            "provider": "google", "models": others, "last_ts": last,
            "activity": {"conversations": len(convs), "steps": sum(s for _, s in convs)}}


COLLECTORS = {"claude_code": _collect_claude, "opencode": _collect_opencode,
              "commandcode": _collect_commandcode, "antigravity": _collect_antigravity}
REASONS = {
    "not_found": "Usage data not found on this machine",
    "read_error": "Usage data could not be read",
    "no_usage_source": "No usage source configured for this engine",
    "no_token_data": "This engine stores no token counts locally; activity only",
    "no_usage": "No usage records found",
}


def _zero() -> dict:
    return {"sessions": 0, "messages": 0, "input_tokens": 0, "output_tokens": 0, "total_tokens": 0,
            "cache_read_tokens": 0, "cache_write_tokens": 0, "cost_usd": None}


def _add(acc: dict, m: dict) -> None:
    acc["messages"] += 1
    for k in COUNTERS:
        acc[k] += m[k]
    acc["total_tokens"] += m["input_tokens"] + m["output_tokens"]
    if m["cost"] is not None:
        acc["cost_usd"] = (acc["cost_usd"] or 0.0) + m["cost"]


def _aggregate(msgs: list, start_ts: float, dates: list) -> dict:
    """Window totals, per-day totals (local dates) and per-model rows for one engine's messages."""
    win, daily, models, sessions = _zero(), {d: [0, 0] for d in dates}, {}, set()
    for m in msgs:
        if m["ts"] < start_ts:
            continue
        _add(win, m)
        sessions.add(m["session"])
        day = dt.date.fromtimestamp(m["ts"]).isoformat()
        if day in daily:
            daily[day][0] += m["input_tokens"] + m["output_tokens"]
            daily[day][1] += 1
        row = models.setdefault((m["model"], m["provider"]), _zero())
        _add(row, m)
    win["sessions"] = len(sessions)
    by_model = [{"model": k[0], "provider": k[1], **{x: v[x] for x in v if x != "sessions"}}
                for k, v in models.items()]
    by_model.sort(key=lambda r: -r["total_tokens"])
    return {"window": win, "sessions": sessions, "by_model": by_model,
            "daily": [{"date": d, "total_tokens": t, "messages": n} for d, (t, n) in daily.items()]}


def _kind(cfg: dict) -> str | None:
    us = cfg.get("usage_source")
    if isinstance(us, dict) and us.get("kind") in COLLECTORS:
        return us["kind"]
    return {"claude": "claude_code", "opencode": "opencode"}.get(cfg.get("builtin")) or \
        {"antigravity": "antigravity", "commandcode": "commandcode"}.get(cfg.get("id"))


def _iso(ts: float | None) -> str | None:
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).isoformat().replace("+00:00", "Z") if ts else None


def _card(base: dict, kind: str | None, src: dict, start_ts: float, dates: list) -> dict:
    """One engines[] entry from the identity fields (`base`) and a collector result (`src`)."""
    code = src.get("reason_code")
    available = code not in ("not_found", "read_error", "no_usage_source")
    tokens = available and src.get("tokens_available", True)
    agg = _aggregate(src.get("msgs") or [], start_ts, dates)
    win = agg["window"]
    act = src.get("activity")
    if act:
        win["sessions"] = act["conversations"]
    cost_kind = COST_KIND.get(kind) if tokens else None
    if kind == "claude_code" and tokens:
        known = [c for s, c in (src.get("costs") or {}).items() if s in agg["sessions"]]
        win["cost_usd"] = sum(known) if known else None
    if win["cost_usd"] is None:
        cost_kind = None
    msgs = src.get("msgs") or []
    last = max((m["ts"] for m in msgs), default=src.get("last_ts"))
    seen = [r["model"] for r in agg["by_model"] if r["model"]]
    # No configured model: the window's most-used model (by messages), not the newest message's — a single
    # sub-agent or side call on another model would otherwise be shown as the engine's model.
    top = max((r for r in agg["by_model"] if r["model"]), key=lambda r: r["messages"], default=None)
    model = src.get("model") or (top["model"] if top else None) or \
        (max(msgs, key=lambda m: m["ts"])["model"] if msgs else None)
    models = [m for m in dict.fromkeys(seen + (src.get("models") or [])) if m != model]
    return {**base, "model": model, "provider": src.get("provider"), "models": models,
            "account": src.get("account"), "tokens_available": bool(tokens), "available": available,
            "reason_code": code, "reason": REASONS.get(code), "window": win,
            "cost_kind": cost_kind, "cost_note_code": "claude_cost_estimate" if cost_kind == "estimate" else None,
            "activity": act, "last_used_at": _iso(last),
            "daily": agg["daily"] if tokens else [], "by_model": agg["by_model"],
            "truncated": bool(src.get("truncated")), "skipped_lines": int(src.get("skipped") or 0)}


def _openclaw(home: Path, start_ts: float, dates: list) -> dict | None:
    """Extra card (not a registry engine): model names + version only; openclaw.json holds secrets."""
    cfg = _read_json(home / ".openclaw" / "openclaw.json")
    if cfg is None:
        return None
    agents = cfg.get("agents") if isinstance(cfg.get("agents"), dict) else {}
    defaults = agents.get("defaults") if isinstance(agents.get("defaults"), dict) else {}
    model = defaults.get("model")
    if isinstance(model, dict):
        model = model.get("primary")
    keys = list(defaults["models"]) if isinstance(defaults.get("models"), dict) else []
    meta = cfg.get("meta") if isinstance(cfg.get("meta"), dict) else {}
    ver = meta.get("lastTouchedVersion")
    sessions = [p for p in (home / ".openclaw" / "agents").glob("*/sessions/*.jsonl")
                if ".deleted." not in p.name and not p.is_symlink()][:100000]
    src = {"tokens_available": False, "reason_code": "no_usage", "model": _model(model),
           "models": [k for k in keys if _model(k)][:20]}
    base = {"id": OPENCLAW["id"], "name": OPENCLAW["name"], "color": OPENCLAW["color"],
            "glyph": OPENCLAW["glyph"], "shape": OPENCLAW["shape"], "builtin": None, "registry": False,
            "installed": True, "version": _model(ver, 40), "status": "unknown",
            "detail_code": "not_registered", "source": "~/.openclaw/agents/*/sessions/*.jsonl"}
    card = _card(base, None, src, start_ts, dates)
    card["activity"] = {"conversations": len(sessions), "steps": None} if sessions else None
    return card


_ENGINE_ERRORS = (OSError, sqlite3.Error, ValueError, KeyError, TypeError, ArithmeticError)


def get_cli_usage(days: int = 30, *, home=None, configs=None, proc_root=None) -> dict:
    """Aggregated local token usage of the configured CLI engines over the last `days` local days."""
    from api.sources import engines, team   # lazy: engines imports team/usage scanners
    home = Path(home) if home is not None else Path.home()
    configs = team.load_team()["cli_engines"] if configs is None else configs
    days = max(1, min(365, int(days)))
    today = dt.date.today()
    dates = [(today - dt.timedelta(days=days - 1 - i)).isoformat() for i in range(days)]
    start_ts = dt.datetime.combine(today - dt.timedelta(days=days - 1), dt.time()).timestamp()
    deadline = time.monotonic() + TIME_BUDGET_S
    recs = engines.detect(configs, proc_root=Path(proc_root) if proc_root else Path("/proc"), probe=False)
    cards = []
    for cfg, rec in zip(configs, recs):
        kind = _kind(cfg)
        us = cfg.get("usage_source") if isinstance(cfg.get("usage_source"), dict) else {}
        spath = (us.get("path") if us.get("kind") == kind else None) or DEFAULT_PATHS.get(kind)
        # S1: custom path outside HOME / the kind's roots -> default path; default outside too -> not_found
        target = contained_source(kind, spath, home) if kind else None
        if kind and target is None and spath != DEFAULT_PATHS.get(kind):
            spath = DEFAULT_PATHS.get(kind)
            target = contained_source(kind, spath, home)
        if kind is None:
            src = {"reason_code": "no_usage_source"}
        elif target is None:
            src = {"reason_code": "not_found"}
        else:
            try:
                src = COLLECTORS[kind](target, home, start_ts, deadline)
            except _ENGINE_ERRORS:
                src = {"reason_code": "read_error"}
        base = {"id": rec["id"], "name": rec["name"], "color": rec["color"], "glyph": rec["glyph"],
                "shape": rec["shape"], "builtin": rec["builtin"], "registry": True,
                "installed": rec["installed"], "version": engines.cached_version(rec["bin_path"], cfg["version_args"]),
                "status": rec["status"], "detail_code": rec["detail_code"],
                "source": _display(spath) + SOURCE_SUFFIX.get(kind, "") if spath else None}
        try:
            cards.append(_card(base, kind, src, start_ts, dates))
        except _ENGINE_ERRORS:         # S2: one broken engine never fails the endpoint
            cards.append(_card(base, kind, {"reason_code": "read_error"}, start_ts, dates))
    try:
        oc = _openclaw(home, start_ts, dates)
    except _ENGINE_ERRORS:
        oc = None
    if oc:
        cards.append(oc)
    return _summary(cards, dates, days)


def _summary(cards: list, dates: list, days: int) -> dict:
    tok = [c for c in cards if c["tokens_available"]]
    totals = {"sessions": sum(c["window"]["sessions"] for c in cards)}
    for k in ("messages", "input_tokens", "output_tokens", "total_tokens") + COUNTERS[2:]:
        totals[k] = sum(c["window"][k] for c in tok)
    costed = [c for c in tok if c["window"]["cost_usd"] is not None]
    totals["cost_usd"] = round(sum(c["window"]["cost_usd"] for c in costed), 6) if costed else None
    totals["cost_engines"] = [c["id"] for c in costed]
    daily = [{"date": d, "total_tokens": sum(c["daily"][i]["total_tokens"] for c in tok),
              "by_engine": {c["id"]: c["daily"][i]["total_tokens"] for c in tok}} for i, d in enumerate(dates)]
    by_model = sorted(({"engine": c["id"], **r} for c in tok for r in c["by_model"]),
                      key=lambda r: -r["total_tokens"])
    now = dt.datetime.now().astimezone()
    return {"generated_at": now.isoformat(timespec="seconds"), "timezone": now.tzname(), "window_days": days,
            "totals": totals, "daily": daily, "by_model": by_model, "engines": cards,
            "source": "local CLI engine usage files (read-only)"}
