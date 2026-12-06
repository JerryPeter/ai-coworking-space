"""Account limits per provider for the Token Monitor ("Limit akun"): GET /api/usage/accounts.

Which accounts: providers that hold a Hermes credential (`hermes auth list`) plus providers referenced by
configuration - each Hermes profile's config.yaml (`model.provider` = primary, `fallback_providers[].provider`
= fallback), the CLI engine registry (`account_provider` of each registered engine, see engines.registry(); builtin OpenCode falls back to its
recently used provider in ~/.local/state/opencode/model.json) and OpenClaw's default model ("provider/model").

Limits: `hermes usage --provider <id> --json`, run as an argv list (no shell) with an allowlisted
environment, its own process group and a hard timeout; at most MAX_PARALLEL at once; each provider's
result is cached CACHE_TTL_S behind a per-provider lock, so one slow or failing provider never fails the
others and concurrent polls never double-call. Providers marked `account_usage: false` are not called.

Account names come only from non-secret sources: ~/.claude.json `oauthAccount` (emailAddress,
organizationName, billingType - nothing else) for the Anthropic account, and the credential LABEL printed
by `hermes auth list` (an email for OAuth logins, the env var NAME for API keys). Key values, token files
and conversation data are never read. Email masking: `token_monitor.mask_account_email` (default false).
This module is used by authenticated routes only; nothing here is part of /api/public/* or /live.
"""
import datetime as dt
import json
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from api import config
from api.sources import sanitize
from api.sources.common import list_profiles, resolve_profile_home

CACHE_TTL_S = 120.0        # default per-provider usage snapshot TTL + auth list + discovery (response)
# Per-provider TTL overrides (rev3 N1). `hermes usage --provider antigravity-oauth` runs `agy -p /usage` headless:
# every run writes a new log + implicit/*.pb under ~/.gemini/antigravity-cli and touches cli.log,
# onboarding.json and conversation_summaries.db, so it is polled at most every 30 minutes. A page reload or
# the 120 s UI poll never shortens this; only POST /api/usage/accounts/refresh forces a fetch.
PROVIDER_TTL_S = {"antigravity-oauth": 1800.0}
REFRESH_MIN_S = 300.0      # manual refresh: at most once per 5 minutes per provider (backend-enforced)
COLD_WAIT_S = 25.0         # first-ever build: how long a request waits before answering "refreshing"
CALL_TIMEOUT_S = 20.0      # per `hermes` call; the process group is killed after this
MAX_PARALLEL = 3           # concurrent `hermes usage` calls
OUTPUT_CAP = 256 * 1024    # bytes of a `hermes` call's stdout that are parsed
YAML_MAX = 4 * 1024 * 1024
JSON_MAX = 32 * 1024 * 1024
WARN_PCT = 70.0            # used% at/above -> "warning" (hampir habis)
FULL_PCT = 100.0           # used% at/above -> "exhausted" (habis)
USED_PCT_MAX = 1000.0      # used% above this (or NaN/Infinity) is treated as corrupt -> unknown; else clamped 0..100
RESET_MAX_DAYS = 400       # resets_at must lie within now-1 day .. now+400 days, else null
ENV_PASS = ("HOME", "LANG", "LC_ALL", "TMPDIR")   # copied from our env when set; nothing else is inherited
CATEGORIES = ("session_5h", "rolling", "daily", "weekly", "monthly", "credits", "other")   # also the display order
# Display names of well-known Hermes provider ids (generic vendor names; unknown ids show the id itself).
PROVIDER_LABELS = {
    "anthropic": "Anthropic", "antigravity-oauth": "Antigravity (Google)", "opencode-go": "OpenCode Go",
    "opencode-zen": "OpenCode Zen", "openrouter": "OpenRouter", "nous": "Nous Portal", "nous-api": "Nous Portal",
    "openai": "OpenAI", "openai-codex": "OpenAI Codex", "gemini": "Google Gemini", "commandcode": "Command Code",
    "command-code": "Command Code",
}

_PROVIDER = re.compile(r"^[a-z0-9][a-z0-9._-]{0,47}$")
_ENV_NAME = re.compile(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$")   # must contain "_" (N4); length checked separately
ENV_NAME_MAX = 40
_PLAIN_LABEL = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")
_SECRETISH = re.compile(r"^(sk|pk|rk|key|tok|ghp|gho|xox[a-z]?)[-_]|[0-9a-f]{16,}|[A-Za-z0-9]{24,}", re.I)
_AUTH_HEAD = re.compile(r"^([a-z0-9][a-z0-9._-]{0,47}) \(\d+ credentials?\):\s*$")
_AUTH_ROW = re.compile(r"^\s+#\d+\s+(.+?)\s+([a-z_]{2,20})\s+id=\S+")
_USD = re.compile(r"\$\s?([0-9][0-9,]*(?:\.[0-9]+)?)")

_lock = threading.Lock()              # guards the dicts below
_snap: dict = {}                      # provider -> (monotonic, snapshot, wall-clock epoch of the fetch)
_plocks: dict = {}                    # provider -> lock held while that provider is fetched
_manual: dict = {}                    # provider -> monotonic time of the last accepted manual refresh
_auth: tuple | None = None            # (monotonic, parsed auth list)
_auth_lock = threading.Lock()
_resp: tuple | None = None            # (monotonic, response) of get_accounts()
_resp_cv = threading.Condition()      # guards _resp/_building; notified when a build finishes
_building = False                     # a background (re)build of the response is running
_gen = 0                              # bumped by clear_cache(); a build of an older generation is discarded


def ttl_of(provider: str) -> float:
    return PROVIDER_TTL_S.get(provider, CACHE_TTL_S)


# ------------------------------------------------------------------ running hermes
def hermes_env(source=None) -> dict:
    """Allowlisted environment for `hermes` (the dashboard's API token and .env values never leak in).
    HERMES_HOME = the dashboard's read-only Hermes root, so the CLI reads the same credentials pool."""
    from api.sources.engines import search_path
    src = os.environ if source is None else source
    env = {k: src[k] for k in ENV_PASS if src.get(k)}
    env["PATH"] = search_path(src.get("PATH", ""))
    env.update({"HERMES_HOME": str(config.HERMES_HOME), "PYTHONIOENCODING": "utf-8", "NO_COLOR": "1",
                "TERM": "dumb"})
    return env


def run_hermes(args: list, timeout: float = CALL_TIMEOUT_S) -> tuple:
    """Run `hermes <args>` -> (status, returncode, stdout). status: ok | timeout | overflow | missing | error.
    stdout is read while the process runs and never buffered beyond OUTPUT_CAP (N2, engines._read_capped);
    more output than that -> "overflow" (the process group is killed, nothing is parsed)."""
    from api.sources.engines import _read_capped, _reap, resolve_bin
    env = hermes_env()
    binp = resolve_bin("hermes", env["PATH"])
    if not binp:
        return "missing", None, ""
    home = env.get("HOME", "")
    deadline = time.monotonic() + timeout
    try:
        proc = subprocess.Popen([binp, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=env, start_new_session=True,
                                cwd=home if os.path.isabs(home) and os.path.isdir(home) else "/")
    except OSError:
        return "error", None, ""
    try:
        out, timed_out = _read_capped(proc.stdout.fileno(), OUTPUT_CAP + 1, deadline)  # type: ignore[union-attr]
        if timed_out:
            return "timeout", None, ""
        if len(out) > OUTPUT_CAP:
            return "overflow", None, ""
        # EOF: wait for the leader to exit WITHOUT reaping it (WNOWAIT), so _reap's killpg still targets our group.
        while os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is None:
            if time.monotonic() >= deadline:
                return "timeout", None, ""
            time.sleep(0.02)
    except OSError:
        return "error", None, ""
    finally:
        _reap(proc)   # killpg (also stray grandchildren) + close the pipe + reap
    return "ok", proc.returncode, out.decode("utf-8", "replace")


_runner = run_hermes   # tests swap this for a fake


# ------------------------------------------------------------------ parsers
def safe_label(label) -> tuple:
    """Credential label from `hermes auth list` -> (kind, value) or (None, None). Only an email, an env var
    NAME (API keys) or a short plain identifier is ever returned; anything secret-looking is dropped."""
    if not isinstance(label, str):
        return None, None
    s = label.strip()
    if sanitize.email(s):
        return "email", s
    if _ENV_NAME.match(s) and len(s) <= ENV_NAME_MAX and not _SECRETISH.search(s):
        return "api_key_env", s
    if _PLAIN_LABEL.match(s) and not _SECRETISH.search(s):
        return "credential_label", s
    return None, None


def parse_auth_list(text: str) -> dict:
    """`hermes auth list` text -> {provider: [{"label_kind", "label", "auth_type"}]} (unsafe labels -> None)."""
    out: dict = {}
    cur = None
    for line in (text or "").splitlines():
        m = _AUTH_HEAD.match(line)
        if m:
            cur = m.group(1)
            out.setdefault(cur, [])
            continue
        m = _AUTH_ROW.match(line)
        if m and cur:
            kind, value = safe_label(m.group(1))
            out[cur].append({"label_kind": kind, "label": value, "auth_type": m.group(2)})
    return out


def classify(label: str, detail: str | None = None) -> str:
    """Normalized window category. A 5-hour window is "session_5h", never "daily"."""
    lab, det = (label or "").lower(), (detail or "").lower()
    if re.search(r"\b5\s*h\b|5[- ]hour|\bsession\b", lab):
        return "session_5h"
    if re.search(r"\bweek|\b7\s*d\b|7[- ]day", lab):
        return "weekly"
    if re.search(r"\bmonth|\b30\s*d\b", lab):
        return "monthly"
    if re.search(r"\bdaily\b|\bday\b|\b24\s*h\b", lab) or re.search(r"\bresets daily\b", det):
        return "daily"
    if "rolling" in lab:
        return "rolling"
    if re.search(r"credit|quota|balance", lab):
        return "credits"
    return "other"


def level(used) -> str:
    if used is None:
        return "unknown"
    if used >= FULL_PCT:
        return "exhausted"
    if used >= WARN_PCT:
        return "warning"
    return "ok"


def _iso(v, lo: dt.timedelta | None = None, hi: dt.timedelta = dt.timedelta(days=1)) -> str | None:
    """ISO timestamp inside [now - lo (default: 2000-01-01), now + hi], else None (never raises)."""
    if not isinstance(v, str) or len(v) > 40:
        return None
    try:
        d = dt.datetime.fromisoformat(v.replace("Z", "+00:00"))
        if d.tzinfo is None:
            d = d.replace(tzinfo=dt.timezone.utc)
        now = dt.datetime.now(dt.timezone.utc)
        low = now - lo if lo is not None else dt.datetime(2000, 1, 1, tzinfo=dt.timezone.utc)
        return d.isoformat() if low <= d <= now + hi else None
    except (ValueError, OverflowError):
        return None


def _used(v) -> float | None:
    """used_percent: finite, 0..USED_PCT_MAX (corrupt -> None), clamped to 0..100."""
    f = sanitize.real(v)
    if f is None or f < 0 or f > USED_PCT_MAX:
        return None
    return round(min(100.0, f), 1)


def _text(v, n: int) -> str | None:
    """Free text from `hermes usage`: control characters stripped, whitespace collapsed, <= n chars."""
    return sanitize.text(v, n)


def _unavailable(code: str) -> dict:
    """Snapshot of an account without limits. unavailable_reason = fixed English text of the code (never text
    taken from hermes or the provider, N5); the UI translates the code (insights.code.<code>)."""
    return {"available": False, "windows": [], "details": [], "credits": None, "plan": None,
            "fetched_at": None, "source": None, "unavailable_code": code,
            "unavailable_reason": UNAVAILABLE_TEXT.get(code, UNAVAILABLE_TEXT["provider_unavailable"])}


UNAVAILABLE_TEXT = {
    "timeout": "hermes usage timed out", "hermes_missing": "hermes CLI not runnable",
    "fetch_failed": "hermes usage failed", "no_limit_endpoint": "No account usage available for this provider",
    "bad_output": "Unreadable hermes usage output", "no_windows": "Provider reported no limit windows",
    "no_limit_source": "No limit source for this account", "bad_provider": "Invalid provider id",
    "provider_unavailable": "The provider reported no usage data",
    "provider_not_authenticated": "Not logged in to this provider",
    "provider_rate_limited": "The provider rate-limited the usage request",
    "provider_unsupported": "The provider does not report account usage",
    "provider_error": "The provider's usage endpoint returned an error",
}
# hermes' free-text `unavailable_reason` -> fixed code (first match wins); the text itself is never forwarded.
_REASON_CODES = (
    (re.compile(r"not (logged|signed) in|log ?in|sign ?in|unauthori[sz]ed|unauthenticated|\b401\b|\b403\b|"
                r"credential|oauth|token (expired|invalid)|no (api )?key", re.I), "provider_not_authenticated"),
    (re.compile(r"rate[- ]?limit|too many requests|\b429\b|quota exceeded", re.I), "provider_rate_limited"),
    (re.compile(r"not supported|unsupported|no usage (api|endpoint)|not available for", re.I), "provider_unsupported"),
    (re.compile(r"error|failed|failure|timed? ?out|timeout|\b5\d\d\b|unreachable|connection", re.I), "provider_error"),
)


def reason_code(reason) -> str:
    text = reason if isinstance(reason, str) else ""
    for rx, code in _REASON_CODES:
        if rx.search(text[:2000]):
            return code
    return "provider_unavailable"


def parse_usage(status: str, rc, text: str) -> dict:
    """One `hermes usage --provider X --json` run -> normalized snapshot (never raises)."""
    if status == "timeout":
        return _unavailable("timeout")
    if status == "overflow":
        return _unavailable("bad_output")
    if status != "ok":
        return _unavailable("hermes_missing" if status == "missing" else "fetch_failed")
    if rc != 0:
        return _unavailable("no_limit_endpoint")
    try:
        data = json.loads(text)
    except ValueError:
        return _unavailable("bad_output")
    if not isinstance(data, dict):
        return _unavailable("bad_output")
    if data.get("unavailable_reason"):
        return _unavailable(reason_code(data.get("unavailable_reason")))
    now = dt.datetime.now(dt.timezone.utc)
    windows = []
    raw_windows = data.get("windows")
    for w in raw_windows if isinstance(raw_windows, list) else []:
        label = sanitize.name(w.get("label"), 60) if isinstance(w, dict) else None
        if not label:
            continue
        used = _used(w.get("used_percent"))
        resets = _iso(w.get("resets_at"), lo=dt.timedelta(days=1), hi=dt.timedelta(days=RESET_MAX_DAYS))
        detail = _text(w.get("detail"), 160)
        windows.append({
            "label": label, "category": classify(label, detail), "used_percent": used,
            "remaining_percent": None if used is None else round(100.0 - used, 1),
            "resets_at": resets,
            "resets_in_s": max(0, int((dt.datetime.fromisoformat(resets) - now).total_seconds())) if resets else None,
            "status": level(used), "detail": detail,
        })
    windows.sort(key=lambda w: CATEGORIES.index(w["category"]))
    raw_details = data.get("details") if isinstance(data.get("details"), list) else []
    details = [d for d in (_text(x, 120) for x in raw_details[:32]) if d][:8]
    credits = None
    for d in details:
        m = _USD.search(d)
        if not m:
            continue
        val = sanitize.money(float(m.group(1).replace(",", "")))
        if val is None:
            continue
        if re.search(r"balance", d, re.I):
            credits = {**(credits or {}), "balance_usd": val}
        elif re.search(r"usage|used|spent", d, re.I):
            credits = {**(credits or {}), "usage_usd": val}
    if not windows and not details:
        return _unavailable("no_windows")
    return {"available": True, "windows": windows, "details": details, "credits": credits,
            "plan": sanitize.name(data.get("plan"), 60), "fetched_at": _iso(data.get("fetched_at")),
            "source": sanitize.ident(data.get("source"), 40), "unavailable_code": None, "unavailable_reason": None}


# ------------------------------------------------------------------ cached fetches
def _fresh(provider: str, hit) -> bool:
    return bool(hit) and time.monotonic() - hit[0] < ttl_of(provider)


def provider_usage(provider: str, force: bool = False) -> dict:
    """Cached (ttl_of(provider)) normalized usage of one provider; per-provider lock = one call at a time.
    force=True (manual refresh only) ignores the TTL, unless another fetch finished while we waited."""
    if not _PROVIDER.match(provider or ""):
        return _unavailable("bad_provider")
    asked = time.monotonic()
    with _lock:
        hit = _snap.get(provider)
        if not force and hit and _fresh(provider, hit):
            return hit[1]
        plock = _plocks.setdefault(provider, threading.Lock())
    with plock:
        with _lock:   # another request may have filled it while we waited
            hit = _snap.get(provider)
            if hit and (hit[0] >= asked if force else _fresh(provider, hit)):
                return hit[1]
        try:
            snap = parse_usage(*_runner(["usage", "--provider", provider, "--json"]))
        except Exception:   # noqa: BLE001 - a broken provider must never break the endpoint
            snap = _unavailable("fetch_failed")
        with _lock:
            _snap[provider] = (time.monotonic(), snap, time.time())
        return snap


def snapshot_meta(provider: str, queryable: bool) -> dict:
    """Freshness fields of one account card: when hermes was last asked (checked_at), the provider's TTL and
    how long until a manual refresh is accepted (0 = now; null = not refreshable)."""
    now = time.monotonic()
    with _lock:
        hit = _snap.get(provider)
        last = _manual.get(provider)
    checked = (dt.datetime.fromtimestamp(hit[2], dt.timezone.utc).astimezone().isoformat()
               if hit and len(hit) > 2 else None)
    wait = max(0, int(REFRESH_MIN_S - (now - last) + 0.999)) if last is not None else 0
    return {"checked_at": checked, "cache_ttl_s": int(ttl_of(provider)),
            "refresh_after_s": wait if queryable else None}


def auth_accounts() -> dict:
    global _auth
    with _auth_lock:
        if _auth and time.monotonic() - _auth[0] < CACHE_TTL_S:
            return _auth[1]
        try:
            status, rc, text = _runner(["auth", "list"])
            parsed = parse_auth_list(text) if status == "ok" and rc == 0 else {}
        except Exception:   # noqa: BLE001
            parsed = {}
        _auth = (time.monotonic(), parsed)
        return parsed


def clear_cache() -> None:
    global _auth, _resp, _building, _gen
    with _lock:
        _snap.clear()
        _manual.clear()
    _auth = None
    with _resp_cv:
        _resp = None
        _building = False
        _gen += 1


# ------------------------------------------------------------------ discovery (who uses which account)
def _yaml(path: Path) -> dict | None:
    import yaml
    try:
        if not path.is_file() or path.stat().st_size > YAML_MAX:
            return None
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, yaml.YAMLError):
        return None
    return data if isinstance(data, dict) else None


def _json(path: Path) -> dict | None:
    try:
        if not path.is_file() or path.stat().st_size > JSON_MAX:
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def profile_providers(cfg: dict | None) -> list:
    """[(provider, role)] of one Hermes profile config: model.provider (primary) + fallback providers."""
    out = []
    if not cfg:
        return out
    model = cfg.get("model")
    if isinstance(model, dict) and isinstance(model.get("provider"), str) and _PROVIDER.match(model["provider"]):
        out.append((model["provider"], "primary"))
    fbs = cfg.get("fallback_providers")
    fbs = (fbs if isinstance(fbs, list) else []) + ([cfg["fallback_model"]] if isinstance(cfg.get("fallback_model"), dict) else [])
    for fb in fbs:
        p = fb.get("provider") if isinstance(fb, dict) else None
        if isinstance(p, str) and _PROVIDER.match(p) and (p, "fallback") not in out and (p, "primary") not in out:
            out.append((p, "fallback"))
    return out


def discover(engines_cfg: list, *, home: Path, profiles: list | None = None, profile_cfg=None) -> dict:
    """provider -> {"used_by": [...], "usage": bool}. profile_cfg(name) -> parsed config (tests inject)."""
    from api.sources.usage import opencode_model
    found: dict = {}

    def add(provider, entry, usage=True):
        rec = found.setdefault(provider, {"used_by": [], "usage": True})
        rec["usage"] = rec["usage"] and usage
        if entry and entry not in rec["used_by"]:
            rec["used_by"].append(entry)

    for e in engines_cfg or []:
        prov = e.get("account_provider")
        if not prov and e.get("builtin") == "opencode":
            prov = opencode_model(home / ".local" / "state" / "opencode" / "model.json").get("provider")
        if isinstance(prov, str) and _PROVIDER.match(prov):
            add(prov, {"kind": "engine", "id": e["id"], "name": e.get("name") or e["id"], "role": "primary"},
                e.get("account_usage", True) is not False)
    oc = _json(config.OPENCLAW_HOME / "openclaw.json")
    if oc:
        defaults = (oc.get("agents") or {}).get("defaults") if isinstance(oc.get("agents"), dict) else None
        model = defaults.get("model") if isinstance(defaults, dict) else None
        model = model.get("primary") if isinstance(model, dict) else model
        prov = model.split("/", 1)[0] if isinstance(model, str) and "/" in model else None
        if prov and _PROVIDER.match(prov):
            add(prov, {"kind": "openclaw", "id": "openclaw", "name": "OpenClaw", "role": "primary"})
    get_cfg = profile_cfg or (lambda p: _yaml(resolve_profile_home(p) / "config.yaml"))
    for p in (list_profiles() if profiles is None else profiles):
        for prov, role in profile_providers(get_cfg(p)):
            add(prov, {"kind": "profile", "id": p, "name": p, "role": role})
    return found


# ------------------------------------------------------------------ account names
def mask_email(email: str) -> str:
    local, _, domain = email.partition("@")
    return f"{local[:1]}***@{domain}"


def claude_identity(home: Path) -> dict | None:
    """Only oauthAccount.emailAddress / organizationName / billingType from ~/.claude.json."""
    acct = (_json(home / ".claude.json") or {}).get("oauthAccount")
    if not isinstance(acct, dict):
        return None
    return {"email": sanitize.email(acct.get("emailAddress")),
            "org": sanitize.name(acct.get("organizationName"), 80),
            "billing": sanitize.ident(acct.get("billingType"), 40)}


def account_name(provider: str, creds: list, home: Path, mask: bool) -> dict:
    name = {"name": None, "name_kind": None, "name_source": None, "org": None, "billing": None,
            "credential_type": creds[0]["auth_type"] if creds else None}
    if provider == "anthropic":
        ident = claude_identity(home)
        if ident:
            name.update(org=ident["org"], billing=ident["billing"])
            if ident["email"]:
                name.update(name=ident["email"], name_kind="email", name_source="claude_json")
    if name["name"] is None:
        for c in creds:
            if c["label_kind"] in ("email", "api_key_env"):
                name.update(name=c["label"], name_kind=c["label_kind"], name_source="hermes_auth")
                break
    if name["name_kind"] == "email" and mask:
        name["name"] = mask_email(name["name"])
    return name


# ------------------------------------------------------------------ endpoint
def _account_status(snap: dict) -> str:
    if not snap["available"]:
        return "unavailable"
    worst = "ok"
    for w in snap["windows"]:
        if w["status"] == "exhausted":
            return "exhausted"
        if w["status"] == "warning":
            worst = "warning"
    return worst


def build_accounts(*, home: Path | None = None, engines_cfg: list | None = None, mask: bool | None = None,
                   profiles: list | None = None, profile_cfg=None) -> dict:
    from api.sources import engines, team   # lazy: avoids an import cycle
    home = Path(home) if home is not None else Path.home()
    if engines_cfg is None or mask is None:
        t = team.load_team()
        engines_cfg = engines.registry(t) if engines_cfg is None else engines_cfg
        mask = t.get("token_monitor", {}).get("mask_account_email", False) if mask is None else mask
    auth = auth_accounts()
    found = discover(engines_cfg, home=home, profiles=profiles, profile_cfg=profile_cfg)
    for prov in auth:
        found.setdefault(prov, {"used_by": [], "usage": True})
    callable_ = [p for p, r in found.items() if r["usage"]]
    with ThreadPoolExecutor(max_workers=MAX_PARALLEL) as ex:
        snaps = dict(zip(callable_, ex.map(provider_usage, callable_)))
    accounts = []
    for prov, rec in found.items():
        snap = snaps.get(prov) or _unavailable("no_limit_source")
        accounts.append({
            "provider": prov, "label": PROVIDER_LABELS.get(prov, prov),
            "has_credential": prov in auth,
            "account": account_name(prov, auth.get(prov, []), home, bool(mask)),
            "used_by": rec["used_by"],
            "status": _account_status(snap),
            "has_daily": any(w["category"] == "daily" for w in snap["windows"]),
            **snap,
            **snapshot_meta(prov, prov in snaps),
        })
    # Display order: accounts with limits before "limit not available"; used by an engine/agent as primary,
    # then fallback-only, then unused; more users first; worst status first on ties.
    rank = {"exhausted": 0, "warning": 1, "ok": 2, "unknown": 3, "unavailable": 4}
    accounts.sort(key=lambda a: (a["status"] == "unavailable", not a["used_by"],
                                 not any(u["role"] == "primary" for u in a["used_by"]),
                                 -len(a["used_by"]), rank.get(a["status"], 3), a["provider"]))
    return {"generated_at": dt.datetime.now().astimezone().isoformat(), "cache_ttl_s": int(CACHE_TTL_S),
            "refresh_min_s": int(REFRESH_MIN_S), "refreshing": False,
            "mask_email": bool(mask), "thresholds": {"warning": WARN_PCT, "exhausted": FULL_PCT},
            "accounts": accounts}


def _rebuild(gen: int) -> None:
    """Background (re)build of the response (stale-while-revalidate, N3)."""
    global _resp, _building
    try:
        res = build_accounts()
    except Exception:   # noqa: BLE001 - keep serving the previous snapshot
        res = None
    with _resp_cv:
        if gen != _gen:   # clear_cache() ran meanwhile: this result and flag belong to the old generation
            return
        if res is not None:
            _resp = (time.monotonic(), res)
        _building = False
        _resp_cv.notify_all()


def _start_rebuild() -> None:
    """Caller holds _resp_cv."""
    global _building
    if not _building:
        _building = True
        threading.Thread(target=_rebuild, args=(_gen,), name="account-limits-build", daemon=True).start()


def get_accounts() -> dict:
    """Response cached CACHE_TTL_S (each provider keeps its own TTL underneath). Stale-while-revalidate (N3):
    a stale response is returned at once with refreshing=true while ONE background thread rebuilds it; no
    request ever waits on a running build except the very first one (at most COLD_WAIT_S, then an empty
    refreshing=true answer that the UI re-polls)."""
    with _resp_cv:
        if _resp and time.monotonic() - _resp[0] < CACHE_TTL_S:
            return _resp[1]
        _start_rebuild()
        if _resp:
            return {**_resp[1], "refreshing": True}
        _resp_cv.wait_for(lambda: _resp is not None or not _building, timeout=COLD_WAIT_S)
        if _resp:
            return _resp[1]
    return {"generated_at": dt.datetime.now().astimezone().isoformat(), "cache_ttl_s": int(CACHE_TTL_S),
            "refresh_min_s": int(REFRESH_MIN_S), "refreshing": True, "mask_email": False,
            "thresholds": {"warning": WARN_PCT, "exhausted": FULL_PCT}, "accounts": []}


def refresh_account(provider) -> tuple:
    """Manual "Refresh" of one account card -> (http_status, body). Only providers listed in the current response
    with a usage source are accepted; at most once per REFRESH_MIN_S per provider (the slot is taken before the
    call, so parallel clicks cannot double-call). 200 body = the rebuilt full response."""
    global _resp
    if not isinstance(provider, str) or not _PROVIDER.match(provider):
        return 400, {"detail": "bad_provider"}
    cur = get_accounts()
    acct = next((a for a in cur.get("accounts", []) if a.get("provider") == provider), None)
    if acct is None:
        return 404, {"detail": "unknown_provider"}
    if acct.get("refresh_after_s") is None:
        return 409, {"detail": "not_refreshable"}
    now = time.monotonic()
    with _lock:
        last = _manual.get(provider)
        if last is not None and now - last < REFRESH_MIN_S:
            return 429, {"detail": "rate_limited", "retry_after_s": int(REFRESH_MIN_S - (now - last) + 0.999)}
        _manual[provider] = now
    provider_usage(provider, force=True)
    res = build_accounts()
    with _resp_cv:
        _resp = (time.monotonic(), res)
    return 200, res
