export type ListScope = "following" | "followers";

export type ReviewStatus = "" | "keep" | "remove" | "done";

export type ProbeDataStatus =
  | ""
  | "ok"
  | "protected"
  | "suspended"
  | "not_found"
  | "empty_timeline"
  | "no_visible_posts"
  | "rate_limited"
  | "request_error"
  | "parse_error"
  | `http_${number}`;

export type UnfollowStatus =
  | ""
  | "pending"
  | "executing"
  | "success"
  | "failed"
  | "needs_review"
  | "skipped_unknown"
  | "skipped_unavailable"
  | "skipped_whitelisted";

export interface BaseAccountRecord {
  account_id: string;
  screen_name: string;
  name: string;
  profile_url: string;
  avatar_url: string;
  bio: string;
  followed_by: boolean; // 对方是否关注了我
  following?: boolean; // 我是否关注了对方（粉丝列表用于判断是否互关）
  is_blue_verified: boolean;
  verified_type: string;
  followers_count: number | null;
  following_count: number | null;
  statuses_count: number | null;
  account_created_at: string;
  protected: boolean;
  default_profile_image: boolean;
}

export interface ProbeRecord {
  last_post_at: string;
  last_own_post_at?: string;
  inactive_days: number | null;
  last_post_id: string;
  last_post_url: string;
  is_repost_only?: boolean;
  data_status: ProbeDataStatus;
  fetched_at: string;
}

export interface AiTagRecord {
  category: string;
  confidence: number;
  reason: string;
  source: "llm" | "heuristic" | "manual";
  tagged_at: string;
}

export interface UnfollowHistoryRecord {
  unfollow_status: UnfollowStatus;
  unfollowed_at: string;
  unfollow_http_status: number | "";
  unfollow_error: string;
  unfollow_attempt_count: number;
  unfollow_started_at: string;
}

export interface MergedAccount
  extends BaseAccountRecord,
    ProbeRecord,
    UnfollowHistoryRecord {
  source_user_id: string;
  review_status: ReviewStatus;
  whitelisted: boolean;
  ai_category: string;
  ai_reason: string;
  ai_source: "" | "llm" | "heuristic" | "manual";
}

export interface FollowingCaptureTemplate {
  scope?: ListScope;
  endpoint: string; // e.g. https://x.com/i/api/graphql/{queryId}/Following or https://api.x.com/graphql/{queryId}/followersQuery
  query_id: string;
  source_user_id: string;
  source_screen_name?: string;
  variables: Record<string, unknown>;
  features?: string;
  field_toggles?: string;
  headers: Record<string, string>;
  captured_at: string;
  capture_method: "auto_hook" | "manual_curl";
}

export interface ProbeTaskState {
  status: "idle" | "running" | "paused" | "complete" | "error";
  completed: number;
  total: number;
  batch_completed: number;
  batch_total: number;
  concurrency: number;
  interval_ms: number;
  current_screen_name?: string;
  error?: string;
  started_at: string;
  updated_at: string;
}

export interface UnfollowQueueItem {
  account_id: string;
  screen_name: string;
  name: string;
  status: UnfollowStatus;
  last_error?: string;
}

export interface UnfollowBatchCheckpoint {
  schema_version: 2;
  batch_id: string;
  source_user_id: string;
  mode: "manual" | "auto";
  status: "running" | "interrupted" | "deferred" | "completed";
  started_at: string;
  updated_at: string;
  completed_at?: string;
  interrupted_at?: string;
  interrupt_reason?: string;
  deferred_at?: string;
  resume_after?: string;
  defer_reason?: string;
  deferred_http_status?: number | "";
  interval_ms: number;
  targets: Array<{ account_id: string; screen_name: string; name?: string }>;
  results: Record<string, string>;
  attempts: Record<string, number>;
  current_account_id: string;
}

export type ExportMethod = "passive_scroll" | "graphql_api";
export type UnfollowExecutionMethod = "dom_click" | "rest_api";

export interface UnfollowSchedulerSettings {
  mode: "manual" | "auto";
  export_method: ExportMethod;
  unfollow_method: UnfollowExecutionMethod;
  batch_size: number;
  interval_seconds: number;
  batch_interval_hours: number;
  daily_cap: number; // Rolling 24h hard safety cap
  human_jitter: boolean; // Asymmetric random delay
  coffee_break: boolean; // Pause 30-55s every 5-7 items
  auto_status: "manual" | "paused" | "completed" | "scheduled" | "running";
  next_run_at: string;
  last_run_at: string;
  pause_reason: string;
  updated_at: string;
}

export interface AiProviderSettings {
  provider: "openai" | "gemini";
  base_url: string;
  api_key: string;
  model: string;
  batch_size: number;
  categories: string[];
}

export interface DatasetSnapshot {
  schema_version: "x-follow-cleaner-pro-v4";
  source_user_id: string;
  source_screen_name?: string;
  updated_at: string;
  completed_following: boolean;
  following_cursor: string;
  following_page: number;
  captured_template: FollowingCaptureTemplate | null;
  profile_probe: ProbeTaskState | null;
  accounts: MergedAccount[];
}

export interface LogEntry {
  at: string;
  level: "debug" | "info" | "warn" | "error";
  scope: string;
  message: string;
}

export interface TaskLease {
  key: string;
  owner_id: string;
  task_type:
    | "following"
    | "followers"
    | "profile-probe"
    | "metrics-enrich"
    | "unfollow"
    | "remove-follower"
    | "ai-tag";
  source_user_id: string;
  started_at: string;
  heartbeat_at: string;
  expires_at: number;
  ttl_ms: number;
  last_heartbeat: number;
}

export interface ProgressUpdate {
  phase: "start" | "request" | "progress" | "resume" | "complete" | "stopped" | "deferred" | "error";
  message: string;
  current?: number;
  total?: number;
  batch_current?: number;
  batch_total?: number;
  skipped?: number;
}
