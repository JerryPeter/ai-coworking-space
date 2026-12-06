# Mission Control V2 — API Contract

Version 0.1.0 · backend commit `72bfdb6` or later · base URL `http://127.0.0.1:8742`
(in Vite dev, call the same relative paths from `http://127.0.0.1:5173`; Vite proxies `/api` and `/health`).

Verified live against a real Hermes installation on 2026-11-15. Examples are trimmed from actual
responses, with profile names and identities replaced by generic ones, unless marked "illustrative".

## 0. Ground rules for frontend code

- **Auth.** Every `/api/*` route needs `Authorization: Bearer <token>` (sole exception: the opt-in public
  feed `GET /api/public/office`, §12d). The token is the
  `CONTROL_CENTER_API_TOKEN` value in `.env`. The user pastes it into a token form once.
  Store it in `localStorage` (v1 used `mc_api_token`) and clear it on any 401. `/health` and the
  static frontend need no token.
- **Read-only.** Nearly all endpoints are `GET`. Exceptions: `POST /api/graphify/update` (§12c) and the
  TOTP-gated `POST /api/outbox/{id}/approve|reject` and `POST /api/outbox/batch` (§12e). Nothing writes to `~/.hermes`.
- **Honesty fields.** Most responses carry `available` / `error` / `source`. When
  `available === false` or a value is `null`, show a specific empty or error state with the
  `error` or `source` text. Never render `null` as `0`. The backend never fills in a guessed value.
- **Timestamps.** `*_iso` fields and `generated_at` are ISO-8601 UTC. Raw `started_at`,
  `last_activity_at`, etc. on sessions are unix epoch seconds (float). Cron times are ISO strings
  with offsets (`+07:00`) exactly as Hermes stored them. Show them in WIB on screen.
- **Profiles.** One agent per Hermes profile: `default` (data at `~/.hermes` itself) plus every
  directory under `~/.hermes/profiles/` (examples below use `default`, `developer`,
  `engineering_lead`, `designer`). Lists are sorted by profile name. Use `display_name`
  for people-facing labels.
- **State vocabulary** (lowercase everywhere in v2):
  - office/agent state: `working | reviewing | idle | offline | unknown`
  - gateway: `running | stopped | unknown`
  - Claude tool: `working | idle | unknown`
  - OpenCode tool: `working | standby | offline | unknown`
- **Polling.** The office view can poll `/api/office/state` every 5 s (one request, about 20 ms).
  Other views: 15–30 s or on focus.

### Errors (all endpoints)

| Status | When | Body |
|---|---|---|
| 401 | Missing, malformed or wrong bearer token | `{"detail": "Invalid or missing bearer token"}` + `WWW-Authenticate: Bearer` |
| 400 | Profile name fails `^[A-Za-z0-9_-]{1,64}$` (in-handler check) | `{"detail": "invalid profile name"}` |
| 422 | Path/query validation (bad profile chars, `limit` out of range) | FastAPI validation body |
| 404 | Profile directory doesn't exist | `{"detail": "profile 'x' not found"}` |

```ts
type ISODate = string;          // ISO-8601
type Epoch = number;            // unix seconds, float
type ProfileName = string;      // "default" | "developer" | "engineering_lead" | "designer" | ...
type AgentState = "working" | "reviewing" | "idle" | "offline" | "unknown";
type GatewayStatus = "running" | "stopped" | "unknown";
type ToolState = "working" | "idle" | "standby" | "offline" | "unknown";
```

---

## 1. `GET /health`

Auth: **no**. Liveness only.

```ts
interface Health { status: "ok" }
```
```json
{"status": "ok"}
```

---

## 2. `GET /api/office/state` ← main feed for the 3D office

Auth: yes. No params.
Sources: `<profile>/gateway.lock` + `/proc` (gateway), `~/.hermes/kanban.db: tasks` (Running/Review
claims), `<profile>/state.db: sessions` (last activity), `<profile>/runtime/active_sessions.json`
(leases), `/proc/*/cmdline` (Claude Code CLI). Composed server-side in `api/sources/office.py`.

**State rules** (first match wins; `state_reason` always says which rule fired):

1. `unknown`: gateway status unknown, or kanban.db unreadable, or this profile's state.db unreadable
2. `offline`: gateway.lock is stale (pid dead or reused). Beats a Running task.
3. `working`: a kanban task assigned to this profile is in **Running**
4. `reviewing`: a kanban task assigned to this profile is in **Review** (task is in the Review
   column; that doesn't prove anyone is reviewing it now)
5. `working`: no kanban claim, but `session_leases.live_count > 0` **and** the profile's
   `state.db` `last_activity_at` is less than 10 minutes ago (`state_source: "session"`).
   Both are required: a CLI left open holds a lease forever, and a just-ended session has fresh
   activity with nobody working.
6. `idle`: everything else

`state_source` says where a `working`/`reviewing` state came from: `"kanban"` (rules 3/4),
`"session"` (rule 5), else `null`. The state value set is unchanged (no new `active` value).

```ts
interface OfficeState {
  agents: OfficeAgent[];                       // sorted by name; always one per profile
  counts: Record<AgentState, number>;
  desk_count: number;                          // 4
  claude_tool: {
    name: "Claude Code CLI";
    agent_color: string;                       // "#F97316" (--agent-claude)
    state: ToolState;
    process_count: number;                     // live `claude -p` processes
    detail: string;
  };
  kanban: { available: boolean; total: number | null; error: string | null };
  generated_at: ISODate;
  source: string;
}

interface OfficeAgent {
  name: ProfileName;
  display_name: string;                        // profile.yaml description, else name
  state: AgentState;
  state_reason: string;                        // one line, human-readable; use as the status tooltip
  state_source: "kanban" | "session" | null;   // which rule produced working/reviewing; null otherwise
  current_task: string | null;                 // kanban title when working/reviewing
  current_task_id: string | null;
  last_activity: string | null;                // state.db sessions.last_activity_description ("" -> null)
  last_activity_at: ISODate | null;            // from the most recently active session
  active_ago_min: number | null;               // only for idle agents active < 15 min ago
  gateway: GatewayStatus;
  session_leases: {                            // open chat sessions (feed rule 5)
    available: boolean; live_count: number | null; total: number | null; error: string | null;
  };
  desk_index: number | null;                   // 0..3 = fixed seat by profile order; null if > 4 profiles
  agent_color: string;                         // roster dark-theme hex (§12); fallback-palette hex if not in the roster
}
```

Desk order example: 0 `default`, 1 `designer`, 2 `developer`, 3 `engineering_lead` (profile-name order).
`agent_color` is the dark-theme reference value from the agent roster (§12). 2D UI should use the
theme-aware CSS variables injected from the roster (`--agent-p-<profile>`). The 3D scene can use the hex
directly, since it always renders dark.

```json
{
  "agents": [
    {
      "name": "developer",
      "display_name": "Developer: implementation, tests and bug fixes",
      "state": "idle",
      "state_reason": "gateway running; no Running/Review task assigned to developer among 0 kanban task(s)",
      "current_task": null,
      "current_task_id": null,
      "last_activity": "receiving stream response",
      "last_activity_at": "2026-11-15T14:46:07.157004+00:00",
      "active_ago_min": 0,
      "gateway": "running",
      "session_leases": {"available": true, "live_count": 0, "total": 0, "error": null},
      "desk_index": 2,
      "agent_color": "#84CC16"
    }
  ],
  "counts": {"working": 0, "reviewing": 0, "idle": 4, "offline": 0, "unknown": 0},
  "desk_count": 4,
  "claude_tool": {"name": "Claude Code CLI", "agent_color": "#F97316", "state": "idle",
                  "process_count": 0, "detail": "no `claude -p` process found among 148 processes in /proc"},
  "kanban": {"available": true, "total": 0, "error": null},
  "generated_at": "2026-11-15T14:46:14.341371+00:00",
  "source": "gateway.lock + /proc (gateway), ~/.hermes/kanban.db: tasks (claims), ..."
}
```

---

## 3. `GET /api/agents`

Auth: yes. No params.
Source: `~/.hermes/profiles/*` + `~/.hermes` (default). Status from `gateway.lock` + `/proc/<pid>/stat`
starttime (protects against pid reuse). Description from `profile.yaml`.

```ts
interface AgentsResponse { agents: Agent[]; count: number; source: string }
interface Agent {
  name: ProfileName;
  display_name: string;
  description: string | null;      // raw profile.yaml description
  home: string;                    // "~/.hermes" | "~/.hermes/profiles/<name>"
  status: GatewayStatus;
  detail: string | null;           // why that status
  gateway_pid: number | null;
}
```
```json
{
  "agents": [
    {"name": "default", "display_name": "Coordinator", "description": "Coordinator",
     "home": "~/.hermes", "status": "running",
     "detail": "gateway pid 14190 alive; /proc starttime matches gateway.lock (8326984)", "gateway_pid": 14190}
  ],
  "count": 4,
  "source": "~/.hermes/profiles/* and ~/.hermes (default profile) (...)"
}
```
Note: all four profiles are currently served by one gateway process (same pid in each lock).

## 4. `GET /api/agents/tools`

Auth: yes. Source: read-only scan of `/proc/*/cmdline`. Claude Code CLI matches program `claude` (or node/bun running `claude`) with its own `-p`/`--print` argument. OpenCode matches program `opencode`, `opencode-pty`, or node/bun running either; `run`/`agent` is `working`, other OpenCode processes are `standby`, no matching process is `offline`, and an unreadable `/proc` root is `unknown`. Many processes collapse into one entity per tool.

```ts
interface ToolsResponse {
  tools: ({ name: "Claude Code CLI"; kind: "tool"; state: "working" | "idle" | "unknown" } |
          { name: "OpenCode"; kind: "tool"; state: "working" | "standby" | "offline" | "unknown" })[];
  // Both variants also include process_count: number, pids: number[], detail: string.
  source: string;
}
```
Illustrative response:

```json
{"tools": [
  {"name": "Claude Code CLI", "kind": "tool", "state": "idle", "process_count": 0,
   "pids": [], "detail": "no `claude -p` process found among 148 processes in /proc"},
  {"name": "OpenCode", "kind": "tool", "state": "working", "process_count": 1,
   "pids": [89324], "detail": "1 `opencode run|agent` process (pid 89324); 1 OpenCode process total"}
], "source": "read-only process scan of /proc/*/cmdline (Claude Code CLI and OpenCode)"}
```

---

## 5. `GET /api/dashboard/summary`

Auth: yes. Sources: kanban.db, every profile's `cron/jobs.json` + `cron/executions.db`, every profile's `state.db`.
A `null` count means "could not be determined". Check `unreadable_profiles`.

```ts
interface DashboardSummary {
  agents: { total: number; source: string };
  kanban: { total: number | null; by_status: Record<string, number> | null;
            available: boolean; error: string | null; source: string };
  cron: {
    jobs: number | null; runs_total: number | null; failed_total: number | null;
    recent_failures: number | null; recent_failures_window_hours: number;  // 168
    failure_definition: string; unreadable_profiles: ProfileName[]; source: string;
  };
  activity: { sessions_24h: number | null; definition: string;
              unreadable_profiles: ProfileName[]; source: string };
  generated_at: ISODate;
}
```
```json
{
  "agents": {"total": 4, "source": "..."},
  "kanban": {"total": 0, "by_status": {"triage": 0, "todo": 0, "scheduled": 0, "ready": 0, "running": 0,
             "blocked": 0, "review": 0, "done": 0, "archived": 0}, "available": true, "error": null, "source": "..."},
  "cron": {"jobs": 2, "runs_total": 46, "failed_total": 6, "recent_failures": 6,
           "recent_failures_window_hours": 168, "failure_definition": "executions.status = 'failed'",
           "unreadable_profiles": [], "source": "..."},
  "activity": {"sessions_24h": 37, "definition": "sessions with started_at in the last 24h",
               "unreadable_profiles": [], "source": "..."},
  "generated_at": "2026-11-15T14:44:03.515815+00:00"
}
```

---

## 6. `GET /api/kanban/tasks`

Auth: yes. Source: `~/.hermes/kanban.db: tasks` (up to 2000, ordered by priority desc, created_at desc).
Columns are Hermes' default workflow plus `archived`. Any unexpected status gets its own column at the end.

```ts
interface KanbanResponse {
  count: number | null;          // all tasks in DB
  returned: number | null;
  truncated: boolean;
  columns: KanbanColumn[] | null; // null when unavailable
  available: boolean; error: string | null; source: string;
}
interface KanbanColumn { status: string; label: string; count: number; tasks: KanbanTask[] }
interface KanbanTask {
  id: string; title: string; assignee: ProfileName | null; status: string; priority: number | null;
  created_by: string | null; created_at: number | null; started_at: number | null;
  completed_at: number | null; tenant: string | null; consecutive_failures: number | null;
}
```
Column order: `triage, todo, scheduled, ready, running, blocked, review, done, archived`.
The board is **empty today** (`count: 0`). Show the honest empty state.

---

## 7. `GET /api/cron/jobs`

Auth: yes. Source: `<profile>/cron/jobs.json` (Hermes' own job store), all profiles.
Job objects are **passed through as Hermes stores them** plus `profile`. Only the fields below
are treated as stable. Others may change with Hermes versions.

```ts
interface CronJobsResponse {
  jobs: CronJob[]; count: number;
  profiles: { profile: ProfileName; jobs_file_present: boolean; count: number | null; error: string | null }[];
  source: string;
}
interface CronJob {
  profile: ProfileName; id: string; name: string; prompt: string;
  schedule: { kind: string; minutes?: number; expr?: string; display: string };
  schedule_display: string;
  enabled: boolean; state: string;                  // e.g. "scheduled", "paused"
  created_at: ISODate; next_run_at: ISODate | null; last_run_at: ISODate | null;
  last_status: string | null;                       // "ok" | "error" | ...
  last_error: string | null; failure_streak: number;
  repeat: { times: number | null; completed: number };
  [passthrough: string]: unknown;                   // origin, deliver, enabled_toolsets, last_dispatch, ...
}
```
Privacy: passthrough includes `origin` (Telegram chat_id/user_id) and full prompts. Don't render
`origin` in the UI.

## 8. `GET /api/cron/runs`

Auth: yes. Query: `limit` (int, 1–5000, default 200) **per profile**.
Source: `<profile>/cron/executions.db: executions`, newest `claimed_at` first within each profile.
The merged list is **not** globally re-sorted. Sort client-side.

```ts
interface CronRunsResponse {
  runs: CronRun[];
  count: number | null;           // total rows across all profiles
  returned: number; limit_per_profile: number;
  profiles: { profile: ProfileName; available: boolean; total: number | null; error: string | null }[];
  source: string;
}
interface CronRun {
  profile: ProfileName; id: string; job_id: string; source: string;
  status: "claimed" | "running" | "completed" | "failed" | "unknown" | "cancelled" | "missed";
  claimed_at: ISODate; started_at: ISODate | null; finished_at: ISODate | null;
  error: string | null; delivery_outcome: string | null; scheduled_instant: ISODate | null;
}
```
"Failed" means `status === "failed"`. No run output log is stored (only `error`).

---

## 9. `GET /api/activity/sessions`

Auth: yes. Query: `limit` (int, 1–1000, default 50).
Source: every profile's `state.db: sessions` (+ `messages` count). Newest `started_at` first,
merged across profiles, cut to `limit`.

```ts
interface SessionsResponse {
  sessions: Session[];
  count: number;                  // returned
  total: number | null;           // all sessions in all state.dbs
  limit: number;
  profiles: { profile: ProfileName; available: boolean; total: number | null; error: string | null }[];
  source: string;
}
interface Session {
  profile: ProfileName; id: string; source: string;        // "oneshot" | "telegram" | "cli" | ...
  model: string | null; title: string | null; display_name: string | null;
  started_at: Epoch; ended_at: Epoch | null; end_reason: string | null;
  last_activity_at: Epoch | null; last_activity_description: string | null;  // may be ""
  message_count: number | null; tool_call_count: number | null;
  input_tokens: number | null; output_tokens: number | null;
  estimated_cost_usd: number | null; actual_cost_usd: number | null;
  parent_session_id: string | null; archived: 0 | 1; hidden: 0 | 1;
  messages_in_db: number;
  started_at_iso: ISODate; ended_at_iso: ISODate | null; last_activity_at_iso: ISODate | null;
}
```
"Open" session = `ended_at === null`. Per-agent model can be read from that agent's most recent session.

---

## 10. `GET /api/memory/{profile}`

Auth: yes. Path: `profile` matches `^[A-Za-z0-9_-]{1,64}$`. Unknown profile returns 404.
Source: `<profile home>/memories/MEMORY.md` and `USER.md`, returned verbatim.

```ts
interface MemoryResponse { profile: ProfileName; memory: MemoryFile; user: MemoryFile }
interface MemoryFile {
  exists: boolean;
  content: string | null;              // verbatim UTF-8; null if missing/unreadable/non-UTF-8
  error: string | null;
  size_bytes: number | null;
  sha256: string | null;
  updated_at: ISODate | null;          // file mtime
  identical_to_default: boolean | null; // byte-identical to default profile's file; null = n/a
  source: string;                       // e.g. "~/.hermes/profiles/designer/memories/MEMORY.md"
}
```
Entries in MEMORY.md are separated by a line containing only `§` (split client-side, per the design spec).
Example states:

| profile | MEMORY.md | USER.md |
|---|---|---|
| default | exists (1297 B) | exists (205 B) |
| engineering_lead | exists, own content | missing |
| designer | exists, `identical_to_default: true` | exists, `identical_to_default: true` |
| developer | missing | missing |

```json
{"profile": "developer",
 "memory": {"exists": false, "content": null, "error": null, "size_bytes": null, "sha256": null,
            "updated_at": null, "identical_to_default": null,
            "source": "~/.hermes/profiles/developer/memories/MEMORY.md"},
 "user":   {"exists": false, "content": null, "error": null, "size_bytes": null, "sha256": null,
            "updated_at": null, "identical_to_default": null,
            "source": "~/.hermes/profiles/developer/memories/USER.md"}}
```

---

## 11. `GET /api/skills/{profile}`

Auth: yes. Path as above. Source: `<profile home>/skills/`. A skill is any directory (excluding
dot-dirs, not following symlinks) that directly contains `SKILL.md`. `name`/`description` come from
its YAML frontmatter.

```ts
interface SkillsResponse {
  profile: ProfileName; skills: Skill[]; count: number;
  skills_dir_present: boolean; definition: string; source: string;
}
interface Skill {
  dir: string;                 // path relative to skills/, e.g. "apple/apple-notes"
  folder: string;              // "apple-notes"
  category: string | null;     // "apple"; null for top-level skills
  name: string | null;
  description: string | null;
}
```
```json
{"profile": "engineering_lead",
 "skills": [{"dir": "apple/apple-notes", "folder": "apple-notes", "category": "apple",
             "name": "apple-notes", "description": "Manage Apple Notes via memo CLI: create, search, edit."}],
 "count": 44, "skills_dir_present": true, "definition": "...", "source": "~/.hermes/profiles/engineering_lead/skills/"}
```

---

## 11b. `GET /api/openclaw/agents`, `GET /api/openclaw/agents/{name}`

Auth: yes. Read-only OpenClaw team.
Sources: `~/.openclaw/openclaw.json` (`agents.entries` + `agents.defaults.model` only),
`~/.openclaw/state/openclaw.sqlite` (`state_leases` gateway-owner pid/startedAt/expires_at,
`audit_events` agent_run occurred_at), `~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite`
(`COUNT(session_id)` of `session_windows`). Column allowlists only; never transcripts, session keys,
tokens or keys. The built-in `openclaw` system agent is not exposed (404). Unknown name: 404.

```ts
interface OpenClawAgentsResponse {
  agents: OpenClawAgent[];                     // config order: chief, researcher, writer, reviewer
  count: number;
  gateway: "running" | "stopped" | "unknown";  // one shared gateway: lease + /proc starttime + expiry
  gateway_detail: string;
  available: boolean; error: string | null;    // openclaw.json readable
  source: string;
}
interface OpenClawAgent {
  name: string; display_name: string; emoji: string | null; theme: string | null;
  model: string | null;                        // provider prefix + @auth-profile suffix stripped
  model_inherited: boolean;                    // true = agents.defaults.model
  can_delegate_to: string[];
  gateway_status: "running" | "stopped" | "unknown";
  last_run_at: ISODate | null;                 // MAX(audit_events.occurred_at ms) for kind=agent_run
  is_running: false;                           // phase 1: always false until validated on a live run
  session_count: number;                       // 0 if the agent DB is missing
  error: string | null;
}
```
`/agents/{name}` returns `{ agent: OpenClawAgent, source }`.

## 12. `GET /api/team`

Auth: yes. Agent roster *presentation* config: display names, roles, colors, pixel avatars, 3D-office
desk/seat/figure and the Workflow diagram. Not Hermes data: the roster is read from project files
(only `fallbacks` uses Hermes profile *names*, via the same read-only listing as `/api/agents`), in this order:

1. `$MISSION_CONTROL_V2_AGENTS_CONFIG` (path to a JSON file)
2. `config/agents.local.json` (per installation, git-ignored)
3. `config/agents.example.json` (committed generic roster)

An override replaces the example per top-level key (`agents`, `fallbackPalette`, `workflow`, `locale`,
`public_office`, `cli_engines`, `cli_discovery`, `token_monitor`); missing
keys keep the example's value. Invalid entries are dropped and listed in `warnings` (never a 5xx); an
unreadable override falls back to the example (`source: "example"` + a warning).

```ts
interface TeamResponse {
  source: "env" | "local" | "example";
  file: string;                        // file name only (no absolute path)
  locale: "en" | "id";                 // UI language (default "en"), see below
  locale_source: "env" | "config" | "default";
  agents: {
    id: ProfileName;
    displayName: string; shortName: string; role: string;   // role "Not Available" if unset
    color: { dark: string; light: string } | null;          // "#RRGGBB"; null -> fallback palette
    avatar: { rows: string[8]; palette: Record<string, string> } | null;  // 8x8, "." = empty
    office: { desk?: number /* 0..12 */; seat?: "coo" | "cto"; figure?: "cat" };
  }[];
  fallbackPalette: { dark: string; light: string }[];      // for profiles not in `agents`
  workflow: {
    flows: { key: string; label: string; title: string;
             stages: { agent: ProfileName | "claude_cli" | null /* null = user */; desc: string }[][] }[];
    delegation: { headers: [string, string] | null; rows: [string, string][] };
  };
  public_office: { enabled: boolean; openclaw: boolean; frame_ancestors: string[] };  // §12d
  cli_engines: object[];               // validated optional overrides (§12a); NOT the final engine list
  cli_discovery: { enabled: boolean; extra_dirs: string[] };   // §12a
  warnings: string[];
  fallbacks: Record<ProfileName, { dark: string; light: string }>;  // existing profiles not in `agents`
  source_note: string;
}
```

Profiles missing from `agents` are still shown everywhere (they come from `/api/agents` and
`/api/office/state`): name = profile name, generic avatar, color = `fallbacks[profile]`. The server
assigns those deterministically: profiles in sorted order, each starting at
`fallbackPalette[fnv1a(profile) % n]` and probing forward to a color not yet used by the roster or
an earlier fallback (reused only once the palette is exhausted). `fnv1a` = 32-bit FNV-1a over UTF-16
code units, the same function in `api/sources/team.py` and `src/theme/agents.ts` (the frontend uses
the plain hash for a profile that appears before the next `/api/team` load).

`locale` is the UI language: `$MISSION_CONTROL_V2_LOCALE` if set to a supported value (`locale_source:
"env"`), else the top-level `"locale"` of the merged config (`"config"`), else `"en"` (`"default"`).
Unsupported values fall back to `"en"` with a warning. The frontend applies it before rendering; a
per-browser choice from the language button in the top bar (localStorage `mc.locale`) takes precedence.

## 12a. `GET /api/engines`

Auth: yes. CLI coding engines shown as agents. Which engines: the built-in catalog
(`api/sources/engine_catalog.py`) of known CLI coding agents that discovery finds on this host, plus the
optional `cli_engines` config entries (override / pin / hide, see README "CLI engines (auto-discovery)").
Discovery looks up catalog command names with `shutil.which` on `PATH` + `~/.local/bin` +
`~/.npm-global/bin` + `cli_discovery.extra_dirs`, skipping unsafe dirs; it never executes anything and is
cached for 10 min (refreshed at once when a discovery dir's mtime changes). The only execution is the
version probe `<bin> --version` (cached 10 min). Max 12 engines.

```ts
interface EnginesResponse {
  engines: {
    id: string; name: string; kind: "cli_engine";
    builtin: null | "claude" | "opencode";
    origin: "config" | "catalog";        // config = cli_engines entry, catalog = discovered catalog engine
    installed: boolean; version: string | null;
    status: "working" | "idle" | "offline" | "unknown";
    detail: string | null; detail_code: string;
    process_count: number; pids: number[];
    bin_path: string | null;             // absolute path (authenticated endpoint only)
    color: { dark: string; light: string }; glyph: string;
    shape: "ico" | "dodeca" | "tetra" | "octa" | "box" | "torus";
  }[];                                   // config entries first (config order), then discovered ones (catalog order)
  count: number;
  discovery: {
    enabled: boolean;                    // cli_discovery.enabled
    cached_at: ISODate | null;           // when the cached discovery ran; null = no discovery yet
    found: string[];                     // catalog ids found (sorted)
    skipped: { dir: string; reason: "relative" | "missing" | "not_dir" | "world_writable" | "insecure_parent" }[];
  };
  source: string;
}
```

Order of `engines`: `cli_engines` entries that are pinned (have a `bin`, always listed, `offline` when not
installed) or overrides (catalog id without `bin`, listed only when discovered), then discovered catalog
engines not listed by config. Over 12: config entries are kept first, then discovered engines with a live
process, then catalog order. `hidden: true` entries never appear and are not looked up.

## 12b. `GET /api/usage/summary`, `GET /api/usage/limits`

Auth: yes. Token/cost usage (`api/sources/usage.py`). Human-readable text fields are **English**; next to
each one the server sends a stable **code** the frontend translates when its dictionary knows it
(`insights.code.<code>`), otherwise it shows the text as-is. Codes are additive; no field was removed.

```ts
// /api/usage/summary (excerpt)
opencode: { available: boolean; provider: string | null; model: string | null; source: string; error: string | null;
            cost_available: false;
            note: string;                      // "OpenCode keeps no usage log; cost is not tracked."
            note_code: "opencode_no_usage_log" };

// /api/usage/limits (cached 60s)
interface UsageLimits {
  claude: { provider: string; windows: { label: string; used_percent: number | null; remaining_percent: number;
                                         resets_at: string | null }[];
            available: boolean;
            unavailable_reason: string | null;   // "Failed to fetch", or the fixed text of a provider_* code
            unavailable_code: string | null };   // "claude_fetch_failed" | provider_* code (see 12b-2) | null
  opencode: { available: false;
              unavailable_reason: string;        // "OpenCode keeps no readable limit data"
              unavailable_code: "opencode_no_limits" };
}
```

`/api/usage/limits` is kept for old clients; it now reads the shared, cached Anthropic fetch of
`/api/usage/accounts` (below). The Token Monitor UI uses `/api/usage/accounts` only. A provider-side reason is
reported as the fixed text of its `provider_*` code (same codes as below), never as hermes' own text.

## 12b-2. `GET /api/usage/accounts`

Auth: yes (never under `/api/public/*`, never in `/live`). Limits of every provider account
(`api/sources/account_limits.py`). Each provider's snapshot is cached behind a per-provider lock for its own
TTL: 120 s by default, **1800 s (30 min) for `antigravity-oauth`** (see "Side effects" below). The whole response is
cached 120 s on top; rebuilding it re-uses every provider snapshot that is still within its TTL, so neither a page
reload nor the UI's 120 s poll ever shortens a provider TTL. Only `POST /api/usage/accounts/refresh` (below) does.

Stale-while-revalidate: when the 120 s response cache has expired, the previous response is returned at once with
`refreshing: true` while ONE background thread rebuilds it; no request waits on a running build, except the very
first build of a server run (at most 25 s, then an empty `refreshing: true` answer the UI polls again after 15 s).

Accounts = providers with a Hermes credential (`hermes auth list`) + providers referenced by configuration:
each profile's `config.yaml` (`model.provider` = primary, `fallback_providers[].provider` = fallback),
the `account_provider` of each engine in the registry (§12a; builtin OpenCode falls back to its recently used provider) and OpenClaw's
default model (`provider/model`). Limits come from `hermes usage --provider <id> --json` (argv list, no shell,
allowlisted env, own process group, 20 s timeout, max 3 in parallel); engines with `account_usage: false`
are not queried. Account name: `~/.claude.json` `oauthAccount.{emailAddress, organizationName, billingType}`
for Anthropic; otherwise the credential label from `hermes auth list` when it is an email or an env var
NAME (an env var NAME must contain "_", be at most 40 characters and not look like a key, else no name is shown).
Key values and token files are never read. `token_monitor.mask_account_email: true` masks emails. `hermes`
stdout is read while the process runs and never buffered beyond 256 KB (more -> `bad_output`).

Side effects of a fetch (CISO rev2 N1). Every `hermes usage` run writes Hermes' own logs (`~/.hermes/logs/agent.log`,
`errors.log`) and lock/lease files; it never writes credentials or `config.yaml`. `--provider antigravity-oauth`
additionally runs `agy --version` and `agy -p /usage --output-format json` headless, and each such run writes into
the Antigravity CLI's data dir `~/.gemini/antigravity-cli`: one new `log/cli-*.log` (about 14-31 KB) plus usually a
short companion log of the `agy --version` step, one `implicit/<uuid>.pb`, and updates to `cli.log`,
`cache/onboarding.json` and `conversation_summaries.db` (row count unchanged). Antigravity does not rotate these.
Hence the 30-minute TTL: with the dashboard open all day that is at most 48 automatic runs per day (was up to 720 at
120 s), plus manual refreshes (at most 12 per hour). Whether `/usage` counts against the Antigravity model quota is
not verified. The Token Monitor's own model detection (`GET /api/usage/cli`, Antigravity card) skips logs that
contain `Print mode: running slash command /usage` and the small log started up to 10 s before each of them, so
these runs never hide the model really in use. To stop the runs completely set `"account_usage": false` on an
`antigravity` override entry in `cli_engines`, e.g. `{ "id": "antigravity", "account_usage": false }` (the card then
shows "limit not available").

```ts
interface UsageAccounts {
  generated_at: string; cache_ttl_s: 120;  // response cache; each account has its own cache_ttl_s
  refresh_min_s: 300;                       // manual refresh: at most once per 5 min per provider
  refreshing: boolean;                      // true = stale answer, a background rebuild is running
  mask_email: boolean;
  thresholds: { warning: 70; exhausted: 100 };
  accounts: {
    provider: string;                 // "anthropic" | "opencode-go" | ...
    label: string;                    // "Anthropic", "OpenCode Go", ...
    has_credential: boolean;          // listed by `hermes auth list`
    account: { name: string | null; name_kind: "email" | "api_key_env" | null;
               name_source: "claude_json" | "hermes_auth" | null;
               org: string | null; billing: string | null; credential_type: string | null };
    used_by: { kind: "engine" | "profile" | "openclaw"; id: string; name: string; role: "primary" | "fallback" }[];
    status: "ok" | "warning" | "exhausted" | "unavailable";   // worst window: >=70 warning, >=100 exhausted
    has_daily: boolean;               // false -> the provider has no daily window (5 h is NOT daily)
    available: boolean;
    windows: { label: string;         // provider's own label
               category: "session_5h" | "rolling" | "daily" | "weekly" | "monthly" | "credits" | "other";
               used_percent: number | null; remaining_percent: number | null;
               resets_at: string | null; resets_in_s: number | null;
               status: "ok" | "warning" | "exhausted" | "unknown"; detail: string | null }[];
    details: string[];                // provider text, e.g. "Credits balance: $9.14"
    credits: { balance_usd?: number; usage_usd?: number } | null;
    plan: string | null; fetched_at: string | null; source: string | null;
    unavailable_code: null | "no_limit_endpoint" | "no_limit_source" | "timeout" | "bad_output"
                    | "hermes_missing" | "fetch_failed" | "no_windows" | "bad_provider"
                    | "provider_unavailable" | "provider_not_authenticated" | "provider_rate_limited"
                    | "provider_unsupported" | "provider_error";
    unavailable_reason: string | null;  // fixed English text of unavailable_code (never hermes' or the provider's
                                        // own text: that is only mapped to a provider_* code); UI: insights.code.<code>
    checked_at: string | null;          // local ISO time hermes was last asked for this provider (null = not yet)
    cache_ttl_s: number;                // this provider's TTL: 120, antigravity-oauth 1800
    refresh_after_s: number | null;     // seconds (as of generated_at) until a manual refresh is accepted;
                                        // 0 = now; null = not refreshable (no usage source / account_usage false)
  }[];
}
```

### `POST /api/usage/accounts/refresh?provider=<id>`

Auth: yes (same router; never public). The account card's "Refresh" button: fetches that one provider now,
ignoring its TTL, then rebuilds and returns the full `UsageAccounts` response (200). Rate limit enforced by the
backend: at most once per 300 s per provider; the slot is taken before the fetch, so parallel clicks never run
`hermes` twice. Errors: `400 {detail: "bad_provider"}` (id not `[a-z0-9][a-z0-9._-]{0,47}`), `404 unknown_provider`
(not in the current response), `409 not_refreshable` (`refresh_after_s` is null), `429 {detail: "rate_limited",
retry_after_s}` + `Retry-After` header, `422` when `provider` is missing. GET is 405.

Validation (rev2 t_8e7d1ef2, `api/sources/sanitize.py`): `used_percent` must be a finite number in 0..1000 (else
`null` + status `unknown`) and is clamped to 0..100; `resets_at` must lie within now-1 day..now+400 days and
`fetched_at` within 2000-01-01..now+1 day (else `null`); window `label` / `plan` / account `org` must match
`[\w .,'&()@+/:#-]{1,80}` (60 for label/plan; a window with an invalid label is dropped); `detail`, `details[]` and
`unavailable_reason` have control characters removed and are length-capped; emails must be plain addresses of
at most 120 characters; credit amounts must be finite and <= 1e9.

## 12c. `GET /api/graphify/{stats,top-nodes,findings}`, `POST /api/graphify/update`

Auth: yes. Knowledge-graph page (`api/sources/graphify.py`). 404 = graph.json not generated yet. Each
finding's `title` and `detail.recommendation` are **English** text; for translation the server adds
`title_code` / `recommendation_code` (dictionary key `insights.finding.<code>`) and `params` (placeholder
values for both). Unknown code -> the frontend shows the English text.

```ts
interface GraphifyFinding {
  id: "createtownhall-hub" | "officescene3d-hub" | "backend-architecture";
  title: string;                       // English, e.g. "OfficeScene3D — 42 connections, critical hub"
  title_code: string;                  // createtownhall_hub_title | officescene3d_hub_title | hub_not_found_title
                                       // | backend_separated_title | backend_mixed_title
  recommendation_code: string;         // same stems with _rec
  params: { degree?: number; label?: string; cross?: number; cycles?: number };
  status: "warning" | "ok";
  degree: number | null;
  detail: { recommendation?: string; source_file?: string; community_name?: string; /* ... */ };
}
```
Update job statuses (`queued | running | succeeded | failed`) are codes; `log_tail` is raw graphify CLI output
(English, never translated).

## 12d. `GET /api/public/office` (public, opt-in) and the `/live` page

Auth: **no**. Read-only feed for the stand-alone public 3D office page `/live` (Vite entry `live.html`).
Disabled by default: both `/api/public/office` and `/live` return **404** unless `public_office.enabled`
is `true` in the roster config (§12) or `MISSION_CONTROL_V2_PUBLIC_OFFICE=1`. GET only (other methods:
405). The payload is built from an explicit allowlist; these keys are exact (a test asserts the key
sets), nothing else is ever added:

```ts
interface PublicOffice {
  locale: "en" | "id";                   // same resolution as /api/team
  agents: {
    id: string;                          // opaque "a-" + 12 hex (HMAC of the profile name), stable; NOT the profile name
    kind: "hermes" | "openclaw";
    displayName: string; shortName: string;
    role: string;                        // "" when unset; "OpenClaw" for OpenClaw agents
    color: string;                       // "#RRGGBB" (roster dark color)
    desk: number | null; seat: "coo" | "cto" | null; figure: "cat" | null;
    status: "working" | "idle" | "offline";
  }[];
  tools: { claude: "working" | "idle" | "offline"; opencode: "working" | "standby" | "offline" };
  engines: {                             // CLI engines (§12a), no path, no pid, no version, no origin
    id: string;                          // opaque "a-" + 12 hex (HMAC of the engine id)
    name: string; builtin: null | "claude" | "opencode";
    status: "working" | "idle" | "offline";
    color: string; glyph: string; shape: string;
  }[];
  owner_name: string | null;             // public_office.owner_name (<= 60 chars, no control chars / "<" ">"); null when unset or invalid
  generated_at: ISODate;                 // second precision
}
```

- **Who:** Hermes profiles listed in the roster, in roster order (unlisted profiles are left out, so raw
  profile names never appear); then OpenClaw team agents only if `public_office.openclaw` is `true`.
- **Status:** `working` = office state `working` or `reviewing`; `idle` = `idle`; `offline` = `offline` or
  `unknown`. OpenClaw: running → `working`, gateway up → `idle`, else `offline`. Tool `unknown` → `offline`.
- **Never included:** task titles/ids, reasons, sessions, memory, models, token usage, cron, paths, pids,
  command lines, activity timestamps, engine versions.
- **Engines:** pinned `cli_engines` entries plus the engines of the cached discovery (§12a). When that
  cache is cold or expired, building this feed may run the stat-only discovery itself (PATH lookup + stat,
  single-flight across concurrent requests); it never runs an engine (no version probe) and never sends
  paths or versions.
- **Caching / limits:** computed at most once per 5 s server-side; `Cache-Control: public, max-age=5`.
  60 requests per 60 s per client IP → **429** with `Retry-After`. Behind a reverse proxy on the same
  host the client IP is taken from `X-Real-IP` (then `X-Forwarded-For`) only when the peer is loopback.

Example (illustrative names):

```json
{
  "locale": "en",
  "agents": [
    { "id": "a-4be1c09f73d2", "kind": "hermes", "displayName": "Coordinator", "shortName": "Coordinator",
      "role": "Lead Agent / Coordinator", "color": "#A78BFA", "desk": 0, "seat": "coo", "figure": null, "status": "working" },
    { "id": "a-91d0e6b2c4a8", "kind": "hermes", "displayName": "Developer", "shortName": "Developer",
      "role": "Lead Developer", "color": "#84CC16", "desk": 2, "seat": null, "figure": null, "status": "idle" }
  ],
  "tools": { "claude": "idle", "opencode": "offline" },
  "owner_name": null,
  "generated_at": "2026-11-30T00:00:00+00:00"
}
```

**`GET /live`** serves `dist/live.html` (404 when disabled or not built) with
`Content-Security-Policy: frame-ancestors 'self' <public_office.frame_ancestors…>` (https origins only;
invalid entries are dropped with a warning in `/api/team`). Every other response, the dashboard
included, carries `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`. The `/live` page calls
only `/api/public/office` (no token, nothing from `localStorage` is sent).

## 12e. Outbox: `GET /api/outbox`, `GET /api/outbox/{id}`, `POST /api/outbox/{id}/approve|reject`, `POST /api/outbox/batch`

Auth: **bearer token** (like every `/api/*` route) **plus**, for approve/reject, a 6-digit TOTP code
(RFC 6238: SHA1, 30 s, ±1 step) from the operator's authenticator app. Lets the operator review outgoing
email drafts that agents queued in an external approval CLI and approve (send) or reject them from a phone.
Off by default (`outbox.enabled`, §README "Outbox"). Never exposed under `/api/public`, never used by `/live`.

`{id}` must match `^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$` (else **422**). TOTP body: `{"totp": "123456"}`,
`^[0-9]{6}$` (else **422**). A wrong TOTP code is **403**, never 401, so it never clears the dashboard token.

```ts
type OutboxStatus = "ok" | "disabled" | "not_configured";
type OutboxReason = "cli_missing" | "queue_missing" | "totp_secret_missing" | "totp_secret_insecure"
                  | "totp_secret_invalid" | "totp_secret_unreadable";
interface OutboxDraftSummary {
  id: string;
  created_at: ISODate | null;        // from the id's timestamp (server local time, with offset)
  from: string;                      // raw From header (cleaned, ≤500 chars)
  to: string[]; cc: string[]; bcc: string[];   // "Name <addr>" or "addr"
  subject: string;
  attachment_count: number;
  size_bytes: number | null;
  error?: "unparseable";             // the file could not be parsed; other fields are empty
}
interface OutboxList {               // GET /api/outbox (always 200)
  status: OutboxStatus;
  reasons: OutboxReason[];           // why not_configured; [] otherwise
  can_act: boolean;                  // status === "ok": approve/reject possible
  count: number;
  drafts: OutboxDraftSummary[];      // [] when disabled; oldest first
  lock: { locked: boolean; retry_after: number; failures: number; max_failures: number };
  generated_at: ISODate;
}
interface OutboxDraft extends OutboxDraftSummary {   // GET /api/outbox/{id}
  date: string | null;
  reply_to: string[];
  attachments: { filename: string | null; content_type: string; size: number | null }[];
  body_kind: "text/plain" | "text/html" | "none";    // text/html = tags stripped to text
  body_text: string;                 // plain text, ≤ 20000 chars; render as text, never as HTML
  body_chars: number;
  body_truncated: boolean;
  integrity: "ok" | "mismatch" | "missing";          // draft vs. the hash stored when it was queued
}
interface OutboxActionResult {       // 200 from approve / reject: the CLI ran
  id: string;
  action: "approve" | "reject";
  result: "sent" | "uncertain" | "failed" | "rejected";
  exit_code: number | null;          // null = timed out
  timed_out: boolean;
  output: string;                    // the CLI's own stdout+stderr, ≤ 4000 chars, shown as-is
}
```

- **result:** approve → `sent` (exit 0), `uncertain` (exit 3 or timeout: the mail MAY have gone out; no
  retry), `failed` (any other exit: not sent, draft normally stays pending). reject → `rejected` | `failed`.
- **Errors (detail is an object with `code`):**

| Status | `detail` | Meaning |
|---|---|---|
| 403 | `{code: "totp_invalid", remaining_attempts, locked?, retry_after?}` | wrong/expired code; counts toward lockout |
| 403 | `{code: "totp_replay"}` | code (or an older one) already used; wait for the next code |
| 404 | `{code: "not_found"}` | not pending (already sent/rejected) or unknown |
| 409 | `{code: "busy"}` | another approve/reject is running |
| 429 | `{code: "locked", retry_after}` + `Retry-After` | locked out after 5 wrong codes |
| 503 | `{code: "disabled" \| "not_configured", reasons}` | feature off or not set up |

- **Lockout:** 5 consecutive wrong codes lock approve/reject for 15 min; each further lockout doubles
  (max 24 h) until a correct code is used. Global (not per IP), persisted across restarts.
- **Anti-replay:** the time step of the last accepted code is stored; a code from that step or an older one
  is refused, so a code works once (approving two drafts one by one needs two successive codes; use
  `POST /api/outbox/batch` below to approve several drafts with one code).
- **Audit:** `<state_dir>/audit.log`, one JSON line per action attempt: `ts`, `action`, `id`, `result`, `ip`
  (plus `batch`, a random reference, on batch lines). Never the code, never recipients/subject/body.
- GET detail is 503 `{code:"disabled"}` when the feature is off; list returns `status: "disabled"`.

### `POST /api/outbox/batch`: one TOTP code for several selected drafts

Body: `{"action": "approve" | "reject", "ids": ["<id>", ...], "totp": "123456"}`. Bearer token required.
One code approves (or rejects) **1..20** drafts that the operator ticked and saw listed (subject + recipients)
in the confirmation dialog. The code is still single-use and shares the replay/lockout state with the
single-draft routes. There is deliberately **no OTP-free session / grace window**: during such a window any
bearer-token holder (agents included) could approve without a code.

Order of checks: status (503) → action lock (409 `busy`) → **id checks** (400) → **one** TOTP verification
(403/429) → the CLI runs once per id, **sequentially**, in the given order.
The id checks run **before** the code is looked at and do not touch TOTP state: they only reveal what
`GET /api/outbox` already shows to a token holder (so no oracle), and a stale or mistyped selection does not
burn the operator's code or count toward the lockout.

```ts
type OutboxBatchItemResult = "sent" | "uncertain" | "failed" | "rejected" | "not_found" | "skipped";
interface OutboxBatchResult {        // 200: the code was accepted
  action: "approve" | "reject";
  batch: string;                     // random reference, also written to every audit line of this batch
  count: number;
  counts: Partial<Record<OutboxBatchItemResult, number>>;
  stopped: null | "uncertain" | "time_budget";
  results: (OutboxActionResult & { result: OutboxBatchItemResult; reason?: "uncertain" | "time_budget" })[];
}
```

- **Per id:** same meanings as the single routes; `not_found` = the draft vanished between validation and its
  turn; `skipped` = not attempted (still pending), with `reason`.
- **Stop rules:** a `failed` draft does **not** stop the batch. An `uncertain` one **does**: the rest is
  `skipped` (`stopped: "uncertain"`), so nothing more goes out until a human has checked. After 45 s
  (`BATCH_BUDGET`) no new draft is started (`stopped: "time_budget"`), keeping the response within a reverse
  proxy's default 60 s read timeout; a single send that hangs can still take up to the CLI timeout (330 s),
  exactly as with the single approve route.
- **400** (`detail.code`, plus `ids` and `max: 20`): `ids_empty`, `ids_too_many` (> 20), `ids_invalid` (an id
  does not match the regex; never echoed back), `ids_duplicate` (`ids` = the duplicates), `not_found`
  (`ids` = the ids that are not pending). 403/409/422/429/503 as in the table above.
- **Audit:** `batch-approve|batch-reject` lines: `totp_ok n=…`, one line per id (`sent exit=0`, `skipped
  (uncertain)`, …) and a final `done sent=…` line, all carrying the same `batch` reference.

## 13. Not in the API yet (gaps vs. the design spec)

These are honest gaps. Show "Not available" in the UI until a backend endpoint exists.

| Spec element | Status |
|---|---|
| Skill drawer showing SKILL.md body | No endpoint. Candidate: `GET /api/skills/{profile}/{dir}`. |
| Cron "run log" output | Not stored by Hermes (executions has `error` only). |
| Memory usage meter (chars vs budget) | Budget limit not exposed. `size_bytes` only. |
| Activity "Task" / "System" event types | Only sessions (§9) and cron runs (§8) exist. No kanban event feed yet. |
| Spec "Unknown" tooltip ("no heartbeat in 30 min") | Use `state_reason` instead. That's the real rule. |
| Per-agent model/provider on the card | Derive from the agent's latest session `model`. Provider not exposed. |

Production frontend: `npm run build` writes `dist/`. FastAPI serves it at `/` when `dist/index.html`
exists. There is no SPA history fallback yet, so use hash routing or query params, or ask backend to add one.
