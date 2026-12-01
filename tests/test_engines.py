"""Tests for CLI engine detection (api/sources/engines.py) and the cli_engines config (team.py)."""
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api.sources import engines, team  # noqa: E402

failed = 0
checks = 0


def check(label, got, want):
    global failed, checks
    checks += 1
    ok = got == want
    failed += not ok
    print(("PASS" if ok else "FAIL"), label, "" if ok else f"(got {got!r}, want {want!r})")


def write_proc(root: Path, procs: dict):
    for pid, argv in procs.items():
        (root / pid).mkdir()
        (root / pid / "cmdline").write_bytes(b"\0".join(a.encode() for a in argv) + b"\0")


def stub_bin(d: Path, name: str, script: str) -> Path:
    p = d / name
    p.write_text("#!/bin/sh\n" + script + "\n")
    p.chmod(0o755)
    return p


# ---------------------------------------------------------------- config normalization
warn: list = []
pal = [{"dark": "#111111", "light": "#222222"}]
cfg = team._cli_engines([
    {"id": "alpha", "name": "Alpha CLI", "bin": "alpha", "color": "#AABBCC", "shape": "dodeca", "glyph": "AL"},
    {"id": "alpha", "bin": "dup"},
    {"id": "bad id!", "bin": "x"},
    {"id": "nobin"},
    {"id": "evil", "bin": "evil", "version_args": ["run", "rm -rf /"]},
    {"id": "cc", "bin": "claude", "builtin": "claude"},
    {"id": "cc2", "bin": "claude", "builtin": "claude"},
    {"id": "sh", "bin": "sh", "shape": "blob", "color": "red"},
    {"id": "verbose", "bin": "v1", "version_args": ["-v"]},
    {"id": "subcmd", "bin": "v2", "version_args": ["version"]},
    {"id": "twice", "bin": "v3", "version_args": ["--version", "--version"]},
], pal, warn)
ids = [e["id"] for e in cfg]
check("config: valid ids kept, invalid/duplicate/no-bin dropped", ids,
      ["alpha", "evil", "cc", "cc2", "sh", "verbose", "subcmd", "twice"])
check("config: single hex color -> dark+light", cfg[0]["color"], {"dark": "#AABBCC", "light": "#AABBCC"})
check("config: shape kept", cfg[0]["shape"], "dodeca")
check("config: default version_args", cfg[0]["version_args"], ["--version"])
check("config: default process_match = bin basename", cfg[0]["process_match"], ["alpha"])
check("config: non-allowlisted version_args replaced", cfg[1]["version_args"], ["--version"])
check("config: builtin kept once", [cfg[2]["builtin"], cfg[3]["builtin"]], ["claude", None])
check("config: bad shape -> ico", cfg[4]["shape"], "ico")
# R-3: only "--version" is allowed ("-v" = verbose on some CLIs, "version" = a prompt on coding agents)
check("config: version arg allowlist is --version only", team.ENGINE_VERSION_ARGS, ("--version",))
check("config: -v / version / repeated flag rejected -> [--version]",
      [cfg[k]["version_args"] for k in (5, 6, 7)], [["--version"]] * 3)

# ---------------------------------------------------------------- S-1: probe environment allowlist
SENTINELS = {
    "CONTROL_CENTER_API_TOKEN": "SENTINEL-token-1", "MISSION_CONTROL_V2_API_TOKEN": "SENTINEL-legacy-2",
    "MISSION_CONTROL_V2_AGENTS_CONFIG": "/SENTINEL/cfg-3", "OPENAI_API_KEY": "SENTINEL-key-4",
    "AWS_SECRET_ACCESS_KEY": "SENTINEL-secret-5", "GITHUB_TOKEN": "SENTINEL-gh-6", "DB_PASSWORD": "SENTINEL-pw-7",
    "CONTROL_CENTER_TOTP_SECRET": "SENTINEL-totp-8", "SOME_RANDOM_VAR": "SENTINEL-other-9",
}
src_env = {"PATH": "/usr/bin:/bin", "HOME": "/home/u", "LANG": "C.UTF-8", "TMPDIR": "/tmp/x", **SENTINELS}
penv = engines.probe_env(src_env)
check("env: only allowlisted keys", set(penv) <= engines.PROBE_ENV_KEYS, True)
check("env: no token/key/secret/MISSION_CONTROL/CONTROL_CENTER key",
      [k for k in penv if any(s in k.upper() for s in ("TOKEN", "KEY", "SECRET", "PASSWORD",
                                                         "MISSION_CONTROL", "CONTROL_CENTER"))], [])
check("env: no sentinel value", [v for v in penv.values() if "SENTINEL" in v], [])
check("env: fixed values", (penv["TERM"], penv["NO_COLOR"], penv["CI"]), ("dumb", "1", "1"))
check("env: HOME/LANG/TMPDIR passed, LC_ALL absent when unset",
      (penv.get("HOME"), penv.get("LANG"), penv.get("TMPDIR"), "LC_ALL" in penv), ("/home/u", "C.UTF-8", "/tmp/x", False))
check("env: PATH keeps ours + user install dirs",
      (penv["PATH"].split(os.pathsep)[:2], os.path.expanduser("~/.local/bin") in penv["PATH"].split(os.pathsep),
       os.path.expanduser("~/.npm-global/bin") in penv["PATH"].split(os.pathsep)),
      (["/usr/bin", "/bin"], True, True))

# The env the runner really hands to Popen (sentinels set in os.environ, Popen captured, nothing executed)
seen_env: dict = {}


class _FakePopen:
    def __init__(self, argv, **kw):
        seen_env.update(kw.get("env") or {"<inherited>": "1"})
        self.pid = 0

    def communicate(self, timeout=None):
        return b"fake 1.0.0\n", b""


with patch.dict(os.environ, SENTINELS), patch.object(engines.subprocess, "Popen", _FakePopen):
    engines.run_version("/nonexistent/fake", ["--version"])
check("runner env: explicit env passed (never inherited)", "<inherited>" in seen_env, False)
check("runner env: keys subset of allowlist", sorted(set(seen_env) - engines.PROBE_ENV_KEYS), [])
check("runner env: no sentinel name or value", [k for k, v in seen_env.items() if k in SENTINELS or "SENTINEL" in v], [])
check("config: bad color -> fallback palette", cfg[4]["color"], pal[0])
check("config: glyph from name initials", cfg[4]["glyph"], "S")
check("config: warnings reported", len(warn) >= 6, True)
check("config: not a list -> []", team._cli_engines({"x": 1}, pal, []), [])
check("config: max engines", len(team._cli_engines([{"id": f"e{i}", "bin": "x"} for i in range(20)], pal, [])),
      team.ENGINE_MAX)
example = json.loads((Path(team.EXAMPLE_PATH)).read_text())
check("example config has generic cli_engines", [e["id"] for e in example.get("cli_engines", [])][:2],
      ["claude", "opencode"])
check("example config uses bare command names (no local paths)",
      all("/" not in e["bin"] for e in example.get("cli_engines", [])), True)
check("load_team exposes cli_engines", isinstance(team.load_team()["cli_engines"], list), True)

# ---------------------------------------------------------------- process matching
m = engines.matches
check("match: program basename", m(["/usr/local/bin/agy", "chat"], ["agy"]), True)
check("match: node launcher", m(["node", "/home/u/.npm-global/bin/commandcode", "task"], ["commandcode"]), True)
check("match: node flags before script", m(["node", "--no-warnings", "/x/bin/cmdc"], ["cmdc"]), True)
check("match: path substring", m(["node", "/x/lib/node_modules/command-code/dist/index.mjs"],
                                  ["node_modules/command-code/"]), True)
check("match: shell mentioning engine ignored", m(["bash", "-c", "agy chat"], ["agy"]), False)
check("match: grep ignored", m(["grep", "agy"], ["agy"]), False)
check("match: version probe ignored", m(["agy", "--version"], ["agy"]), False)
check("match: configured ignore arg", m(["agy", "daemon"], ["agy"], ["daemon"]), False)
check("match: other node script ignored", m(["node", "/srv/app.js"], ["agy"]), False)
check("match: empty argv", m([], ["agy"]), False)

# ---------------------------------------------------------------- version parsing
pv = engines.parse_version
check("version: plain", pv("1.5.21\n"), "1.5.21")
check("version: v-prefix", pv("opencode v2.3.2"), "2.3.2")
check("version: name first", pv("OpenClaw 2026.11.10 (6ea542f)"), "2026.11.10")
check("version: ansi", pv("\x1b[1m2.1.330\x1b[0m (Claude Code)"), "2.1.330")
check("version: nothing", pv("{\n  \"error\": true\n}"), None)

# ---------------------------------------------------------------- detect() with stub bins + stub /proc
with tempfile.TemporaryDirectory() as d:
    d = Path(d)
    bindir = d / "bin"
    bindir.mkdir()
    stub_bin(bindir, "fastcli", 'echo "fastcli version 3.4.5"')
    stub_bin(bindir, "slowcli", "sleep 30; echo 9.9.9")
    stub_bin(bindir, "argcli", 'echo "args:$*"; echo 1.0.0')
    # S-1 end to end (security review probe): a real child process reports what it can see of our environment
    stub_bin(bindir, "envcli", 'if [ -n "$CONTROL_CENTER_API_TOKEN$OPENAI_API_KEY$MISSION_CONTROL_V2_AGENTS_CONFIG" ]; '
                               'then echo "leak 9.9.9"; else echo "clean 1.0.0"; fi')
    (bindir / "noexec").write_text("x")
    proc = d / "proc"
    proc.mkdir()
    write_proc(proc, {
        "100": [str(bindir / "fastcli"), "chat"],
        "101": ["bash", "-c", "fastcli chat"],
        "102": [str(bindir / "argcli"), "--version"],
        "200": ["/opt/claude", "-p", "do it"],
        "300": ["/opt/opencode", "serve"],
    })
    confs = team._cli_engines([
        {"id": "fast", "name": "Fast", "bin": "fastcli"},
        {"id": "slow", "name": "Slow", "bin": str(bindir / "slowcli")},
        {"id": "arg", "name": "Arg", "bin": "argcli"},
        {"id": "missing", "name": "Missing", "bin": "definitely-not-installed-cli"},
        {"id": "noexec", "name": "NoExec", "bin": str(bindir / "noexec")},
        {"id": "claude", "name": "Claude Code", "bin": "fastcli", "builtin": "claude"},
        {"id": "opencode", "name": "OpenCode", "bin": "fastcli", "builtin": "opencode"},
    ], pal, [])
    engines.clear_cache()
    with patch.object(engines, "VERSION_TIMEOUT", 1.0), patch.object(engines, "EXTRA_DIRS", ()):
        t0 = time.monotonic()
        res = {e["id"]: e for e in engines.detect(confs, proc_root=proc, path_env=str(bindir))}
        took = time.monotonic() - t0
    check("detect: fast engine installed", res["fast"]["installed"], True)
    check("detect: fast engine version parsed", res["fast"]["version"], "3.4.5")
    check("detect: fast engine working (shell mention not counted)", (res["fast"]["status"], res["fast"]["pids"]),
          ("working", [100]))
    check("detect: slow engine timed out -> version None", res["slow"]["version"], None)
    check("detect: slow engine still idle", res["slow"]["status"], "idle")
    check("detect: timeout bounded (parallel probes, killpg)", took < 4.0, True)
    check("detect: version probe process not counted as working", res["arg"]["status"], "idle")
    check("detect: version probe runs only allowlisted args", res["arg"]["version"], "1.0.0")
    check("detect: missing engine offline", (res["missing"]["installed"], res["missing"]["status"],
                                             res["missing"]["version"]), (False, "offline", None))
    check("detect: non-executable file offline", res["noexec"]["status"], "offline")
    check("detect: builtin claude uses claude -p classifier", (res["claude"]["status"], res["claude"]["pids"]),
          ("working", [200]))
    check("detect: builtin opencode standby -> idle", (res["opencode"]["status"], res["opencode"]["pids"]),
          ("idle", [300]))
    check("detect: record keys", set(res["fast"]), {"id", "name", "kind", "builtin", "installed", "version", "status",
                                                     "detail", "detail_code", "process_count", "pids", "bin_path",
                                                     "color", "glyph", "shape"})
    check("detect: detail_code per state",
          [res[k]["detail_code"] for k in ("fast", "slow", "missing", "claude", "opencode")],
          ["working", "idle", "not_installed", "claude_working", "opencode_standby"])
    # S-1 regression: the real child process must not see the token or other service variables
    engines.clear_cache()
    with patch.dict(os.environ, SENTINELS):
        check("env e2e: child process sees no token/.env variable",
              engines.run_version(str(bindir / "envcli"), ["--version"]), "1.0.0")
    # unreadable /proc
    res2 = engines.detect(confs[:1], proc_root=d / "no-proc", path_env=str(bindir))
    check("detect: unreadable /proc -> unknown", (res2[0]["status"], res2[0]["detail_code"]),
          ("unknown", "proc_unreadable"))

    # version cache: second call does not run the binary again; mtime change re-probes
    calls = []
    runner = lambda p, a: calls.append(p) or "1.2.3"  # noqa: E731
    engines.clear_cache()
    fp = str(bindir / "fastcli")
    engines.version_of(fp, ["--version"], now=1000.0, runner=runner)
    engines.version_of(fp, ["--version"], now=1000.0 + 300, runner=runner)
    check("cache: second probe within TTL is cached", len(calls), 1)
    engines.version_of(fp, ["--version"], now=1000.0 + engines.VERSION_TTL + 1, runner=runner)
    check("cache: probe again after TTL", len(calls), 2)
    st = os.stat(fp)
    os.utime(fp, ns=(st.st_atime_ns, st.st_mtime_ns + 10**9))
    engines.version_of(fp, ["--version"], now=1000.0 + engines.VERSION_TTL + 2, runner=runner)
    check("cache: new mtime (upgrade) re-probes", len(calls), 3)
    fails = []
    engines.clear_cache()
    engines.version_of(fp, ["--version"], now=5.0, runner=lambda p, a: fails.append(1))
    engines.version_of(fp, ["--version"], now=6.0, runner=lambda p, a: fails.append(1))
    check("cache: failed probe is cached too", len(fails), 1)

    # probe=False (public feed, R-5): never runs anything, not even in a background thread, and carries no version
    engines.clear_cache()
    ran = []
    slow_runner = lambda p, a: ran.append(p) or "7.7.7"  # noqa: E731
    with patch.object(engines, "EXTRA_DIRS", ()):
        engines.version_of(str(bindir / "fastcli"), ["--version"], runner=slow_runner)  # warm cache (auth path)
        ran.clear()
        r0 = engines.detect(confs[:1], proc_root=proc, path_env=str(bindir), runner=slow_runner, probe=False)
        time.sleep(0.5)  # a background warm-up would have run by now
        r1 = engines.detect(confs[:1], proc_root=proc, path_env=str(bindir), runner=slow_runner, probe=False)
    check("public path: no version even with a warm cache", (r0[0]["version"], r1[0]["version"]), (None, None))
    check("public path: no probe, no background warm-up", ran, [])
    check("public path: status still scanned", r0[0]["status"], "working")

    # npm alias symlinks: realpath of the invoked script = realpath of bin (no generic basename needed)
    real_dir = d / "lib"
    real_dir.mkdir()
    target = stub_bin(real_dir, "index.mjs", "echo 2.0.0")
    (bindir / "cmdx").symlink_to(target)
    (bindir / "longcli").symlink_to(target)
    write_proc(proc, {"400": ["node", str(bindir / "cmdx"), "task"]})
    alias = team._cli_engines([{"id": "long", "name": "Long", "bin": "longcli", "process_match": ["longcli"]}], pal, [])
    with patch.object(engines, "EXTRA_DIRS", ()):
        ra = engines.detect(alias, proc_root=proc, path_env=str(bindir), runner=lambda p, a: "2.0.0")
    check("alias: process started via another symlink alias is matched by realpath", ra[0]["pids"], [400])
    check("alias: unrelated process with generic basename not matched",
          engines.matches(["/usr/bin/cmdx"], ["longcli"], None, os.path.realpath(target)), False)

# ---------------------------------------------------------------- endpoint
from api.routers import team as team_router  # noqa: E402

with patch.object(engines, "engines", return_value=[{"id": "x", "status": "idle"}]):
    r = team_router.get_engines()
check("endpoint: shape", (r["count"], r["engines"][0]["id"], "cli_engines" in r["source"]), (1, "x", True))

print(f"{checks - failed}/{checks} passed")
sys.exit(1 if failed else 0)
