"""Validators for values read from local engine files and `hermes` CLI output before they reach the API.

Everything here returns either a clean value or None/0, never raises, and imports nothing from `api`, so the
usage parsers (cli_usage.py, account_limits.py) and the config loader (team.py) can share it.
"""
import math
import re
import time
import unicodedata

INT_CAP = 10 ** 12            # token/step counters above this are treated as corrupt (0)
COST_CAP = 1e9                # USD amounts above this are treated as corrupt (None)
TS_MIN = 946684800.0          # 2000-01-01T00:00:00Z
TS_FUTURE_S = 86400.0         # timestamps more than 1 day in the future are rejected
EMAIL_MAX = 120

_IDENT = re.compile(r"[A-Za-z0-9._:/@*+-]{1,80}")              # model / provider / plan ids
_NAME = re.compile(r"[\w .,'&()@+/:#-]{1,80}")                 # org / account / window labels (unicode letters ok)
_EMAIL = re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,100}\.[A-Za-z]{2,24}")


def ident(v, max_len: int = 80) -> str | None:
    """Model/provider-style identifier: ^[A-Za-z0-9._:/@*+-]{1,80}$ (shorter max_len optional), else None."""
    return v if isinstance(v, str) and len(v) <= max_len and _IDENT.fullmatch(v) else None


def name(v, max_len: int = 80) -> str | None:
    """Human label (organization, plan, limit window): letters/digits/space and . , ' & ( ) @ + / : # -,
    surrounding whitespace trimmed, at most max_len chars; anything else (control chars, quotes, <>) -> None."""
    if not isinstance(v, str):
        return None
    s = v.strip()
    return s if 0 < len(s) <= max_len and _NAME.fullmatch(s) else None


def email(v) -> str | None:
    """Plain email address of at most EMAIL_MAX chars, else None."""
    return v if isinstance(v, str) and len(v) <= EMAIL_MAX and _EMAIL.fullmatch(v) else None


def text(v, max_len: int) -> str | None:
    """Free text (limit details, reasons): control/format/private-use chars and line breaks removed,
    whitespace collapsed, cut to max_len; empty -> None."""
    if not isinstance(v, str):
        return None
    s = "".join(" " if unicodedata.category(c) in ("Zl", "Zp") or c in "\t\r\n" else c
                for c in v[: max_len * 4] if unicodedata.category(c)[0] != "C" or c in "\t\r\n")
    s = " ".join(s.split())[:max_len].strip()
    return s or None


def real(v) -> float | None:
    """Finite float of a JSON number (bool, NaN, +/-Infinity and ints too large for a float -> None)."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    try:
        f = float(v)
    except (OverflowError, ValueError):
        return None
    return f if math.isfinite(f) else None


def count(v) -> int:
    """Non-negative counter: finite, > 0 and <= INT_CAP, else 0."""
    f = real(v)
    return int(f) if f is not None and 0 < f <= INT_CAP else 0


def money(v) -> float | None:
    """Non-negative finite amount <= COST_CAP, else None."""
    f = real(v)
    return f if f is not None and 0 <= f <= COST_CAP else None


def epoch(ts, now: float | None = None) -> float | None:
    """Epoch seconds inside [2000-01-01, now + 1 day], else None."""
    f = real(ts)
    if f is None:
        return None
    hi = (time.time() if now is None else now) + TS_FUTURE_S
    return f if TS_MIN <= f <= hi else None
