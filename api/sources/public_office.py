"""Public, read-only 3D office feed: team names + coarse status only (GET /api/public/office).

Served WITHOUT auth, so the payload is built as a brand-new dict from an explicit allowlist; nothing is
copied wholesale from the authenticated feeds. Per agent only:
  id (opaque HMAC, not the profile name), kind, displayName, shortName, role, color, desk, seat, figure, status
plus the coarse state of the two tool orbs, the CLI engines (last cached discovery + pinned config) (opaque id, name, builtin, status,
color, glyph, shape) and generated_at. Never: tasks, sessions, memory, models, tokens,
paths, pids, cmdlines, reasons, timestamps of activity, engine versions (fingerprinting; they stay on the
authenticated GET /api/engines). Building this feed never executes an engine (no version probe).

Who appears:
  - Hermes profiles that are listed in the agents roster (profiles not in the roster are left out, so no
    raw profile name ever leaks), in roster order;
  - OpenClaw team agents only when `public_office.openclaw` is true (short display name + status).
Status: working (kanban Running/Review or a live session) | idle | offline (stopped or unknown).

The result is cached for CACHE_TTL seconds, so the underlying sources are read at most once per window
whatever the request rate.
"""
import hashlib
import hmac
import threading
import time
from datetime import datetime, timezone

from api import config
from api.sources import claude_tool, engines, openclaw, opencode, team
from api.sources.office import office_state

CACHE_TTL = 5.0
STATUSES = ("working", "idle", "offline")
AGENT_KEYS = ("id", "kind", "displayName", "shortName", "role", "color", "desk", "seat", "figure", "status")
ENGINE_KEYS = ("id", "name", "builtin", "status", "color", "glyph", "shape")
TOP_KEYS = ("locale", "agents", "tools", "engines", "owner_name", "generated_at")

# OpenClaw team: fixed desks 5..8 and colors, same as the dashboard's 3D office (src/views/Office.tsx).
OPENCLAW_ORDER = ("chief", "researcher", "writer", "reviewer")
OPENCLAW_COLOR = {"chief": "#E2A91A", "researcher": "#22A3B3", "writer": "#2F9E6F", "reviewer": "#6B7785"}
OPENCLAW_FALLBACK = ("#E4572E", "#3D7FD9", "#8A5CD0", "#D9488F")

_lock = threading.Lock()
_cache: dict = {"at": 0.0, "data": None}


def public_id(kind: str, name: str) -> str:
    """Stable opaque id: HMAC-SHA256 keyed by the server's API token (never exposed), so ids can't be
    reversed or guessed from a list of likely profile names."""
    mac = hmac.new(config.CONTROL_CENTER_API_TOKEN.encode(), f"{kind}:{name}".encode(), hashlib.sha256)
    return "a-" + mac.hexdigest()[:12]


def _status(state: str) -> str:
    return {"working": "working", "reviewing": "working", "idle": "idle"}.get(state, "offline")


def _agent(kind: str, name: str, display: str, short: str, role: str, color: str,
           desk, seat, figure, status: str) -> dict:
    return {"id": public_id(kind, name), "kind": kind, "displayName": display, "shortName": short,
            "role": role, "color": color, "desk": desk, "seat": seat, "figure": figure,
            "status": status if status in STATUSES else "offline"}


def build_public_office(settings: dict | None = None) -> dict:
    roster = team.load_team()
    settings = settings or roster["public_office"]
    states = {a["name"]: a["state"] for a in office_state()["agents"]}
    agents = []
    for a in roster["agents"]:
        if a["id"] not in states:      # roster entry without a Hermes profile on this host
            continue
        role = a["role"] if a["role"] != "Not Available" else ""
        color = a["color"]["dark"] if a["color"] else roster["fallbackPalette"][0]["dark"]
        o = a["office"]
        agents.append(_agent("hermes", a["id"], a["displayName"], a["shortName"], role, color,
                             o.get("desk"), o.get("seat"), o.get("figure"), _status(states[a["id"]])))
    if settings.get("openclaw"):
        oc = openclaw.openclaw_agents()
        gw_up = oc["gateway"] == "running"
        names = sorted((x for x in oc["agents"]), key=lambda x: (
            OPENCLAW_ORDER.index(x["name"]) if x["name"] in OPENCLAW_ORDER else 99, x["name"]))
        for i, x in enumerate(names):
            n = x["name"]
            st = "working" if x.get("is_running") else ("idle" if gw_up else "offline")
            desk = 5 + OPENCLAW_ORDER.index(n) if n in OPENCLAW_ORDER else None
            color = OPENCLAW_COLOR.get(n, OPENCLAW_FALLBACK[i % len(OPENCLAW_FALLBACK)])
            label = str(x.get("display_name") or "")[:40] or "Agent"
            agents.append(_agent("openclaw", n, label, label, "OpenClaw", color, desk, None, None, st))
    claude = claude_tool.scan_claude_tool()["state"]
    opc = opencode.scan_opencode()["state"]
    # Cached discovery; on a cold or expired cache this request may run the stat-only discovery scan
    # (shutil.which + stat, single-flight under engines._dlock). No version probe (probe=False): building
    # this feed never runs an engine, and only the ENGINE_KEYS fields below leave (no path, no version).
    detected = engines.detect(engines.registry(roster, refresh=False), probe=False)
    pub_engines = [{
        "id": public_id("engine", e["id"]), "name": e["name"][:40], "builtin": e["builtin"],
        "status": e["status"] if e["status"] in STATUSES else "offline",
        "color": e["color"]["dark"], "glyph": e["glyph"], "shape": e["shape"],
    } for e in detected]
    return {
        "locale": roster["locale"],
        "agents": agents,
        "tools": {
            "claude": claude if claude in ("working", "idle") else "offline",
            "opencode": opc if opc in ("working", "standby") else "offline",
        },
        "engines": pub_engines,
        # Validated in team._public_office (<= 60 chars, no control chars / "<" ">"); null when unset.
        "owner_name": settings.get("owner_name") or None,
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
    }


def settings() -> dict:
    return team.load_team()["public_office"]


def public_office(now: float | None = None) -> dict:
    """Cached payload (CACHE_TTL seconds). One computation at a time; concurrent callers share it."""
    now = time.monotonic() if now is None else now
    with _lock:
        if _cache["data"] is None or now - _cache["at"] >= CACHE_TTL:
            _cache["data"] = build_public_office()
            _cache["at"] = now
        return _cache["data"]


def clear_cache() -> None:
    with _lock:
        _cache.update(at=0.0, data=None)
