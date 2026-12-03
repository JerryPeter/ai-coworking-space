"""Rev4 regression: the 3D Office floor selector reads "Lantai 3" / "Floor 3", never "Lantai 13".

Static checks (no browser): dictionary labels, the FLOORS -> key mapping in both toolbars, and the phone CSS that
keeps every floor button whole (wrapped, not a clipped hidden-scrollbar strip under the roster toggle).
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DICT = (ROOT / "src/i18n/dict/office.ts").read_text(encoding="utf-8")
CSS = (ROOT / "src/styles/components.css").read_text(encoding="utf-8")
TOKEN_MONITOR = (ROOT / "src/views/TokenMonitor.tsx").read_text(encoding="utf-8")


def _labels(key: str) -> list[str]:
    return re.findall(r'"%s":\s*"([^"]*)"' % re.escape(key), DICT)


def test_floor_labels_both_locales():
    assert _labels("office.floor.f1") == ["Floor 1", "Lantai 1"]
    assert _labels("office.floor.f2") == ["Floor 2", "Lantai 2"]
    assert _labels("office.floor.f3") == ["Floor 3", "Lantai 3"]


def test_no_floor_13_anywhere_in_office_dict():
    assert not re.search(r"(Lantai|Floor)\s*13", DICT, re.I)
    for key in ("office.floor.f1", "office.floor.f2", "office.floor.f3"):
        for label in _labels(key):
            assert label == label.strip() and re.fullmatch(r"(Lantai|Floor) [1-3]", label), label


def test_floor_buttons_map_to_their_own_key():
    for rel in ("src/views/Office.tsx", "src/live/LiveOffice.tsx"):
        src = (ROOT / rel).read_text(encoding="utf-8")
        pairs = dict(re.findall(r'\{\s*p:\s*(\d|"all"|"x"),\s*label:\s*"([^"]+)"', src))
        assert pairs.get("1") == "office.floor.f1", rel
        assert pairs.get("2") == "office.floor.f2", rel
        assert pairs.get("3") == "office.floor.f3", rel
        assert pairs.get("4") == "office.floor.roof", rel


def test_phone_toolbar_wraps_and_clears_roster_toggle():
    block = re.search(r"@media \(max-width: 780px\) \{\s*\.office:not\(\.live-page\) \.th-bar \{([^}]*)\}(.*?)\n\}", CSS, re.S)
    assert block, "phone toolbar rule missing"
    bar, rest = block.group(1), block.group(2)
    assert "flex-wrap: wrap" in bar and "overflow: visible" in bar
    assert "max-width: calc(100% - 72px)" in bar          # 16 px inset + 46 px toggle lane + gap
    assert re.search(r"\.segmented \{[^}]*flex-wrap: wrap", rest)


def test_no_source_account_hides_freshness_row():
    # Command Code style cards (refresh_after_s null): no "belum diambil" line, no Refresh button.
    assert "{a.refresh_after_s != null && <AccountFreshness" in TOKEN_MONITOR


def test_refresh_wait_never_uses_stale_clock():
    # nowMs is captured before the first response; judging the wait with it disabled Perbarui for up to 30 s.
    assert "Math.max(nowMs, Date.now())" in TOKEN_MONITOR


if __name__ == "__main__":   # plain script like the other tests/ files: .venv/bin/python tests/test_office_floor_labels.py
    import sys
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print("PASS", name)
        except AssertionError as e:
            failed += 1
            print("FAIL", name, e)
    print(f"{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)
