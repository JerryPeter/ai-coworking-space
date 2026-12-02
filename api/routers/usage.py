import threading
import time

from fastapi import APIRouter, Query

from api.sources.account_limits import get_accounts
from api.sources.cli_usage import get_cli_usage
from api.sources.usage import get_limits, get_usage_summary

router = APIRouter(prefix="/usage", tags=["usage"])

_LIMITS_TTL_S = 60  # hermes usage --json shells out; avoid hitting it on every poll
_limits_cache: dict | None = None
_limits_cache_at = 0.0
_CLI_TTL_S = 60     # parsing engine logs is the expensive part; the UI polls every 60 s
_cli_cache: dict = {}   # days -> (monotonic time, result)
_cli_lock = threading.Lock()


@router.get("/cli")
def usage_cli(days: int = Query(30, ge=1, le=365)) -> dict:
    """Token usage of the local CLI engines (Claude Code, OpenCode, Command Code, Antigravity, OpenClaw).
    Cached 60 s per `days`; the lock keeps concurrent polls from parsing the same files twice."""
    with _cli_lock:
        hit = _cli_cache.get(days)
        now = time.monotonic()
        if hit and now - hit[0] < _CLI_TTL_S:
            return hit[1]
        res = get_cli_usage(days)
        if len(_cli_cache) > 16:
            _cli_cache.clear()
        _cli_cache[days] = (time.monotonic(), res)
        return res


@router.get("/summary")
def usage_summary(days: int = Query(30, ge=1, le=365)) -> dict:
    """Hermes token/cost usage across all profiles (auth enforced by the /api router)."""
    return get_usage_summary(days)


@router.get("/accounts")
def usage_accounts() -> dict:
    """Limits of every provider account (Claude, Antigravity, OpenCode Go, OpenRouter, ...) + account name +
    which engines/profiles use it (auth enforced by the /api router; never exposed under /api/public).
    Cached 120 s; see api/sources/account_limits.py."""
    return get_accounts()


@router.get("/limits")
def usage_limits() -> dict:
    """Claude (Anthropic) + OpenCode account rate limits (auth enforced by the /api router).
    Cached for 60s in a module-level variable since this shells out to `hermes usage --json`."""
    global _limits_cache, _limits_cache_at
    now = time.monotonic()
    if _limits_cache is None or now - _limits_cache_at >= _LIMITS_TTL_S:
        _limits_cache = get_limits()
        _limits_cache_at = now
    return _limits_cache
