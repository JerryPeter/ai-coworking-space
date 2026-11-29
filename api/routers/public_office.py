"""Public (unauthenticated) read-only routes: GET /api/public/office for the /live page.

Mounted on the app directly, NOT under the token-protected /api router (see api/main.py). Every other
/api/* route still requires the bearer token. Disabled by default: 404 unless `public_office.enabled`
(agents config) or MISSION_CONTROL_V2_PUBLIC_OFFICE=1.

Rate limit: a small in-memory sliding window per client IP (RATE_LIMIT requests per RATE_WINDOW seconds).
Behind a reverse proxy on the same host every request comes from 127.0.0.1, so X-Real-IP (then the first
X-Forwarded-For hop) is trusted ONLY when the direct peer is loopback. A proxy-level limit (nginx
limit_req) is still recommended; see README.
"""
import threading
import time
from collections import deque

from fastapi import APIRouter, HTTPException, Request, Response

from api.sources import public_office

router = APIRouter(prefix="/api/public", tags=["public"])

RATE_LIMIT = 60          # requests ...
RATE_WINDOW = 60.0       # ... per this many seconds, per client IP
MAX_CLIENTS = 5000       # bound memory: the table is reset when it grows past this
_LOOPBACK = {"127.0.0.1", "::1"}
_hits: dict[str, deque] = {}
_lock = threading.Lock()


def client_ip(request: Request) -> str:
    peer = request.client.host if request.client else "unknown"
    if peer in _LOOPBACK:
        real = request.headers.get("x-real-ip") or (request.headers.get("x-forwarded-for") or "").split(",")[0]
        real = real.strip()[:64]
        if real:
            return real
    return peer


def allow(key: str, now: float | None = None) -> tuple[bool, int]:
    """(allowed, retry_after_seconds) for one request from `key`."""
    now = time.monotonic() if now is None else now
    with _lock:
        if len(_hits) > MAX_CLIENTS:
            _hits.clear()
        q = _hits.setdefault(key, deque())
        while q and now - q[0] >= RATE_WINDOW:
            q.popleft()
        if len(q) >= RATE_LIMIT:
            return False, max(1, int(RATE_WINDOW - (now - q[0])) + 1)
        q.append(now)
        return True, 0


def reset_rate_limit() -> None:
    with _lock:
        _hits.clear()


@router.get("/office")
def get_public_office(request: Request, response: Response) -> dict:
    """Team names + coarse status for the public 3D office page. No auth; allowlisted fields only."""
    if not public_office.settings()["enabled"]:
        raise HTTPException(status_code=404, detail="Not Found")
    ok, retry = allow(client_ip(request))
    if not ok:
        raise HTTPException(status_code=429, detail="Too Many Requests", headers={"Retry-After": str(retry)})
    response.headers["Cache-Control"] = f"public, max-age={int(public_office.CACHE_TTL)}"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return public_office.public_office()
