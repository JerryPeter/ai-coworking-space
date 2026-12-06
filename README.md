# Agent Control Center

A local, read-only dashboard for monitoring a team of AI agents built on
[Hermes Agent](https://hermes-agent.nousresearch.com/docs) (multi-profile setups), plus an
interactive 3D "office" (Three.js) where every agent has a desk and moves between rooms
based on what it is actually doing.

Agent Control Center never changes your agents. It only reads the data Hermes already
writes to `~/.hermes`: profiles, sessions, the Kanban board, cron jobs, memory files and
skills. Each Hermes profile shows up as one agent automatically.

![Dashboard](docs/images/dashboard.png)
*Dashboard: team status, tools, sessions, cron health, gateway status and open tasks at a glance.*

**Light theme**

<img src="docs/images/dashboard-light.png" alt="Dashboard, light theme" width="480">

*Light theme is also available (toggle in the top bar).*

> The screenshots in this README come from a demo Hermes home with generic profiles and
> synthetic data. They contain no real agents, conversations or credentials.

## Features

| View | What it shows |
|------|---------------|
| **Dashboard** | Team status per agent, tool presence, sessions in the last 24 h, cron health, gateway status, open tasks, recent activity |
| **Agents** | One card per Hermes profile: role, live status, latest model, session/skill counts, last activity; click a card for details |
| **Task Board** | The shared Hermes Kanban board (Triage, Todo, Scheduled, Ready, Running, Blocked, Review, Done), filterable by agent |
| **Calendar** | Cron job runs per agent in month/week view: success, failure, running and upcoming runs |
| **Activity** | Recent sessions across all profiles with model, tool calls and status |
| **Memory & Knowledge** | Each agent's `MEMORY.md` / `USER.md` and its installed skills, grouped by category |
| **Workflow** | Diagram of how requests flow through the team (who coordinates, who plans, who builds) |
| **Token Monitor** | Token and cost usage per model and per agent, plus account rate-limit windows when available |
| **Graphify** | Code-graph statistics for this repository (optional, needs the `graphify` CLI) |
| **3D Office** | A multi-floor Three.js office: agents sit at their desks, meet, or take a break according to their real state |

Optional integrations are detected automatically: Claude Code CLI and OpenCode (live process
presence), other CLI coding agents (see [CLI engines (auto-discovery)](#cli-engines-auto-discovery)) and
OpenClaw agents (allowlisted, read-only fields). If they are not installed, they simply show as unavailable.

### Screenshots

![Agents](docs/images/agents.png)
*Agents: every Hermes profile becomes an agent card with status, model and activity.*

![Task Board](docs/images/task-board.png)
*Task Board: the shared Hermes Kanban board, filterable by agent.*

![Calendar](docs/images/calendar.png)
*Calendar: cron runs per agent, with failed runs highlighted.*

![Workflow](docs/images/workflow.png)
*Workflow: how a technical request moves from the user through the team.*

![Memory & Knowledge](docs/images/memory.png)
*Memory & Knowledge: an agent's memory files and installed skills.*

### 3D Office

![3D Office overview](docs/images/office-overview.png)
*3D Office overview: building, roster panel and live agent states.*

![3D Office, floor 1](docs/images/office-floor-1.png)
*Single-floor view: workrooms, meeting rooms and lounge, with agents at their desks.*

![3D Office at night](docs/images/office-night.png)
*Night mode close-up of the building facade and rooftop.*

## How agents are discovered

Agents are read from your own Hermes installation. You do not register them anywhere:

- The top-level `~/.hermes` is the `default` profile.
- Every directory under `~/.hermes/profiles/` is one more agent.
- The `description` in a profile's `profile.yaml` is used as its display name.

A typical team might look like this (names are only examples; use whatever profiles you have):

| Example profile | Role |
|-----------------|------|
| `default` | Coordinator: receives requests and delegates |
| `engineering_lead` | Architecture, technical planning, reviews |
| `developer` | Implementation, tests, bug fixes |
| `designer` | UI/UX design and visual review |
| `video_editor` | Editing and rendering |
| `creative_lead` | Content concepts and creative briefs |
| `security` | Risk audits and security controls |

Status is never guessed. An agent is "running" only when its `gateway.lock` points to a live
process with a matching start time; "working" / "reviewing" come from claimed Kanban tasks.
Anything that cannot be verified is shown as "unknown".

## Customizing the agent roster

How agents *look* (display name, role, color, pixel avatar, 3D-office desk, Workflow diagram) is
configuration, separate from Hermes data. The backend serves it at `GET /api/team` and picks the
first file that exists:

1. `$MISSION_CONTROL_V2_AGENTS_CONFIG` (any path, set in `.env`)
2. `config/agents.local.json` (git-ignored, for your own installation)
3. `config/agents.example.json` (the committed generic roster above)

To use your own names and colors:

```bash
cp config/agents.example.json config/agents.local.json
# edit config/agents.local.json, then reload the browser (no rebuild or restart needed)
```

Each entry in `agents` maps one Hermes profile name (`id`) to its look:

```jsonc
{
  "id": "engineering_lead",            // Hermes profile name ("default" = ~/.hermes itself)
  "displayName": "Engineering Lead",   // cards, drawers
  "shortName": "Eng Lead",             // compact places (Workflow nodes)
  "role": "Lead Engineer",
  "color": { "dark": "#38BDF8", "light": "#0284C7" },   // #RRGGBB for dark and light theme
  "office": { "desk": 1, "seat": "cto" },               // see below
  "avatar": { "rows": ["8 chars x 8 rows, '.' = empty"], "palette": { "H": "#1A1A1A" } }
}
```

- `office.desk`: floor-1 desk 0-12. Desks 4 (Claude CLI), 5-8 (OpenClaw) and 10 (OpenCode) are
  reserved. Without a desk, an agent takes the first free one.
- `office.seat`: `"coo"` or `"cto"` gives the agent a private floor-2 room while it is working
  (one agent per seat). `office.figure: "cat"` swaps the voxel person for a cat-eared figure.
- `avatar`: optional 8x8 pixel map; without it a generic face in the agent's color is drawn.
- `workflow.flows`: the Workflow tabs. Each flow is a list of stages, each stage a list of
  `{ "agent": "<profile>" | "claude_cli" | null, "desc": "..." }` nodes (`null` = the user).
  Every node links to every node of the next stage. `workflow.delegation` fills the "Delegation" table under the diagram.
- `fallbackPalette`: colors for profiles that are not listed.
- `locale`: UI language, `"en"` (default) or `"id"` (Bahasa Indonesia). See [Language](#language).
- `public_office`: the optional public, read-only 3D office page. Off by default. See
  [Public 3D office page](#public-3d-office-page-live).

- `cli_engines`, `cli_discovery`: optional CLI engine overrides. See [CLI engines (auto-discovery)](#cli-engines-auto-discovery).

Top-level keys you leave out (`agents`, `fallbackPalette`, `workflow`, `locale`, `public_office`, `cli_engines`,
`cli_discovery`, `token_monitor`) are taken from the
example file. Invalid values are skipped and reported in the `warnings` field of `/api/team`
(and in the browser console). Profiles that are not listed still appear everywhere, using the
profile name, a color from `fallbackPalette` and a generic avatar.

## CLI engines (auto-discovery)

CLI coding agents installed on the host where the API runs show up on the Agents page and as orbs in the
3D office without any configuration. A built-in catalog (`api/sources/engine_catalog.py`) names the known
agents and their commands: Claude Code (`claude`), OpenCode (`opencode`), Antigravity CLI (`agy`),
Command Code (`commandcode` / `command-code`), Codex CLI (`codex`), Gemini CLI (`gemini`), Cursor CLI
(`cursor-agent`), Aider (`aider`), Goose (`goose`), Qwen Code (`qwen`), Amp (`amp`), Crush (`crush`),
Kiro CLI (`kiro-cli`) and GitHub Copilot CLI (`copilot`). Generic aliases (`agent`, `cmd`, `kiro`) are
deliberately not looked up, because unrelated programs use those names.

Where it looks: the API's `PATH`, `~/.local/bin`, `~/.npm-global/bin` and the optional
`cli_discovery.extra_dirs`. The first candidate command found wins. At most 12 engines are shown
(configured ones first, then engines that are running, then catalog order). The result is cached for
10 minutes; installing or removing a CLI changes its directory's modification time, which refreshes the
cache at once.

Everything is optional, in `config/agents.local.json`:

```jsonc
"cli_discovery": { "enabled": true, "extra_dirs": ["~/tools/bin", "/opt/agents/bin"] },  // max 8 dirs
"cli_engines": [
  { "id": "codex", "name": "Codex", "color": "#10B981" },        // override: catalog id, no bin -> shown only when installed
  { "id": "gemini", "bin": "~/tools/gemini/bin/gemini" },        // pinned: catalog id + bin -> always shown (offline if missing)
  { "id": "mycli", "name": "My CLI", "bin": "mycli",             // not in the catalog: bin required, always shown
    "process_match": ["mycli"], "glyph": "MY", "shape": "box" },
  { "id": "amp", "hidden": true }                                // never shown, not looked up
]
```

An entry with a catalog id is merged over the catalog entry, field by field (`name`, `color`, `glyph`,
`shape`, `process_match`, `account_provider`, `usage_source`, ...). `version_args` may only be
`["--version"]`. With `"enabled": false` only the `cli_engines` entries are shown (as before
auto-discovery). `GET /api/engines` reports where each engine came from (`origin`) and which
directories discovery skipped and why (`discovery.skipped`).

Security notes:

- No shell and no directory walk: only `shutil.which` on the directories above, `stat` and `realpath`.
  Discovery never runs anything.
- Directories that anyone can write to, directories under a parent that anyone can write to (without
  the sticky bit), relative `PATH` entries and binaries that anyone can write to are skipped. A
  symlinked directory is judged by its target.
- The only command ever run is `<engine> --version` (authenticated `GET /api/engines` only), with no
  shell, an allowlisted environment, a timeout and a capped output.
- The public `/live` feed never runs an engine (no `--version` probe) and never sends paths or versions.
  It uses the cached discovery result; when that cache is cold (e.g. right after a restart) or expired,
  the public request may run the same stat-only discovery itself, single-flight (concurrent requests
  share one scan), so engines show up on `/live` without first opening the dashboard.
- Account limits (Token Monitor) only cover engines that are detected or pinned, through the same
  registry as the Agents page; hidden engines never appear there.
- The catalog only names commands; it never stores paths. Engine config files and credentials are never read.

## Public 3D office page (`/live`)

An optional, stand-alone page that shows only the 3D office: no sidebar, no login, no token. It is meant
to be embedded (iframe) or linked from another website, for example `https://office.example.com/live`.

What it shows, and nothing else: for each agent listed in the roster its display name, short name, role,
color, desk/seat/figure and a coarse status (`working`, `idle` or `offline`), plus the state of the
Claude Code and OpenCode orbs. Clicking an agent shows its name, role and status. Tasks, sessions,
memory, models, token usage, cron jobs, paths and activity times are never sent. Hermes profiles that
are not listed in the roster are left out. The page talks to exactly one endpoint,
`GET /api/public/office` (no auth, read-only, see [API_CONTRACT.md](API_CONTRACT.md)); every other
`/api/*` route still requires the token.

Enable it in `config/agents.local.json` (or your `MISSION_CONTROL_V2_AGENTS_CONFIG` file):

```jsonc
"public_office": {
  "enabled": true,                                   // default false: /live and the feed return 404
  "openclaw": false,                                 // also show OpenClaw agents (name + status only)
  "frame_ancestors": ["https://www.example.com"],    // https origins allowed to embed /live in an iframe
  "owner_name": "Your Name"                          // optional, see below
}
```

`owner_name` is optional: a short name (at most 60 characters after trimming, no control characters, no
`<` or `>`) used to address the owner in the "How it works" panel on `/live` ("Only tasks from the owner,
Your Name, are carried out here."). It is exposed as `owner_name` in `GET /api/public/office`, or `null`
when it is left out or invalid (invalid values are reported in `warnings`); the panel then says "the owner".

`MISSION_CONTROL_V2_PUBLIC_OFFICE=1` (or `0`) in `.env` overrides `enabled`. Changes in the config file
apply on the next request; a change in `.env` needs a server restart. The feed is cached for 5 seconds
and limited to 60 requests per minute per client IP (behind a local reverse proxy, `X-Real-IP` is used).

Framing: `/live` sends `Content-Security-Policy: frame-ancestors 'self' <frame_ancestors>`. Every other
page, the dashboard included, sends `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`.

Publishing it through a reverse proxy (nginx example; the app itself stays on `127.0.0.1`):

```nginx
limit_req_zone $binary_remote_addr zone=office_public:10m rate=30r/m;   # http context

server {
    listen 443 ssl;
    server_name office.example.com;
    # ssl_certificate ... (an https page can only embed an https iframe)

    location = /live      { proxy_pass http://127.0.0.1:8742; proxy_set_header X-Real-IP $remote_addr; }
    location = /live.html { return 301 /live; }
    location ^~ /api/public/ {
        limit_except GET { deny all; }
        limit_req zone=office_public burst=20 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:8742;
        proxy_set_header X-Real-IP $remote_addr;
    }
    # Keep any other route (dashboard, /api/*) behind your own access control, or do not proxy it at all.
}
```

Embed it from the other site:

```html
<iframe src="https://office.example.com/live" title="3D office" loading="lazy"
        style="width:100%;height:80vh;border:0" allow="fullscreen"></iframe>
```

## Outbox: approve outgoing email with a TOTP code

Optional page (**off by default**) for operators whose agents queue outgoing email in an approval CLI
instead of sending it. The Outbox page lists the pending drafts (recipients, subject, attachments, body as
plain text) and lets you **Approve** (send) or **Reject** each one from any browser, including a phone.

Every request still needs the dashboard bearer token. Because local agents can usually read `.env`, the
token alone is not enough: approve and reject also need a **6-digit TOTP code** from an authenticator app
(Google Authenticator, Authy, ...). The TOTP secret is created by you, in your own terminal, and stored in a
file that agents must not be able to read. The dashboard reads it only to verify a code.

What the backend expects from the mail CLI (argv only, never a shell):

| Command | Meaning |
|---|---|
| `<cli> approve <id> --confirm` | send one pending draft; exit 0 = sent, exit 3 = status uncertain (may have been sent), other = not sent |
| `<cli> reject <id>` | move one pending draft out of the queue; exit 0 = rejected |
| `<queue_dir>/pending/<id>.eml` (+ optional `<id>.sha256`) | pending drafts, read directly (read-only) for the list and preview |

Draft ids must match `YYYYMMDD-HHMMSS-xxxxxx` (6 lowercase hex). Security behaviour: codes are checked
per RFC 6238 (SHA1, 30 s, ±1 step, constant-time compare); a code works once (anti-replay); 5 wrong codes
lock approvals for 15 min, doubling per further lockout (max 24 h); one action at a time; every attempt is
written to `<state_dir>/audit.log` (time, action, id, result, IP; never the code or email content).
See `API_CONTRACT.md` §12e.

**Approve several drafts with one code.** Tick the drafts (or **Select all**), then **Approve selected (n)**
or **Reject selected (n)**. The dialog lists every selected subject and its recipients; one 6-digit code then
sends (or rejects) exactly that list, one after another, and shows a result per email. Limits: at most 20
drafts per batch; the code still works only once; a `failed` email does not stop the batch, but an
*uncertain* one does (the rest stays pending, marked *skipped*), and no new email is started after 45 s so
the request stays within a reverse proxy's default 60 s timeout. There is intentionally no "remember me" /
OTP-free period, because anything holding the dashboard token (agents included) could use it. Single
Approve/Reject per card still works as before. API: `POST /api/outbox/batch` (§12e).

**1. Create the TOTP secret (you, once, in an interactive terminal; never through an agent):**

```bash
tools/outbox-totp-setup --secret-file ~/.config/<your-mail-tool>/totp.secret
```

It shows a QR code (`qrencode` if installed, else the Python `qrcode` module, else the key as text), asks
for one code from the app, and only after that code matches writes the secret (mode 0600, directory 0700).
It refuses to overwrite an existing secret unless you pass `--rotate`, and refuses to run without a TTY.
Clear your terminal scrollback afterwards. Keep the secret file somewhere your agents are not allowed to read.

**2. Configure** in `config/agents.local.json` (git-ignored), then restart the backend:

```json
"outbox": {
  "enabled": true,
  "cli": "/home/you/.local/bin/your-mail-cli",
  "queue_dir": "/home/you/.local/share/your-mail-cli/outbox",
  "totp_secret_file": "/home/you/.config/your-mail-tool/totp.secret"
}
```

Optional `state_dir` (default `logs/outbox/`, git-ignored) holds the replay/lockout state and the audit log.
Each key can be overridden by an environment variable: `MISSION_CONTROL_V2_OUTBOX` (1/0),
`MISSION_CONTROL_V2_OUTBOX_CLI`, `MISSION_CONTROL_V2_OUTBOX_QUEUE`, `MISSION_CONTROL_V2_OUTBOX_TOTP_FILE`,
`MISSION_CONTROL_V2_OUTBOX_STATE_DIR`. Until the CLI, queue and a valid secret (0600, not a symlink) all
exist, the page shows **Not configured** with the reason and the buttons stay disabled.

The outbox is never part of `/api/public/*` or `/live`. If you publish the dashboard through a reverse
proxy, keep it behind HTTPS.

## Architecture

```
Browser ──► 127.0.0.1:8742 ──► FastAPI (api/)
                               ├── /health
                               ├── /api/*      (Bearer token required)
                               ├── /api/public/office, /live   (opt-in, no token, allowlisted fields)
                               └── /           (built frontend from dist/)
                                     │
                                     ▼  read-only
                               ~/.hermes  (profiles, state.db, kanban.db, cron, memories, skills)
```

- **Backend:** FastAPI (Python) in `api/`. `api/sources/` holds the read-only data readers,
  `api/routers/` the HTTP endpoints. SQLite databases are opened with `mode=ro` plus
  `PRAGMA query_only`; files are only opened for reading.
- **Frontend:** Vite + React + TypeScript in `src/`. Views live in `src/views/`, the Three.js
  office in `src/office/` (lazy-loaded). Hash routes (`/#/agents`, `/#/office`, ...) are used
  because the static mount has no SPA fallback.
- **Agent roster:** `config/agents.example.json` (+ your git-ignored `config/agents.local.json`),
  served by `GET /api/team`; see [Customizing the agent roster](#customizing-the-agent-roster).
- **One port in production:** port 8742 serves `/health`, `/api/*` and the built frontend.
- **Local only:** the server binds to `127.0.0.1`; the config refuses any other host.
- **Auth:** every `/api/*` route except the opt-in `/api/public/office` requires `Authorization: Bearer <token>`. The browser asks for
  the token once and keeps it in `localStorage`; a 401 clears it.

API reference for frontend work: [API_CONTRACT.md](API_CONTRACT.md).

## Requirements

- Linux (status checks read `/proc`)
- Python 3 with `venv` (the pinned versions in `requirements.txt` were verified on Python 3.14)
- Node.js and npm (verified on Node.js 24)
- A Hermes Agent installation with data in `~/.hermes`
- Optional: Claude Code CLI, OpenCode, OpenClaw, `graphify` CLI

## Setup

```bash
git clone <this-repository-url> ai-coworking-space
cd ai-coworking-space

python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
npm ci --no-audit --no-fund

cp .env.example .env && chmod 600 .env
# Generate a token and put it in .env as CONTROL_CENTER_API_TOKEN:
.venv/bin/python -c "import secrets; print(secrets.token_urlsafe(32))"
```

## Run

```bash
npm run build   # typecheck + build the frontend into dist/
./start.sh      # production: API + dist/ on http://127.0.0.1:8742
./dev.sh        # development: API on :8742 (--reload) + Vite on http://127.0.0.1:5173 (proxies /api)
```

Open the URL in your browser and paste the token when asked.

## Check

```bash
curl -s http://127.0.0.1:8742/health
set -a; . ./.env; set +a
curl -s -H "Authorization: Bearer $CONTROL_CENTER_API_TOKEN" http://127.0.0.1:8742/api/office/state
```

Helpers in `tools/`:

- `tools/apiget.py /api/<endpoint>`: GET an endpoint using the token from `.env` (never printed).
- `tools/sqlq.py DB 'SQL'`: read-only SQLite query helper, handy when the `sqlite3` binary is missing.

Tests in `tests/` are plain Python scripts, for example `.venv/bin/python tests/test_office_rules.py`
(they need a `.env`, because the config fails fast without a token).

## Configuration

All settings live in `.env` (see `.env.example`):

| Variable | Purpose |
|----------|---------|
| `CONTROL_CENTER_API_TOKEN` | Required. Bearer token for `/api/*`. The server refuses to start without it or with the placeholder value. |
| `BIND_HOST` | Must be `127.0.0.1`. |
| `BIND_PORT` | Port for the API and the built frontend (default 8742). |
| `MISSION_CONTROL_V2_HERMES_ROOT` | Optional. Hermes data root (default `~/.hermes`). `$HERMES_HOME` is intentionally ignored. |
| `MISSION_CONTROL_V2_OPENCLAW_ROOT` | Optional. OpenClaw data root (default `~/.openclaw`). |
| `MISSION_CONTROL_V2_AGENTS_CONFIG` | Optional. Path to your own agent roster JSON (see [Customizing the agent roster](#customizing-the-agent-roster)). |
| `MISSION_CONTROL_V2_LOCALE` | Optional. UI language, `en` or `id`. Overrides the `locale` key of the roster config. |
| `MISSION_CONTROL_V2_PUBLIC_OFFICE` | Optional. `1` / `0` turns the public `/live` page on or off, overriding `public_office.enabled` in the roster config. |

### Language

The UI is in English by default. Bahasa Indonesia (`id`) is also available (partial: some labels
are still English). Pick the language
for an installation in either place (no rebuild needed, reload the browser):

- `"locale": "id"` at the top level of `config/agents.local.json` (or your
  `MISSION_CONTROL_V2_AGENTS_CONFIG` file), or
- `MISSION_CONTROL_V2_LOCALE=id` in `.env` (wins over the config file; restart the server).

The active value is returned by `GET /api/team` (`locale`, `locale_source`). The language button in
the top bar switches the language for the current browser only (stored in `localStorage`); choosing
the server's language again removes that override. Dates and times follow the active language
(`en-GB` / `id-ID` formats).

UI text lives in `src/i18n/dict/*.ts`, one file per area. Each file has an `en` object (the key set)
and an `id` object that must translate every key; TypeScript fails the build when a key is missing.
Roster names, roles and Workflow text come from the config file and are not translated.

### Low-memory hosts

On small machines (a few GB of RAM, no swap), cap the Node heap for installs, builds and the
dev server, for example:

```bash
NODE_OPTIONS=--max-old-space-size=512 npm ci --no-audit --no-fund
NODE_OPTIONS=--max-old-space-size=512 npm run build
```

`dev.sh` applies this cap to the Vite dev server by default.

## Security notes

- The app is designed for a single local user. It binds to `127.0.0.1` only; to reach it from
  another machine, use an SSH tunnel or a reverse proxy with its own authentication and TLS.
- Keep `.env` private (`chmod 600`) and never commit it. Rotate the token if it leaks.
- The backend is read-only by design, but the dashboard does display agent memory files,
  session titles and task names. Treat the UI as being as sensitive as `~/.hermes` itself.
- OpenClaw data can contain secrets; only an allowlist of fields is read from it.
- CLI engine discovery only looks up known command names on `PATH` and the configured directories,
  skips world-writable locations and never executes anything; see
  [CLI engines (auto-discovery)](#cli-engines-auto-discovery).
- The public `/live` page is off by default. When enabled it exposes agent names, roles and a coarse
  status to anyone who can reach it; decide whether that is acceptable before publishing it.

## Contributing

Issues and pull requests are welcome. Please:

1. Keep the backend strictly read-only toward `~/.hermes`.
2. Run `npm run build` (typecheck + build) and the relevant scripts in `tests/` before opening a PR.
3. Never include real agent data, tokens or personal information in code, docs or screenshots.

## License

Released under the [MIT License](LICENSE).
