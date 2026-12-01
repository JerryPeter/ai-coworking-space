"""Tests for api/sources/team.py (agent roster config) - temp files only, the real config/ is never touched.

Run: .venv/bin/python tests/test_team.py   (no .env needed: tests/_dummy_token.py sets a dummy token)
"""
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api import config  # noqa: E402
from api.sources import team  # noqa: E402

failed = 0
checks = 0


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


with tempfile.TemporaryDirectory() as d:
    tmp = Path(d)
    team.LOCAL_PATH = tmp / "agents.local.json"      # missing -> example roster
    config.AGENTS_CONFIG_PATH = None
    config.LOCALE = ""                                 # ignore a MISSION_CONTROL_V2_LOCALE from the real .env

    # 1. committed example: generic, valid, no warnings
    t = team.load_team()
    ids = [a["id"] for a in t["agents"]]
    check("example: source", t["source"], "example")
    check("example: no warnings", t["warnings"], [])
    check("example: generic ids", ids,
          ["default", "engineering_lead", "developer", "designer", "video_editor", "creative_lead", "security"])
    check("example: every agent has color + avatar", all(a["color"] and a["avatar"] for a in t["agents"]), True)
    check("example: seats", {a["id"]: a["office"].get("seat") for a in t["agents"] if a["office"].get("seat")},
          {"default": "coo", "engineering_lead": "cto"})
    check("example: workflow flows", [f["key"] for f in t["workflow"]["flows"]], ["engineering", "video", "research", "security"])
    flow_agents = {n["agent"] for f in t["workflow"]["flows"] for s in f["stages"] for n in s}
    check("example: flow agents are roster ids / claude_cli / user",
          flow_agents <= set(ids) | {"claude_cli", None}, True)
    check("example: fallback palette", len(t["fallbackPalette"]) >= 4, True)

    # 2. local override replaces only the keys it has; bad values -> warnings, never an exception
    team.LOCAL_PATH.write_text(json.dumps({"agents": [
        {"id": "alpha", "displayName": "Alpha One", "color": {"dark": "#112233", "light": "#445566"},
         "office": {"desk": 3, "seat": "cto", "figure": "cat"}},
        {"id": "beta", "color": {"dark": "red", "light": "#000000"}, "office": {"desk": 99, "seat": "ceo"},
         "avatar": {"rows": ["x"], "palette": {}}},
        {"id": "gamma", "office": {"seat": "cto"}},
        {"id": "alpha"},
        {"id": "../etc"},
        "nonsense",
    ]}))
    t = team.load_team()
    check("local: source", (t["source"], t["file"]), ("local", "agents.local.json"))
    check("local: valid ids kept, dupes/invalid dropped", [a["id"] for a in t["agents"]], ["alpha", "beta", "gamma"])
    a, b, g = t["agents"]
    check("local: alpha normalized", (a["displayName"], a["shortName"], a["role"], a["color"], a["office"]),
          ("Alpha One", "Alpha One", "Not Available", {"dark": "#112233", "light": "#445566"},
           {"desk": 3, "seat": "cto", "figure": "cat"}))
    check("local: beta bad color/desk/seat/avatar dropped", (b["displayName"], b["color"], b["avatar"], b["office"]),
          ("beta", None, None, {}))
    check("local: second seat holder loses seat", g["office"], {})
    check("local: warnings reported", len(t["warnings"]) >= 6, True)
    check("local: workflow inherited from example", len(t["workflow"]["flows"]), 4)
    check("local: agent_color configured", team.agent_color("alpha", t), "#112233")
    pal = [c["dark"] for c in t["fallbackPalette"]]
    check("local: agent_color fallback from palette", team.agent_color("unknown_profile", t) in pal, True)
    check("local: fallback stable", team.agent_color("unknown_profile", t), team.agent_color("unknown_profile", t))

    # 2b. fallback assignment: unique while the palette lasts, skips roster colors, deterministic
    t2 = team.load_team()
    names = [f"p{i}" for i in range(6)] + ["alpha"]
    fb = team.fallback_colors(names, t2)
    check("fallbacks: roster ids excluded", "alpha" in fb, False)
    check("fallbacks: unique colors", len({c["dark"] for c in fb.values()}), 6)
    check("fallbacks: from palette", all(c in t2["fallbackPalette"] for c in fb.values()), True)
    check("fallbacks: order-independent", team.fallback_colors(list(reversed(names)), t2), fb)
    check("fallbacks: agent_color uses assignment", team.agent_color("p3", t2, fb), fb["p3"]["dark"])
    many = team.fallback_colors([f"q{i}" for i in range(20)], t2)
    check("fallbacks: palette exhausted -> still a palette color",
          all(c in t2["fallbackPalette"] for c in many.values()) and len(many) == 20, True)

    # 3. FNV-1a must match src/theme/agents.ts fallbackIndex() (values computed with the JS implementation)
    check("fnv1a 'default' (JS value)", team.fallback_index("default", 2**32), 2470140894)
    check("fnv1a 'unknown_profile' (JS value)", team.fallback_index("unknown_profile", 2**32), 1263778767)
    check("fnv1a non-BMP (JS value, UTF-16 units)", team.fallback_index("t\u00fcrk\u00e7e-\U0001F600", 2**32), 2783128148)
    check("fnv1a empty -> offset basis", team.fallback_index("", 2**32), 2166136261)
    check("fnv1a 'a'", team.fallback_index("a", 2**32), 0xE40C292C)

    # 4. broken override -> example roster + warning
    team.LOCAL_PATH.write_text("{ not json")
    t = team.load_team()
    check("broken local: falls back to example", (t["source"], t["agents"][0]["id"]), ("example", "default"))
    check("broken local: warning", any("override ignored" in w for w in t["warnings"]), True)

    # 5. env path wins over local; missing env file -> example + warning
    env = tmp / "roster.json"
    env.write_text(json.dumps({"agents": [{"id": "envagent"}], "workflow": {"flows": []}}))
    config.AGENTS_CONFIG_PATH = env
    t = team.load_team()
    check("env: source + agents", (t["source"], t["file"], [a["id"] for a in t["agents"]]), ("env", "roster.json", ["envagent"]))
    check("env: workflow replaced", t["workflow"]["flows"], [])
    check("env: no absolute path leaked", str(tmp) in json.dumps(t), False)
    config.AGENTS_CONFIG_PATH = tmp / "missing.json"
    t = team.load_team()
    check("env missing: example used", (t["source"], len(t["agents"])), ("example", 7))
    config.AGENTS_CONFIG_PATH = None

    # 6. UI locale: example "en"; local override "id"; invalid -> "en" + warning; env wins over config
    config.LOCALE = ""
    team.LOCAL_PATH.write_text(json.dumps({}))
    t = team.load_team()
    check("locale: example default", (t["locale"], t["locale_source"]), ("en", "config"))
    team.LOCAL_PATH.write_text(json.dumps({"locale": "ID"}))
    t = team.load_team()
    check("locale: local override (case-insensitive)", (t["locale"], t["locale_source"], t["warnings"]), ("id", "config", []))
    check("locale: roster still from example", len(t["agents"]), 7)
    team.LOCAL_PATH.write_text(json.dumps({"locale": "fr"}))
    t = team.load_team()
    check("locale: unsupported -> en + warning", (t["locale"], any("locale must be" in w for w in t["warnings"])), ("en", True))
    team.LOCAL_PATH.write_text(json.dumps({"locale": 5}))
    check("locale: non-string -> en", team.load_team()["locale"], "en")
    team.LOCAL_PATH.write_text(json.dumps({"locale": "en"}))
    config.LOCALE = "id"
    t = team.load_team()
    check("locale: env wins over config", (t["locale"], t["locale_source"]), ("id", "env"))
    config.LOCALE = "xx"
    t = team.load_team()
    check("locale: bad env ignored + warning",
          (t["locale"], t["locale_source"], any("MISSION_CONTROL_V2_LOCALE" in w for w in t["warnings"])), ("en", "config", True))
    config.LOCALE = ""
    team.LOCAL_PATH.unlink()
    saved_example = team.EXAMPLE_PATH
    team.EXAMPLE_PATH = tmp / "example-without-locale.json"
    team.EXAMPLE_PATH.write_text(json.dumps({"agents": [{"id": "x"}]}))
    t = team.load_team()
    check("locale: no key anywhere -> en default", (t["locale"], t["locale_source"]), ("en", "default"))
    team.EXAMPLE_PATH = saved_example

print(f"{checks - failed}/{checks} passed")
sys.exit(1 if failed else 0)
