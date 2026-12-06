"""Tests for the public read-only office feed (GET /api/public/office) and the /live page headers.

Drives the real FastAPI app through a minimal in-process ASGI call (no httpx/TestClient needed). All data
sources are replaced with fakes and the roster comes from a temp file: no ~/.hermes or ~/.openclaw data is read.

Run: .venv/bin/python tests/test_public_office.py   (no .env needed: tests/_dummy_token.py sets a dummy token)
"""
import asyncio
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api import config  # noqa: E402
from api.main import app  # noqa: E402
from api.routers import public_office as router  # noqa: E402
from api.sources import claude_tool, engines, opencode, openclaw, team  # noqa: E402
from api.sources import public_office as po  # noqa: E402

failed = 0
checks = 0


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


def call(method: str, path: str, headers: dict | None = None, peer: str = "203.0.113.7"):
    """One request through the ASGI app -> (status, headers{lower: value}, body bytes)."""
    async def run():
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
            "scheme": "http", "path": path, "raw_path": path.encode(), "root_path": "", "query_string": b"",
            "headers": [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()],
            "client": (peer, 40000), "server": ("testserver", 80),
        }
        sent, done, first = [], asyncio.Event(), [True]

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
        body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
        hdrs = {}
        for k, v in start["headers"]:
            hdrs.setdefault(k.decode().lower(), []).append(v.decode())
        return start["status"], {k: ", ".join(v) for k, v in hdrs.items()}, body
    return asyncio.run(run())


# ---------------------------------------------------------------- fakes (no real data sources)
calls = {"office": 0}


def fake_office_state():
    calls["office"] += 1
    return {"agents": [
        {"name": "lead", "state": "working", "state_reason": "kanban task t_secret is in Running",
         "current_task": "SECRET TASK TITLE", "last_activity": "SECRET ACTIVITY"},
        {"name": "dev", "state": "reviewing", "state_reason": "r", "current_task": "SECRET2"},
        {"name": "ops", "state": "unknown", "state_reason": "state.db unreadable /home/x/.hermes"},
        {"name": "unlisted_profile", "state": "idle", "state_reason": "r"},
    ]}


po.office_state = fake_office_state
openclaw.openclaw_agents = lambda: {"gateway": "running", "agents": [
    {"name": "writer", "display_name": "Wanda", "model": "SECRET-MODEL", "is_running": False, "session_count": 9},
    {"name": "chief", "display_name": "Cleo", "model": "SECRET-MODEL", "is_running": True, "session_count": 3},
]}
claude_tool.scan_claude_tool = lambda: {"state": "working", "process_count": 2, "pids": [4242],
                                        "detail": "claude -p SECRET PROMPT"}
opencode.scan_opencode = lambda: {"state": "unknown", "process_count": 0, "pids": [], "detail": "x"}

ROSTER = {"locale": "id", "agents": [
    {"id": "lead", "displayName": "Lead Person", "shortName": "Lead", "role": "Coordinator",
     "color": {"dark": "#112233", "light": "#445566"}, "office": {"desk": 0, "seat": "coo"}},
    {"id": "dev", "displayName": "Dev", "office": {"desk": 2, "figure": "cat"}},
    {"id": "ops", "displayName": "Ops", "office": {"desk": 3}},
    {"id": "not_a_profile", "displayName": "Ghost"},
]}
AUTH_ONLY = ["/api/office/state", "/api/team", "/api/agents", "/api/openclaw/agents", "/api/agents/tools"]

with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    team.LOCAL_PATH = tmp / "agents.local.json"
    config.AGENTS_CONFIG_PATH = None
    config.LOCALE = ""
    config.PUBLIC_OFFICE = ""
    config.FRONTEND_DIST = tmp / "dist"
    config.FRONTEND_DIST.mkdir()
    (config.FRONTEND_DIST / "live.html").write_text("<!doctype html><title>live</title>")

    def write_cfg(public):
        cfg = dict(ROSTER)
        if public is not None:
            cfg["public_office"] = public
        team.LOCAL_PATH.write_text(json.dumps(cfg))
        team._cache.clear()
        po.clear_cache()
        router.reset_rate_limit()

    # 1. disabled by default (no key), and explicitly
    for label, public in (("no public_office key", None), ("enabled false", {"enabled": False})):
        write_cfg(public)
        check(f"disabled ({label}): feed 404", call("GET", "/api/public/office")[0], 404)
        check(f"disabled ({label}): /live 404", call("GET", "/live")[0], 404)
    check("example config: public office off", team.load_team()["public_office"]["enabled"], False)

    # 2. enabled: 200 WITHOUT Authorization, exact allowlist
    write_cfg({"enabled": True, "openclaw": True, "frame_ancestors": ["https://www.example.com", "http://bad.example.com",
                                                                     "*", "https://x.example.com; script-src *"]})
    # Engines come from the cached stat-only discovery; a cold cache (as after a restart) is filled by the
    # public request itself (never a version probe). PATH is pinned to temp dirs so host CLIs don't count.
    stub = tmp / "stubbin"
    stub.mkdir()
    for n in ("claude", "opencode", "agy", "commandcode"):
        (stub / n).write_text("#!/bin/sh\nexit 0\n")
        (stub / n).chmod(0o755)
    empty = tmp / "emptybin"
    empty.mkdir()

    def on_path(d):
        return patch.dict(os.environ, {"PATH": str(d)})

    engines.clear_discovery_cache()
    with patch.object(engines, "EXTRA_DIRS", ()), on_path(empty):
        check("enabled: no CLI on PATH -> no engines", len(json.loads(call("GET", "/api/public/office")[2])["engines"]), 0)
    engines.clear_discovery_cache()            # cold cache, no authenticated request before
    po.clear_cache()
    router.reset_rate_limit()
    with patch.object(engines, "EXTRA_DIRS", ()), on_path(stub):
        st, hd, body = call("GET", "/api/public/office")
    check("enabled: 200 without Authorization", st, 200)
    data = json.loads(body)
    check("enabled: top-level keys exactly", set(data), set(po.TOP_KEYS))
    check("enabled: every agent has exactly the allowlisted keys",
          [sorted(a) for a in data["agents"]], [sorted(po.AGENT_KEYS)] * len(data["agents"]))
    check("enabled: tool keys exactly", set(data["tools"]), {"claude", "opencode"})
    check("enabled: tools coarse states", data["tools"], {"claude": "working", "opencode": "offline"})
    names = [(a["kind"], a["displayName"], a["status"]) for a in data["agents"]]
    check("enabled: roster order, unlisted/non-profile left out, status mapped", names, [
        ("hermes", "Lead Person", "working"), ("hermes", "Dev", "working"), ("hermes", "Ops", "offline"),
        ("openclaw", "Cleo", "working"), ("openclaw", "Wanda", "idle")])
    lead = data["agents"][0]
    check("enabled: lead presentation fields", (lead["shortName"], lead["role"], lead["color"], lead["desk"], lead["seat"],
                                                lead["figure"]), ("Lead", "Coordinator", "#112233", 0, "coo", None))
    check("enabled: missing role -> empty string", data["agents"][1]["role"], "")
    check("enabled: openclaw desks", [a["desk"] for a in data["agents"] if a["kind"] == "openclaw"], [5, 7])
    check("enabled: locale", data["locale"], "id")
    ids = [a["id"] for a in data["agents"]]
    check("enabled: opaque unique ids", all(i.startswith("a-") and len(i) == 14 for i in ids) and len(set(ids)) == len(ids), True)
    text = body.decode()
    leaks = [s for s in ("SECRET", "lead\"", "\"dev\"", "unlisted_profile", "not_a_profile", "Ghost", "t_secret", "4242",
                         "/home", ".hermes", "session", "model", "task", "reason", "pid", "token")
             if s in text]
    check("enabled: no sensitive strings / profile names in body", leaks, [])
    check("enabled: every engine has exactly the allowlisted keys",
          [sorted(e) for e in data["engines"]], [sorted(po.ENGINE_KEYS)] * len(data["engines"]))
    check("enabled: cold cache -> engines discovered by the public request (4 stub CLIs)", len(data["engines"]), 4)
    check("enabled: engine ids opaque", all(e["id"].startswith("a-") for e in data["engines"]), True)
    check("enabled: engine values carry no path or pid",
          [v for e in data["engines"] for v in e.values() if isinstance(v, str) and ("/" in v or "pid" in v)], [])
    check("enabled: engine status coarse", all(e["status"] in po.STATUSES for e in data["engines"]), True)
    check("enabled: no engine version in the public feed (S-2)",
          [e for e in data["engines"] if "version" in e] + (["version"] if "version" in po.ENGINE_KEYS else []), [])
    # R-5: building the public feed never runs an engine (no probe in the request path, no background warm-up)
    probes: list = []
    rec = lambda *a, **k: probes.append(a) or "9.9.9"  # noqa: E731
    with patch.object(engines, "version_of", rec), patch.object(engines, "run_version", rec), \
            patch.object(engines, "EXTRA_DIRS", ()), on_path(stub):
        po.clear_cache()
        call("GET", "/api/public/office")
        time.sleep(0.3)
    check("public feed: never probes an engine (R-5)", probes, [])
    check("enabled: Cache-Control", hd.get("cache-control"), "public, max-age=5")
    check("enabled: ids stable across requests", [a["id"] for a in json.loads(call("GET", "/api/public/office")[2])["agents"]], ids)

    # 3. caching: sources read once per TTL window
    before = calls["office"]
    for _ in range(3):
        call("GET", "/api/public/office")
    check("cache: no recomputation inside the TTL", calls["office"], before)
    po._cache["at"] -= po.CACHE_TTL + 1
    call("GET", "/api/public/office")
    check("cache: recomputed after the TTL", calls["office"], before + 1)

    # 4. GET only
    for m in ("POST", "PUT", "DELETE", "PATCH"):
        check(f"method {m} -> 405", call(m, "/api/public/office")[0], 405)

    # 5. every other /api route still needs the token
    for p in AUTH_ONLY:
        check(f"{p} without token -> 401", call("GET", p)[0], 401)
    check("/api/team with a wrong token -> 401", call("GET", "/api/team", {"Authorization": "Bearer nope"})[0], 401)

    # 6. framing headers
    st, hd, body = call("GET", "/live")
    check("/live: 200 when enabled", st, 200)
    check("/live: CSP frame-ancestors = self + valid https origins only", hd.get("content-security-policy"),
          "frame-ancestors 'self' https://www.example.com")
    check("/live: no X-Frame-Options", "x-frame-options" in hd, False)
    check("frame_ancestors: 3 invalid entries warned",
          sum("frame_ancestors" in w for w in team.load_team()["warnings"]), 3)
    st, hd, _ = call("GET", "/health")
    check("other paths: frame-ancestors 'self' only", hd.get("content-security-policy"), "frame-ancestors 'self'")
    check("other paths: X-Frame-Options SAMEORIGIN", hd.get("x-frame-options"), "SAMEORIGIN")
    st, hd, _ = call("GET", "/api/public/office")
    check("feed: not embeddable cross-origin either", hd.get("content-security-policy"), "frame-ancestors 'self'")

    # 7. rate limit per client IP
    router.reset_rate_limit()
    old = router.RATE_LIMIT
    router.RATE_LIMIT = 3
    codes = [call("GET", "/api/public/office", peer="198.51.100.1")[0] for _ in range(4)]
    check("rate limit: 4th request in the window -> 429", codes, [200, 200, 200, 429])
    st, hd, _ = call("GET", "/api/public/office", peer="198.51.100.1")
    check("rate limit: Retry-After header", st == 429 and int(hd.get("retry-after", "0")) >= 1, True)
    check("rate limit: other IP unaffected", call("GET", "/api/public/office", peer="198.51.100.2")[0], 200)
    proxied = [call("GET", "/api/public/office", {"X-Real-IP": "192.0.2.9"}, peer="127.0.0.1")[0] for _ in range(4)]
    check("rate limit: behind local proxy keyed by X-Real-IP", proxied, [200, 200, 200, 429])
    check("rate limit: another X-Real-IP via the proxy unaffected",
          call("GET", "/api/public/office", {"X-Real-IP": "192.0.2.10"}, peer="127.0.0.1")[0], 200)
    spoof = [call("GET", "/api/public/office", {"X-Real-IP": f"10.0.0.{i}"}, peer="198.51.100.3")[0] for i in range(4)]
    check("rate limit: X-Real-IP ignored from a non-loopback peer", spoof, [200, 200, 200, 429])
    router.RATE_LIMIT = old
    router.reset_rate_limit()

    # 8. env override beats the config, both ways
    config.PUBLIC_OFFICE = "0"
    check("env 0: feed 404 although config enables it", call("GET", "/api/public/office")[0], 404)
    write_cfg(None)
    config.PUBLIC_OFFICE = "1"
    check("env 1: feed 200 although config has no key", call("GET", "/api/public/office")[0], 200)
    check("env 1 + no openclaw flag: hermes agents only",
          {a["kind"] for a in json.loads(call("GET", "/api/public/office")[2])["agents"]}, {"hermes"})
    config.PUBLIC_OFFICE = ""

    # 9. bad config values never enable it
    write_cfg({"enabled": "yes"})
    check("enabled must be a real boolean", call("GET", "/api/public/office")[0], 404)
    write_cfg(["enabled"])
    check("non-object public_office -> disabled", call("GET", "/api/public/office")[0], 404)

    # 10. optional owner_name (shown in the /live "How it works" panel)
    def owner_feed(public):
        write_cfg(public)
        st, _, body = call("GET", "/api/public/office")
        data = json.loads(body) if st == 200 else {}
        return st, data, [w for w in team.load_team()["warnings"] if "owner_name" in w]

    st, data, warns = owner_feed({"enabled": True})
    check("owner_name unset: 200", st, 200)
    check("owner_name unset: key present and null", ("owner_name" in data, data.get("owner_name")), (True, None))
    check("owner_name unset: no warning", warns, [])
    check("owner_name unset: top-level keys exactly the allowlist", set(data), set(po.TOP_KEYS))
    check("allowlist: only owner_name added to the top-level keys",
          set(po.TOP_KEYS), {"locale", "agents", "tools", "engines", "owner_name", "generated_at"})

    st, data, warns = owner_feed({"enabled": True, "owner_name": "  Your Name  "})
    check("owner_name valid: stripped string", (st, data.get("owner_name")), (200, "Your Name"))
    check("owner_name valid: no warning", warns, [])
    check("owner_name valid: top-level keys exactly the allowlist", set(data), set(po.TOP_KEYS))
    check("owner_name valid: agents keep the exact allowlist",
          [sorted(a) for a in data["agents"]], [sorted(po.AGENT_KEYS)] * len(data["agents"]))
    st, data, _ = owner_feed({"enabled": True, "owner_name": "x" * 60})
    check("owner_name: exactly 60 chars accepted", data.get("owner_name"), "x" * 60)
    st, data, _ = owner_feed({"enabled": True, "owner_name": " " + "x" * 60 + " "})
    check("owner_name: 60 chars after strip accepted", data.get("owner_name"), "x" * 60)

    for label, bad in (("61 chars", "x" * 61), ("<script>", "<script>alert(1)</script>"), ("lone >", "A > B"),
                       ("newline", "Your\nName"), ("NUL", "Your\x00Name"), ("DEL", "Your\x7fName"), ("tab", "Your\tName"),
                       ("not a string", 42), ("list", ["Your Name"])):
        st, data, warns = owner_feed({"enabled": True, "owner_name": bad})
        check(f"owner_name {label}: still 200 (no 500)", st, 200)
        check(f"owner_name {label}: rejected -> null", data.get("owner_name"), None)
        check(f"owner_name {label}: warned", len(warns), 1)
        check(f"owner_name {label}: left out of the parsed settings", "owner_name" in team.load_team()["public_office"], False)
    st, data, warns = owner_feed({"enabled": True, "owner_name": "   "})
    check("owner_name blank: null, not an empty string", data.get("owner_name"), None)
    check("owner_name blank: not in the parsed settings", "owner_name" in team.load_team()["public_office"], False)
    st, data, _ = owner_feed({"enabled": True, "owner_name": None})
    check("owner_name null: null", (st, data.get("owner_name")), (200, None))

print(f"\n{checks - failed}/{checks} passed")
sys.exit(1 if failed else 0)
