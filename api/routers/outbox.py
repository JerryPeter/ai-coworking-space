"""Outbox routes: list/inspect outgoing email drafts awaiting approval, approve/reject them with a TOTP code.

Mounted under the token-protected /api router (api/main.py), so every route needs the bearer token, and on
top of that approve/reject need a valid, unused 6-digit TOTP code. Never mounted under /api/public and never
used by the /live page. Off by default; see api/sources/outbox.py for settings and the threat model.

Status codes for POST /approve and /reject (body {"totp": "123456"}):
  200  the CLI ran; `result` says what happened (sent | uncertain | failed | rejected)
  403  {"code": "totp_invalid", "remaining_attempts": n[, "locked", "retry_after"]} | {"code": "totp_replay"}
  404  {"code": "not_found"}   draft is not pending (already sent/rejected, or unknown id)
  409  {"code": "busy"}        another approve/reject is running
  422  malformed id or code (FastAPI validation)
  429  {"code": "locked", "retry_after": s} + Retry-After header
  503  {"code": "disabled" | "not_configured", "reasons": [...]}
401 is used only for the bearer token, so a wrong TOTP code never logs the dashboard out.

POST /batch (body {"action": "approve"|"reject", "ids": [...], "totp": "123456"}): ONE code for 1..20 drafts.
  200  {"action", "batch", "count", "counts": {result: n}, "stopped": null|"uncertain"|"time_budget",
        "results": [{"id", "result": sent|failed|uncertain|rejected|not_found|skipped, ...}]}
  400  {"code": "ids_empty"|"ids_too_many"|"ids_invalid"|"ids_duplicate"|"not_found", "ids": [...]}
       checked BEFORE the code, so a bad selection never burns the code or counts toward the lockout
  403 / 409 / 422 / 429 / 503 as above.
"""
import secrets
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Path, Request
from pydantic import BaseModel, Field

from api.routers.public_office import client_ip
from api.sources import outbox as src

router = APIRouter(prefix="/outbox", tags=["outbox"])

DraftId = Path(..., pattern=src.ID_PATTERN)


class TotpBody(BaseModel):
    totp: str = Field(..., pattern=src.TOTP_PATTERN)


def _unavailable(st: str, reasons: list[str]) -> HTTPException:
    return HTTPException(status_code=503, detail={"code": st, "reasons": reasons})


@router.get("")
def get_outbox() -> dict:
    s = src.settings()
    st, reasons = src.status(s)
    drafts = src.list_drafts(s) if st != "disabled" else []
    return {
        "status": st,
        "reasons": reasons,
        "can_act": st == "ok",
        "count": len(drafts),
        "drafts": drafts,
        "lock": src.lock_info(s) if st != "disabled" else {"locked": False, "retry_after": 0, "failures": 0,
                                                             "max_failures": src.MAX_FAILURES},
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
    }


@router.get("/{draft_id}")
def get_outbox_draft(draft_id: str = DraftId) -> dict:
    s = src.settings()
    st, reasons = src.status(s)
    if st == "disabled":
        raise _unavailable(st, reasons)
    d = src.get_draft(s, draft_id)
    if d is None:
        raise HTTPException(status_code=404, detail={"code": "not_found"})
    return d


def _verify(s: dict, code: str, action: str, draft_id: str | None, ip: str, batch: str | None = None) -> None:
    """One TOTP verification (shared anti-replay + lockout state); maps rejections to HTTP errors."""
    try:
        src.verify_totp(s, code)
    except src.TotpRejected as e:
        src.audit(s, action, draft_id, e.code + (" -> locked" if e.extra.get("locked") else ""), ip, batch)
        if e.code == "locked":
            raise HTTPException(status_code=429, detail={"code": "locked", **e.extra},
                                headers={"Retry-After": str(e.extra["retry_after"])}) from None
        raise HTTPException(status_code=403, detail={"code": e.code, **e.extra}) from None
    except src.SecretError as e:
        src.audit(s, action, draft_id, e.code, ip, batch)
        raise _unavailable("not_configured", [e.code]) from None


def _act(action: str, draft_id: str, body: TotpBody, request: Request) -> dict:
    s = src.settings()
    ip = client_ip(request)
    st, reasons = src.status(s)
    if st != "ok":
        src.audit(s, action, draft_id, st, ip)
        raise _unavailable(st, reasons)
    if not src.action_lock().acquire(blocking=False):
        raise HTTPException(status_code=409, detail={"code": "busy"})
    try:
        if src.get_draft(s, draft_id) is None:
            src.audit(s, action, draft_id, "not_found", ip)
            raise HTTPException(status_code=404, detail={"code": "not_found"})
        _verify(s, body.totp, action, draft_id, ip)
        src.audit(s, action, draft_id, "totp_ok", ip)
        res = src.run_action(s, action, draft_id)
        src.audit(s, action, draft_id, f"{res['result']} exit={res['exit_code']}", ip)
        return res
    finally:
        src.action_lock().release()


class BatchBody(BaseModel):
    action: Literal["approve", "reject"]
    ids: list[str] = Field(..., max_length=1000)   # 1..BATCH_MAX enforced below with a 400 (sanity cap only)
    totp: str = Field(..., pattern=src.TOTP_PATTERN)


@router.post("/batch")
def batch(body: BatchBody, request: Request) -> dict:
    """Approve or reject several selected drafts with ONE TOTP code. Order: status -> lock -> id checks (no TOTP
    state touched) -> one TOTP verification -> sequential CLI runs. See src.run_batch for stop rules."""
    s = src.settings()
    ip = client_ip(request)
    tag = f"batch-{body.action}"
    ref = secrets.token_hex(6)
    st, reasons = src.status(s)
    if st != "ok":
        src.audit(s, tag, None, st, ip, ref)
        raise _unavailable(st, reasons)
    if not src.action_lock().acquire(blocking=False):
        raise HTTPException(status_code=409, detail={"code": "busy"})
    try:
        try:
            ids = src.check_batch_ids(s, body.ids, body.action)
        except src.BatchError as e:
            src.audit(s, tag, None, f"{e.code} n={len(body.ids)}", ip, ref)
            raise HTTPException(status_code=400, detail={"code": e.code, "ids": e.ids,
                                                         "max": src.BATCH_MAX}) from None
        _verify(s, body.totp, tag, None, ip, ref)
        src.audit(s, tag, None, f"totp_ok n={len(ids)}", ip, ref)
        return src.run_batch(s, body.action, ids, ip, ref)
    finally:
        src.action_lock().release()


@router.post("/{draft_id}/approve")
def approve(body: TotpBody, request: Request, draft_id: str = DraftId) -> dict:
    """Send one pending draft via `<cli> approve <id> --confirm` after a valid TOTP code."""
    return _act("approve", draft_id, body, request)


@router.post("/{draft_id}/reject")
def reject(body: TotpBody, request: Request, draft_id: str = DraftId) -> dict:
    """Move one pending draft to rejected via `<cli> reject <id>` after a valid TOTP code."""
    return _act("reject", draft_id, body, request)
