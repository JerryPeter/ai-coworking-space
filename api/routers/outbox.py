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
"""
from datetime import datetime, timezone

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
        try:
            src.verify_totp(s, body.totp)
        except src.TotpRejected as e:
            src.audit(s, action, draft_id, e.code + (" -> locked" if e.extra.get("locked") else ""), ip)
            if e.code == "locked":
                raise HTTPException(status_code=429, detail={"code": "locked", **e.extra},
                                    headers={"Retry-After": str(e.extra["retry_after"])}) from None
            raise HTTPException(status_code=403, detail={"code": e.code, **e.extra}) from None
        except src.SecretError as e:
            src.audit(s, action, draft_id, e.code, ip)
            raise _unavailable("not_configured", [e.code]) from None
        src.audit(s, action, draft_id, "totp_ok", ip)
        res = src.run_action(s, action, draft_id)
        src.audit(s, action, draft_id, f"{res['result']} exit={res['exit_code']}", ip)
        return res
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
