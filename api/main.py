"""Mission Control V2 — FastAPI application entry point."""
from fastapi import APIRouter, Depends, FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from api import config  # noqa: F401  (fail fast if .env is misconfigured)
from api.middleware import setup_middleware
from api.routers import (activity, agents, cron, dashboard, graphify, kanban, memory, office, openclaw, outbox,
                         public_office, skills, team, usage)
from api.security import require_token
from api.sources.public_office import settings as public_settings

app = FastAPI(title="Mission Control V2", version="0.1.0")
setup_middleware(app)

# Every /api/* route hangs off this router, so auth is enforced in one place.
api = APIRouter(prefix="/api", dependencies=[Depends(require_token)])
# outbox: approve/reject additionally need a TOTP code (api/routers/outbox.py); never under /api/public.
for module in (dashboard, agents, kanban, cron, activity, memory, skills, office, openclaw, usage, graphify, team, outbox):
    api.include_router(module.router)
app.include_router(api)
# The single exception: the opt-in public office feed (GET /api/public/office: allowlisted fields, no auth,
# 404 unless enabled). See api/routers/public_office.py.
app.include_router(public_office.router)

LIVE_PATH = "/live"


def frame_ancestors(extra: list[str]) -> str:
    return "frame-ancestors " + " ".join(["'self'", *extra])


@app.middleware("http")
async def frontend_cache_headers(request, call_next):
    """index.html (and SPA routes) must always be revalidated, otherwise a browser keeps an
    old bundle after a rebuild (e.g. a profile rename leaves avatars blank). Hashed files
    under /assets/ never change content, so they can be cached forever.
    Framing: only the public /live page may be embedded by other origins (its route sets its own CSP);
    everything else, the dashboard included, may only be framed by the same origin."""
    response = await call_next(request)
    path = request.url.path
    if path.startswith("/assets/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif not path.startswith("/api/") and path != "/health":
        response.headers["Cache-Control"] = "no-cache"
    if path != LIVE_PATH and "content-security-policy" not in response.headers:
        response.headers["Content-Security-Policy"] = frame_ancestors([])
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
    return response


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


@app.get(LIVE_PATH, include_in_schema=False)
def live_page() -> FileResponse:
    """Public read-only 3D office page (Vite entry live.html). 404 unless the public office is enabled.
    Embeddable by the origins in `public_office.frame_ancestors` (plus 'self') and nobody else."""
    s = public_settings()
    page = config.FRONTEND_DIST / "live.html"
    if not s["enabled"] or not page.is_file():
        raise HTTPException(status_code=404, detail="Not Found")
    return FileResponse(page, media_type="text/html", headers={
        "Content-Security-Policy": frame_ancestors(s["frame_ancestors"]),
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Content-Type-Options": "nosniff",
    })


# Production frontend (npm run build -> dist/). Mounted last so it never shadows /health,
# /live or /api/*; skipped when the frontend hasn't been built (API-only mode).
if (config.FRONTEND_DIST / "index.html").is_file():
    app.mount("/", StaticFiles(directory=config.FRONTEND_DIST, html=True), name="frontend")
