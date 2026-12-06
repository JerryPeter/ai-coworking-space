"""Agent roster / team configuration (names, roles, colors, avatars, 3D-office desks, Workflow diagram).

Read-only. The roster is presentation config that lives in the project; the only ~/.hermes input is
the list of profile names (passed in by callers) used to pick fallback colors.

Resolution order (first match wins):
  1. $MISSION_CONTROL_V2_AGENTS_CONFIG  - explicit path to a JSON file
  2. config/agents.local.json            - per-installation override (git-ignored)
  3. config/agents.example.json          - the committed, generic default roster

The override is merged onto the example per top-level key ("agents", "fallbackPalette", "workflow", "locale",
"public_office", "cli_engines", "cli_discovery", "token_monitor"):
a key present in the override replaces the example's value; a missing key keeps the example's.
Every value is validated and normalized here, because the frontend injects colors into CSS and
renders the strings: invalid entries are dropped and reported in `warnings` (never a 500).
Profiles that are not in the roster still appear in the UI with an automatic fallback identity
(name = profile name, color from `fallbackPalette`: fallback_colors() starts at fallback_index() and
skips colors already in use, so unknown profiles don't share a color while the palette allows).
"""
import json
import os
import re
from pathlib import Path

from api import config
from api.sources import engine_catalog

EXAMPLE_PATH: Path = config.PROJECT_ROOT / "config" / "agents.example.json"
LOCAL_PATH: Path = config.PROJECT_ROOT / "config" / "agents.local.json"

SEATS = ("coo", "cto")          # floor-2 private rooms with a workstation (src/office/OfficeScene3D.ts SEATS)
FIGURES = ("cat",)              # special 3D figures (src/office/OfficeScene3D.ts buildAgent)
DESK_MAX = 12                   # 13 tracked desks, 0..12; 4 = Claude CLI, 5..8 = OpenClaw, 10 = OpenCode (reserved)
TOOL_IDS = ("claude_cli",)      # non-profile ids a Workflow node may reference
DEFAULT_PALETTE = [{"dark": "#94A3B8", "light": "#475569"}]
LOCALES = ("en", "id")          # UI languages (src/i18n); keep in sync with LOCALES there
DEFAULT_LOCALE = "en"
MERGE_KEYS = ("agents", "fallbackPalette", "workflow", "locale", "public_office", "cli_engines", "cli_discovery",
              "token_monitor")
ENGINE_MAX = 12                 # engines shown (config + discovered) (3D office has room for this many engine orbs)
ENGINE_BUILTINS = ("claude", "opencode")   # engines with a dedicated scanner + existing 3D orb
ENGINE_SHAPES = ("ico", "dodeca", "tetra", "octa", "box", "torus")  # src/office/OfficeScene3D.ts ENGINE_GEOS
# The only arguments an engine may ever be run with (version probe). Anything else is rejected.
# Only the long flag: "-v" means verbose on some CLIs, "-V"/"-version" are not universal either, and a bare
# positional word ("version") is a subcommand on some CLIs but a *prompt* on coding agents (`<agent> version`
# could start a model session with network calls and token spend).
ENGINE_VERSION_ARGS = ("--version",)

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_HEX = re.compile(r"^#[0-9A-Fa-f]{6}$")
_PROVIDER = re.compile(r"^[a-z0-9][a-z0-9._-]{0,47}$")   # Hermes provider id (anthropic, opencode-go, ...)
_cache: dict = {}


def _text(v, limit: int = 120) -> str | None:
    return v.strip()[:limit] if isinstance(v, str) and v.strip() else None


def _color(v) -> dict | None:
    if isinstance(v, dict) and all(isinstance(v.get(k), str) and _HEX.match(v[k]) for k in ("dark", "light")):
        return {"dark": v["dark"].upper(), "light": v["light"].upper()}
    return None


def _avatar(v) -> dict | None:
    if not isinstance(v, dict):
        return None
    rows, pal = v.get("rows"), v.get("palette")
    if not (isinstance(rows, list) and len(rows) == 8 and all(isinstance(r, str) and len(r) == 8 for r in rows)):
        return None
    if not isinstance(pal, dict):
        return None
    palette = {k: c.upper() for k, c in pal.items() if isinstance(k, str) and len(k) == 1 and k != "."
               and isinstance(c, str) and _HEX.match(c)}
    return {"rows": rows, "palette": palette}


def _agent(raw, i: int, warnings: list) -> dict | None:
    if not isinstance(raw, dict) or not isinstance(raw.get("id"), str) or not _ID.match(raw["id"]):
        warnings.append(f"agents[{i}]: missing or invalid id, entry ignored")
        return None
    aid = raw["id"]
    name = _text(raw.get("displayName")) or aid
    out = {
        "id": aid,
        "displayName": name,
        "shortName": _text(raw.get("shortName"), 40) or name,
        "role": _text(raw.get("role")) or "Not Available",
        "color": _color(raw.get("color")),
        "avatar": _avatar(raw.get("avatar")),
        "office": {},
    }
    if raw.get("color") is not None and out["color"] is None:
        warnings.append(f"agents[{i}] ({aid}): color must be {{dark, light}} as #RRGGBB, using fallback palette")
    if raw.get("avatar") is not None and out["avatar"] is None:
        warnings.append(f"agents[{i}] ({aid}): avatar must have 8 rows of 8 chars + palette, using default avatar")
    office = raw.get("office")
    office = office if isinstance(office, dict) else {}
    desk = office.get("desk")
    if isinstance(desk, int) and not isinstance(desk, bool) and 0 <= desk <= DESK_MAX:
        out["office"]["desk"] = desk
    elif desk is not None:
        warnings.append(f"agents[{i}] ({aid}): office.desk must be 0..{DESK_MAX}, first free desk is used")
    for key, allowed in (("seat", SEATS), ("figure", FIGURES)):
        val = office.get(key)
        if val in allowed:
            out["office"][key] = val
        elif val is not None:
            warnings.append(f"agents[{i}] ({aid}): office.{key} must be one of {list(allowed)}, ignored")
    return out


def _workflow(raw, warnings: list) -> dict:
    out = {"flows": [], "delegation": {"headers": None, "rows": []}}
    if not isinstance(raw, dict):
        if raw is not None:
            warnings.append("workflow must be an object, ignored")
        return out
    for fi, f in enumerate(raw.get("flows") or []):
        if not isinstance(f, dict) or not _text(f.get("key"), 40) or not isinstance(f.get("stages"), list):
            warnings.append(f"workflow.flows[{fi}]: needs key and stages, flow ignored")
            continue
        stages = []
        for stage in f["stages"]:
            nodes = [{"agent": n.get("agent") if isinstance(n.get("agent"), str) and _ID.match(n["agent"]) else None,
                      "desc": _text(n.get("desc"), 200) or ""}
                     for n in (stage if isinstance(stage, list) else []) if isinstance(n, dict)]
            if nodes:
                stages.append(nodes)
        key = _text(f["key"], 40)
        out["flows"].append({"key": key, "label": _text(f.get("label"), 40) or key,
                             "title": _text(f.get("title")) or key, "stages": stages})
    d = raw.get("delegation")
    if isinstance(d, dict):
        h = d.get("headers")
        if isinstance(h, list) and len(h) == 2 and all(_text(x) for x in h):
            out["delegation"]["headers"] = [_text(x) for x in h]
        out["delegation"]["rows"] = [[_text(r[0], 200), _text(r[1], 200)] for r in d.get("rows") or []
                                     if isinstance(r, list) and len(r) == 2 and _text(r[0]) and _text(r[1])]
    return out


def _read(path: Path) -> tuple[dict | None, str | None]:
    try:
        st = path.stat()
        key = (str(path), st.st_mtime_ns, st.st_size)
        if key not in _cache:
            if len(_cache) > 8:
                _cache.clear()
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return None, f"{path.name}: top level must be a JSON object"
            _cache[key] = data
        return _cache[key], None
    except FileNotFoundError:
        return None, f"{path.name}: not found"
    except (OSError, ValueError) as e:
        return None, f"{path.name}: unreadable ({type(e).__name__}: {e})"


def _override_path() -> tuple[str, Path | None]:
    env = config.AGENTS_CONFIG_PATH
    if env is not None:
        return "env", env
    if LOCAL_PATH.is_file():
        return "local", LOCAL_PATH
    return "example", None


def load_team() -> dict:
    """Normalized team config + where it came from. Never raises for bad user config."""
    warnings: list[str] = []
    base, err = _read(EXAMPLE_PATH)
    if base is None:
        warnings.append(err or "example roster unreadable")
        base = {}
    source, path = _override_path()
    merged = dict(base)
    if path is not None:
        over, err = _read(path)
        if over is None:
            warnings.append(f"override ignored, using the example roster: {err}")
            source = "example"
        else:
            merged.update({k: v for k, v in over.items() if k in MERGE_KEYS})

    agents, seen, seats = [], set(), set()
    for i, raw in enumerate(merged.get("agents") or []):
        a = _agent(raw, i, warnings)
        if a is None:
            continue
        if a["id"] in seen:
            warnings.append(f"agents[{i}]: duplicate id {a['id']!r}, entry ignored")
            continue
        seat = a["office"].get("seat")
        if seat in seats:
            warnings.append(f"agents[{i}] ({a['id']}): seat {seat!r} already taken, ignored")
            a["office"].pop("seat")
        elif seat:
            seats.add(seat)
        seen.add(a["id"])
        agents.append(a)
    palette = [c for c in (_color(c) for c in merged.get("fallbackPalette") or []) if c] or DEFAULT_PALETTE
    locale, locale_source = _locale(merged.get("locale"), warnings)
    return {
        "source": source,               # "env" | "local" | "example"
        "file": path.name if path is not None and source != "example" else EXAMPLE_PATH.name,
        "locale": locale,               # UI language: "en" | "id"
        "locale_source": locale_source,  # "env" | "config" | "default"
        "agents": agents,
        "fallbackPalette": palette,
        "workflow": _workflow(merged.get("workflow"), warnings),
        "public_office": _public_office(merged.get("public_office"), warnings),
        "cli_engines": _cli_engines(merged.get("cli_engines"), palette, warnings),
        "cli_discovery": _cli_discovery(merged.get("cli_discovery"), warnings),
        "token_monitor": _token_monitor(merged.get("token_monitor"), warnings),
        "warnings": warnings,
    }


def _str_list(v, limit: int, max_len: int) -> list[str] | None:
    if not isinstance(v, list):
        return None
    return [s.strip()[:max_len] for s in v if isinstance(s, str) and s.strip()][:limit]


USAGE_KINDS = ("claude_code", "opencode", "commandcode", "antigravity")  # api/sources/cli_usage.py parsers


def _usage_source(raw, where: str, warnings: list) -> dict | None:
    """Optional {kind, path} telling the token monitor where an engine keeps its local usage data.
    path must be "~/..." or absolute, <= 200 chars; invalid -> warning, the kind's default is used."""
    if raw is None:
        return None
    kind = raw.get("kind") if isinstance(raw, dict) else None
    path = raw.get("path") if isinstance(raw, dict) else None
    if kind not in USAGE_KINDS:
        warnings.append(f"{where}: usage_source.kind must be one of {list(USAGE_KINDS)}, ignored")
        return None
    if path is not None and not (isinstance(path, str) and 0 < len(path) <= 200 and "\0" not in path
                                 and (path.startswith("~/") or path.startswith("/"))):
        warnings.append(f"{where}: usage_source.path must start with \"~/\" or \"/\" (max 200 chars), using default")
        path = None
    if path is not None:
        from api.sources.cli_usage import ALLOWED_ROOTS, contained_source   # lazy: avoids an import cycle
        if contained_source(kind, path, Path.home()) is None:
            warnings.append(f"{where}: usage_source.path must resolve inside one of {list(ALLOWED_ROOTS[kind])} "
                            "under HOME, using default")
            path = None
    return {"kind": kind, "path": path}


def _engine(e: dict, binv: str, where: str, palette: list, warnings: list, builtins: set) -> dict:
    """One validated engine record (shared by `cli_engines` entries and the built-in catalog)."""
    eid = e["id"]
    builtin = e.get("builtin")
    if builtin is not None and (builtin not in ENGINE_BUILTINS or builtin in builtins):
        warnings.append(f"{where}: builtin must be one of {list(ENGINE_BUILTINS)} "
                        "and used once, treated as a generic engine")
        builtin = None
    if builtin:
        builtins.add(builtin)
    vargs = e.get("version_args", ["--version"])
    if not (isinstance(vargs, list) and len(vargs) == 1 and all(a in ENGINE_VERSION_ARGS for a in vargs)):
        warnings.append(f"{where}: version_args may only use {list(ENGINE_VERSION_ARGS)}, "
                        "using [\"--version\"]")
        vargs = ["--version"]
    color = e.get("color")
    if isinstance(color, str) and _HEX.match(color):
        color = {"dark": color, "light": color}
    col = _color(color)
    if color is not None and col is None:
        warnings.append(f"{where}: color must be #RRGGBB or {{dark, light}}, using fallback palette")
    if col is None:
        col = dict(palette[fallback_index("engine:" + eid, len(palette))])
    shape = e.get("shape")
    if shape is not None and shape not in ENGINE_SHAPES:
        warnings.append(f"{where}: shape must be one of {list(ENGINE_SHAPES)}, using \"ico\"")
        shape = None
    name = _text(e.get("name"), 60) or eid
    glyph = _text(e.get("glyph"), 4) or "".join(w[0] for w in name.split()[:3]).upper()
    match = _str_list(e.get("process_match"), 8, 120)
    if not match:
        match = [Path(binv).name]
    rec = {
        "id": eid, "name": name, "bin": binv, "version_args": list(vargs),
        "process_match": match, "process_ignore": _str_list(e.get("process_ignore"), 16, 60) or [],
        "builtin": builtin, "color": col, "glyph": glyph, "shape": shape or "ico",
    }
    us = _usage_source(e.get("usage_source"), where, warnings)
    if us:
        rec["usage_source"] = us
    # Account/provider whose limits this engine spends (Token Monitor "account limits"). Optional:
    # builtin "opencode" falls back to OpenCode's recently used provider; account_usage=false marks a
    # provider `hermes usage` can't report (shown as "limit not available" without a call).
    ap = e.get("account_provider")
    if ap is not None and not (isinstance(ap, str) and _PROVIDER.match(ap)):
        warnings.append(f"{where}: account_provider must be a provider id, ignored")
        ap = None
    if ap:
        rec["account_provider"] = ap
        rec["account_usage"] = e.get("account_usage") is not False
    return rec


def _cli_engines(raw, palette: list, warnings: list, catalog=None) -> list[dict]:
    """Optional `cli_engines` config: overrides, pins and hides on top of the built-in catalog
    (api/sources/engine_catalog.py); api/sources/engines.py discovers and detects.

    Each entry: id, name, bin (command on PATH, absolute path or ~/path), version_args (allowlisted
    flags only, default ["--version"]), process_match (program basenames, or path substrings when they
    contain "/"), process_ignore (args that make a process not count), builtin ("claude" | "opencode":
    status from the existing scanner, existing 3D orb), color ({dark, light} or "#RRGGBB"), glyph
    (1-4 chars), shape (3D orb geometry), hidden (bool). Invalid entries are dropped with a warning.

    id of a catalog engine: merged over the catalog entry (config wins per field). Without `bin` it is an
    override (pinned=False: shown only when discovery finds the CLI); with `bin` it is pinned (always shown,
    offline when not installed). Other ids need `bin` and are always pinned. `"hidden": true` -> record
    {"id", "hidden": True} only: never shown and excluded from discovery, `bin` not required.
    Records carry origin="config", pinned, hidden and bins (catalog candidates, [] for other ids).
    ENGINE_MAX applies to the entries that are not hidden."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        warnings.append("cli_engines must be a list, ignored")
        return []
    out: list[dict] = []
    seen: set = set()
    builtins: set = set()
    shown = 0
    for i, e in enumerate(raw):
        if not isinstance(e, dict) or not isinstance(e.get("id"), str) or not _ID.match(e["id"]):
            warnings.append(f"cli_engines[{i}]: missing or invalid id, entry ignored")
            continue
        eid = e["id"]
        where = f"cli_engines[{i}] ({eid})"
        if eid in seen:
            warnings.append(f"cli_engines[{i}]: duplicate id {eid!r}, entry ignored")
            continue
        hidden = e.get("hidden")
        if hidden is not None and not isinstance(hidden, bool):
            warnings.append(f"{where}: hidden must be true/false, ignored")
            hidden = False
        if hidden:
            out.append({"id": eid, "hidden": True})
            seen.add(eid)
            continue
        cat = engine_catalog.get(eid, catalog)
        binv = _text(e.get("bin"), 300)
        if binv and "\0" in binv:
            binv = None
        if not binv and e.get("bin") is not None and cat:
            warnings.append(f"{where}: bin must be a command or path, using discovery")
        if not binv and not cat:
            warnings.append(f"{where}: bin is required, entry ignored")
            continue
        if shown >= ENGINE_MAX:
            warnings.append(f"cli_engines: more than {ENGINE_MAX} engines, {eid!r} and later ignored")
            break
        merged = {**cat, **{k: v for k, v in e.items() if k != "bins"}} if cat else e
        rec = _engine(merged, binv or cat["bins"][0], where, palette, warnings, builtins)
        rec.update(origin="config", pinned=bool(binv), hidden=False, bins=list(cat["bins"]) if cat else [])
        out.append(rec)
        seen.add(eid)
        shown += 1
    return out


def catalog_engines(catalog=None, warnings: list | None = None) -> list[dict]:
    """Validated records of every built-in catalog entry (origin="catalog", bin = first candidate command).
    Pure: no filesystem access (catalog entries carry no usage_source path)."""
    warnings = [] if warnings is None else warnings
    builtins: set = set()
    out = []
    for e in (engine_catalog.CATALOG if catalog is None else catalog):
        rec = _engine(e, e["bins"][0], f"catalog ({e['id']})", DEFAULT_PALETTE, warnings, builtins)
        rec.update(origin="catalog", pinned=False, hidden=False, bins=list(e["bins"]))
        out.append(rec)
    return out


DISCOVERY_DIRS_MAX = 8


def _cli_discovery(raw, warnings: list) -> dict:
    """`cli_discovery`: {"enabled": bool (default true), "extra_dirs": [str]}. Syntax only (no filesystem
    access: load_team runs on every request); engines.safe_dir() checks the dirs at discovery time.
    extra_dirs: "/..." or "~/..." (<= 200 chars, no NUL), max DISCOVERY_DIRS_MAX, expanduser + normpath,
    duplicates dropped; invalid entries dropped with a warning."""
    out = {"enabled": True, "extra_dirs": []}
    if raw is None:
        return out
    if not isinstance(raw, dict):
        warnings.append("cli_discovery must be an object, ignored")
        return out
    val = raw.get("enabled")
    if isinstance(val, bool):
        out["enabled"] = val
    elif val is not None:
        warnings.append("cli_discovery.enabled must be true/false, using true")
    dirs = raw.get("extra_dirs")
    if dirs is not None and not isinstance(dirs, list):
        warnings.append("cli_discovery.extra_dirs must be a list of directories, ignored")
        dirs = None
    for d in dirs or []:
        if not (isinstance(d, str) and 0 < len(d) <= 200 and "\0" not in d
                and (d.startswith("/") or d.startswith("~/"))):
            warnings.append(f"cli_discovery.extra_dirs: {str(d)[:60]!r} must start with \"/\" or \"~/\" "
                            "(max 200 chars), ignored")
            continue
        norm = os.path.normpath(os.path.expanduser(d))
        if norm in out["extra_dirs"]:
            continue
        if len(out["extra_dirs"]) >= DISCOVERY_DIRS_MAX:
            warnings.append(f"cli_discovery.extra_dirs: more than {DISCOVERY_DIRS_MAX} dirs, {d[:60]!r} ignored")
            continue
        out["extra_dirs"].append(norm)
    return out


_ORIGIN = re.compile(r"^https://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:[0-9]{1,5})?$")
OWNER_NAME_MAX = 60
_OWNER_BAD = re.compile(r"[\x00-\x1f\x7f<>]")


def _public_office(raw, warnings: list) -> dict:
    """Public read-only 3D office page (/live + GET /api/public/office). Off unless explicitly enabled.

    enabled         - `public_office.enabled` (bool), overridden by $MISSION_CONTROL_V2_PUBLIC_OFFICE (1/0)
    openclaw        - also show OpenClaw team agents (name + status only); default false
    frame_ancestors - https origins allowed to embed /live in an iframe (CSP frame-ancestors, besides 'self')
    owner_name      - optional short owner name shown in the /live "How it works" panel (<= 60 chars after
                      strip, no control characters, no "<" / ">"); the key is left out when unset or invalid
    """
    out = {"enabled": False, "openclaw": False, "frame_ancestors": []}
    if raw is not None and not isinstance(raw, dict):
        warnings.append("public_office must be an object, ignored (public page disabled)")
        raw = None
    raw = raw or {}
    for key in ("enabled", "openclaw"):
        val = raw.get(key)
        if isinstance(val, bool):
            out[key] = val
        elif val is not None:
            warnings.append(f"public_office.{key} must be true/false, using false")
    fa = raw.get("frame_ancestors")
    if fa is not None and not isinstance(fa, list):
        warnings.append("public_office.frame_ancestors must be a list of https origins, ignored")
        fa = None
    for o in fa or []:
        if isinstance(o, str) and len(o) <= 200 and _ORIGIN.match(o.strip()):
            if o.strip() not in out["frame_ancestors"] and len(out["frame_ancestors"]) < 8:
                out["frame_ancestors"].append(o.strip())
        else:
            warnings.append(f"public_office.frame_ancestors: {str(o)[:60]!r} is not an https origin, ignored")
    owner = raw.get("owner_name")
    if owner is not None:
        s = owner.strip() if isinstance(owner, str) else None
        if s is None:
            warnings.append("public_office.owner_name must be a string, ignored")
        elif len(s) > OWNER_NAME_MAX:
            warnings.append(f"public_office.owner_name is longer than {OWNER_NAME_MAX} characters, ignored")
        elif _OWNER_BAD.search(s):
            warnings.append("public_office.owner_name must not contain control characters or '<' / '>', ignored")
        elif s:
            out["owner_name"] = s
    env = config.PUBLIC_OFFICE
    if env in ("1", "true", "yes", "on"):
        out["enabled"] = True
    elif env in ("0", "false", "no", "off"):
        out["enabled"] = False
    elif env:
        warnings.append("MISSION_CONTROL_V2_PUBLIC_OFFICE must be 1 or 0, ignored")
    return out


def _token_monitor(raw, warnings: list) -> dict:
    """Token Monitor options. mask_account_email (bool, default false): show account emails as a***@domain
    in the authenticated dashboard too (they are never part of /api/public/* or /live)."""
    out = {"mask_account_email": False}
    if raw is None:
        return out
    if not isinstance(raw, dict):
        warnings.append("token_monitor must be an object, ignored")
        return out
    val = raw.get("mask_account_email")
    if isinstance(val, bool):
        out["mask_account_email"] = val
    elif val is not None:
        warnings.append("token_monitor.mask_account_email must be true/false, using false")
    return out


def _locale(raw, warnings: list) -> tuple[str, str]:
    """UI locale: $MISSION_CONTROL_V2_LOCALE, else the config's top-level "locale", else "en"."""
    env = config.LOCALE
    if env:
        if env in LOCALES:
            return env, "env"
        warnings.append(f"MISSION_CONTROL_V2_LOCALE must be one of {list(LOCALES)}, ignored")
    if raw is not None:
        if isinstance(raw, str) and raw.strip().lower() in LOCALES:
            return raw.strip().lower(), "config"
        warnings.append(f"locale must be one of {list(LOCALES)}, using {DEFAULT_LOCALE!r}")
    return DEFAULT_LOCALE, "default"


def fallback_index(profile: str, n: int) -> int:
    """FNV-1a 32-bit hash of the profile name mod n; src/theme/agents.ts uses the same function."""
    h = 2166136261
    raw = profile.encode("utf-16-le")  # JS charCodeAt() = UTF-16 code units
    for i in range(0, len(raw), 2):
        h = ((h ^ int.from_bytes(raw[i:i + 2], "little")) * 16777619) & 0xFFFFFFFF
    return h % n if n else 0


def agent_colors(team: dict | None = None) -> tuple[dict, list]:
    """(profile -> dark hex for configured agents, fallback palette dark hexes)."""
    team = team or load_team()
    return ({a["id"]: a["color"]["dark"] for a in team["agents"] if a["color"]},
            [c["dark"] for c in team["fallbackPalette"]])


def fallback_colors(profiles: list[str], team: dict | None = None) -> dict:
    """Colors for profiles that are not in the roster, avoiding duplicates where the palette allows.

    Deterministic: profiles are visited in sorted order; each starts at fallback_index() and probes
    forward to the first palette color not yet used by a roster agent or an earlier fallback.
    When the palette is exhausted the hashed color is reused."""
    team = team or load_team()
    palette = team["fallbackPalette"]
    known = {a["id"] for a in team["agents"]}
    used = {a["color"]["dark"] for a in team["agents"] if a["color"]}
    out = {}
    for name in sorted(p for p in set(profiles) if p not in known):
        start = fallback_index(name, len(palette))
        pick = next((palette[(start + k) % len(palette)] for k in range(len(palette))
                     if palette[(start + k) % len(palette)]["dark"] not in used), palette[start])
        used.add(pick["dark"])
        out[name] = pick
    return out


def agent_color(profile: str, team: dict | None = None, fallbacks: dict | None = None) -> str:
    known, palette = agent_colors(team)
    if profile in known:
        return known[profile]
    if fallbacks and profile in fallbacks:
        return fallbacks[profile]["dark"]
    return palette[fallback_index(profile, len(palette))]
