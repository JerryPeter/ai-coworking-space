// Response shapes of the Agent Control Center API (from api/routers/*, verified against live data).

export type GatewayStatus = "running" | "stopped" | "unknown";
export type OfficeState = "working" | "reviewing" | "idle" | "offline" | "unknown";
export type ToolState = "working" | "idle" | "standby" | "offline" | "unknown";

export interface Agent {
  name: string;
  display_name: string;
  description: string | null;
  home: string;
  status: GatewayStatus;
  detail: string | null;
  gateway_pid: number | null;
}
export interface AgentsResponse { agents: Agent[]; count: number; source: string }

export interface Tool {
  name: string;
  kind: "tool";
  state: ToolState;
  process_count: number;
  pids: number[];
  detail: string | null;
}
export interface ToolsResponse { tools: Tool[]; source: string }

// CLI engines (built-in catalog + PATH discovery + optional config `cli_engines`). `builtin` engines keep their
// legacy scanner/scene id.
export type EngineStatus = "working" | "idle" | "offline" | "unknown";
export type EngineShape = "ico" | "dodeca" | "tetra" | "octa" | "box" | "torus";
/** Machine-readable scan detail (api/sources/engines.py `_scan`); the UI localizes it (lib/derive engineDetail). */
export type EngineDetailCode =
  | "not_installed" | "proc_unreadable" | "claude_working" | "claude_idle"
  | "opencode_working" | "opencode_standby" | "opencode_idle" | "working" | "idle";
export interface CliEngine {
  id: string;
  name: string;
  kind: "cli_engine";
  builtin: null | "claude" | "opencode";
  installed: boolean;
  version: string | null;
  status: EngineStatus;
  /** English, for API readers; the UI shows engineDetail() instead. */
  detail: string | null;
  /** Absent on older backends. */
  detail_code?: EngineDetailCode;
  process_count: number;
  pids: number[];
  bin_path: string | null;
  color: { dark: string; light: string };
  glyph: string;
  shape: EngineShape;
  /** "config" = from cli_engines, "catalog" = discovered built-in catalog engine. Absent on older backends. */
  origin?: "config" | "catalog";
}
export interface EngineDiscoveryInfo {
  enabled: boolean;
  cached_at: string | null;
  found: string[];
  skipped: { dir: string; reason: string }[];
}
export interface EnginesResponse {
  engines: CliEngine[];
  count: number;
  source: string;
  /** Absent on older backends. */
  discovery?: EngineDiscoveryInfo;
}

export interface OfficeAgent {
  name: string;
  display_name: string;
  state: OfficeState;
  state_reason: string;
  state_source?: "kanban" | "session" | null;
  current_task: { id: string | number; title?: string | null; status?: string; [k: string]: unknown } | null;
  current_task_id: string | number | null;
  last_activity: string | null;
  last_activity_at: string | null;
  active_ago_min: number | null;
  gateway: GatewayStatus;
  session_leases: { available: boolean; live_count: number | null; total: number | null; error: string | null };
  desk_index: number | null;
  agent_color: string; // backend placeholder; the UI uses the design-spec colors instead
}
export interface OfficeStateResponse {
  agents: OfficeAgent[];
  counts: Record<OfficeState, number>;
  desk_count: number;
  claude_tool: { name: string; state: ToolState; process_count: number; detail: string | null };
  kanban: { available: boolean; total: number | null; error: string | null };
  generated_at: string;
  source: string;
}

export interface DashboardSummary {
  agents: { total: number; source: string };
  kanban: {
    total: number | null;
    by_status: Record<string, number> | null;
    available: boolean;
    error: string | null;
    source: string;
  };
  cron: {
    jobs: number | null;
    runs_total: number | null;
    failed_total: number | null;
    recent_failures: number | null;
    recent_failures_window_hours: number;
    failure_definition: string;
    unreadable_profiles: string[];
    source: string;
  };
  activity: { sessions_24h: number | null; definition: string; unreadable_profiles: string[]; source: string };
  generated_at: string;
}

export interface KanbanTask {
  id: string | number;
  title: string | null;
  assignee: string | null;
  status: string;
  priority: number | string | null;
  created_by: string | null;
  created_at: string | number | null;
  started_at: string | number | null;
  completed_at: string | number | null;
  tenant: string | null;
  consecutive_failures: number | null;
}
export interface KanbanColumn { status: string; label: string; count: number; tasks: KanbanTask[] }
export interface KanbanResponse {
  count: number | null;
  returned: number | null;
  truncated: boolean;
  columns: KanbanColumn[] | null;
  available: boolean;
  error: string | null;
  source: string;
}

export interface CronJob {
  profile: string;
  id: string;
  name: string;
  prompt: string | null;
  schedule: { kind: string; minutes?: number; expr?: string; display?: string; [k: string]: unknown } | null;
  schedule_display: string | null;
  enabled: boolean;
  state: string | null;
  paused_at: string | null;
  paused_reason: string | null;
  created_at: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_failure: { at: string; detail: string } | null;
  failure_streak: number | null;
  deliver: string | null;
  model: string | null;
  [k: string]: unknown;
}
export interface CronJobsResponse {
  jobs: CronJob[];
  count: number;
  profiles: { profile: string; jobs_file_present: boolean; count: number | null; error: string | null }[];
  source: string;
}

export interface CronRun {
  profile: string;
  id: string;
  job_id: string;
  source: string | null;
  status: string; // completed | failed | (running/claimed)
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  delivery_outcome: string | null;
  scheduled_instant: string | null;
}
export interface CronRunsResponse {
  runs: CronRun[];
  count: number | null;
  returned: number;
  limit_per_profile: number;
  profiles: { profile: string; available: boolean; total: number | null; error: string | null }[];
  source: string;
}

export interface Session {
  profile: string;
  id: string;
  source: string | null;
  model: string | null;
  title: string | null;
  display_name: string | null;
  started_at: number | null;
  ended_at: number | null;
  end_reason: string | null;
  last_activity_at: number | null;
  last_activity_description: string | null;
  message_count: number | null;
  tool_call_count: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: number | null;
  parent_session_id: string | null;
  started_at_iso: string | null;
  ended_at_iso: string | null;
  last_activity_at_iso: string | null;
}
export interface SessionsResponse {
  sessions: Session[];
  count: number;
  total: number | null;
  limit: number;
  profiles: { profile: string; available: boolean; total: number | null; error: string | null }[];
  source: string;
}

export interface MemoryFile {
  exists: boolean;
  content: string | null;
  error: string | null;
  size_bytes: number | null;
  sha256?: string | null;
  updated_at: string | null;
  identical_to_default?: boolean | null;
  source: string;
}
export interface MemoryResponse { profile: string; memory: MemoryFile; user: MemoryFile }

export interface Skill { dir: string; folder: string; category: string | null; name: string; description: string | null }
export interface SkillsResponse {
  profile: string;
  skills: Skill[];
  count: number;
  skills_dir_present: boolean;
  definition: string;
  source: string;
}

// /api/openclaw/agents (read-only OpenClaw team; never transcripts or secrets)
export interface OpenClawAgent {
  name: string;
  display_name: string;
  emoji: string | null;
  theme: string | null;
  model: string | null;            // provider prefix and @auth-profile suffix stripped
  model_inherited: boolean;        // true = from agents.defaults.model
  can_delegate_to: string[];
  gateway_status: "running" | "stopped" | "unknown";
  last_run_at: string | null;
  is_running: boolean;             // phase 1: always false (rule not yet validated)
  session_count: number;
  error: string | null;
}
export interface OpenClawAgentsResponse {
  agents: OpenClawAgent[];
  count: number;
  gateway: "running" | "stopped" | "unknown";
  gateway_detail: string;
  available: boolean;
  error: string | null;
  source: string;
}

// GET /api/usage/summary?days=N (api/sources/usage.py). total_tokens = input + output (cache excluded).
export interface UsageBucket {
  sessions: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  actual_cost_usd: number;
}
export interface UsageSummary {
  generated_at: string;
  timezone: string | null;
  window_days: number;
  totals: { all_time: UsageBucket; today: UsageBucket; last_7_days: UsageBucket; window: UsageBucket };
  by_model: (UsageBucket & { model: string })[];
  by_profile: (UsageBucket & { profile: string })[];
  daily: (UsageBucket & { date: string })[];
  active_sessions: number;
  profiles: { profile: string; available: boolean; error: string | null; sessions: number; active_sessions: number }[];
  opencode: {
    available: boolean; provider: string | null; model: string | null; source: string; error: string | null;
    cost_available: false; note: string;
  };
  source: string;
}

// GET /api/usage/cli?days=N (api/sources/cli_usage.py). Local CLI engine usage; total_tokens = input + output.
export interface CliUsageCounters {
  sessions: number;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
}
export type CliUsageModelRow = Omit<CliUsageCounters, "sessions"> & { model: string | null; provider: string | null };
export interface CliUsageAccount {
  plan: string | null;
  billing: string | null;
  seat_tier: string | null;
  org: string | null;
  email_masked: string | null;
}
export interface CliUsageEngine {
  id: string;
  name: string;
  color: { dark: string; light: string };
  glyph: string;
  shape: EngineShape;
  builtin: null | "claude" | "opencode";
  /** false = not a registry CLI engine (e.g. OpenClaw); its status is always "unknown". */
  registry: boolean;
  installed: boolean;
  version: string | null;
  status: EngineStatus;
  detail_code: string | null;
  source: string | null;
  model: string | null;
  provider: string | null;
  models: string[];
  account: CliUsageAccount | null;
  tokens_available: boolean;
  available: boolean;
  reason_code: string | null;
  reason: string | null;
  window: CliUsageCounters;
  cost_kind: "reported" | "estimate" | null;
  cost_note_code: string | null;
  activity: { conversations: number; steps: number | null } | null;
  last_used_at: string | null;
  daily: { date: string; total_tokens: number; messages: number }[];
  by_model: CliUsageModelRow[];
  truncated: boolean;
  skipped_lines: number;
}
export interface CliUsage {
  generated_at: string;
  timezone: string | null;
  window_days: number;
  totals: Omit<CliUsageCounters, "cost_usd"> & { cost_usd: number | null; cost_engines: string[] };
  daily: { date: string; total_tokens: number; by_engine: Record<string, number> }[];
  by_model: (CliUsageModelRow & { engine: string })[];
  engines: CliUsageEngine[];
  source: string;
}

// GET /api/usage/limits (api/sources/usage.py get_limits). Account-level rate-limit windows,
// NOT token totals — Claude via `hermes usage --json` (OAuth usage API); OpenCode has no
// readable limit data so it always reports unavailable.
export interface UsageLimitWindow {
  label: string;
  used_percent: number | null;
  remaining_percent: number;
  resets_at: string | null;
}
export interface UsageLimits {
  claude: {
    provider: string;
    windows: UsageLimitWindow[];
    available: boolean;
    unavailable_reason: string | null;
  };
}

// GET /api/usage/accounts (api/sources/account_limits.py). Limits of every provider account (cached 120 s).
// used_percent = used; remaining_percent = 100 - used. A 5-hour window is "session_5h", never "daily".
export type AccountWindowCategory = "session_5h" | "rolling" | "daily" | "weekly" | "monthly" | "credits" | "other";
export type AccountStatus = "ok" | "warning" | "exhausted" | "unavailable" | "unknown";
export interface AccountLimitWindow {
  label: string;
  category: AccountWindowCategory;
  used_percent: number | null;
  remaining_percent: number | null;
  resets_at: string | null;
  resets_in_s: number | null;
  status: AccountStatus;
  detail: string | null;
}
export interface AccountUser { kind: "engine" | "profile" | "openclaw"; id: string; name: string; role: "primary" | "fallback" }
export interface AccountLimits {
  provider: string;
  label: string;
  has_credential: boolean;
  account: {
    name: string | null;                                   // email (maybe masked) or API key env var NAME
    name_kind: "email" | "api_key_env" | null;
    name_source: "claude_json" | "hermes_auth" | null;
    org: string | null;
    billing: string | null;
    credential_type: string | null;
  };
  used_by: AccountUser[];
  status: AccountStatus;
  has_daily: boolean;
  available: boolean;
  windows: AccountLimitWindow[];
  details: string[];
  credits: { balance_usd?: number; usage_usd?: number } | null;
  plan: string | null;
  fetched_at: string | null;
  source: string | null;
  unavailable_code: string | null;
  unavailable_reason: string | null;
  /** When hermes was last asked for this provider (null = never in this server run). */
  checked_at: string | null;
  /** This provider's own cache TTL (antigravity-oauth 1800 s: each fetch runs `agy -p /usage`). */
  cache_ttl_s: number;
  /** Seconds until POST /api/usage/accounts/refresh is accepted, as of generated_at (0 = now; null = no usage source). */
  refresh_after_s: number | null;
}
export interface UsageAccounts {
  generated_at: string;
  cache_ttl_s: number;
  /** Manual refresh: at most once per this many seconds per provider (backend-enforced, 429 + Retry-After). */
  refresh_min_s: number;
  /** true = stale answer while one background rebuild runs (stale-while-revalidate). */
  refreshing: boolean;
  mask_email: boolean;
  thresholds: { warning: number; exhausted: number };
  accounts: AccountLimits[];
}

// GET /api/graphify/* (api/sources/graphify.py). graph.json is read-only, parsed once and cached
// in memory keyed by its mtime. A 404 on any of these means graph.json/GRAPH_REPORT.md hasn't
// been generated yet — the frontend shows an empty state with an "Update Graph" button.
export interface GraphifyStatsResponse {
  total_nodes: number;
  total_edges: number;
  communities: number;
  import_cycles: number;
  import_cycle_details: string[];
  graphify_version: string | null;
  built_at_commit: string | null;
  current_commit: string | null;
  stale: boolean;
  last_updated: string; // ISO8601, graph.json mtime
  source: string;
}

export type GraphifyNodeType = "class" | "function" | "module" | "external" | "concept" | "rationale" | "other";
export interface GraphifyNode {
  id: string;
  label: string;
  degree: number;
  community: number | null;
  community_name: string | null;
  type: GraphifyNodeType;
}
export interface GraphifyTopNodesResponse { nodes: GraphifyNode[]; limit: number; source: string }

export interface GraphifyFindingDetail {
  source_file?: string | null;
  community_name?: string | null;
  neighbors_by_relation?: { relation: string; count: number }[];
  recommendation?: string;
  backend_communities?: string[];
  cross_boundary_edges?: number;
  import_cycles?: number;
}
export interface GraphifyFinding {
  id: string;
  title: string;
  status: "warning" | "ok";
  degree: number | null;
  detail: GraphifyFindingDetail;
}
export interface GraphifyFindingsResponse { findings: GraphifyFinding[]; source: string }

export type GraphifyJobStatus = "queued" | "running" | "succeeded" | "failed";
export interface GraphifyJobResponse {
  job_id: string;
  status: GraphifyJobStatus;
  started_at: string | null;
  finished_at: string | null;
  returncode: number | null;
  log_tail: string[];
}

// ---------- Outbox (API_CONTRACT §12e) ----------
export type OutboxStatus = "ok" | "disabled" | "not_configured";
export type OutboxReason = "cli_missing" | "queue_missing" | "totp_secret_missing" | "totp_secret_insecure"
  | "totp_secret_invalid" | "totp_secret_unreadable";
export interface OutboxDraftSummary {
  id: string;
  created_at: string | null;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  attachment_count: number;
  size_bytes: number | null;
  error?: "unparseable";
}
export interface OutboxLock { locked: boolean; retry_after: number; failures: number; max_failures: number }
export interface OutboxList {
  status: OutboxStatus;
  reasons: OutboxReason[];
  can_act: boolean;
  count: number;
  drafts: OutboxDraftSummary[];
  lock: OutboxLock;
  generated_at: string;
}
export interface OutboxAttachment { filename: string | null; content_type: string; size: number | null }
export interface OutboxDraft extends OutboxDraftSummary {
  date: string | null;
  reply_to: string[];
  attachments: OutboxAttachment[];
  body_kind: "text/plain" | "text/html" | "none";
  body_text: string;
  body_chars: number;
  body_truncated: boolean;
  integrity: "ok" | "mismatch" | "missing";
}
export type OutboxAction = "approve" | "reject";
export interface OutboxActionResult {
  id: string;
  action: OutboxAction;
  result: "sent" | "uncertain" | "failed" | "rejected";
  exit_code: number | null;
  timed_out: boolean;
  output: string;
}
/** Per-draft outcome inside a batch: the CLI results plus `not_found` (vanished mid-batch) and `skipped`. */
export type OutboxBatchItemResult = OutboxActionResult["result"] | "not_found" | "skipped";
export interface OutboxBatchItem extends Omit<OutboxActionResult, "result"> {
  result: OutboxBatchItemResult;
  /** Only for `skipped`: why the batch stopped before this draft. */
  reason?: "uncertain" | "time_budget";
}
/** POST /api/outbox/batch: one TOTP code for 1..20 selected drafts. */
export interface OutboxBatchResult {
  action: OutboxAction;
  batch: string;
  count: number;
  counts: Partial<Record<OutboxBatchItemResult, number>>;
  stopped: null | "uncertain" | "time_budget";
  results: OutboxBatchItem[];
}
export const OUTBOX_BATCH_MAX = 20;
/** `detail` of a non-2xx approve/reject/batch response. */
export interface OutboxErrorDetail {
  code: "totp_invalid" | "totp_replay" | "not_found" | "busy" | "locked" | "disabled" | "not_configured"
    | "ids_empty" | "ids_too_many" | "ids_invalid" | "ids_duplicate" | "unparseable" | string;
  remaining_attempts?: number;
  locked?: boolean;
  retry_after?: number;
  reasons?: OutboxReason[];
  /** batch 400: the offending ids (duplicates / not pending). */
  ids?: string[];
  max?: number;
}
