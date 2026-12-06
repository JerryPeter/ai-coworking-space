"""Tests for CLI engine auto-discovery: built-in catalog (api/sources/engine_catalog.py), cli_engines override /
pin / hidden and cli_discovery (api/sources/team.py), safe_dir / discover / registry cache (api/sources/engines.py).

Hermetic: engines.EXTRA_DIRS is patched to () and every lookup gets an explicit path_env of temp dirs, so the
CLIs installed on the host never influence results. Stub binaries are `#!/bin/sh` scripts that would write a
marker file if anything executed them; discovery must never do so.
"""
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api.sources import engine_catalog, engines, team  # noqa: E402

failed = 0
checks = 0
PAL = [{"dark": "#111111", "light": "#222222"}]


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


TMP = tempfile.TemporaryDirectory()
ROOT = Path(TMP.name)
MARKERS = ROOT / "markers"
MARKERS.mkdir()


def stub(d: Path, name: str, mode: int = 0o755) -> Path:
    d.mkdir(parents=True, exist_ok=True)
    p = d / name
    p.write_text(f"#!/bin/sh\ntouch '{MARKERS}/ran-{name}'\necho 1.0.0\n")
    p.chmod(mode)
    return p


def mkdir(name: str, mode: int = 0o755) -> Path:
    d = ROOT / name
    d.mkdir(parents=True, exist_ok=True)
    d.chmod(mode)
    return d


def cfg(engines_raw=None, discovery=None, warnings=None) -> dict:
    w = [] if warnings is None else warnings
    return {"cli_engines": team._cli_engines(engines_raw, PAL, w), "cli_discovery": team._cli_discovery(discovery, w)}


def reg(t: dict, path_env: str, **kw) -> list[dict]:
    engines.clear_discovery_cache()
    with patch.object(engines, "EXTRA_DIRS", ()):
        return engines.registry(t, path_env=path_env, **kw)


def ids(recs) -> list[str]:
    return [r["id"] for r in recs]


def by_id(recs, eid) -> dict | None:
    return next((r for r in recs if r["id"] == eid), None)


# ---------------------------------------------------------------- catalog sanity
cat = engine_catalog.CATALOG
check("catalog: unique ids", len({e["id"] for e in cat}), len(cat))
bad = []
for e in cat:
    w: list = []
    got = team._cli_engines([e], PAL, w)
    if w or len(got) != 1:
        bad.append((e["id"], w))
check("catalog: every entry validates through _cli_engines with zero warnings", bad, [])
w = []
recs = team.catalog_engines(warnings=w)
check("catalog_engines: zero warnings, all entries", (w, len(recs)), ([], len(cat)))
check("catalog: no '/' in bins, bins non-empty", all(e["bins"] and all("/" not in b for b in e["bins"]) for e in cat), True)
check("catalog: version_args always ['--version']", {tuple(r["version_args"]) for r in recs}, {("--version",)})
check("catalog: no generic alias as candidate", {"agent", "cmd", "kiro"} & {b for e in cat for b in e["bins"]}, set())
OLD = [  # the four engines config/agents.example.json used to list statically
    ("claude", "Claude Code", {"dark": "#F97316", "light": "#C2410C"}, "CC", "octa", "claude", "anthropic", "claude_code"),
    ("opencode", "OpenCode", {"dark": "#14B8A6", "light": "#0F766E"}, "OPC", "ico", "opencode", None, "opencode"),
    ("antigravity", "Antigravity CLI", {"dark": "#6366F1", "light": "#4338CA"}, "AG", "dodeca", None,
     "antigravity-oauth", "antigravity"),
    ("commandcode", "Command Code", {"dark": "#D946EF", "light": "#A21CAF"}, "CMD", "torus", None,
     "commandcode", "commandcode"),
]
from api.sources import cli_usage  # noqa: E402

check("catalog: first four match the old example roster",
      [(r["id"], r["name"], r["color"], r["glyph"], r["shape"], r["builtin"], r.get("account_provider"),
        cli_usage._kind(r)) for r in recs[:4]], OLD)
check("catalog: commandcode account_usage false + old process_match",
      (recs[3]["account_usage"], recs[3]["process_match"]),
      (False, ["commandcode", "command-code", "cmdc", "node_modules/command-code/"]))
check("catalog: antigravity process_match", recs[2]["process_match"], ["agy"])

# ---------------------------------------------------------------- _cli_discovery syntax
w = []
d = team._cli_discovery({"enabled": "yes", "extra_dirs": ["relative/bin", "/" + "a" * 250, 5, "/opt/x/../tools/bin",
                                                          "/opt/tools/bin", "~/bin", "/nul\0x"]}, w)
check("cli_discovery: invalid entries dropped, normalized, dupes dropped",
      d, {"enabled": True, "extra_dirs": ["/opt/tools/bin", os.path.expanduser("~/bin")]})
check("cli_discovery: warnings (enabled, relative, too long, non-str, NUL)", len(w), 5)
w = []
d = team._cli_discovery({"extra_dirs": [f"/d{i}" for i in range(10)]}, w)
check("cli_discovery: max 8 dirs", (len(d["extra_dirs"]), len(w)), (8, 2))
check("cli_discovery: default", team._cli_discovery(None, []), {"enabled": True, "extra_dirs": []})
w = []
check("cli_discovery: not an object", (team._cli_discovery([1], w), len(w)), ({"enabled": True, "extra_dirs": []}, 1))
check("cli_discovery: in MERGE_KEYS and load_team", ("cli_discovery" in team.MERGE_KEYS,
                                                     "cli_discovery" in team.load_team()), (True, True))

# ---------------------------------------------------------------- cli_engines semantics
w = []
c = team._cli_engines([
    {"id": "codex", "name": "Codex", "color": "#123456"},     # override
    {"id": "gemini", "bin": "~/tools/gemini"},                # pinned catalog id
    {"id": "mycli", "bin": "mycli"},                          # non-catalog, pinned
    {"id": "nobin"},                                          # non-catalog without bin -> dropped
    {"id": "amp", "hidden": True},
    {"id": "ghost", "hidden": True},                          # hidden non-catalog id: harmless
    {"id": "goose", "hidden": "yes", "bin": "goose"},         # non-bool hidden -> warning, ignored
], PAL, w)
check("config: ids kept", ids(c), ["codex", "gemini", "mycli", "amp", "ghost", "goose"])
check("config: override = not pinned, merged over catalog",
      (c[0]["pinned"], c[0]["name"], c[0]["color"], c[0]["glyph"], c[0]["shape"], c[0]["bins"]),
      (False, "Codex", {"dark": "#123456", "light": "#123456"}, "CX", "tetra", ["codex"]))
check("config: catalog id with bin = pinned", (c[1]["pinned"], c[1]["bin"], c[1]["name"]),
      (True, "~/tools/gemini", "Gemini CLI"))
check("config: non-catalog with bin = pinned", (c[2]["pinned"], c[2]["origin"], c[2]["bins"]), (True, "config", []))
check("config: hidden records", (c[3], c[4]), ({"id": "amp", "hidden": True}, {"id": "ghost", "hidden": True}))
check("config: warnings (nobin, hidden non-bool)",
      (len(w), any("nobin" in x and "bin is required" in x for x in w), any("hidden must be" in x for x in w)),
      (2, True, True))
check("config: ENGINE_MAX on the config list (hidden not counted)",
      len([e for e in team._cli_engines([{"id": "h", "hidden": True}] + [{"id": f"e{i}", "bin": "x"} for i in range(20)],
                                        PAL, []) if not e.get("hidden")]), team.ENGINE_MAX)

# ---------------------------------------------------------------- discovery basics
B1 = mkdir("b1")
stub(B1, "codex")
stub(B1, "command-code")        # second candidate of commandcode; "commandcode" itself is missing
stub(B1, "mycli")
r = reg(cfg(), str(B1))
check("discover: present bins listed in catalog order", ids(r), ["commandcode", "codex"])
check("discover: absolute discovered path", by_id(r, "codex")["bin"], str(B1 / "codex"))
check("discover: second candidate when the first is missing", by_id(r, "commandcode")["bin"], str(B1 / "command-code"))
check("discover: origin catalog, internal flags dropped",
      (by_id(r, "codex")["origin"], {"pinned", "hidden", "bins"} & set(by_id(r, "codex"))), ("catalog", set()))
check("discover: absent catalog engine not listed", by_id(r, "gemini"), None)
det = engines.detect(r, proc_root=ROOT / "noproc", probe=False)
check("discover: detect() consumes the registry", [(x["id"], x["installed"], x["origin"]) for x in det],
      [("commandcode", True, "catalog"), ("codex", True, "catalog")])

r = reg(cfg([{"id": "codex", "hidden": True}, {"id": "ghost", "hidden": True}]), str(B1))
check("hidden: hides a discovered catalog engine; hidden unknown id harmless", ids(r), ["commandcode"])
with patch.object(engines.shutil, "which", wraps=shutil.which) as wh:
    reg(cfg([{"id": "codex", "hidden": True}]), str(B1))
check("hidden: excluded from discovery (never looked up)", "codex" in [a.args[0] for a in wh.call_args_list], False)

r = reg(cfg([{"id": "codex", "name": "My Codex", "color": "#ABCDEF", "glyph": "MC"}]), str(B1))
o = by_id(r, "codex")
check("override: applied when installed", (o["name"], o["color"]["dark"], o["glyph"], o["origin"], o["bin"]),
      ("My Codex", "#ABCDEF", "MC", "config", str(B1 / "codex")))
check("override: config entries first", ids(r), ["codex", "commandcode"])
r = reg(cfg([{"id": "gemini", "name": "Gem"}]), str(B1))
check("override: not listed when not installed", by_id(r, "gemini"), None)

r = reg(cfg([{"id": "aider", "bin": "aider"}, {"id": "mycli", "name": "Mine", "bin": "mycli"}]), str(B1))
check("pinned: listed even when missing, non-catalog listed", ids(r)[:2], ["aider", "mycli"])
with patch.object(engines, "EXTRA_DIRS", ()):
    det = engines.detect(r[:2], proc_root=ROOT / "noproc", path_env=str(B1), probe=False)
check("pinned: missing -> offline, present -> installed", [(x["status"], x["installed"]) for x in det],
      [("offline", False), ("unknown", True)])

r = reg(cfg([{"id": "myclaude", "bin": "mycli", "builtin": "claude"}]), str(stub(B1, "claude").parent))
check("builtin: catalog builtin dropped when config already uses it", (by_id(r, "myclaude")["builtin"],
                                                                      by_id(r, "claude")["builtin"]), ("claude", None))
(B1 / "claude").unlink()

r = reg(cfg([{"id": "mycli", "bin": "mycli"}, {"id": "gemini", "name": "Gem"}], {"enabled": False}), str(B1))
check("disabled: config entries only (no discovered engines)", [(x["id"], x["origin"]) for x in r],
      [("mycli", "config"), ("gemini", "config")])
with patch.object(engines.shutil, "which", side_effect=AssertionError("which")) as wh:
    reg(cfg(None, {"enabled": False}), str(B1))
check("disabled: no lookup at all", wh.call_count, 0)

# ---------------------------------------------------------------- dir / file safety
WW = mkdir("ww", 0o777)
stub(WW, "gemini")
os.chmod(WW, 0o777)
r = reg(cfg(), os.pathsep.join([str(WW), str(B1)]))
check("safety: world-writable PATH dir skipped", by_id(r, "gemini"), None)
check("safety: skipped reason recorded", {"dir": str(WW), "reason": "world_writable"} in engines.discovery_info()["skipped"],
      True)
LINK = ROOT / "link-to-ww"
LINK.symlink_to(WW)
_, sk = engines.discover(team.catalog_engines(), str(LINK))
check("safety: symlink to a world-writable dir judged by target", sk, [{"dir": str(LINK), "reason": "world_writable"}])
check("safe_dir: missing", engines.safe_dir(str(ROOT / "nope")), (None, "missing"))
check("safe_dir: not a dir", engines.safe_dir(str(B1 / "codex")), (None, "not_dir"))
check("safe_dir: relative", engines.safe_dir("bin"), (None, "relative"))
check("safe_dir: ok returns realpath", engines.safe_dir(str(B1)), (os.path.realpath(B1), "ok"))
OPEN_PARENT = mkdir("openparent", 0o777)       # world-writable, NOT sticky
INNER = OPEN_PARENT / "bin"
stub(INNER, "qwen")
os.chmod(OPEN_PARENT, 0o777)
check("safe_dir: ancestor world-writable without sticky", engines.safe_dir(str(INNER)), (None, "insecure_parent"))
STICKY = mkdir("sticky", 0o1777)              # like /tmp: allowed as an ancestor
SB = STICKY / "bin"
stub(SB, "qwen")
os.chmod(STICKY, 0o1777)
check("safe_dir: sticky world-writable ancestor allowed", engines.safe_dir(str(SB))[1], "ok")
check("safe_dir: sticky world-writable dir itself rejected", engines.safe_dir(str(STICKY)), (None, "world_writable"))
B2 = mkdir("b2")
stub(B2, "aider", 0o757)                      # world-writable binary
stub(B2, "goose")
r = reg(cfg(), str(B2))
check("safety: world-writable binary skipped, others found", ids(r), ["goose"])
B3 = mkdir("b3")
(B3 / "crush").symlink_to(INNER / "qwen")     # safe dir, but the real file lives under an insecure parent
r = reg(cfg(), str(B3))
check("safety: binary resolving into an insecure dir skipped", ids(r), [])

EXTRA = mkdir("extra")
stub(EXTRA, "amp")
r = reg(cfg(None, {"extra_dirs": [str(EXTRA), str(ROOT / "missing-extra"), str(WW)]}), str(B2))
check("extra_dirs: valid extra dir finds a CLI", ids(r), ["goose", "amp"])
sk = engines.discovery_info()["skipped"]
check("extra_dirs: missing / world-writable extra dirs skipped",
      ({"dir": str(ROOT / "missing-extra"), "reason": "missing"} in sk, {"dir": str(WW), "reason": "world_writable"} in sk),
      (True, True))

# ---------------------------------------------------------------- ENGINE_MAX
BALL = mkdir("ball")
for e in engine_catalog.CATALOG:
    stub(BALL, e["bins"][0])
stub(BALL, "mine1")
PROC = ROOT / "proc"
(PROC / "500").mkdir(parents=True)
(PROC / "500" / "cmdline").write_bytes(str(BALL / "copilot").encode() + b"\0chat\0")
t = cfg([{"id": "mine1", "bin": "mine1"}, {"id": "mine2", "bin": "not-installed-x"}])
r = reg(t, str(BALL), proc_root=PROC)
check("max: capped at ENGINE_MAX", len(r), team.ENGINE_MAX)
check("max: config first, working engine kept, then catalog order",
      ids(r), ["mine1", "mine2", "claude", "opencode", "antigravity", "commandcode", "codex", "gemini", "cursor",
               "aider", "goose", "copilot"])
r = reg(cfg(), str(BALL), proc_root=ROOT / "noproc")
check("max: idle only -> first ENGINE_MAX in catalog order", ids(r), [e["id"] for e in engine_catalog.CATALOG][:team.ENGINE_MAX])

# ---------------------------------------------------------------- cache
C1 = mkdir("c1")
stub(C1, "codex")
t = cfg()
engines.clear_discovery_cache()
with patch.object(engines, "EXTRA_DIRS", ()):
    engines.registry(t, path_env=str(C1))
    with patch.object(engines.shutil, "which", wraps=shutil.which) as wh:
        r = engines.registry(t, path_env=str(C1))
    check("cache: second call within TTL does no which()", (wh.call_count, ids(r)), (0, ["codex"]))
    st = os.stat(C1)
    stub(C1, "gemini")
    os.utime(C1, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
    with patch.object(engines.shutil, "which", wraps=shutil.which) as wh:
        r = engines.registry(t, path_env=str(C1))
    check("cache: dir mtime change invalidates (new install seen at once)", (wh.call_count > 0, ids(r)),
          (True, ["codex", "gemini"]))
    engines._dcache["at"] -= engines.DISCOVERY_TTL + 1
    with patch.object(engines.shutil, "which", wraps=shutil.which) as wh:
        engines.registry(t, path_env=str(C1))
    check("cache: TTL expiry invalidates", wh.call_count > 0, True)
    with patch.object(engines.shutil, "which", wraps=shutil.which) as wh:
        engines.registry(cfg([{"id": "gemini", "hidden": True}]), path_env=str(C1))
    check("cache: hidden ids are part of the signature", wh.call_count > 0, True)
    info = engines.discovery_info()
    check("discovery_info: shape", (info["enabled"], info["found"], isinstance(info["cached_at"], str)),
          (True, ["codex"], True))

    t2 = cfg([{"id": "mine", "bin": "mine"}])
    engines.registry(t2, path_env=str(C1))                    # warm the cache for this signature
    with patch.object(engines.shutil, "which", side_effect=AssertionError("which")) as wh, \
            patch.object(engines, "discover", side_effect=AssertionError("discover")) as dc:
        r = engines.registry(t2, refresh=False, path_env=str(C1))
    check("refresh=False, fresh cache: no which/discover, cached result used",
          (wh.call_count, dc.call_count, ids(r)), (0, 0, ["mine", "codex", "gemini"]))
    engines._dcache["at"] -= engines.DISCOVERY_TTL + 1        # refresh=False honours the TTL too
    with patch.object(engines, "discover", wraps=engines.discover) as dc:
        engines.registry(t2, refresh=False, path_env=str(C1))
    check("refresh=False, expired cache: one stat-only rediscovery", dc.call_count, 1)
    engines.clear_discovery_cache()
    check("discovery_info: empty cache", (engines.discovery_info()["cached_at"], engines.discovery_info()["found"]),
          (None, []))
    r = engines.registry(cfg([{"id": "mine", "bin": "mine"}, {"id": "codex", "name": "X"}]), refresh=False,
                         path_env=str(C1))
    check("refresh=False, empty cache: discovery fills it (override + discovered shown)",
          [(x["id"], x["name"]) for x in r], [("mine", "mine"), ("codex", "X"), ("gemini", "Gemini CLI")])

# ---------------------------------------------------------------- public feed: stat-only discovery, never a probe
import threading  # noqa: E402
from contextlib import ExitStack  # noqa: E402

from api.sources import public_office as po  # noqa: E402

roster = {"locale": "en", "agents": [], "fallbackPalette": PAL, "public_office": {"enabled": True},
          **cfg([{"id": "mine", "bin": "mine"}])}


def public_env(stack: ExitStack) -> dict:
    """Hermetic public-feed context: PATH = C1 only, no EXTRA_DIRS, scanners stubbed, and every way of
    running an engine (subprocess.Popen, run_version, version_of) counted and made to fail."""
    stack.enter_context(patch.dict(os.environ, {"PATH": str(C1)}))
    stack.enter_context(patch.object(engines, "EXTRA_DIRS", ()))
    stack.enter_context(patch.object(po.team, "load_team", return_value=roster))
    stack.enter_context(patch.object(po, "office_state", return_value={"agents": []}))
    stack.enter_context(patch.object(po.claude_tool, "scan_claude_tool", return_value={"state": "idle"}))
    stack.enter_context(patch.object(po.opencode, "scan_opencode", return_value={"state": "idle"}))
    return {
        "popen": stack.enter_context(patch.object(engines.subprocess, "Popen", side_effect=AssertionError("Popen"))),
        "run_version": stack.enter_context(patch.object(engines, "run_version", side_effect=AssertionError("rv"))),
        "version_of": stack.enter_context(patch.object(engines, "version_of", side_effect=AssertionError("vo"))),
    }


def run_calls(m: dict) -> tuple:
    return m["popen"].call_count, m["run_version"].call_count, m["version_of"].call_count


# warm cache (authenticated path ran first): the public feed reuses it, no new scan
engines.clear_discovery_cache()
with ExitStack() as st:
    m = public_env(st)
    engines.registry(roster)
    dc = st.enter_context(patch.object(engines, "discover", side_effect=AssertionError("discover")))
    data = po.build_public_office()
check("public, warm cache: no new discovery, nothing run", (dc.call_count, run_calls(m)), (0, (0, 0, 0)))
check("public, warm cache: pinned config + cached discovery", [e["name"] for e in data["engines"]],
      ["mine", "Codex CLI", "Gemini CLI"])

# (a) cold start: empty cache (as after a restart) -> the public request discovers, stat-only
engines.clear_discovery_cache()
with ExitStack() as st:
    m = public_env(st)
    dc = st.enter_context(patch.object(engines, "discover", wraps=engines.discover))
    data = po.build_public_office()
check("public, cold cache: one stat-only discovery", dc.call_count, 1)
check("public, cold cache: 0 subprocess.Popen / run_version / version_of calls", run_calls(m), (0, 0, 0))
check("public, cold cache: detected engines shown (not just pinned)", [e["name"] for e in data["engines"]],
      ["mine", "Codex CLI", "Gemini CLI"])
check("public, cold cache: engine keys = ENGINE_KEYS (no version, bin_path, path, origin)",
      ({k for e in data["engines"] for k in e}, set(po.ENGINE_KEYS) & {"version", "bin_path", "bin", "path", "origin"}),
      (set(po.ENGINE_KEYS), set()))
check("public, cold cache: no host path anywhere in the payload", str(C1) in repr(data), False)

# (b) 20 concurrent public requests on an empty cache -> exactly one real discover()
engines.clear_discovery_cache()
N = 20
barrier = threading.Barrier(N)
real_discover = engines.discover
results: list = []
errors: list = []


def slow_discover(*a, **k):
    time.sleep(0.05)                     # widen the race window: the others arrive while the scan runs
    return real_discover(*a, **k)


def public_request():
    try:
        barrier.wait()
        results.append([e["name"] for e in po.build_public_office()["engines"]])
    except Exception as exc:  # noqa: BLE001
        errors.append(repr(exc))


with ExitStack() as st:
    m = public_env(st)
    dc = st.enter_context(patch.object(engines, "discover", side_effect=slow_discover))
    threads = [threading.Thread(target=public_request) for _ in range(N)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(30)
check("public, 20 concurrent cold requests: no errors, all answered", (errors, len(results)), ([], N))
check("public, 20 concurrent cold requests: exactly 1 discover() call", dc.call_count, 1)
check("public, 20 concurrent cold requests: same engines for all",
      all(r == ["mine", "Codex CLI", "Gemini CLI"] for r in results), True)
check("public, 20 concurrent cold requests: 0 subprocess / probe calls", run_calls(m), (0, 0, 0))

# ---------------------------------------------------------------- endpoint
from api.routers import team as team_router  # noqa: E402

with patch.object(engines, "engines", return_value=[]), \
        patch.object(engines, "discovery_info", return_value={"enabled": True, "cached_at": None, "found": [],
                                                              "skipped": []}):
    resp = team_router.get_engines()
check("endpoint: discovery block + source text", ("discovery" in resp, "built-in catalog" in resp["source"],
                                                  "cli_engines" in resp["source"]), (True, True, True))

# ---------------------------------------------------------------- nothing was ever executed
check("no stub binary was executed by discovery", sorted(p.name for p in MARKERS.iterdir()), [])

engines.clear_discovery_cache()
for p in (WW, OPEN_PARENT, STICKY):
    os.chmod(p, 0o755)
TMP.cleanup()
print(f"{checks - failed}/{checks} passed")
sys.exit(1 if failed else 0)
