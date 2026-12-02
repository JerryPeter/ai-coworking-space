"""Tests for the CLI engine token usage feed (api/sources/cli_usage.py, GET /api/usage/cli).

Everything runs against a synthetic HOME in a temp dir (Claude Code / Command Code jsonl, OpenCode + Antigravity
SQLite, OpenClaw config) seeded with SENTINEL values that must never reach the output.

Run: .venv/bin/python tests/test_cli_usage.py   (no .env needed: tests/_dummy_token.py sets a dummy token)
"""
import asyncio
import json
import os
import sqlite3
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api.sources import cli_usage, engines, team  # noqa: E402

failed = 0
checks = 0
SENTINELS = ("SENTINEL_PROMPT", "SENTINEL_NAME", "SENTINEL_SECRET", "SENTINEL_TITLE", "SENTINEL_OC",
             "SENTINEL_UUID", "SESSION-SECRET-ID", "SECRETPROJ", "alice@example.com")
NOW = time.time()


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


def iso(ts: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts)) + ".123Z"


def jl(path: Path, rows: list) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(r if isinstance(r, str) else json.dumps(r) for r in rows) + "\n")


def claude_msg(mid, sid, model, ts, inp, out, cr=0, cw=0, text="ok"):
    return {"type": "assistant", "sessionId": sid, "requestId": "req_" + mid, "timestamp": iso(ts),
            "cwd": "/home/SECRETPROJ", "gitBranch": "SECRETPROJ",
            "message": {"id": mid, "model": model, "content": [{"type": "text", "text": text}],
                        "usage": {"input_tokens": inp, "output_tokens": out, "cache_read_input_tokens": cr,
                                  "cache_creation_input_tokens": cw}}}


def build_home(home: Path) -> None:
    p = home / ".claude" / "projects" / "-home-SECRETPROJ"
    jl(p / "s1.jsonl", [
        {"type": "user", "sessionId": "SESSION-SECRET-ID", "message": {"content": "SENTINEL_PROMPT"}},
        claude_msg("msg_A", "SESSION-SECRET-ID", "claude-opus-4", NOW - 3600, 100, 5, 1000, 50, "SENTINEL_PROMPT"),
        claude_msg("msg_A", "SESSION-SECRET-ID", "claude-opus-4", NOW - 3600, 100, 10, 1000, 50, "SENTINEL_PROMPT"),
        claude_msg("msg_B", "SESSION-SECRET-ID", "claude-sonnet-4", NOW - 7200, 200, 20),
        claude_msg("msg_S", "SESSION-SECRET-ID", "<synthetic>", NOW - 7000, 9999, 9999),
        claude_msg("msg_OLD", "SESSION-SECRET-ID", "claude-opus-4", NOW - 40 * 86400, 5000, 500),
        '{"type":"assistant","message":{"usage": BROKEN SENTINEL_PROMPT',
        {"type": "cost-state", "sessionId": "SESSION-SECRET-ID", "totalCostUSD": 0.5},
        {"type": "cost-state", "sessionId": "SESSION-SECRET-ID", "totalCostUSD": 1.25},
    ])
    jl(p / "sub" / "agent" / "s2.jsonl", [
        claude_msg("msg_C", "S2", "claude-opus-4", NOW - 1800, 300, 30),
        claude_msg("msg_B", "SESSION-SECRET-ID", "claude-sonnet-4", NOW - 7200, 200, 20),   # cross-file duplicate
        {"type": "cost-state", "sessionId": "S3-no-messages", "totalCostUSD": 9.0},
    ])
    (home / ".claude" / "settings.json").write_text(json.dumps({"model": "opus", "env": {"KEY": "SENTINEL_SECRET"}}))
    (home / ".claude.json").write_text(json.dumps({"userID": "SENTINEL_UUID", "oauthAccount": {
        "emailAddress": "alice@example.com", "fullName": "SENTINEL_NAME", "displayName": "SENTINEL_NAME",
        "accountUuid": "SENTINEL_UUID", "organizationType": "claude_team", "billingType": "stripe_subscription",
        "seatTier": "standard", "organizationName": "Acme"}}))
    cc = home / ".commandcode"
    jl(cc / "projects" / "SECRETPROJ" / "sess1.jsonl", [
        {"role": "user", "content": "SENTINEL_PROMPT"},
        {"model": "moonshotai/kimi-k2", "timestamp": iso(NOW - 10800), "content": "SENTINEL_PROMPT",
         "usage": {"inputTokens": 1000, "outputTokens": 100, "cacheReadTokens": 10, "cacheWriteTokens": 5,
                   "costUsd": 0.02}},
        {"model": "deepseek/deepseek-v3", "timestamp": iso(NOW - 10000),
         "usage": {"inputTokens": 500, "outputTokens": 50, "costUsd": 0.01}},
        '{"usage": {broken',
    ])
    (cc / "config.json").write_text(json.dumps({"model": "moonshotai/kimi-k2", "provider": "openrouter",
                                                "apiKey": "SENTINEL_SECRET"}))
    (cc / "auth.json").write_text(json.dumps({"token": "SENTINEL_SECRET"}))
    oc = home / ".local" / "share" / "opencode"
    oc.mkdir(parents=True)
    con = sqlite3.connect(oc / "opencode.db")
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INT, time_created INT, "
                "time_updated INT, data TEXT)")
    con.execute("CREATE TABLE account (id TEXT, email TEXT, token TEXT)")
    con.execute("CREATE TABLE credential (id TEXT, secret TEXT)")
    con.execute("INSERT INTO account VALUES ('a', 'SENTINEL_NAME', 'SENTINEL_SECRET')")
    con.execute("INSERT INTO credential VALUES ('c', 'SENTINEL_SECRET')")
    ms = int(NOW * 1000)
    rows = [
        ("m1", "ses_1", "assistant", ms - 3600_000, {"tokens": {"input": 50, "output": 5, "reasoning": 2,
         "cache": {"read": 7, "write": 3}}, "cost": 0.004, "model": {"id": "gpt-5", "providerID": "openai"}}),
        ("m2", "ses_2", "assistant", ms - 7200_000, {"tokens": {"input": 30, "output": 3}, "cost": 0.001,
         "model": {"id": "claude-x", "providerID": "anthropic"}}),
        ("m3", "ses_2", "user", ms - 7300_000, {"text": "SENTINEL_PROMPT"}),
        ("m4", "ses_2", "assistant", ms - 7400_000, "not json SENTINEL_PROMPT"),
    ]
    for i, (rid, sid, typ, t, data) in enumerate(rows):
        con.execute("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)",
                    (rid, sid, typ, i, t, t, data if isinstance(data, str) else json.dumps(data)))
    con.commit()
    con.close()
    st = home / ".local" / "state" / "opencode"
    st.mkdir(parents=True)
    (st / "model.json").write_text(json.dumps({"recent": [{"providerID": "openai", "modelID": "gpt-5"}]}))
    ag = home / ".gemini" / "antigravity-cli"
    (ag / "log").mkdir(parents=True)
    con = sqlite3.connect(ag / "conversation_summaries.db")
    con.execute("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, "
                "raw_summary TEXT, step_count INT, last_modified_time TEXT)")
    recent = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(NOW - 86400)) + ".259268779+00:00"
    old = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(NOW - 100 * 86400)) + ".000000001+00:00"
    con.execute("INSERT INTO conversation_summaries VALUES ('c1','SENTINEL_TITLE','SENTINEL_PROMPT','x',3,?)",
                (recent,))
    con.execute("INSERT INTO conversation_summaries VALUES ('c2','SENTINEL_TITLE','p','x',5,?)", (old,))
    con.commit()
    con.close()
    (ag / "log" / "a.log").write_text("I start SENTINEL_PROMPT\nusing model gemini-x-high for turn\n"
                                      "model override\nmodel: resolved\n")
    (ag / "log" / "b.log").write_text("model override to SENTINEL_PROMPT\n")   # newer log, no model line
    os.utime(ag / "log" / "a.log", (NOW - 7200, NOW - 7200))
    (ag / "antigravity-oauth-token").write_text("SENTINEL_SECRET")
    ocl = home / ".openclaw"
    ocl.mkdir()
    (ocl / "openclaw.json").write_text(json.dumps({
        "agents": {"defaults": {"model": "anthropic/claude-x", "models": {"anthropic/claude-x": {"k": "SENTINEL_OC"}}}},
        "gateway": {"auth": {"token": "SENTINEL_OC"}}, "meta": {"lastTouchedVersion": "2026.1.1"}}))


EXAMPLE = json.loads((Path(__file__).resolve().parent.parent / "config" / "agents.example.json").read_text())
CONFIGS = team._cli_engines(EXAMPLE["cli_engines"], [{"dark": "#000000", "light": "#000000"}], [])


def card(res: dict, eid: str) -> dict:
    return next(e for e in res["engines"] if e["id"] == eid)


tmp = tempfile.TemporaryDirectory()
HOME = Path(tmp.name) / "home"
PROC = Path(tmp.name) / "proc"
PROC.mkdir()
build_home(HOME)


def run(days=30, home=HOME):
    return cli_usage.get_cli_usage(days, home=home, configs=CONFIGS, proc_root=PROC)


# ---------------------------------------------------------------- aggregates
check("mask_email", cli_usage.mask_email("alice@example.com"), "a***@example.com")
check("mask_email: junk", (cli_usage.mask_email("nope"), cli_usage.mask_email(None)), (None, None))
check("config: example usage_source", [c.get("usage_source") for c in CONFIGS],
      [None, None, {"kind": "antigravity", "path": "~/.gemini/antigravity-cli"},
       {"kind": "commandcode", "path": "~/.commandcode/projects"}])
cli_usage.clear_cache()
res = run()
c = card(res, "claude")
w = c["window"]
check("claude: tokens (dedupe msg_A last line, msg_B cross-file, no synthetic/old)",
      (w["input_tokens"], w["output_tokens"], w["total_tokens"], w["cache_read_tokens"], w["cache_write_tokens"]),
      (600, 60, 660, 1000, 50))
check("claude: messages/sessions", (w["messages"], w["sessions"]), (3, 2))
check("claude: cost = max cost-state of sessions in window", (w["cost_usd"], c["cost_kind"], c["cost_note_code"]),
      (1.25, "estimate", "claude_cost_estimate"))
check("claude: skipped broken line", c["skipped_lines"], 1)
check("claude: model from settings, others seen", (c["model"], sorted(c["models"])),
      ("opus", ["claude-opus-4", "claude-sonnet-4"]))
check("claude: account (masked email, allowlisted keys)", c["account"],
      {"plan": "claude_team", "billing": "stripe_subscription", "seat_tier": "standard", "org": "Acme",
       "email_masked": "a***@example.com"})
check("claude: source generic", c["source"], "~/.claude/projects/**/*.jsonl")
# no configured model: most-used model of the window wins over the newest single message
_fm = [cli_usage._msg(NOW - 300 + i, "main-model", "p", 1, 1, 0, 0, None, "s") for i in range(3)]
_fm.append(cli_usage._msg(NOW - 10, "side-model", "p", 1, 1, 0, 0, None, "s"))
_fc = cli_usage._card({"id": "x"}, "claude_code", {"msgs": _fm}, NOW - 86400, [])
check("fallback model = most-used in window, newest listed as other", (_fc["model"], _fc["models"]),
      ("main-model", ["side-model"]))
check("claude: flags", (c["available"], c["tokens_available"], c["reason_code"], c["registry"]),
      (True, True, None, True))
o = card(res, "opencode")
w = o["window"]
check("opencode: tokens (reasoning counted as output)",
      (w["input_tokens"], w["output_tokens"], w["total_tokens"], w["cache_read_tokens"], w["cache_write_tokens"]),
      (80, 10, 90, 7, 3))
check("opencode: messages/sessions/cost", (w["messages"], w["sessions"], round(w["cost_usd"], 6), o["cost_kind"]),
      (2, 2, 0.005, "reported"))
check("opencode: model/provider + skipped", (o["model"], o["provider"], o["skipped_lines"]), ("gpt-5", "openai", 1))
m = card(res, "commandcode")
w = m["window"]
check("commandcode: tokens", (w["input_tokens"], w["output_tokens"], w["total_tokens"], w["cache_read_tokens"],
                              w["cache_write_tokens"]), (1500, 150, 1650, 10, 5))
check("commandcode: messages/sessions/cost", (w["messages"], w["sessions"], round(w["cost_usd"], 6), m["cost_kind"]),
      (2, 1, 0.03, "reported"))
check("commandcode: model/provider/skipped", (m["model"], m["provider"], m["skipped_lines"], m["source"]),
      ("moonshotai/kimi-k2", "openrouter", 1, "~/.commandcode/projects/*/*.jsonl"))
a = card(res, "antigravity")
check("antigravity: activity only", (a["tokens_available"], a["available"], a["reason_code"], a["activity"],
                                     a["window"]["total_tokens"], a["cost_kind"], a["daily"]),
      (False, True, "no_token_data", {"conversations": 1, "steps": 3}, 0, None, []))
check("antigravity: model from log", (a["model"], a["models"]), ("gemini-x-high", []))
check("antigravity: activity 365 days", card(run(365), "antigravity")["activity"], {"conversations": 2, "steps": 8})
k = card(res, "openclaw")
check("openclaw: extra card", (k["registry"], k["model"], k["models"], k["version"], k["reason_code"],
                               k["tokens_available"]),
      (False, "anthropic/claude-x", [], "2026.1.1", "no_usage", False))
t = res["totals"]
check("totals: tokens", (t["input_tokens"], t["output_tokens"], t["total_tokens"], t["messages"], t["sessions"]),
      (2180, 220, 2400, 7, 6))
check("totals: total = in + out", t["total_tokens"], t["input_tokens"] + t["output_tokens"])
check("totals: cost + engines", (t["cost_usd"], sorted(t["cost_engines"])), (1.285, ["claude", "commandcode", "opencode"]))
check("daily: 30 days, sums to total", (len(res["daily"]), sum(d["total_tokens"] for d in res["daily"])), (30, 2400))
check("daily: by_engine sums", sum(sum(d["by_engine"].values()) for d in res["daily"]), 2400)
check("by_model: sums to total", (sum(r["total_tokens"] for r in res["by_model"]),
                                  sum(r["messages"] for r in res["by_model"])), (2400, 7))
check("engine daily sums", [sum(d["total_tokens"] for d in card(res, e)["daily"]) for e in ("claude", "opencode")],
      [660, 90])
check("365 days includes old message", card(run(365), "claude")["window"]["input_tokens"], 5600)
dump = json.dumps(res)
check("privacy: no sentinel", [s for s in SENTINELS if s in dump], [])
check("privacy: no temp path / home", (tmp.name in dump, str(HOME) in dump), (False, False))

# ---------------------------------------------------------------- sqlite guard
ocdb = HOME / ".local" / "share" / "opencode" / "opencode.db"
agdb = HOME / ".gemini" / "antigravity-cli" / "conversation_summaries.db"


def denied(db, tables, sql, columns=None):
    con = cli_usage._open_ro(db, tables, columns)
    try:
        con.execute(sql).fetchall()
        return "allowed"
    except sqlite3.DatabaseError as e:
        return any(x in str(e) for x in ("not authorized", "prohibited", "readonly", "read-only"))
    finally:
        con.close()


check("authorizer: account denied", denied(ocdb, cli_usage.OPENCODE_TABLES, "SELECT * FROM account"), True)
check("authorizer: credential denied", denied(ocdb, cli_usage.OPENCODE_TABLES, "SELECT secret FROM credential"), True)
check("authorizer: write denied", denied(ocdb, cli_usage.OPENCODE_TABLES, "DELETE FROM session_message"), True)
check("authorizer: allowed table works", denied(ocdb, cli_usage.OPENCODE_TABLES,
                                                "SELECT id FROM session_message"), "allowed")
check("authorizer: agy title denied", denied(agdb, cli_usage.AGY_TABLES, "SELECT title FROM conversation_summaries",
                                             cli_usage.AGY_COLUMNS), True)
check("authorizer: agy allowed columns", denied(agdb, cli_usage.AGY_TABLES,
                                                "SELECT step_count FROM conversation_summaries",
                                                cli_usage.AGY_COLUMNS), "allowed")

# ---------------------------------------------------------------- per-file cache
calls = {"n": 0}
real_parse = cli_usage._parse_claude_file


def counting(path, deadline):
    calls["n"] += 1
    return real_parse(path, deadline)


with patch.object(cli_usage, "_parse_claude_file", counting):
    cli_usage.clear_cache()
    run()
    first = calls["n"]
    run()
    second = calls["n"] - first
    s1 = next((HOME / ".claude" / "projects").rglob("s1.jsonl"))
    os.utime(s1, ns=(time.time_ns(), time.time_ns() + 5_000_000_000))
    run()
    third = calls["n"] - first - second
check("cache: parse each file once, unchanged -> no reparse, touched -> reparse 1", (first, second, third), (2, 0, 1))

# ---------------------------------------------------------------- missing / broken sources
EMPTY = Path(tmp.name) / "empty"
EMPTY.mkdir()
r2 = run(home=EMPTY)
check("missing: all unavailable not_found, no openclaw card",
      [(e["id"], e["available"], e["reason_code"]) for e in r2["engines"]],
      [(i, False, "not_found") for i in ("claude", "opencode", "antigravity", "commandcode")])
check("missing: totals zero, cost null", (r2["totals"]["total_tokens"], r2["totals"]["cost_usd"]), (0, None))
BROKEN = Path(tmp.name) / "broken"
(BROKEN / ".gemini" / "antigravity-cli").mkdir(parents=True)
(BROKEN / ".gemini" / "antigravity-cli" / "conversation_summaries.db").write_bytes(b"not a sqlite file" * 100)
(BROKEN / ".local" / "share" / "opencode").mkdir(parents=True)
(BROKEN / ".local" / "share" / "opencode" / "opencode.db").write_bytes(b"\0garbage" * 100)
jl(BROKEN / ".claude" / "projects" / "p" / "x.jsonl", ['{"usage": nope', "{{{"])
(BROKEN / ".openclaw").mkdir()
(BROKEN / ".openclaw" / "openclaw.json").write_text("{not json")
r3 = run(home=BROKEN)
check("broken: db -> read_error, jsonl -> skipped lines",
      [(e["id"], e["available"], e["reason_code"]) for e in r3["engines"]],
      [("claude", True, None), ("opencode", False, "read_error"), ("antigravity", False, "read_error"),
       ("commandcode", False, "not_found")])
check("broken: claude skipped_lines", card(r3, "claude")["skipped_lines"], 1)
odd = [{**CONFIGS[0], "id": "other", "builtin": None, "usage_source": None}]
check("no usage source", run(home=EMPTY).get("engines") and
      cli_usage.get_cli_usage(7, home=EMPTY, configs=odd, proc_root=PROC)["engines"][0]["reason_code"],
      "no_usage_source")
try:
    _con = cli_usage._open_ro(ocdb, cli_usage.OPENCODE_TABLES)
    _con.execute("SELECT token FROM account").fetchall()
    check("authorizer: account -> DatabaseError (authorizer deny)", "no error", "DatabaseError")
except sqlite3.DatabaseError as e:
    check("authorizer: account -> DatabaseError (authorizer deny)",
          (type(e).__name__, "prohibited" in str(e) or "not authorized" in str(e)), ("DatabaseError", True))

# ---------------------------------------------------------------- engines.cached_version / team validation
binp = sys.executable
args = ["--version"]
check("cached_version: never probed -> None", engines.cached_version(binp, args), None)
engines._vcache[(binp, os.stat(binp).st_mtime_ns, tuple(args))] = (time.monotonic() - 99999, "1.2.3")
check("cached_version: stale entry still returned (no TTL, no runner)", engines.cached_version(binp, args), "1.2.3")
check("cached_version: missing path", (engines.cached_version("/nonexistent/x", args),
                                       engines.cached_version(None, args)), (None, None))
engines.clear_cache()
warn: list = []
base = {"id": "x", "bin": "x"}
got = team._cli_engines([
    {**base, "id": "a", "usage_source": {"kind": "claude_code", "path": "~/alt/projects"}},
    {**base, "id": "b", "usage_source": {"kind": "evil", "path": "~/x"}},
    {**base, "id": "c", "usage_source": {"kind": "opencode", "path": "relative/x.db"}},
    {**base, "id": "d", "usage_source": {"kind": "opencode", "path": "~/" + "a" * 300}},
    {**base, "id": "e", "usage_source": "nope"},
    {**base, "id": "f", "usage_source": {"kind": "antigravity", "path": "/abs/agy"}},
], [{"dark": "#000000", "light": "#000000"}], warn)
check("team: usage_source validated", [g.get("usage_source") for g in got],
      [{"kind": "claude_code", "path": "~/alt/projects"}, None, {"kind": "opencode", "path": None},
       {"kind": "opencode", "path": None}, None, {"kind": "antigravity", "path": "/abs/agy"}])
check("team: usage_source warnings", sum("usage_source" in w for w in warn), 4)
alt = [{**CONFIGS[0], "usage_source": {"kind": "claude_code", "path": "/abs/not/here"}}]
r4 = cli_usage.get_cli_usage(30, home=HOME, configs=alt, proc_root=PROC)
check("custom absolute path never shown", (card(r4, "claude")["source"], card(r4, "claude")["reason_code"]),
      ("(custom path)/**/*.jsonl", "not_found"))

# ---------------------------------------------------------------- router cache + endpoint
from api.main import app  # noqa: E402
from api.routers import usage as usage_router  # noqa: E402

rcalls = {"n": 0}


def fake_cli(days):
    rcalls["n"] += 1
    return {"window_days": days, "engines": [], "n": rcalls["n"]}


with patch.object(usage_router, "get_cli_usage", fake_cli):
    usage_router._cli_cache.clear()
    a1, a2 = usage_router.usage_cli(30), usage_router.usage_cli(30)
    usage_router.usage_cli(7)
    check("router cache: same days cached, other days separate", (a1 is a2, rcalls["n"]), (True, 2))
    usage_router._cli_cache[30] = (time.monotonic() - 61, a1)
    check("router cache: expires after 60 s", (usage_router.usage_cli(30)["n"], rcalls["n"]), (3, 3))


def call(path: str, headers: dict | None = None):
    """One GET through the ASGI app -> (status, body bytes) (same pattern as tests/test_public_office.py)."""
    p, _, q = path.partition("?")

    async def go():
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
                 "scheme": "http", "path": p, "raw_path": p.encode(), "root_path": "", "query_string": q.encode(),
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


AUTH = {"Authorization": "Bearer " + os.environ["CONTROL_CENTER_API_TOKEN"]}
with patch.object(usage_router, "get_cli_usage", fake_cli):
    usage_router._cli_cache.clear()
    check("endpoint: 401 without token", call("/api/usage/cli")[0], 401)
    st, body = call("/api/usage/cli?days=14", AUTH)
    check("endpoint: 200 with bearer", (st, json.loads(body)["window_days"]), (200, 14))
    check("endpoint: days=0 -> 422", call("/api/usage/cli?days=0", AUTH)[0], 422)
    check("endpoint: days=366 -> 422", call("/api/usage/cli?days=366", AUTH)[0], 422)

tmp.cleanup()
print(f"{checks - failed}/{checks} passed")
sys.exit(1 if failed else 0)
