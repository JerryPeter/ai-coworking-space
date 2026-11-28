from fastapi import APIRouter

from api.sources.common import list_profiles
from api.sources.team import fallback_colors, load_team

router = APIRouter(tags=["team"])


@router.get("/team")
def get_team() -> dict:
    """Agent roster presentation config (names, roles, colors, avatars, desks, Workflow). See sources/team.py."""
    team = load_team()
    return {
        **team,
        # Colors for existing Hermes profiles that the roster doesn't list (profile names only).
        "fallbacks": fallback_colors(list_profiles(), team),
        "source_note": "MISSION_CONTROL_V2_AGENTS_CONFIG, else config/agents.local.json, "
                       "else config/agents.example.json (project files); fallbacks: profile names "
                       "from ~/.hermes (read-only)",
    }
