"""Built-in catalog of known CLI coding agents (api/sources/engines.py discovers which are installed).

Each entry uses the field names of a `cli_engines` config entry (api/sources/team.py validates both the same
way) plus `bins`: the ordered candidate command names looked up on the discovery dirs (first hit wins).
Tuple order = display order. A `cli_engines` entry with the same id is merged over the catalog entry.

The catalog only names commands; it never stores paths.

Deliberately NOT candidates, because the names are too generic and would match unrelated programs:
`agent` (newer Cursor CLI alias), `cmd` (Command Code Linux alias), `kiro` (IDE launcher, not the CLI).
"""

VERSION_ARGS = ["--version"]     # the only allowed value (team.ENGINE_VERSION_ARGS)


def _e(eid: str, name: str, bins: tuple, glyph: str, shape: str, dark: str, light: str, *,
       process_match: tuple | None = None, builtin: str | None = None, **extra) -> dict:
    entry = {"id": eid, "name": name, "bins": list(bins), "version_args": list(VERSION_ARGS),
             "glyph": glyph, "shape": shape, "color": {"dark": dark, "light": light}}
    if builtin:
        entry["builtin"] = builtin          # status from the existing scanner (process_match unused)
    else:
        entry["process_match"] = list(process_match or bins)
    entry.update(extra)
    return entry


CATALOG: tuple[dict, ...] = (
    _e("claude", "Claude Code", ("claude",), "CC", "octa", "#F97316", "#C2410C",
       builtin="claude", account_provider="anthropic"),
    _e("opencode", "OpenCode", ("opencode",), "OPC", "ico", "#14B8A6", "#0F766E", builtin="opencode"),
    _e("antigravity", "Antigravity CLI", ("agy",), "AG", "dodeca", "#6366F1", "#4338CA",
       account_provider="antigravity-oauth", usage_source={"kind": "antigravity"}),
    _e("commandcode", "Command Code", ("commandcode", "command-code"), "CMD", "torus", "#D946EF", "#A21CAF",
       process_match=("commandcode", "command-code", "cmdc", "node_modules/command-code/"),
       account_provider="commandcode", account_usage=False, usage_source={"kind": "commandcode"}),
    _e("codex", "Codex CLI", ("codex",), "CX", "tetra", "#22C55E", "#15803D"),
    _e("gemini", "Gemini CLI", ("gemini",), "GEM", "dodeca", "#3B82F6", "#1D4ED8"),
    _e("cursor", "Cursor CLI", ("cursor-agent",), "CUR", "box", "#CBD5E1", "#334155"),
    _e("aider", "Aider", ("aider",), "AI", "tetra", "#84CC16", "#4D7C0F"),
    _e("goose", "Goose", ("goose",), "GS", "octa", "#F59E0B", "#B45309"),
    _e("qwen", "Qwen Code", ("qwen",), "QW", "ico", "#8B5CF6", "#6D28D9"),
    _e("amp", "Amp", ("amp",), "AMP", "torus", "#EF4444", "#B91C1C"),
    _e("crush", "Crush", ("crush",), "CR", "dodeca", "#EC4899", "#BE185D"),
    _e("kiro", "Kiro CLI", ("kiro-cli",), "KR", "box", "#06B6D4", "#0E7490"),
    _e("copilot", "GitHub Copilot CLI", ("copilot",), "GH", "octa", "#94A3B8", "#475569"),
)

IDS = frozenset(e["id"] for e in CATALOG)


def get(eid: str, catalog=None) -> dict | None:
    """Catalog entry for `eid` (a fresh copy), or None."""
    for e in (CATALOG if catalog is None else catalog):
        if e["id"] == eid:
            return {**e, "bins": list(e["bins"])}
    return None
