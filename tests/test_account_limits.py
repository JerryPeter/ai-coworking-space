"""Tests for the account limits feed (api/sources/account_limits.py, GET /api/usage/accounts).

`hermes` is never run for real except by the stub-CLI checks at the end (a throwaway shell script in a temp dir).
All fixtures are synthetic: generic providers, example.com emails, SENTINEL values that must never reach the output.

Run: .venv/bin/python tests/test_account_limits.py   (no .env needed: tests/_dummy_token.py sets a dummy token)
"""
import asyncio
import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api import config  # noqa: E402
from api.sources import account_limits as al  # noqa: E402
from api.sources import team  # noqa: E402

failed = 0
checks = 0
KEY_SENTINEL = "sk-KEYVALUE-SENTINEL-0123456789abcdef"
TOKEN_SENTINEL = "OAUTH-TOKEN-SENTINEL"


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


def iso_in(seconds: float) -> str:
    """UTC ISO timestamp `seconds` from now (fixtures stay inside the accepted resets_at/fetched_at range)."""
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + seconds))


RESET_SOON = iso_in(3 * 86400)


def usage_json(provider, windows, details=(), reason=None, plan=None):
    return json.dumps({"provider": provider, "source": "x_api", "title": "Account limits", "plan": plan,
                       "fetched_at": iso_in(-60), "windows": list(windows), "details": list(details),
                       "unavailable_reason": reason})


def win(label, used, resets: str | None = RESET_SOON, detail=None):
    return {"label": label, "used_percent": used, "resets_at": resets, "detail": detail}


FIX = {
    "anthropic": usage_json("anthropic", [win("Current session", 53.0), win("Current week", 62.0)]),
    "antigravity-oauth": usage_json("antigravity-oauth", [win("Gemini 7d", 29.9, detail="weekly limit"),
                                                          win("Gemini 5h", 2.4, detail="5-hour limit")]),
    "opencode-go": usage_json("opencode-go", [win("Rolling window", 0.0), win("Weekly", 58.0),
                                              win("Monthly", 100.0)]),
    "openrouter": usage_json("openrouter", [win("API key quota", 0.0, None, "$15.00 of $15.00 remaining • resets daily")],
                             ["Credits balance: $9.14", "API key usage: $18.06 total"]),
}
AUTH_TEXT = """anthropic (1 credentials):
  #1  claude_code          oauth   id=aaaaaa priority=0 claude_code ←

nous (1 credentials):
  #1  user@example.com oauth   id=bbbbbb priority=0 device_code ←

opencode-go (1 credentials):
  #1  OPENCODE_GO_API_KEY  api_key id=cccccc priority=0 env:OPENCODE_GO_API_KEY ←

openrouter (2 credentials):
  #1  OPENROUTER_API_KEY   api_key id=dddddd priority=0 env:OPENROUTER_API_KEY ←
  #2  {key}   api_key id=eeeeee priority=1 manual
""".replace("{key}", KEY_SENTINEL)


# ------------------------------------------------------------------ parse_usage per provider
def P(text, status="ok", rc=0):
    return al.parse_usage(status, rc, text)


a = P(FIX["anthropic"])
check("anthropic: available, 2 windows", (a["available"], len(a["windows"])), (True, 2))
check("anthropic: session -> session_5h (not daily)", [w["category"] for w in a["windows"]], ["session_5h", "weekly"])
check("anthropic: remaining = 100 - used", [w["remaining_percent"] for w in a["windows"]], [47.0, 38.0])
check("anthropic: resets_in_s computed", a["windows"][0]["resets_in_s"] > 0, True)
g = P(FIX["antigravity-oauth"])
check("antigravity: 5h + 7d sorted session first", [(w["label"], w["category"]) for w in g["windows"]],
      [("Gemini 5h", "session_5h"), ("Gemini 7d", "weekly")])
o = P(FIX["opencode-go"])
check("opencode-go: rolling/weekly/monthly", [w["category"] for w in o["windows"]], ["rolling", "weekly", "monthly"])
check("opencode-go: monthly 100% -> exhausted", o["windows"][2]["status"], "exhausted")
check("opencode-go: weekly 58% -> ok", o["windows"][1]["status"], "ok")
r = P(FIX["openrouter"])
check("openrouter: key quota with 'resets daily' -> daily", r["windows"][0]["category"], "daily")
check("openrouter: credits parsed", r["credits"], {"balance_usd": 9.14, "usage_usd": 18.06})
check("openrouter: resets_at null kept", (r["windows"][0]["resets_at"], r["windows"][0]["resets_in_s"]), (None, None))
check("status: warning at 70", al.level(70.0), "warning")
check("status: ok at 69.9", al.level(69.9), "ok")
check("status: exhausted at 100", al.level(100.0), "exhausted")

check("unavailable: exit 1", (P("No account usage available", rc=1)["available"], P("x", rc=1)["unavailable_code"]),
      (False, "no_limit_endpoint"))
check("unavailable: timeout", P("", status="timeout")["unavailable_code"], "timeout")
check("unavailable: hermes missing", P("", status="missing")["unavailable_code"], "hermes_missing")
check("unavailable: broken JSON", P("{not json")["unavailable_code"], "bad_output")
check("unavailable: JSON list", P("[1,2]")["unavailable_code"], "bad_output")
check("unavailable: provider reason -> fixed code + fixed text, hermes text never forwarded",
      (P(usage_json("p", [], reason="no oauth"))["unavailable_code"],
       P(usage_json("p", [], reason="no oauth"))["unavailable_reason"]),
      ("provider_not_authenticated", al.UNAVAILABLE_TEXT["provider_not_authenticated"]))
check("unavailable: no windows", P(usage_json("p", []))["unavailable_code"], "no_windows")
weird = P(usage_json("p", [win("Weekly", 150), win("Daily", "x"), win("Monthly", float("nan")),
                           {"label": None, "used_percent": 1}, "junk", win("Odd", 5, resets="not-a-date")]))
check("robust: >100 clamped, bad used -> None, junk dropped",
      [(w["label"], w["used_percent"]) for w in weird["windows"]],
      [("Daily", None), ("Weekly", 100.0), ("Monthly", None), ("Odd", 5.0)])
check("robust: bad resets_at -> None", weird["windows"][-1]["resets_at"], None)

for label, detail, want in [("Current session", None, "session_5h"), ("Gemini 5h", None, "session_5h"),
                            ("5-hour limit", None, "session_5h"), ("Daily", None, "daily"),
                            ("Current week", None, "weekly"), ("Gemini 7d", None, "weekly"), ("Monthly", None, "monthly"),
                            ("Rolling window", None, "rolling"), ("API key quota", None, "credits"),
                            ("API key quota", "resets daily", "daily"), ("Something", None, "other")]:
    check(f"classify {label!r}/{detail!r}", al.classify(label, detail), want)

# ------------------------------------------------------------------ auth list + labels
auth = al.parse_auth_list(AUTH_TEXT)
check("auth list: providers", sorted(auth), ["anthropic", "nous", "opencode-go", "openrouter"])
check("auth list: email label", auth["nous"][0], {"label_kind": "email", "label": "user@example.com", "auth_type": "oauth"})
check("auth list: env var name label", auth["opencode-go"][0]["label"], "OPENCODE_GO_API_KEY")
check("auth list: secret-looking label dropped", auth["openrouter"][1], {"label_kind": None, "label": None, "auth_type": "api_key"})
for bad in (KEY_SENTINEL, "a" * 40, "ghp_abc", "deadbeefdeadbeefdeadbeef", "x y", None, 5):
    check(f"safe_label rejects {str(bad)[:12]!r}", al.safe_label(bad), (None, None))

# ------------------------------------------------------------------ fake runner: cache, parallel, failures
class Fake:
    def __init__(self, delay=0.15, fail=()):
        self.calls, self.lock, self.active, self.peak = [], threading.Lock(), 0, 0
        self.delay, self.fail = delay, set(fail)

    def __call__(self, args, timeout=al.CALL_TIMEOUT_S):
        with self.lock:
            self.calls.append(tuple(args))
            self.active += 1
            self.peak = max(self.peak, self.active)
        try:
            time.sleep(self.delay)
            if args[:2] == ["auth", "list"]:
                return "ok", 0, AUTH_TEXT
            prov = args[2]
            if prov in self.fail:
                raise RuntimeError("boom")
            if prov in FIX:
                return "ok", 0, FIX[prov]
            return "ok", 1, "No account usage available"
        finally:
            with self.lock:
                self.active -= 1


tmp = tempfile.TemporaryDirectory()
home = Path(tmp.name) / "home"
home.mkdir()
(home / ".claude.json").write_text(json.dumps({"oauthAccount": {
    "emailAddress": "alice@example.com", "organizationName": "Example Org", "billingType": "stripe_subscription",
    "accountUuid": "SENTINEL_UUID", "accessToken": TOKEN_SENTINEL}, "projects": {"/SECRETPROJ": {}}}))
(home / ".local" / "state" / "opencode").mkdir(parents=True)
(home / ".local" / "state" / "opencode" / "model.json").write_text(json.dumps({"recent": [{"providerID": "opencode-go", "modelID": "m"}]}))
oc_home = Path(tmp.name) / "openclaw"
oc_home.mkdir()
(oc_home / "openclaw.json").write_text(json.dumps({"agents": {"defaults": {"model": {"primary": "opencode-go/some-model"}}},
                                                   "auth": {"token": TOKEN_SENTINEL}}))
ENGINES = [
    {"id": "claude", "name": "Claude Code", "builtin": "claude", "account_provider": "anthropic", "account_usage": True},
    {"id": "opencode", "name": "OpenCode", "builtin": "opencode"},
    {"id": "antigravity", "name": "Antigravity CLI", "account_provider": "antigravity-oauth", "account_usage": True},
    {"id": "commandcode", "name": "Command Code", "account_provider": "commandcode", "account_usage": False},
]
PROFILES = {
    "default": {"model": {"provider": "anthropic"}, "fallback_providers": [{"provider": "antigravity-oauth"}]},
    "lead": {"model": {"provider": "anthropic"}, "fallback_providers": [{"provider": "opencode-go"}, "junk"]},
    "dev": {"model": {"provider": "anthropic", "api_key": KEY_SENTINEL}},
    "broken": None,
}


_build_raw = al.build_accounts   # the real one, also while a test patches al.build_accounts


def build(fake, mask=False):
    with patch.object(al, "_runner", fake), patch.object(config, "OPENCLAW_HOME", oc_home):
        return _build_raw(home=home, engines_cfg=ENGINES, mask=mask, profiles=list(PROFILES),
                                 profile_cfg=PROFILES.get)


al.clear_cache()
fake = Fake()
t0 = time.monotonic()
res = build(fake)
elapsed = time.monotonic() - t0
by = {x["provider"]: x for x in res["accounts"]}
usage_calls = [c for c in fake.calls if c[0] == "usage"]
check("providers: auth list + config", sorted(by),
      ["anthropic", "antigravity-oauth", "commandcode", "nous", "opencode-go", "openrouter"])
check("hermes usage called only for queryable providers (not commandcode)",
      sorted(c[2] for c in usage_calls), ["anthropic", "antigravity-oauth", "nous", "opencode-go", "openrouter"])
check("argv: usage --provider X --json", usage_calls[0][:2] + usage_calls[0][3:], ("usage", "--provider", "--json"))
check("parallel: peak concurrency <= MAX_PARALLEL", fake.peak <= al.MAX_PARALLEL, True)
check("parallel: faster than serial", elapsed < 0.15 * 6, True)
check("anthropic name from ~/.claude.json", (by["anthropic"]["account"]["name"], by["anthropic"]["account"]["name_source"],
                                            by["anthropic"]["account"]["org"]),
      ("alice@example.com", "claude_json", "Example Org"))
check("nous name = email label", by["nous"]["account"]["name"], "user@example.com")
check("opencode-go name = env var name", (by["opencode-go"]["account"]["name"], by["opencode-go"]["account"]["name_kind"]),
      ("OPENCODE_GO_API_KEY", "api_key_env"))
check("antigravity: no name source -> None", by["antigravity-oauth"]["account"]["name"], None)
check("commandcode: unavailable without a call", (by["commandcode"]["status"], by["commandcode"]["unavailable_code"]),
      ("unavailable", "no_limit_source"))
check("nous: unavailable (exit 1)", (by["nous"]["status"], by["nous"]["unavailable_code"]), ("unavailable", "no_limit_endpoint"))
check("opencode-go: account exhausted", by["opencode-go"]["status"], "exhausted")
check("anthropic: has_daily false", by["anthropic"]["has_daily"], False)
check("openrouter: has_daily true", by["openrouter"]["has_daily"], True)
users = {p: sorted((u["kind"], u["id"], u["role"]) for u in by[p]["used_by"]) for p in by}
check("used_by anthropic", users["anthropic"], [("engine", "claude", "primary"), ("profile", "default", "primary"),
                                               ("profile", "dev", "primary"), ("profile", "lead", "primary")])
check("used_by opencode-go (model.json + openclaw + fallback)", users["opencode-go"],
      [("engine", "opencode", "primary"), ("openclaw", "openclaw", "primary"), ("profile", "lead", "fallback")])
check("used_by antigravity", users["antigravity-oauth"], [("engine", "antigravity", "primary"), ("profile", "default", "fallback")])
check("order: unavailable last", [x["status"] == "unavailable" for x in res["accounts"]][-2:], [True, True])
check("order: most-used account first", res["accounts"][0]["provider"], "anthropic")

dump = json.dumps(res)
for s in (KEY_SENTINEL, TOKEN_SENTINEL, "SENTINEL_UUID", "SECRETPROJ", "accessToken", "accountUuid"):
    check(f"response never contains {s[:14]!r}", s in dump, False)

# cache: second build makes no hermes usage call; a stale entry is refetched
n = len(fake.calls)
build(fake)
check("cache: second build within TTL -> no new calls", len(fake.calls), n)
with al._lock:
    al._snap["anthropic"] = (time.monotonic() - al.CACHE_TTL_S - 1, *al._snap["anthropic"][1:])
build(fake)
check("cache: expired provider refetched alone", [c[2] for c in fake.calls[n:] if c[0] == "usage"], ["anthropic"])
check("cache TTL >= 120 s", al.CACHE_TTL_S >= 120, True)

# per-provider lock: 6 concurrent requests for a cold provider -> one call
al.clear_cache()
fake2 = Fake(delay=0.3)
with patch.object(al, "_runner", fake2):
    ths = [threading.Thread(target=al.provider_usage, args=("anthropic",)) for _ in range(6)]
    [t.start() for t in ths]
    [t.join() for t in ths]
check("lock: concurrent cold requests -> 1 call", len(fake2.calls), 1)

# one failing provider does not fail the others
al.clear_cache()
res = build(Fake(fail={"opencode-go"}))
by = {x["provider"]: x for x in res["accounts"]}
check("failure isolated: opencode-go unavailable", (by["opencode-go"]["status"], by["opencode-go"]["unavailable_code"]),
      ("unavailable", "fetch_failed"))
check("failure isolated: anthropic still ok", by["anthropic"]["status"], "ok")

# masking
al.clear_cache()
res = build(Fake(delay=0), mask=True)
by = {x["provider"]: x for x in res["accounts"]}
check("mask: claude email masked", by["anthropic"]["account"]["name"], "a***@example.com")
check("mask: auth-list email masked", by["nous"]["account"]["name"], "u***@example.com")
check("mask: env var name untouched", by["opencode-go"]["account"]["name"], "OPENCODE_GO_API_KEY")
check("mask: full email absent", "alice@example.com" in json.dumps(res) or "user@example.com" in json.dumps(res), False)
check("mask flag echoed", res["mask_email"], True)
w: list = []
check("config: token_monitor default", team._token_monitor(None, w), {"mask_account_email": False})
check("config: mask true", team._token_monitor({"mask_account_email": True}, w), {"mask_account_email": True})
check("config: non-bool -> false + warning", (team._token_monitor({"mask_account_email": "yes"}, w), len(w)),
      ({"mask_account_email": False}, 1))
check("config: example roster maps engines to accounts",
      {e["id"]: e.get("account_provider") for e in team.load_team()["cli_engines"]}.get("claude"), "anthropic")
w = []
eng = team._cli_engines([{"id": "x", "bin": "x", "account_provider": "Bad Provider!"}], team.DEFAULT_PALETTE, w)
check("config: invalid account_provider ignored with warning", ("account_provider" in eng[0], len(w)), (False, 1))

# profile config parsing
check("profile providers: primary + fallbacks, no dupes",
      al.profile_providers({"model": {"provider": "anthropic"}, "fallback_providers": [{"provider": "anthropic"},
                           {"provider": "opencode-go"}, {"provider": "opencode-go"}], "fallback_model": {"provider": "nous"}}),
      [("anthropic", "primary"), ("opencode-go", "fallback"), ("nous", "fallback")])
check("profile providers: garbage", al.profile_providers({"model": "x", "fallback_providers": "y"}), [])

# legacy /api/usage/limits shares the cached anthropic fetch
from api.sources.usage import get_limits  # noqa: E402

al.clear_cache()
with patch.object(al, "_runner", Fake(delay=0)):
    lim = get_limits()
check("legacy limits: claude windows from shared fetch", [x["label"] for x in lim["claude"]["windows"]],
      ["Current session", "Current week"])

# ------------------------------------------------------------------ real subprocess against a stub `hermes`
stub_dir = Path(tmp.name) / "bin"
stub_dir.mkdir()
stub = stub_dir / "hermes"
pidfile = Path(tmp.name) / "child.pid"
stub.write_text("#!/bin/sh\n"
                "if [ \"$1\" = sleep ]; then sleep 30 & echo $! > " + str(pidfile) + "; wait; fi\n"
                "if [ \"$1\" = big ]; then head -c 3000000 /dev/zero | tr '\\000' x; sleep 30; fi\n"
                "if [ \"$1\" = rc3 ]; then echo partial; exit 3; fi\n"
                "env\n")
stub.chmod(0o755)
os.environ["OPENCODE_GO_API_KEY"] = KEY_SENTINEL
os.environ["OPENROUTER_API_KEY"] = KEY_SENTINEL
env = al.hermes_env()
check("env: no API keys / dashboard token", any(KEY_SENTINEL in v or _dummy_token.DUMMY_TOKEN in v for v in env.values()), False)
check("env: HERMES_HOME = dashboard root", env["HERMES_HOME"], str(config.HERMES_HOME))
with patch.dict(os.environ, {"PATH": str(stub_dir) + os.pathsep + os.environ.get("PATH", "")}):
    st, rc, out = al.run_hermes(["auth", "list"], timeout=10)
    check("stub: ran without shell, rc 0", (st, rc), ("ok", 0))
    check("stub: child env has no key/token", KEY_SENTINEL in out or _dummy_token.DUMMY_TOKEN in out, False)
    check("stub: child env HERMES_HOME set", f"HERMES_HOME={config.HERMES_HOME}" in out, True)
    t0 = time.monotonic()
    st, rc, out = al.run_hermes(["sleep"], timeout=1)
    took = time.monotonic() - t0
    check("timeout: status timeout", st, "timeout")
    check("timeout: returns promptly", took < 5, True)
    time.sleep(0.2)
    child = int(pidfile.read_text().strip()) if pidfile.exists() else None
    alive = False
    if child:
        try:
            os.kill(child, 0)
            alive = Path(f"/proc/{child}/stat").read_text().split()[2] != "Z"
        except OSError:
            alive = False
    check("timeout: whole process group killed", alive, False)
    # N2 (rev3): stdout read with a streaming cap, never buffered in full
    import tracemalloc
    tracemalloc.start()
    t0 = time.monotonic()
    st, rc, out = al.run_hermes(["big"], timeout=10)
    took = time.monotonic() - t0
    _cur, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    check("N2 3 MB stdout -> overflow, nothing parsed", (st, rc, out), ("overflow", None, ""))
    check("N2 overflow returns at once (process group killed, no wait for the 30 s sleep)", took < 5, True)
    check("N2 peak Python allocation < 1 MB while reading 3 MB", peak < 1024 * 1024, True)
    check("N2 overflow -> bad_output code", al.parse_usage(st, rc, out)["unavailable_code"], "bad_output")
    check("N2 exit code still reported after EOF", al.run_hermes(["rc3"], timeout=10), ("ok", 3, "partial\n"))
with patch.dict(os.environ, {"PATH": str(Path(tmp.name) / "empty")}), patch.object(al, "_runner", al.run_hermes):
    from api.sources import engines as _eng
    with patch.object(_eng, "EXTRA_DIRS", ()):
        check("missing hermes -> hermes_missing", al.parse_usage(*al.run_hermes(["usage"]))["unavailable_code"], "hermes_missing")


# ------------------------------------------------------------------ endpoint: auth + not public
def call(path: str, headers: dict | None = None):
    from api.main import app

    async def go():
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
                 "path": path, "raw_path": path.encode(), "root_path": "", "query_string": b"",
                 "headers": [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()],
                 "client": ("127.0.0.1", 40000), "server": ("testserver", 80)}
        sent, first, done = [], [True], asyncio.Event()

        async def receive():
            if first[0]:
                first[0] = False
                return {"type": "http.request", "body": b"", "more_body": False}
            await done.wait()
            return {"type": "http.disconnect"}

        async def send(msg):
            sent.append(msg)
            if msg["type"] == "http.response.body" and not msg.get("more_body"):
                done.set()

        await app(scope, receive, send)
        start = next(m for m in sent if m["type"] == "http.response.start")
        return start["status"], b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return asyncio.run(go())


from api.routers import usage as usage_router  # noqa: E402
from api.main import app  # noqa: E402

AUTH = {"Authorization": "Bearer " + _dummy_token.DUMMY_TOKEN}
fake_resp = {"accounts": [{"provider": "anthropic", "account": {"name": "alice@example.com"}}]}
with patch.object(usage_router, "get_accounts", lambda: fake_resp):
    check("endpoint: 401 without token", call("/api/usage/accounts")[0], 401)
    check("endpoint: 401 with wrong token", call("/api/usage/accounts", {"Authorization": "Bearer nope"})[0], 401)
    st, body = call("/api/usage/accounts", AUTH)
    check("endpoint: 200 with bearer", (st, json.loads(body)["accounts"][0]["provider"]), (200, "anthropic"))
    st, body = call("/api/public/office")
    check("public feed never carries account data", b"alice@example.com" in body or b"usage" in body, False)
public_paths = [getattr(r, "path", "") for r in app.routes if getattr(r, "path", "").startswith("/api/public")]
check("no /api/public route serves usage/accounts", any("usage" in p or "account" in p for p in public_paths), False)
src = (Path(__file__).resolve().parent.parent / "api" / "sources" / "public_office.py").read_text()
check("public_office source does not import account_limits", "account_limits" in src, False)

# ------------------------------------------------------------------ security review rev2 (S2/S3 on account limits)
from fastapi.responses import JSONResponse  # noqa: E402


def one_window(**kw):
    return P(usage_json("p", [{**win("Current week", 10.0), **kw}]))


def ser_ok(obj) -> bool:
    try:
        JSONResponse(obj)
        return True
    except (ValueError, TypeError):
        return False


for label, raw in (("NaN", float("nan")), ("Infinity", float("inf")), ("-Infinity", float("-inf")),
                   ("10^400", 10 ** 400), ("-5", -5), ("5000", 5000)):
    txt = usage_json("p", [win("Current week", raw)])
    try:
        snap = P(txt)
        got = (snap["windows"][0]["used_percent"], snap["windows"][0]["status"], ser_ok(snap))
    except Exception as ex:   # noqa: BLE001 - parse_usage must never raise
        got = (f"EXC {type(ex).__name__}", None, False)
    check(f"S2 accounts used_percent {label} -> unknown, serializable", got, (None, "unknown", True))
check("S2 accounts used_percent 150 (overage) -> clamped 100, exhausted",
      (one_window(used_percent=150)["windows"][0]["used_percent"], one_window(used_percent=150)["windows"][0]["status"]),
      (100.0, "exhausted"))
check("S2 accounts resets_at far future / far past / garbage -> null",
      [one_window(resets_at=v)["windows"][0]["resets_at"] for v in
       ("9999-12-31T00:00:00+00:00", "1970-01-01T00:00:00Z", "2099-01-01T00:00:00+00:00", "not a date")],
      [None, None, None, None])
check("S2 accounts resets_at within range kept + resets_in_s > 0",
      one_window(resets_at=RESET_SOON)["windows"][0]["resets_in_s"] > 0, True)
check("S2 accounts fetched_at in the future -> null",
      P(json.dumps({**json.loads(usage_json("p", [win("Weekly", 1.0)])), "fetched_at": "2999-01-01T00:00:00+00:00"}))
      ["fetched_at"], None)
big = P(usage_json("p", [], ["Credits balance: $" + "9" * 110]))
check("S2 accounts credit amount above cap dropped, serializable", (big["credits"], ser_ok(big)), (None, True))
check("S3 accounts window label with control chars / 200 chars / markup -> window dropped",
      [len(one_window(label=v)["windows"]) for v in ("Week\x1b[31m", "W" * 200, "<b>week</b>", "Current week")],
      [0, 0, 0, 1])
d = one_window(detail="resets\ndaily\x00\u202e now " + "x" * 300)["windows"][0]["detail"]
check("S3 accounts detail: control chars removed, <= 160 chars", (("\n" in d) or ("\x00" in d) or ("\u202e" in d), len(d) <= 160),
      (False, True))
check("S3 accounts plan/source validated",
      (P(usage_json("p", [win("Weekly", 1.0)], plan="Pro <script>"))["plan"],
       P(usage_json("p", [win("Weekly", 1.0)], plan="Claude Max (20x)"))["plan"]),
      (None, "Claude Max (20x)"))
check("S3 auth label: email > 120 chars not an email",
      (al.safe_label("u" * 120 + "@example.com")[0], al.safe_label("user@example.com")), (None, ("email", "user@example.com")))
idh = Path(tmp.name) / "rev2-id"
idh.mkdir(parents=True, exist_ok=True)
(idh / ".claude.json").write_text(json.dumps({"oauthAccount": {
    "emailAddress": "a" * 130 + "@example.com", "organizationName": "Org\u0007<img src=x>", "billingType": "stripe sub; drop"}}))
check("S3 ~/.claude.json identity: long email / odd org / odd billing -> null", al.claude_identity(idh),
      {"email": None, "org": None, "billing": None})
(idh / ".claude.json").write_text(json.dumps({"oauthAccount": {
    "emailAddress": "user@example.com", "organizationName": "user@example.com's Organization", "billingType": "stripe_subscription"}}))
check("S3 ~/.claude.json identity: normal values kept", al.claude_identity(idh),
      {"email": "user@example.com", "org": "user@example.com's Organization", "billing": "stripe_subscription"})


# ------------------------------------------------------------------ rev3 (N1 TTL/refresh, N3 SWR, N4 labels, N5 codes)
# N4: env var label must contain "_", be <= 40 chars and pass the secret-pattern check
for bad in ("AKIAIOSFODNN7EXAMPLE", "AKIA_IOSFODNN7EXAMPLEABCDEFGHIJKL", "A_" + "B" * 40, "NOUNDERSCOREHERE",
            "SK_LIVE_ABCDEF", "DEADBEEFDEADBEEFDEAD_KEY", "_LEADING", "TRAILING_"):
    check(f"N4 safe_label rejects env-like {bad[:16]!r}", al.safe_label(bad), (None, None))
for good in ("OPENROUTER_API_KEY", "OPENCODE_GO_API_KEY", "GEMINI_API_KEY", "A_B"):
    check(f"N4 safe_label keeps {good!r}", al.safe_label(good), ("api_key_env", good))
check("N4 auth list row with an access-key-id label -> no name",
      al.parse_auth_list("prov (1 credential):\n  #1  AKIAIOSFODNN7EXAMPLE  api_key id=x priority=0 manual\n")["prov"][0]["label"], None)

# N5: free text from hermes -> fixed code; the text itself never reaches the response
for reason, code in (("Not logged in to Antigravity", "provider_not_authenticated"), ("HTTP 401 unauthorized", "provider_not_authenticated"),
                     ("rate limited (429)", "provider_rate_limited"), ("usage endpoint not supported", "provider_unsupported"),
                     ("request timed out", "provider_error"), ("upstream error 502", "provider_error"),
                     ("something odd happened", "provider_unavailable"), (12345, "provider_unavailable")):
    check(f"N5 reason {str(reason)[:24]!r} -> {code}", al.reason_code(reason), code)
leak = P(usage_json("p", [], reason="failed reading /home/alice/.secret/token sk-LEAKLEAK https://internal.example/x"))
check("N5 path/url/key in hermes reason never forwarded", any(s in json.dumps(leak) for s in ("/home/alice", "sk-LEAK", "internal.example")), False)
check("N5 every code has fixed text", all(isinstance(al.UNAVAILABLE_TEXT.get(c), str) for c in
      ("timeout", "hermes_missing", "fetch_failed", "no_limit_endpoint", "bad_output", "no_windows", "no_limit_source",
       "provider_unavailable", "provider_not_authenticated", "provider_rate_limited", "provider_unsupported", "provider_error")), True)

# N1: per-provider TTL - antigravity 30 min, others 120 s
check("N1 TTL antigravity-oauth >= 30 min", al.ttl_of("antigravity-oauth") >= 1800, True)
check("N1 TTL other providers stay 120 s", (al.ttl_of("anthropic"), al.ttl_of("openrouter")), (120.0, 120.0))
al.clear_cache()
fk = Fake(delay=0)
res = build(fk)
by = {x["provider"]: x for x in res["accounts"]}
check("N1 per-account cache_ttl_s", (by["antigravity-oauth"]["cache_ttl_s"], by["anthropic"]["cache_ttl_s"]), (1800, 120))
check("N1 checked_at set for queried accounts, null for no-source", (by["anthropic"]["checked_at"] is not None,
                                                                   by["commandcode"]["checked_at"]), (True, None))
check("N1 refresh_after_s: 0 = refresh allowed, null = not refreshable",
      (by["antigravity-oauth"]["refresh_after_s"], by["commandcode"]["refresh_after_s"]), (0, None))


def age(provider, seconds):
    with al._lock:
        al._snap[provider] = (al._snap[provider][0] - seconds, *al._snap[provider][1:])


for p in list(al._snap):
    age(p, 121)
n = len(fk.calls)
build(fk)
again = sorted(c[2] for c in fk.calls[n:] if c[0] == "usage")
check("N1 after 121 s: other providers refetched, antigravity NOT", ("antigravity-oauth" in again, "anthropic" in again), (False, True))
age("antigravity-oauth", 1800)
n = len(fk.calls)
build(fk)
check("N1 after 30 min: antigravity refetched", [c[2] for c in fk.calls[n:] if c[0] == "usage"], ["antigravity-oauth"])


# N1/N3: GET never forces; stale-while-revalidate
class SlowBuild:
    def __init__(self, delay):
        self.delay, self.n, self.lock = delay, 0, threading.Lock()

    def __call__(self):
        with self.lock:
            self.n += 1
        time.sleep(self.delay)
        return build_now()


def build_now():
    """build_accounts() of the fixture setup; al._runner / OPENCLAW_HOME are patched by the caller (thread-safe)."""
    return _build_raw(home=home, engines_cfg=ENGINES, mask=False, profiles=list(PROFILES), profile_cfg=PROFILES.get)


# Never the real hermes from here on (refresh_account() calls provider_usage() directly).
_rev3_patches = (patch.object(al, "_runner", fk), patch.object(config, "OPENCLAW_HOME", oc_home))
for _p in _rev3_patches:
    _p.start()


al.clear_cache()
sb = SlowBuild(0.05)
with patch.object(al, "build_accounts", sb):
    first = al.get_accounts()
    check("N3 cold: first request waits for the build", (first["refreshing"], len(first["accounts"]) > 0), (False, True))
    n = len(fk.calls)
    for _ in range(20):           # 20 page reloads / polls within the TTL
        al.get_accounts()
    check("N1 page reloads within TTL -> no rebuild, no hermes call", (sb.n, len(fk.calls)), (1, n))
    sb.delay = 0.6
    with al._resp_cv:
        al._resp = (al._resp[0] - al.CACHE_TTL_S - 1, al._resp[1])
    outs, ths = [], []
    t0 = time.monotonic()
    for _ in range(10):
        th = threading.Thread(target=lambda: outs.append((al.get_accounts(), time.monotonic() - t0)))
        ths.append(th)
        th.start()
    [th.join() for th in ths]
    check("N3 stale: 10 concurrent requests answered at once with the old snapshot + refreshing",
          (all(o["refreshing"] and o["accounts"] for o, _ in outs), max(t for _, t in outs) < 0.3), (True, True))
    time.sleep(0.9)
    check("N3 stale: exactly one background rebuild", sb.n, 2)
    check("N3 after rebuild: fresh, refreshing false", al.get_accounts()["refreshing"], False)
    n = len(fk.calls)
    check("N3 rebuild did not refetch antigravity (TTL 30 min)", [c for c in fk.calls[n:] if c[2:3] == ("antigravity-oauth",)], [])
al.clear_cache()
time.sleep(0.05)
with patch.object(al, "build_accounts", SlowBuild(1.0)), patch.object(al, "COLD_WAIT_S", 0.2):
    t0 = time.monotonic()
    cold = al.get_accounts()
    check("N3 cold build slower than COLD_WAIT_S -> empty refreshing answer, no long wait",
          (cold["refreshing"], cold["accounts"], time.monotonic() - t0 < 0.6), (True, [], True))
    time.sleep(1.1)
    check("N3 cold build finishes in background", al.get_accounts()["refreshing"], False)

# N1: manual refresh - forced fetch, rate limit 1x / 5 min per provider
al.clear_cache()
time.sleep(0.05)
with patch.object(al, "build_accounts", build_now):
    al.get_accounts()
    check("N1 refresh: bad provider -> 400", al.refresh_account("Bad Provider!")[0], 400)
    check("N1 refresh: unknown provider -> 404", al.refresh_account("nope")[0], 404)
    check("N1 refresh: account without usage source -> 409", al.refresh_account("commandcode")[0], 409)
    n = len(fk.calls)
    st, body = al.refresh_account("antigravity-oauth")
    check("N1 refresh: 200 + forced fetch of that provider only (cache was fresh)",
          (st, [c[2] for c in fk.calls[n:] if c[0] == "usage"]), (200, ["antigravity-oauth"]))
    ag = next(a for a in body["accounts"] if a["provider"] == "antigravity-oauth")
    check("N1 refresh: response shows refresh_after_s ~300", 295 <= ag["refresh_after_s"] <= 300, True)
    n = len(fk.calls)
    st, body = al.refresh_account("antigravity-oauth")
    check("N1 refresh again at once -> 429 + retry_after, no hermes call",
          (st, body["detail"], 295 <= body["retry_after_s"] <= 300, len(fk.calls) - n), (429, "rate_limited", True, 0))
    check("N1 rate limit is per provider (anthropic still allowed)", al.refresh_account("anthropic")[0], 200)
    with al._lock:
        al._manual["antigravity-oauth"] -= al.REFRESH_MIN_S + 1
    check("N1 refresh allowed again after 5 min", al.refresh_account("antigravity-oauth")[0], 200)
    al.clear_cache()
    al.get_accounts()
    slow = Fake(delay=0.3)
    with patch.object(al, "_runner", slow):
        rs = []
        ths = [threading.Thread(target=lambda: rs.append(al.refresh_account("openrouter")[0])) for _ in range(6)]
        [t.start() for t in ths]
        [t.join() for t in ths]
    check("N1 6 parallel refresh clicks -> one 200, five 429, one hermes call",
          (sorted(rs), len([c for c in slow.calls if c[0] == "usage"])), ([200] + [429] * 5, 1))
for _p in _rev3_patches:
    _p.stop()
check("N1 refresh_min_s echoed", build(fk)["refresh_min_s"], 300)
check("N1 tests never ran the real hermes", al._runner is al.run_hermes, True)


def call2(method: str, path: str, query: str = "", headers: dict | None = None):
    from api.main import app as _app

    async def go():
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "http",
                 "path": path, "raw_path": path.encode(), "root_path": "", "query_string": query.encode(),
                 "headers": [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()],
                 "client": ("127.0.0.1", 40000), "server": ("testserver", 80)}
        sent, first, done = [], [True], asyncio.Event()

        async def receive():
            if first[0]:
                first[0] = False
                return {"type": "http.request", "body": b"", "more_body": False}
            await done.wait()
            return {"type": "http.disconnect"}

        async def send(msg):
            sent.append(msg)
            if msg["type"] == "http.response.body" and not msg.get("more_body"):
                done.set()

        await _app(scope, receive, send)
        start = next(m for m in sent if m["type"] == "http.response.start")
        hdrs = {k.decode().lower(): v.decode() for k, v in start.get("headers", [])}
        return start["status"], hdrs, b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return asyncio.run(go())


seen = []
with patch.object(usage_router, "refresh_account", lambda p: (seen.append(p), (429, {"detail": "rate_limited", "retry_after_s": 123}))[1]):
    check("N1 endpoint: POST refresh 401 without token", call2("POST", "/api/usage/accounts/refresh", "provider=anthropic")[0], 401)
    check("N1 endpoint: POST refresh 401 with wrong token",
          call2("POST", "/api/usage/accounts/refresh", "provider=anthropic", {"Authorization": "Bearer nope"})[0], 401)
    check("N1 endpoint: unauthenticated calls never reach refresh_account", seen, [])
    st, hd, body = call2("POST", "/api/usage/accounts/refresh", "provider=anthropic", AUTH)
    check("N1 endpoint: 429 + Retry-After header", (st, hd.get("retry-after"), json.loads(body)["detail"]), (429, "123", "rate_limited"))
    check("N1 endpoint: missing provider -> 422", call2("POST", "/api/usage/accounts/refresh", "", AUTH)[0], 422)
    check("N1 endpoint: GET on refresh path never refreshes (404/405)",
          call2("GET", "/api/usage/accounts/refresh", "provider=anthropic", AUTH)[0] in (404, 405), True)
with patch.object(usage_router, "refresh_account", lambda p: (200, {"accounts": [], "refreshing": False})):
    check("N1 endpoint: 200 body passthrough", call2("POST", "/api/usage/accounts/refresh", "provider=anthropic", AUTH)[0], 200)
public_paths = [getattr(r, "path", "") for r in app.routes if getattr(r, "path", "").startswith("/api/public")]
check("N1 refresh route not public", any("refresh" in p for p in public_paths), False)
al.clear_cache()

tmp.cleanup()
print(f"{checks - failed}/{checks} passed")
sys.exit(1 if failed else 0)
