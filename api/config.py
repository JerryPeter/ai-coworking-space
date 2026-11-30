"""Configuration loaded from .env via python-dotenv."""
import os
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")

CONTROL_CENTER_API_TOKEN: str = os.getenv("CONTROL_CENTER_API_TOKEN", "")
BIND_HOST: str = os.getenv("BIND_HOST", "127.0.0.1")
BIND_PORT: int = int(os.getenv("BIND_PORT", "8742"))
VITE_DEV_PORT: int = 5173

# Pre-rename token variable. It is deliberately NOT used as a fallback; it is only detected so the
# start-up error can tell the operator to rename it. Its value is never read into a message.
_LEGACY_TOKEN_VAR = "MISSION_CONTROL_V2_API_TOKEN"

if not CONTROL_CENTER_API_TOKEN or CONTROL_CENTER_API_TOKEN == "change-me":
    if os.getenv(_LEGACY_TOKEN_VAR, "").strip():
        raise RuntimeError(
            f"CONTROL_CENTER_API_TOKEN is missing; rename {_LEGACY_TOKEN_VAR} to CONTROL_CENTER_API_TOKEN "
            "in .env (the old name is no longer read)"
        )
    raise RuntimeError(
        "CONTROL_CENTER_API_TOKEN is missing or still the placeholder; set it in .env"
    )
if BIND_HOST != "127.0.0.1":
    raise RuntimeError(f"BIND_HOST must be 127.0.0.1 (got {BIND_HOST!r}); this app is local-only")

# Read-only Hermes data root (never written to). Deliberately NOT read from $HERMES_HOME: Hermes
# exports HERMES_HOME=<that profile's dir> into every process it spawns, so a server started from
# inside an agent session would treat one profile as the root and see only "default".
HERMES_HOME: Path = Path(os.getenv("MISSION_CONTROL_V2_HERMES_ROOT", str(Path.home() / ".hermes")))

# Read-only OpenClaw data root (never written to). Contains live secrets: only allowlisted fields
# are ever read from it (see api/sources/openclaw.py).
OPENCLAW_HOME: Path = Path(os.getenv("MISSION_CONTROL_V2_OPENCLAW_ROOT", str(Path.home() / ".openclaw")))

# Optional agent roster file (names, colors, avatars, desks, Workflow). Unset -> config/agents.local.json
# if present, else the generic config/agents.example.json. See api/sources/team.py.
_agents_cfg = os.getenv("MISSION_CONTROL_V2_AGENTS_CONFIG", "").strip()
AGENTS_CONFIG_PATH: Path | None = Path(_agents_cfg).expanduser() if _agents_cfg else None

# Optional UI language ("en" | "id"). Overrides the "locale" key of the agents config; unset -> config, else "en".
LOCALE: str = os.getenv("MISSION_CONTROL_V2_LOCALE", "").strip().lower()

# Optional public read-only 3D office page (/live + GET /api/public/office): "1"/"0" overrides
# `public_office.enabled` in the agents config. Unset -> the config value, which defaults to off.
PUBLIC_OFFICE: str = os.getenv("MISSION_CONTROL_V2_PUBLIC_OFFICE", "").strip().lower()

# Production frontend (Vite build output). Served at / only if it exists.
FRONTEND_DIST: Path = PROJECT_ROOT / "dist"
