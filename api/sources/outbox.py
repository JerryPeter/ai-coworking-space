"""Outbox: review and approve/reject outgoing email drafts that agents queued for human approval.

The dashboard never sends mail itself. It reads the approval queue of an external mail CLI and, after a
second factor, runs that CLI's own approve/reject commands. Disabled by default.

Threat model: anyone holding the dashboard bearer token (including local agents, which can read .env) can
list drafts, but approving or rejecting additionally needs a 6-digit TOTP code (RFC 6238) from the
operator's phone. The TOTP secret lives in a file that only the operator creates (tools/outbox-totp-setup)
and that agents are not allowed to read; this process reads it on every verification and never returns it.

Settings (agents config key `outbox`, each overridable by an environment variable):
  enabled           `outbox.enabled` (bool, default false)    / MISSION_CONTROL_V2_OUTBOX (1/0)
  cli               `outbox.cli` (path to the mail CLI)        / MISSION_CONTROL_V2_OUTBOX_CLI
  queue_dir         `outbox.queue_dir` (has pending/*.eml)     / MISSION_CONTROL_V2_OUTBOX_QUEUE
  totp_secret_file  `outbox.totp_secret_file` (base32, 0600)   / MISSION_CONTROL_V2_OUTBOX_TOTP_FILE
  state_dir         `outbox.state_dir` (default logs/outbox)   / MISSION_CONTROL_V2_OUTBOX_STATE_DIR

The CLI contract (argv lists, no shell):  <cli> approve <id> --confirm  ->  exit 0 sent, exit 3 sent status
uncertain, anything else = not sent (draft stays pending);  <cli> reject <id>  ->  exit 0 rejected.

Batch: one TOTP code may approve (or reject) up to BATCH_MAX drafts that the operator selected and saw listed
in the confirmation dialog; each code still works exactly once. There is deliberately no "OTP-free session"
or grace window: during such a window any bearer-token holder (agents included) could act without a code.
"""
from __future__ import annotations

import base64
import binascii
import email
import email.policy
import email.utils
import hashlib
import hmac
import json
import os
import re
import stat
import struct
import subprocess
import threading
import time
from collections import Counter
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

from api import config
from api.sources import team

ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$")
ID_PATTERN = ID_RE.pattern
TOTP_PATTERN = r"^[0-9]{6}$"

PERIOD = 30            # RFC 6238 time step (seconds)
DIGITS = 6
WINDOW = 1             # accept codes from step-1, step, step+1
MAX_FAILURES = 5       # consecutive wrong codes before a lockout
LOCK_BASE = 15 * 60    # first lockout; doubles for every further lockout until a successful code
LOCK_MAX = 24 * 3600
MAX_EML_BYTES = 25 * 1024 * 1024
BODY_LIMIT = 20_000    # characters of body text returned by the detail endpoint
OUTPUT_LIMIT = 4_000   # characters of CLI output returned to the client
APPROVE_TIMEOUT = 330  # the CLI enforces its own 300 s send timeout; ours is only a backstop
REJECT_TIMEOUT = 30
BATCH_MAX = 20         # drafts per batch request
BATCH_BUDGET = 45      # seconds; no new draft is started after this (a reverse proxy's default read timeout is
                       # 60 s), the rest of the batch is reported as `skipped` and stays pending

_ENV_TRUE = ("1", "true", "yes", "on")
_ENV_FALSE = ("0", "false", "no", "off")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

_state_lock = threading.Lock()   # guards the TOTP/lockout state file
_action_lock = threading.Lock()  # one approve/reject at a time


# ------------------------------------------------------------------ settings
def settings() -> dict:
    raw = {}
    source, path = team._override_path()
    if path is not None:
        data, _ = team._read(path)
        if isinstance(data, dict) and isinstance(data.get("outbox"), dict):
            raw = data["outbox"]

    def opt_path(key: str, env: str) -> Path | None:
        v = os.getenv(env, "").strip() or (raw.get(key) if isinstance(raw.get(key), str) else "")
        return Path(v).expanduser() if v and v.strip() else None

    enabled = raw.get("enabled") is True
    env = os.getenv("MISSION_CONTROL_V2_OUTBOX", "").strip().lower()
    if env in _ENV_TRUE:
        enabled = True
    elif env in _ENV_FALSE:
        enabled = False
    return {
        "enabled": enabled,
        "cli": opt_path("cli", "MISSION_CONTROL_V2_OUTBOX_CLI"),
        "queue_dir": opt_path("queue_dir", "MISSION_CONTROL_V2_OUTBOX_QUEUE"),
        "totp_secret_file": opt_path("totp_secret_file", "MISSION_CONTROL_V2_OUTBOX_TOTP_FILE"),
        "state_dir": opt_path("state_dir", "MISSION_CONTROL_V2_OUTBOX_STATE_DIR")
        or config.PROJECT_ROOT / "logs" / "outbox",
    }


class SecretError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def read_secret(path: Path | None) -> bytes:
    """Decoded TOTP key. Refuses symlinks, non-regular files and group/other-accessible files."""
    if path is None:
        raise SecretError("totp_secret_missing")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        raise SecretError("totp_secret_missing") from None
    except OSError:
        raise SecretError("totp_secret_unreadable") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecretError("totp_secret_unreadable")
        if st.st_mode & 0o077:
            raise SecretError("totp_secret_insecure")
        raw = os.read(fd, 1024)
    finally:
        os.close(fd)
    text = re.sub(r"\s+", "", raw.decode("ascii", "replace")).upper().rstrip("=")
    if not re.fullmatch(r"[A-Z2-7]{16,128}", text):
        raise SecretError("totp_secret_invalid")
    try:
        key = base64.b32decode(text + "=" * (-len(text) % 8))
    except (binascii.Error, ValueError):
        raise SecretError("totp_secret_invalid") from None
    if len(key) < 10:
        raise SecretError("totp_secret_invalid")
    return key


def status(s: dict | None = None) -> tuple[str, list[str]]:
    """("ok" | "disabled" | "not_configured", reasons)."""
    s = s or settings()
    if not s["enabled"]:
        return "disabled", []
    reasons = []
    cli = s["cli"]
    if cli is None or not cli.is_file() or not os.access(cli, os.X_OK):
        reasons.append("cli_missing")
    q = s["queue_dir"]
    if q is None or not (q / "pending").is_dir():
        reasons.append("queue_missing")
    try:
        read_secret(s["totp_secret_file"])
    except SecretError as e:
        reasons.append(e.code)
    return ("ok" if not reasons else "not_configured"), reasons


# ------------------------------------------------------------------ TOTP
def hotp(key: bytes, counter: int, digits: int = DIGITS) -> str:
    mac = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    off = mac[-1] & 0x0F
    code = (struct.unpack(">I", mac[off:off + 4])[0] & 0x7FFFFFFF) % (10 ** digits)
    return str(code).zfill(digits)


def totp_now(key: bytes, at: float | None = None) -> str:
    return hotp(key, int((time.time() if at is None else at) // PERIOD))


def match_step(key: bytes, code: str, at: float) -> int | None:
    """Time step the code belongs to (within ±WINDOW), else None. Every candidate is compared in constant
    time and the loop never exits early."""
    now_step = int(at // PERIOD)
    found = None
    for step in range(now_step - WINDOW, now_step + WINDOW + 1):
        if hmac.compare_digest(hotp(key, step).encode(), code.encode()) and found is None:
            found = step
    return found


# ------------------------------------------------------------------ persistent state (replay + lockout)
def _state_path(s: dict) -> Path:
    return s["state_dir"] / "totp-state.json"


def _load_state(s: dict) -> dict:
    try:
        data = json.loads(_state_path(s).read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {"last_step": int(data.get("last_step", -1)), "failures": int(data.get("failures", 0)),
                    "locked_until": float(data.get("locked_until", 0)), "lockouts": int(data.get("lockouts", 0))}
    except (OSError, ValueError, TypeError):
        pass
    return {"last_step": -1, "failures": 0, "locked_until": 0.0, "lockouts": 0}


def _save_state(s: dict, st: dict) -> None:
    d = s["state_dir"]
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = d / f".totp-state.{os.getpid()}.{threading.get_ident()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(st, fh)
    os.replace(tmp, _state_path(s))


def lock_info(s: dict | None = None, now: float | None = None) -> dict:
    s = s or settings()
    now = time.time() if now is None else now
    with _state_lock:
        st = _load_state(s)
    retry = max(0, int(st["locked_until"] - now + 0.999))
    return {"locked": retry > 0, "retry_after": retry, "failures": st["failures"], "max_failures": MAX_FAILURES}


class TotpRejected(Exception):
    def __init__(self, code: str, **extra):
        super().__init__(code)
        self.code = code
        self.extra = extra


def verify_totp(s: dict, code: str, now: float | None = None) -> int:
    """Check `code`; on success record its time step (anti-replay) and return it. Raises TotpRejected with
    code locked | totp_invalid | totp_replay. Wrong codes count toward the lockout; replays do not."""
    now = time.time() if now is None else now
    key = read_secret(s["totp_secret_file"])
    with _state_lock:
        st = _load_state(s)
        if st["locked_until"] > now:
            raise TotpRejected("locked", retry_after=max(1, int(st["locked_until"] - now + 0.999)))
        step = match_step(key, code, now) if re.fullmatch(TOTP_PATTERN, code or "") else None
        if step is None:
            st["failures"] += 1
            extra = {"remaining_attempts": max(0, MAX_FAILURES - st["failures"])}
            if st["failures"] >= MAX_FAILURES:
                lock_for = min(LOCK_MAX, LOCK_BASE * (2 ** st["lockouts"]))
                st.update(failures=0, locked_until=now + lock_for, lockouts=st["lockouts"] + 1)
                extra = {"remaining_attempts": 0, "locked": True, "retry_after": int(lock_for)}
            _save_state(s, st)
            raise TotpRejected("totp_invalid", **extra)
        if step <= st["last_step"]:
            raise TotpRejected("totp_replay")
        st.update(last_step=step, failures=0, locked_until=0.0, lockouts=0)
        _save_state(s, st)
        return step


# ------------------------------------------------------------------ audit log
def audit(s: dict, action: str, draft_id: str | None, result: str, ip: str, batch: str | None = None) -> None:
    """One JSON line per security-relevant event: time, id, action, result, client IP (and, for batch
    requests, a random batch reference that ties the per-draft lines to the batch line). Never the TOTP code
    and never email content."""
    try:
        d = s["state_dir"]
        d.mkdir(parents=True, exist_ok=True, mode=0o700)
        entry = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds"), "action": action,
                 "id": draft_id if draft_id and ID_RE.fullmatch(draft_id) else None,
                 "result": result, "ip": str(ip)[:64]}
        if batch and re.fullmatch(r"[0-9a-f]{8,32}", batch):
            entry["batch"] = batch
        line = json.dumps(entry)
        fd = os.open(d / "audit.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


# ------------------------------------------------------------------ queue (read-only)
class _Strip(HTMLParser):
    SKIP = {"script", "style", "head", "title", "noscript", "template", "svg"}
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "ul", "ol", "pre", "hr"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1)

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def _clean(v, keep_newlines: bool = False, limit: int = 500) -> str:
    s = str(v if v is not None else "").replace("\r\n", "\n").replace("\r", "\n")
    if not keep_newlines:
        s = " ".join(s.split())
    s = _CTRL.sub("", s.replace("\t", "    ") if keep_newlines else s)
    return s[:limit]


def _addrs(msg, name: str) -> list[str]:
    try:
        vals = msg.get_all(name) or []
        out = []
        for disp, addr in email.utils.getaddresses([str(v) for v in vals]):
            if addr:
                out.append(_clean(f"{disp} <{addr}>" if disp else addr, limit=200))
        return out[:200]
    except Exception:  # noqa: BLE001  (malformed header: show nothing rather than fail the whole list)
        return []


def _created(draft_id: str) -> str | None:
    try:
        return datetime.strptime(draft_id[:15], "%Y%m%d-%H%M%S").astimezone().isoformat()
    except ValueError:
        return None


def _pending_file(s: dict, draft_id: str) -> Path | None:
    q = s["queue_dir"]
    if q is None or not ID_RE.fullmatch(draft_id):
        return None
    p = q / "pending" / f"{draft_id}.eml"
    try:
        st = p.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_EML_BYTES:
        return None
    return p


def _parse(p: Path):
    with open(p, "rb") as fh:
        return email.message_from_binary_file(fh, policy=email.policy.default)


def _summary(draft_id: str, p: Path, msg) -> dict:
    atts = _attachments(msg)
    return {
        "id": draft_id,
        "created_at": _created(draft_id),
        "from": _clean(msg.get("From", "")),
        "to": _addrs(msg, "To"),
        "cc": _addrs(msg, "Cc"),
        "bcc": _addrs(msg, "Bcc"),
        "subject": _clean(msg.get("Subject", "")),
        "attachment_count": len(atts),
        "size_bytes": p.stat().st_size,
    }


def _attachments(msg) -> list[dict]:
    out = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        fn = part.get_filename()
        if fn or part.get_content_disposition() == "attachment":
            try:
                size = len(part.get_payload(decode=True) or b"")
            except Exception:  # noqa: BLE001
                size = None
            out.append({"filename": _clean(fn or "", limit=200) or None,
                        "content_type": part.get_content_type(), "size": size})
    return out[:100]


def _try_summary(draft_id: str, p: Path) -> dict | None:
    """The list summary, or None when the draft cannot be parsed (listed as `unparseable`; batch approve refuses it)."""
    try:
        return _summary(draft_id, p, _parse(p))
    except Exception:  # noqa: BLE001
        return None


def list_drafts(s: dict) -> list[dict]:
    q = s["queue_dir"]
    if q is None or not (q / "pending").is_dir():
        return []
    out = []
    for p in sorted((q / "pending").glob("*.eml")):
        draft_id = p.name[:-4]
        if _pending_file(s, draft_id) is None:
            continue
        summary = _try_summary(draft_id, p)
        if summary is not None:
            out.append(summary)
        else:
            out.append({"id": draft_id, "created_at": _created(draft_id), "from": "", "to": [], "cc": [], "bcc": [],
                        "subject": "", "attachment_count": 0, "size_bytes": None, "error": "unparseable"})
    return out


def get_draft(s: dict, draft_id: str) -> dict | None:
    p = _pending_file(s, draft_id)
    if p is None:
        return None
    msg = _parse(p)
    plain = html = None
    for part in msg.walk():
        if part.is_multipart() or part.get_filename() or part.get_content_disposition() == "attachment":
            continue
        try:
            if part.get_content_type() == "text/plain" and plain is None:
                plain = part.get_content()
            elif part.get_content_type() == "text/html" and html is None:
                html = part.get_content()
        except Exception:  # noqa: BLE001
            pass
    if plain is not None and plain.strip():
        kind, body = "text/plain", plain
    elif html is not None:
        st = _Strip()
        try:
            st.feed(html)
            st.close()
            body = "".join(st.out)
        except Exception:  # noqa: BLE001
            body = re.sub(r"<[^>]+>", " ", html)
        kind = "text/html"
        body = re.sub(r"\n{3,}", "\n\n", body).strip()
    else:
        kind, body = "none", ""
    body = _clean(body, keep_newlines=True, limit=10 ** 9)
    integrity = "missing"
    h = p.with_suffix(".sha256")
    try:
        if not h.is_symlink() and h.is_file():
            want = h.read_text(encoding="ascii", errors="replace").split()[0].lower()
            got = hashlib.sha256(p.read_bytes()).hexdigest()
            integrity = "ok" if hmac.compare_digest(want, got) else "mismatch"
    except (OSError, IndexError):
        integrity = "missing"
    return {
        **_summary(draft_id, p, msg),
        "date": _clean(msg.get("Date", "")) or None,
        "reply_to": _addrs(msg, "Reply-To"),
        "attachments": _attachments(msg),
        "body_kind": kind,
        "body_text": body[:BODY_LIMIT],
        "body_chars": len(body),
        "body_truncated": len(body) > BODY_LIMIT,
        "integrity": integrity,
    }


# ------------------------------------------------------------------ actions
def _run(argv: list[str], timeout: int) -> tuple[int | None, str]:
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(Path.home()), "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
    try:
        r = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           timeout=timeout, env=env, shell=False, check=False)
        out, rc = r.stdout, r.returncode
    except subprocess.TimeoutExpired as e:
        out, rc = e.stdout or b"", None
    text = _ANSI.sub("", out.decode("utf-8", "replace")).strip()
    if len(text) > OUTPUT_LIMIT:
        text = text[:OUTPUT_LIMIT] + "\n... [truncated]"
    return rc, text


def run_action(s: dict, action: str, draft_id: str) -> dict:
    """Run the CLI. Caller has already validated the id, confirmed it is pending and verified the TOTP code."""
    if not ID_RE.fullmatch(draft_id):
        raise ValueError("invalid id")
    cli = str(s["cli"])
    if action == "approve":
        rc, out = _run([cli, "approve", draft_id, "--confirm"], APPROVE_TIMEOUT)
        result = "sent" if rc == 0 else "uncertain" if rc in (3, None) else "failed"
    elif action == "reject":
        rc, out = _run([cli, "reject", draft_id], REJECT_TIMEOUT)
        result = "rejected" if rc == 0 else "failed"
    else:
        raise ValueError("unknown action")
    return {"id": draft_id, "action": action, "result": result, "exit_code": rc, "timed_out": rc is None,
            "output": out}


def action_lock() -> threading.Lock:
    return _action_lock


# ------------------------------------------------------------------ batch (one TOTP code, several drafts)
class BatchError(Exception):
    """The batch request is refused as a whole (HTTP 400) before the TOTP code is looked at."""

    def __init__(self, code: str, ids: list[str] | None = None):
        super().__init__(code)
        self.code = code
        self.ids = ids or []


def check_batch_ids(s: dict, ids: list[str], action: str | None = None) -> list[str]:
    """Validate a batch's ids WITHOUT touching TOTP state: 1..BATCH_MAX ids, each matching ID_RE exactly,
    no duplicates, every one pending right now and, for `approve`, every one parseable (same rule as the UI,
    which lists such drafts as `unparseable` and only offers to reject them: nobody can have reviewed a mail
    whose recipients and content could not be shown). Raises BatchError; never echoes malformed strings back.

    Ordering rationale: these checks only reveal what the bearer-token holder can already read from
    GET /api/outbox, so running them first is no oracle, and a typo in the selection does not burn the
    operator's code (a verified code is single-use) or count toward the lockout."""
    if not ids:
        raise BatchError("ids_empty")
    if len(ids) > BATCH_MAX:
        raise BatchError("ids_too_many")
    if any(not isinstance(i, str) or not ID_RE.fullmatch(i) for i in ids):
        raise BatchError("ids_invalid")
    dup = sorted(i for i, n in Counter(ids).items() if n > 1)
    if dup:
        raise BatchError("ids_duplicate", dup)
    missing = [i for i in ids if _pending_file(s, i) is None]
    if missing:
        raise BatchError("not_found", missing)
    if action == "approve":
        broken = [i for i in ids if (p := _pending_file(s, i)) is None or _try_summary(i, p) is None]
        if broken:
            raise BatchError("unparseable", broken)
    return list(ids)


def run_batch(s: dict, action: str, ids: list[str], ip: str, ref: str) -> dict:
    """Run the CLI for each id, in order. Caller holds action_lock(), has run check_batch_ids() and verified ONE
    TOTP code. A `failed` draft does not stop the batch; an `uncertain` one does (the mail may or may not
    have gone out, so nothing else is sent until a human has looked); after BATCH_BUDGET seconds no new draft
    is started. Drafts not attempted are reported as `skipped` and remain pending."""
    results: list[dict] = []
    stop: str | None = None
    t0 = time.monotonic()
    tag = f"batch-{action}"
    for draft_id in ids:
        if stop is None and results and time.monotonic() - t0 >= BATCH_BUDGET:
            stop = "time_budget"
        if stop is not None:
            res = {"id": draft_id, "action": action, "result": "skipped", "reason": stop, "exit_code": None,
                   "timed_out": False, "output": ""}
        elif _pending_file(s, draft_id) is None:   # vanished since validation (e.g. handled by the CLI directly)
            res = {"id": draft_id, "action": action, "result": "not_found", "exit_code": None, "timed_out": False,
                   "output": ""}
        else:
            res = run_action(s, action, draft_id)
            if res["result"] == "uncertain":
                stop = "uncertain"
        note = (f" exit={res['exit_code']}" if res["exit_code"] is not None else " timeout" if res["timed_out"]
                else f" ({res['reason']})" if res.get("reason") else "")
        audit(s, tag, draft_id, res["result"] + note, ip, ref)
        results.append(res)
    counts: dict[str, int] = {}
    for r in results:
        counts[r["result"]] = counts.get(r["result"], 0) + 1
    audit(s, tag, None, "done " + " ".join(f"{k}={v}" for k, v in sorted(counts.items())), ip, ref)
    return {"action": action, "batch": ref, "count": len(results), "counts": counts, "stopped": stop,
            "results": results}
