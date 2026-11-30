"""Tests for the Outbox routes (/api/outbox*): TOTP-gated approve/reject of queued outgoing email drafts.

Everything is DUMMY: a temp queue with a fake draft, a temp TOTP secret, a temp state dir and a stub mail CLI
(a tiny shell script that only records its argv and exits with a chosen code). The real mail CLI is never
called and no email is sent. Drives the real FastAPI app through an in-process ASGI call.

Run: .venv/bin/python tests/test_outbox.py   (needs .env present, as config fails fast)
"""
import asyncio
import base64
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

TMP = Path(tempfile.mkdtemp(prefix="outbox-test-"))
QUEUE, STATE, CLI = TMP / "queue", TMP / "state", TMP / "fake-mail-cli"
SECRET_FILE = TMP / "secret" / "totp.secret"
ARGV_LOG, RC_FILE = TMP / "argv.log", TMP / "rc"
AGENTS = TMP / "agents.json"

# The outbox block lives in a temp agents config (as it would in config/agents.local.json); env overrides
# are cleared so the config file path is exercised.
AGENTS.write_text(json.dumps({"outbox": {
    "enabled": True, "cli": str(CLI), "queue_dir": str(QUEUE), "totp_secret_file": str(SECRET_FILE),
    "state_dir": str(STATE)}}))
os.environ["MISSION_CONTROL_V2_AGENTS_CONFIG"] = str(AGENTS)
for k in ("MISSION_CONTROL_V2_OUTBOX", "MISSION_CONTROL_V2_OUTBOX_CLI", "MISSION_CONTROL_V2_OUTBOX_QUEUE",
          "MISSION_CONTROL_V2_OUTBOX_TOTP_FILE", "MISSION_CONTROL_V2_OUTBOX_STATE_DIR"):
    os.environ.pop(k, None)

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api import config  # noqa: E402
from api.main import app  # noqa: E402
from api.sources import outbox as src  # noqa: E402

TOKEN = config.MISSION_CONTROL_V2_API_TOKEN
AUTH = {"Authorization": f"Bearer {TOKEN}"}
DRAFT = "20260101-120000-abc123"
SUBJECT = "Quarterly numbers DUMMY-SUBJECT"
KEY = os.urandom(20)

failed = 0
checks = 0


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


def call(method: str, path: str, headers: dict | None = None, body: dict | None = None,
         peer: str = "198.51.100.9") -> tuple[int, dict, Any]:
    """One request through the ASGI app -> (status, headers, parsed JSON or raw bytes)."""
    raw = json.dumps(body).encode() if body is not None else b""
    hdrs = dict(headers or {})
    if body is not None:
        hdrs["Content-Type"] = "application/json"

    async def run():
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
            "scheme": "http", "path": path, "raw_path": path.encode(), "root_path": "", "query_string": b"",
            "headers": [(k.lower().encode(), v.encode()) for k, v in hdrs.items()],
            "client": (peer, 40000), "server": ("testserver", 80),
        }
        sent, done, first = [], asyncio.Event(), [True]

        async def receive():
            if first[0]:
                first[0] = False
                return {"type": "http.request", "body": raw, "more_body": False}
            await done.wait()
            return {"type": "http.disconnect"}

        async def send(msg):
            sent.append(msg)
            if msg["type"] == "http.response.body" and not msg.get("more_body"):
                done.set()

        await app(scope, receive, send)
        start = next(m for m in sent if m["type"] == "http.response.start")
        data = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
        h = {k.decode().lower(): v.decode() for k, v in start["headers"]}
        try:
            return start["status"], h, json.loads(data)
        except ValueError:
            return start["status"], h, data
    return asyncio.run(run())


# ---------------------------------------------------------------- dummy fixtures
def setup_queue():
    (QUEUE / "pending").mkdir(parents=True, exist_ok=True)
    eml = (
        "From: Outbox Bot <bot@example.com>\r\nTo: Alice <alice@example.org>\r\nCc: bob@example.org\r\n"
        f"Bcc: audit@example.org\r\nSubject: {SUBJECT}\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\n"
        "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=XX\r\n\r\n"
        "--XX\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello Alice,\r\nDUMMY-BODY line two.\r\n"
        "--XX\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=report.pdf\r\n"
        "Content-Transfer-Encoding: base64\r\n\r\n" + base64.b64encode(b"%PDF-1.4 dummy").decode() + "\r\n--XX--\r\n"
    ).encode()
    p = QUEUE / "pending" / f"{DRAFT}.eml"
    p.write_bytes(eml)
    import hashlib
    (QUEUE / "pending" / f"{DRAFT}.sha256").write_text(f"{hashlib.sha256(eml).hexdigest()}  {DRAFT}.eml\n")


def set_cli_rc(rc: int):
    RC_FILE.write_text(str(rc))


def setup_cli():
    CLI.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$@\" >> '{ARGV_LOG}'\necho '---' >> '{ARGV_LOG}'\n"
                   f"echo \"stub output rc=$(cat '{RC_FILE}')\"\nexit \"$(cat '{RC_FILE}')\"\n")
    CLI.chmod(0o700)
    set_cli_rc(0)


def write_secret(mode: int = 0o600):
    SECRET_FILE.parent.mkdir(parents=True, exist_ok=True)
    SECRET_FILE.write_text(base64.b32encode(KEY).decode() + "\n")
    SECRET_FILE.chmod(mode)


def cli_calls() -> list[list[str]]:
    if not ARGV_LOG.exists():
        return []
    blocks = ARGV_LOG.read_text().split("---\n")
    return [b.strip().split("\n") for b in blocks if b.strip()]


def reset_state():
    (STATE / "totp-state.json").unlink(missing_ok=True)   # replay/lockout state only; the audit log is kept
    ARGV_LOG.unlink(missing_ok=True)


def code(offset_steps: int = 0) -> str:
    return src.totp_now(KEY, time.time() + offset_steps * src.PERIOD)


def approve(c: str, draft: str = DRAFT, headers=AUTH):
    return call("POST", f"/api/outbox/{draft}/approve", headers, {"totp": c})


def main() -> int:
    setup_queue()
    setup_cli()

    # ---- RFC 6238 / 4226 reference vectors (SHA1, key "12345678901234567890")
    k = b"12345678901234567890"
    check("rfc6238 T=59 (8 digits)", src.hotp(k, 59 // 30, digits=8), "94287082")
    check("rfc6238 T=1111111109 (8 digits)", src.hotp(k, 1111111109 // 30, digits=8), "07081804")
    check("rfc4226 counter 0 (6 digits)", src.hotp(k, 0), "755224")
    now = time.time()
    check("window: previous step accepted", src.match_step(KEY, src.totp_now(KEY, now - 30), now), int(now // 30) - 1)
    check("window: two steps old rejected", src.match_step(KEY, src.totp_now(KEY, now - 90), now), None)

    # ---- bearer token is still required everywhere
    check("no token: list 401", call("GET", "/api/outbox")[0], 401)
    check("no token: detail 401", call("GET", f"/api/outbox/{DRAFT}")[0], 401)
    check("no token: approve 401", approve(code(), headers={})[0], 401)
    check("wrong token: reject 401", call("POST", f"/api/outbox/{DRAFT}/reject",
                                          {"Authorization": "Bearer nope"}, {"totp": code()})[0], 401)

    # ---- disabled by default (no outbox key / env 0)
    os.environ["MISSION_CONTROL_V2_OUTBOX"] = "0"
    st, _, body = call("GET", "/api/outbox", AUTH)
    check("disabled: list 200", st, 200)
    check("disabled: status", body["status"], "disabled")
    check("disabled: no drafts leaked", body["drafts"], [])
    st, _, body = approve(code())
    check("disabled: approve 503", (st, body["detail"]["code"]), (503, "disabled"))
    os.environ.pop("MISSION_CONTROL_V2_OUTBOX")
    cfg = AGENTS.read_text()
    AGENTS.write_text(json.dumps({"locale": "en"}))
    check("default (no outbox key): disabled", call("GET", "/api/outbox", AUTH)[2]["status"], "disabled")
    AGENTS.write_text(cfg)
    check("config file enables it", src.settings()["enabled"], True)

    # ---- enabled but no TOTP secret yet
    st, _, body = call("GET", "/api/outbox", AUTH)
    check("no secret: status not_configured", body["status"], "not_configured")
    check("no secret: reason", body["reasons"], ["totp_secret_missing"])
    check("no secret: can_act false", body["can_act"], False)
    st, _, body = approve("123456")
    check("no secret: approve 503 not_configured", (st, body["detail"]["code"]), (503, "not_configured"))
    check("no secret: CLI not called", cli_calls(), [])

    # ---- secret readable by group/others is refused
    write_secret(0o644)
    check("insecure secret: reason", call("GET", "/api/outbox", AUTH)[2]["reasons"], ["totp_secret_insecure"])
    write_secret(0o600)

    # ---- configured: list + detail
    st, _, body = call("GET", "/api/outbox", AUTH)
    check("ok: status", (st, body["status"], body["can_act"], body["count"]), (200, "ok", True, 1))
    d = body["drafts"][0]
    check("ok: list fields", (d["id"], d["to"], d["cc"], d["bcc"], d["subject"], d["attachment_count"]),
          (DRAFT, ["Alice <alice@example.org>"], ["bob@example.org"], ["audit@example.org"], SUBJECT, 1))
    st, _, d = call("GET", f"/api/outbox/{DRAFT}", AUTH)
    check("detail 200", st, 200)
    check("detail body", "DUMMY-BODY line two." in d["body_text"], True)
    check("detail attachments", d["attachments"], [{"filename": "report.pdf", "content_type": "application/pdf",
                                                    "size": 14}])
    check("detail integrity", d["integrity"], "ok")
    check("detail unknown id 404", call("GET", "/api/outbox/20260101-120000-000000", AUTH)[0], 404)

    # ---- id validation (strict regex, no traversal)
    for bad in ("..%2F..%2Fetc%2Fpasswd", "20260101-120000-ABC123", "20260101-120000-abc12", "x" * 30,
                "20260101-120000-abc123.eml"):
        check(f"invalid id {bad[:24]!r}: approve 422", approve(code(), draft=bad)[0], 422)
    check("invalid id: detail 422", call("GET", "/api/outbox/..%2Fx", AUTH)[0], 422)

    # ---- TOTP format validation
    for bad in ("12345", "1234567", "abcdef", "", " 123456"):
        check(f"invalid code {bad!r}: 422", approve(bad)[0], 422)
    check("invalid code: no CLI call", cli_calls(), [])

    # ---- wrong and expired codes
    reset_state()
    wrong = f"{(int(code()) + 1) % 1_000_000:06d}"
    st, _, body = approve(wrong)
    check("wrong code: 403 totp_invalid", (st, body["detail"]["code"]), (403, "totp_invalid"))
    check("wrong code: remaining attempts", body["detail"]["remaining_attempts"], 4)
    st, _, body = approve(code(-3))
    check("expired code (90 s old): 403", (st, body["detail"]["code"]), (403, "totp_invalid"))
    st, _, body = approve(code(+3))
    check("future code (+90 s): 403", (st, body["detail"]["code"]), (403, "totp_invalid"))
    check("rejected codes: CLI not called", cli_calls(), [])

    # ---- valid code approves, with the exact argv; then the same code is a replay
    reset_state()
    good = code()
    st, _, body = approve(good)
    check("valid code: 200", st, 200)
    check("valid code: result sent", (body["result"], body["exit_code"]), ("sent", 0))
    check("valid code: CLI argv", cli_calls(), [["approve", DRAFT, "--confirm"]])
    check("valid code: CLI output returned", body["output"], "stub output rc=0")
    st, _, body = approve(good)
    check("replay: 403 totp_replay", (st, body["detail"]["code"]), (403, "totp_replay"))
    st, _, body = approve(code(-1))
    check("older step after use: replay", (st, body["detail"]["code"]), (403, "totp_replay"))
    check("replay: CLI not called again", len(cli_calls()), 1)
    check("state file is 0600", oct((STATE / "totp-state.json").stat().st_mode & 0o777), "0o600")

    # ---- CLI outcomes: exit 3 -> uncertain, other non-zero -> failed; reject argv
    reset_state()
    set_cli_rc(3)
    check("exit 3 -> uncertain", approve(code())[2]["result"], "uncertain")
    reset_state()
    set_cli_rc(1)
    check("exit 1 -> failed", approve(code())[2]["result"], "failed")
    reset_state()
    set_cli_rc(0)
    st, _, body = call("POST", f"/api/outbox/{DRAFT}/reject", AUTH, {"totp": code()})
    check("reject: 200 rejected", (st, body["result"]), (200, "rejected"))
    check("reject: CLI argv", cli_calls(), [["reject", DRAFT]])
    reset_state()
    st, _, body = call("POST", f"/api/outbox/{DRAFT}/reject", AUTH, {"totp": wrong})
    check("reject needs TOTP too: wrong -> 403", (st, cli_calls()), (403, []))

    # ---- unknown (valid-format) id: 404 before any TOTP check
    reset_state()
    st, _, body = approve(code(), draft="20260101-120000-000000")
    check("unknown draft: 404", (st, body["detail"]["code"]), (404, "not_found"))

    # ---- lockout after 5 wrong codes; even a correct code is refused while locked
    reset_state()
    for i in range(4):
        approve(wrong)
    st, _, body = approve(wrong)
    check("5th wrong code: locked", (st, body["detail"].get("locked"), body["detail"].get("retry_after")),
          (403, True, src.LOCK_BASE))
    st, h, body = approve(code())
    check("locked: correct code -> 429", (st, body["detail"]["code"]), (429, "locked"))
    check("locked: Retry-After header", int(h.get("retry-after", "0")) > 0, True)
    check("locked: CLI not called", cli_calls(), [])
    lock = call("GET", "/api/outbox", AUTH)[2]["lock"]
    check("list shows lock", lock["locked"], True)
    # Lock expiry: rewind the persisted lock, then 5 more wrong codes double the lockout (escalation).
    sf = STATE / "totp-state.json"
    s = json.loads(sf.read_text())
    s["locked_until"] = time.time() - 1
    sf.write_text(json.dumps(s))
    for i in range(5):
        st, _, body = approve(wrong)
    check("second lockout doubles", body["detail"].get("retry_after"), 2 * src.LOCK_BASE)

    # ---- audit log: events recorded, never the code or email content
    log = (STATE / "audit.log").read_text()
    entries = [json.loads(x) for x in log.splitlines()]
    check("audit: has sent event", any(e["result"] == "sent exit=0" and e["id"] == DRAFT for e in entries), True)
    check("audit: has lockout event", any("locked" in e["result"] for e in entries), True)
    check("audit: ip recorded", entries[-1]["ip"], "198.51.100.9")
    check("audit: no TOTP code", good in log or wrong in log, False)
    check("audit: no subject/body/recipient", any(x in log for x in ("DUMMY-SUBJECT", "DUMMY-BODY", "alice@")), False)
    check("audit log is 0600", oct((STATE / "audit.log").stat().st_mode & 0o777), "0o600")

    # ---- public surface never touches the outbox
    root = Path(__file__).resolve().parent.parent
    pub = [root / "api/routers/public_office.py", root / "api/sources/public_office.py", root / "live.html",
           *sorted((root / "src/live").glob("*"))]
    check("public/live code never references outbox", [p.name for p in pub if "outbox" in p.read_text().lower()], [])
    check("no outbox route outside /api (auth router)",
          sorted({r.path for r in app.routes if "outbox" in getattr(r, "path", "")
                  and not r.path.startswith("/api/outbox")}), [])
    st, _, _ = call("GET", "/api/public/outbox")
    check("/api/public/outbox does not exist", st in (404, 405), True)

    print(f"\n{checks - failed}/{checks} checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        rc = main()
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
    sys.exit(rc)
