"""Tests for the API token start-up check in api/config.py (CONTROL_CENTER_API_TOKEN, no legacy fallback).

api/config.py is copied into a temp project root so it loads a temp .env, never the real one, and runs in a
subprocess with a scrubbed environment. All token values are DUMMY.

Run: .venv/bin/python tests/test_config_token.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NEW = "CONTROL_CENTER_API_TOKEN"
# Pre-rename name, built in pieces so a repo-wide grep for it only hits the intentional migration hint in
# api/config.py.
OLD = "MISSION_CONTROL_V2_" + "API_TOKEN"
DUMMY_OLD = "DUMMY-OLD-SECRET-6f1c0e9a"
DUMMY_NEW = "DUMMY-NEW-SECRET-3b7d2a51"

TMP = Path(tempfile.mkdtemp(prefix="config-token-test-"))
(TMP / "api").mkdir()
shutil.copy(ROOT / "api" / "config.py", TMP / "api" / "config.py")
(TMP / "api" / "__init__.py").write_text("")

failed = 0
checks = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failed, checks
    checks += 1
    if not ok:
        failed += 1
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail and not ok else ""))


def run(env_vars: dict[str, str], dotenv: str = "") -> subprocess.CompletedProcess:
    (TMP / ".env").write_text(dotenv)
    env = {k: v for k, v in os.environ.items() if k not in (NEW, OLD)}
    env.update(env_vars)
    code = (
        "from api import config\n"
        f"print('NEW_OK' if config.{NEW} == {DUMMY_NEW!r} else 'NEW_MISMATCH')\n"
        f"print('HAS_OLD_ATTR' if hasattr(config, {OLD!r}) else 'NO_OLD_ATTR')\n"
    )
    return subprocess.run([sys.executable, "-c", code], cwd=TMP, env=env, capture_output=True, text=True,
                          timeout=30)


def no_leak(p: subprocess.CompletedProcess) -> bool:
    out = p.stdout + p.stderr
    return DUMMY_OLD not in out and DUMMY_NEW not in out


try:
    rename = f"rename {OLD} to {NEW}"

    p = run({OLD: DUMMY_OLD})
    check("only legacy name in environment -> start fails", p.returncode != 0)
    check("  error says to rename the legacy variable", rename in p.stderr, p.stderr[-300:])
    check("  token value never appears in output", no_leak(p))

    p = run({}, dotenv=f"{OLD}={DUMMY_OLD}\n")
    check("only legacy name in .env -> start fails", p.returncode != 0)
    check("  error says to rename the legacy variable", rename in p.stderr, p.stderr[-300:])
    check("  token value never appears in output", no_leak(p))

    p = run({NEW: "change-me", OLD: DUMMY_OLD})
    check("new name is placeholder + legacy set -> start fails with rename hint",
          p.returncode != 0 and rename in p.stderr, p.stderr[-300:])
    check("  token value never appears in output", no_leak(p))

    p = run({})
    check("no token at all -> start fails", p.returncode != 0)
    check("  error names CONTROL_CENTER_API_TOKEN as missing",
          f"{NEW} is missing or still the placeholder" in p.stderr and rename not in p.stderr, p.stderr[-300:])

    p = run({NEW: "change-me"})
    check("placeholder value -> start fails", p.returncode != 0 and "placeholder" in p.stderr, p.stderr[-300:])

    p = run({NEW: DUMMY_NEW})
    check("new name set -> config loads", p.returncode == 0, p.stderr[-300:])
    check("  config exposes CONTROL_CENTER_API_TOKEN", "NEW_OK" in p.stdout)
    check("  no legacy attribute on config", "NO_OLD_ATTR" in p.stdout)
    check("  token value never printed", no_leak(p))

    p = run({}, dotenv=f"{NEW}={DUMMY_NEW}\n")
    check("new name in .env -> config loads", p.returncode == 0 and "NEW_OK" in p.stdout, p.stderr[-300:])

    p = run({NEW: DUMMY_NEW, OLD: DUMMY_OLD})
    check("both set -> new name wins, legacy ignored", p.returncode == 0 and "NEW_OK" in p.stdout, p.stderr[-300:])
finally:
    shutil.rmtree(TMP, ignore_errors=True)

print(f"\n{checks - failed}/{checks} checks passed")
sys.exit(1 if failed else 0)
