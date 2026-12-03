"""Smoke/shape tests for api/sources/usage.py (reads live state.db files read-only).

Run: .venv/bin/python tests/test_usage.py   (no .env needed: tests/_dummy_token.py sets a dummy token)
"""
import json
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import _dummy_token  # noqa: E402,F401  (dummy CONTROL_CENTER_API_TOKEN before api.config loads)

from api.sources.usage import get_limits, get_usage_summary, opencode_model  # noqa: E402


def main() -> int:
    d = get_usage_summary(30)
    t = d["totals"]
    assert len(d["daily"]) == 30, len(d["daily"])
    w = t["window"]
    # by_model / by_profile / daily must each add up to the window totals
    for part in ("by_model", "by_profile", "daily"):
        assert sum(x["sessions"] for x in d[part]) == w["sessions"], part
        assert sum(x["total_tokens"] for x in d[part]) == w["total_tokens"], part
        assert abs(sum(x["cost_usd"] for x in d[part]) - w["cost_usd"]) < 0.01, part
    assert t["today"]["sessions"] <= t["last_7_days"]["sessions"] <= w["sessions"] <= t["all_time"]["sessions"]

    with tempfile.TemporaryDirectory() as tmp:
        f = Path(tmp) / "model.json"
        assert opencode_model(f)["available"] is False
        f.write_text(json.dumps({"recent": [{"providerID": "p", "modelID": "m"}]}))
        assert opencode_model(f) == {"available": True, "provider": "p", "model": "m", "source": str(f), "error": None}
        f.write_text("not json")
        assert opencode_model(f)["available"] is False

    # stable codes next to the (English) human text, for frontend translation
    oc = d["opencode"]
    assert oc["note_code"] == "opencode_no_usage_log", oc
    assert oc["note"] == "OpenCode keeps no usage log; cost is not tracked.", oc
    from api.sources import account_limits as al

    def boom(args, timeout=None):
        raise OSError("no hermes")
    al.clear_cache()
    with patch.object(al, "_runner", boom):
        lim = get_limits()
    assert lim["opencode"]["unavailable_code"] == "opencode_no_limits", lim
    assert lim["opencode"]["unavailable_reason"] == "OpenCode keeps no readable limit data", lim
    assert lim["claude"]["available"] is False, lim
    assert lim["claude"]["unavailable_reason"] == "Failed to fetch", lim
    assert lim["claude"]["unavailable_code"] == "claude_fetch_failed", lim
    al.clear_cache()
    with patch.object(al, "_runner", lambda args, timeout=None: ("ok", 0, json.dumps({"provider": "anthropic", "unavailable_reason": "no oauth"}))):
        lim = get_limits()
    # rev3 N5: hermes' free text is mapped to a fixed code + fixed English text, never forwarded
    assert lim["claude"]["unavailable_reason"] == "Not logged in to this provider", lim
    assert lim["claude"]["unavailable_code"] == "provider_not_authenticated", lim
    al.clear_cache()
    with patch.object(al, "_runner", lambda args, timeout=None: (
            "ok", 0, json.dumps({"provider": "anthropic", "unavailable_reason": "see /home/x/.cfg http://evil"}))):
        lim = get_limits()
    assert lim["claude"]["unavailable_reason"] == "The provider reported no usage data", lim
    assert lim["claude"]["unavailable_code"] == "provider_unavailable", lim
    al.clear_cache()

    print(json.dumps({"totals": t, "by_model": d["by_model"], "by_profile": d["by_profile"],
                      "active_sessions": d["active_sessions"], "opencode": d["opencode"],
                      "timezone": d["timezone"], "daily_tail": d["daily"][-3:]}, indent=1))
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
