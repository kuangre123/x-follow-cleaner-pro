import type {
  AiProviderSettings,
  AiTagRecord,
  BaseAccountRecord,
  DatasetSnapshot,
  FollowingCaptureTemplate,
  ListScope,
  LogEntry,
  MergedAccount,
  ProbeRecord,
  ProbeTaskState,
  ReviewStatus,
  TaskLease,
  UnfollowBatchCheckpoint,
  UnfollowHistoryRecord,
  UnfollowQueueItem,
  UnfollowSchedulerSettings
} from "./types";
import { computeInactiveDays, isNumericId, nowIso, sleep } from "./utils";
import {
  classifyAccountWithHeuristics,
  DEFAULT_AI_CATEGORIES as PRESET_CATEGORIES
} from "./categories";
import { detectDefaultLocale, type Locale } from "./i18n";

export interface RawKVAdapter {
  get<T>(key: string, fallback: T): Promise<T>;
  set<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
  subscribe(listener: (changedKeys: string[]) => void): () => void;
}

const memoryMap = new Map<string, unknown>();
const memoryListeners = new Set<(keys: string[]) => void>();

export function createMemoryAdapter(): RawKVAdapter {
  const local = new Map<string, unknown>();
  const subs = new Set<(keys: string[]) => void>();
  return {
    async get<T>(key: string, fallback: T): Promise<T> {
      if (!local.has(key)) return fallback;
      return structuredClone(local.get(key)) as T;
    },
    async set<T>(key: string, value: T): Promise<void> {
      local.set(key, structuredClone(value));
      subs.forEach((fn) => fn([key]));
    },
    async remove(key: string): Promise<void> {
      local.delete(key);
      subs.forEach((fn) => fn([key]));
    },
    subscribe(listener) {
      subs.add(listener);
      return () => subs.delete(listener);
    }
  };
}

function createDefaultAdapter(): RawKVAdapter {
  const hasChromeStorage =
    typeof chrome !== "undefined" && Boolean(chrome?.storage?.local);

  if (hasChromeStorage) {
    return {
      async get<T>(key: string, fallback: T): Promise<T> {
        const result = await chrome.storage.local.get(key);
        return (result?.[key] !== undefined ? result[key] : fallback) as T;
      },
      async set<T>(key: string, value: T): Promise<void> {
        await chrome.storage.local.set({ [key]: value });
      },
      async remove(key: string): Promise<void> {
        await chrome.storage.local.remove(key);
      },
      subscribe(listener) {
        const handler = (
          changes: Record<string, chrome.storage.StorageChange>,
          areaName: string
        ) => {
          if (areaName !== "local") return;
          const keys = Object.keys(changes);
          if (keys.length) listener(keys);
        };
        chrome.storage.onChanged.addListener(handler);
        return () => chrome.storage.onChanged.removeListener(handler);
      }
    };
  }

  const hasLocalStorage =
    typeof window !== "undefined" && typeof window.localStorage !== "undefined";

  if (hasLocalStorage) {
    const channel =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("xfc-pro-storage-sync")
        : null;
    const localListeners = new Set<(keys: string[]) => void>();
    if (channel) {
      channel.onmessage = (event) => {
        if (Array.isArray(event.data?.keys)) {
          localListeners.forEach((fn) => fn(event.data.keys));
        }
      };
    }

    return {
      async get<T>(key: string, fallback: T): Promise<T> {
        try {
          const raw = window.localStorage.getItem(key);
          return raw == null ? fallback : (JSON.parse(raw) as T);
        } catch {
          return fallback;
        }
      },
      async set<T>(key: string, value: T): Promise<void> {
        window.localStorage.setItem(key, JSON.stringify(value));
        localListeners.forEach((fn) => fn([key]));
        channel?.postMessage({ keys: [key] });
      },
      async remove(key: string): Promise<void> {
        window.localStorage.removeItem(key);
        localListeners.forEach((fn) => fn([key]));
        channel?.postMessage({ keys: [key] });
      },
      subscribe(listener) {
        localListeners.add(listener);
        return () => localListeners.delete(listener);
      }
    };
  }

  return {
    async get<T>(key: string, fallback: T): Promise<T> {
      return memoryMap.has(key) ? (structuredClone(memoryMap.get(key)) as T) : fallback;
    },
    async set<T>(key: string, value: T): Promise<void> {
      memoryMap.set(key, structuredClone(value));
      memoryListeners.forEach((fn) => fn([key]));
    },
    async remove(key: string): Promise<void> {
      memoryMap.delete(key);
      memoryListeners.forEach((fn) => fn([key]));
    },
    subscribe(listener) {
      memoryListeners.add(listener);
      return () => memoryListeners.delete(listener);
    }
  };
}

let activeAdapter: RawKVAdapter = createDefaultAdapter();

export function setStorageAdapter(adapter: RawKVAdapter): void {
  activeAdapter = adapter;
}

export function getStorageAdapter(): RawKVAdapter {
  return activeAdapter;
}

export const STORAGE_KEYS = {
  ACTIVE_SOURCE: "xfc:active-source:v1",
  ACTIVE_SCOPE: "xfc:active-scope:v1",
  LOCALE: "xfc:locale:v1",
  SETTINGS: "xfc:settings:v5",
  AUTO_START_TRIGGER: "xfc:auto-start-trigger:v1",
  AI_SETTINGS: "xfc:ai-settings:v1",
  baseDataset: (uid: string) => `xfc:accounts:v4:${uid}`,
  baseDatasetByScope: (uid: string, scope: ListScope = "following") =>
    scope === "followers" ? `xfc:followers-accounts:v1:${uid}` : `xfc:accounts:v4:${uid}`,
  probeStore: (uid: string) => `xfc:probe:v1:${uid}`,
  reviewStore: (uid: string) => `xfc:reviews:v1:${uid}`,
  reviewStoreByScope: (uid: string, scope: ListScope = "following") =>
    scope === "followers" ? `xfc:followers-reviews:v1:${uid}` : `xfc:reviews:v1:${uid}`,
  whitelistStore: (uid: string) => `xfc:whitelist:v1:${uid}`,
  aiTagStore: (uid: string) => `xfc:ai-tags:v1:${uid}`,
  historyStore: (uid: string) => `xfc:unfollow-history:v1:${uid}`,
  historyStoreByScope: (uid: string, scope: ListScope = "following") =>
    scope === "followers"
      ? `xfc:followers-history:v1:${uid}`
      : `xfc:unfollow-history:v1:${uid}`,
  queueStore: (uid: string) => `xfc:unfollow-queue:v1:${uid}`,
  queueStoreByScope: (uid: string, scope: ListScope = "following") =>
    scope === "followers"
      ? `xfc:followers-queue:v1:${uid}`
      : `xfc:unfollow-queue:v1:${uid}`,
  batchStore: (uid: string) => `xfc:unfollow-batch:v1:${uid}`,
  batchStoreByScope: (uid: string, scope: ListScope = "following") =>
    scope === "followers"
      ? `xfc:followers-batch:v1:${uid}`
      : `xfc:unfollow-batch:v1:${uid}`,
  unfollowTemplate: (uid: string) => `xfc:unfollow-template:v1:${uid}`,
  logs: (uid: string) => `xfc:logs:v1:${uid}`,
  taskLease: (uid: string, task: string) => `xfc:task-lease:v1:${uid}:${task}`
} as const;

interface BaseStoreEnvelope {
  schema_version: "x-follow-cleaner-pro-v4";
  source_user_id: string;
  source_screen_name?: string;
  updated_at: string;
  completed_following: boolean;
  following_cursor: string;
  following_page: number;
  captured_template: FollowingCaptureTemplate | null;
  accounts: BaseAccountRecord[];
}

interface MapEnvelope<T> {
  updated_at: string;
  values: Record<string, T>;
  task?: ProbeTaskState | null;
}

export const DEFAULT_SCHEDULER_SETTINGS: UnfollowSchedulerSettings = {
  mode: "manual",
  export_method: "graphql_api",
  unfollow_method: "dom_click",
  batch_size: 200,
  interval_seconds: 3.5,
  batch_interval_hours: 6,
  daily_cap: 200,
  human_jitter: true,
  coffee_break: true,
  auto_status: "manual",
  next_run_at: "",
  last_run_at: "",
  pause_reason: "",
  updated_at: ""
};

export const DEFAULT_AI_CATEGORIES: string[] = [...PRESET_CATEGORIES];

export const DEFAULT_AI_SETTINGS: AiProviderSettings = {
  provider: "openai",
  base_url: "https://api.openai.com/v1",
  api_key: "",
  model: "gpt-4o-mini",
  batch_size: 25,
  categories: [...DEFAULT_AI_CATEGORIES]
};

export async function getActiveSourceId(): Promise<string> {
  const val = await activeAdapter.get<string>(STORAGE_KEYS.ACTIVE_SOURCE, "");
  return String(val || "").trim();
}

export async function setActiveSourceId(sourceUserId: string): Promise<string> {
  const clean = String(sourceUserId || "").trim();
  if (!isNumericId(clean)) throw new Error("无效的所属账号 ID (source_user_id)。");
  await activeAdapter.set(STORAGE_KEYS.ACTIVE_SOURCE, clean);
  return clean;
}

export async function getActiveScope(): Promise<ListScope> {
  const val = await activeAdapter.get<string>(STORAGE_KEYS.ACTIVE_SCOPE, "following");
  return val === "followers" ? "followers" : "following";
}

export async function setActiveScope(scope: ListScope): Promise<ListScope> {
  const clean: ListScope = scope === "followers" ? "followers" : "following";
  await activeAdapter.set(STORAGE_KEYS.ACTIVE_SCOPE, clean);
  return clean;
}

export async function getLocale(): Promise<Locale> {
  const val = await activeAdapter.get<string>(STORAGE_KEYS.LOCALE, "");
  if (val === "en" || val === "zh") return val;
  return detectDefaultLocale();
}

export async function setLocale(locale: Locale): Promise<Locale> {
  const clean: Locale = locale === "en" ? "en" : "zh";
  await activeAdapter.set(STORAGE_KEYS.LOCALE, clean);
  return clean;
}

export function createEmptyDataset(sourceUserId = ""): DatasetSnapshot {
  return {
    schema_version: "x-follow-cleaner-pro-v4",
    source_user_id: sourceUserId,
    updated_at: nowIso(),
    completed_following: false,
    following_cursor: "",
    following_page: 0,
    captured_template: null,
    profile_probe: null,
    accounts: []
  };
}

export async function saveCapturedFollowingTemplate(
  template: FollowingCaptureTemplate
): Promise<void> {
  const uid = String(template.source_user_id || "").trim();
  if (!isNumericId(uid)) return;
  const scope: ListScope = template.scope === "followers" ? "followers" : "following";
  const currentActive = await getActiveSourceId();
  if (!currentActive) {
    await setActiveSourceId(uid);
  }
  const key = STORAGE_KEYS.baseDatasetByScope(uid, scope);
  const existing = await activeAdapter.get<BaseStoreEnvelope | null>(key, null);
  const next: BaseStoreEnvelope = existing
    ? {
        ...existing,
        captured_template: template,
        updated_at: nowIso()
      }
    : {
        schema_version: "x-follow-cleaner-pro-v4",
        source_user_id: uid,
        updated_at: nowIso(),
        completed_following: false,
        following_cursor: "",
        following_page: 0,
        captured_template: template,
        accounts: []
      };
  await activeAdapter.set(key, next);
}

export async function upsertBaseAccounts(
  sourceUserId: string,
  incoming: BaseAccountRecord[],
  meta: {
    scope?: ListScope;
    completed_following?: boolean;
    following_cursor?: string;
    following_page?: number;
    captured_template?: FollowingCaptureTemplate | null;
    source_screen_name?: string;
    preserveExistingCursor?: boolean;
  } = {}
): Promise<BaseStoreEnvelope & { newly_added_count: number }> {
  if (!isNumericId(sourceUserId)) {
    throw new Error("缺少有效的 source_user_id，无法保存名单数据。");
  }
  const scope: ListScope =
    meta.scope ||
    (meta.captured_template?.scope === "followers" ? "followers" : "following");
  await setActiveSourceId(sourceUserId);
  const datasetKey = STORAGE_KEYS.baseDatasetByScope(sourceUserId, scope);
  const existing = await activeAdapter.get<BaseStoreEnvelope | null>(
    datasetKey,
    null
  );
  const map = new Map<string, BaseAccountRecord>(
    (existing?.accounts || []).map((acc) => [String(acc.account_id), acc])
  );

  const zeroTweetProbes: Array<{ account_id: string } & ProbeRecord> = [];
  let newlyAddedCount = 0;

  for (const item of incoming) {
    const id = String(item.account_id || "").trim();
    if (!isNumericId(id) || id === sourceUserId) continue;
    const prev = map.get(id);
    if (!prev) newlyAddedCount += 1;
    map.set(id, {
      ...(prev || {}),
      ...item,
      account_id: id,
      avatar_url: item.avatar_url || prev?.avatar_url || "",
      bio: item.bio || prev?.bio || "",
      is_blue_verified: item.is_blue_verified || Boolean(prev?.is_blue_verified),
      verified_type: item.verified_type || prev?.verified_type || "",
      followers_count: item.followers_count ?? prev?.followers_count ?? null,
      following_count: item.following_count ?? prev?.following_count ?? null,
      statuses_count: item.statuses_count ?? prev?.statuses_count ?? null,
      account_created_at: item.account_created_at || prev?.account_created_at || ""
    });

    // Zero-post optimization: if X GraphQL already reports 0 tweets, no HTTP probe needed!
    if (item.statuses_count === 0) {
      zeroTweetProbes.push({
        account_id: id,
        last_post_at: "",
        inactive_days: null,
        last_post_id: "",
        last_post_url: "",
        data_status: "empty_timeline",
        fetched_at: nowIso()
      });
    }
  }

  // CRITICAL: Never let a passive Page-1 load overwrite a deeper saved breakpoint cursor!
  const hasExistingDeepProgress =
    Boolean(existing?.following_cursor) || Boolean(existing?.completed_following);
  const shouldKeepExistingCursor =
    Boolean(meta.preserveExistingCursor) && hasExistingDeepProgress;

  const resolvedCursor = shouldKeepExistingCursor
    ? existing!.following_cursor
    : meta.following_cursor ?? existing?.following_cursor ?? "";

  const resolvedCompleted = shouldKeepExistingCursor
    ? existing!.completed_following
    : meta.completed_following ?? existing?.completed_following ?? false;

  const resolvedPage = shouldKeepExistingCursor
    ? existing!.following_page
    : meta.following_page ?? existing?.following_page ?? 0;

  const next: BaseStoreEnvelope = {
    schema_version: "x-follow-cleaner-pro-v4",
    source_user_id: sourceUserId,
    source_screen_name:
      meta.source_screen_name ??
      meta.captured_template?.source_screen_name ??
      existing?.source_screen_name,
    updated_at: nowIso(),
    completed_following: resolvedCompleted,
    following_cursor: resolvedCursor,
    following_page: resolvedPage,
    captured_template:
      meta.captured_template !== undefined
        ? meta.captured_template
        : existing?.captured_template ?? null,
    accounts: Array.from(map.values())
  };

  await activeAdapter.set(datasetKey, next);

  if (zeroTweetProbes.length > 0) {
    await saveProbeResults(sourceUserId, zeroTweetProbes);
  }

  // Automatically tag newly exported accounts with instant local heuristics so categories are ready immediately!
  const existingAiEnv = await activeAdapter.get<MapEnvelope<AiTagRecord>>(
    STORAGE_KEYS.aiTagStore(sourceUserId),
    { updated_at: "", values: {} }
  );
  const autoTags: Array<{ account_id: string } & AiTagRecord> = [];
  for (const item of incoming) {
    const id = String(item.account_id || "").trim();
    if (!isNumericId(id) || existingAiEnv.values?.[id]?.category) continue;
    autoTags.push({
      account_id: id,
      ...classifyAccountWithHeuristics(item)
    });
  }
  if (autoTags.length > 0) {
    await saveAiTags(sourceUserId, autoTags);
  }

  return { ...next, newly_added_count: newlyAddedCount };
}

export async function resetFollowingProgress(
  sourceUserId = "",
  scope: ListScope = "following"
): Promise<void> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return;
  const key = STORAGE_KEYS.baseDatasetByScope(uid, scope);
  const existing = await activeAdapter.get<BaseStoreEnvelope | null>(key, null);
  if (!existing) return;
  await activeAdapter.set(key, {
    ...existing,
    completed_following: false,
    following_cursor: "",
    following_page: 0,
    updated_at: nowIso()
  });
}

export async function saveProbeResults(
  sourceUserId: string,
  results: Array<{ account_id: string } & Partial<ProbeRecord>>,
  task?: ProbeTaskState | null,
  options: { replace?: boolean } = {}
): Promise<void> {
  if (!isNumericId(sourceUserId)) return;
  const key = STORAGE_KEYS.probeStore(sourceUserId);
  const current = options.replace
    ? { updated_at: "", values: {}, task: null }
    : await activeAdapter.get<MapEnvelope<ProbeRecord>>(key, {
        updated_at: "",
        values: {},
        task: null
      });
  const values = { ...(current.values || {}) };
  for (const r of results) {
    const id = String(r.account_id || "").trim();
    if (!isNumericId(id)) continue;
    const prev = values[id] || {
      last_post_at: "",
      inactive_days: null,
      last_post_id: "",
      last_post_url: "",
      data_status: "",
      fetched_at: ""
    };
    const mergedPostAt = r.last_post_at ?? prev.last_post_at;
    values[id] = {
      ...prev,
      ...r,
      last_post_at: mergedPostAt,
      inactive_days:
        r.inactive_days !== undefined
          ? r.inactive_days
          : computeInactiveDays(mergedPostAt)
    };
  }
  await activeAdapter.set(key, {
    updated_at: nowIso(),
    values,
    task: task === undefined ? current.task ?? null : task
  });
}

export async function saveReviewChanges(
  sourceUserId: string,
  changes: Array<{ account_id: string; review_status: ReviewStatus }>,
  options: { replace?: boolean; scope?: ListScope } = {}
): Promise<void> {
  if (!isNumericId(sourceUserId)) throw new Error("没有活动账号，无法保存审核标记。");
  const whitelist = await loadWhitelistSet(sourceUserId);
  const scope: ListScope = options.scope === "followers" ? "followers" : "following";
  const key = STORAGE_KEYS.reviewStoreByScope(sourceUserId, scope);
  const current = options.replace
    ? { updated_at: "", values: {} }
    : await activeAdapter.get<MapEnvelope<ReviewStatus>>(key, {
        updated_at: "",
        values: {}
      });
  const values = { ...(current.values || {}) };

  for (const item of changes) {
    const id = String(item.account_id || "").trim();
    if (!isNumericId(id)) continue;
    // Whitelist hard-guard: whitelisted accounts can never be marked 'remove'
    if (whitelist.has(id) && item.review_status === "remove") {
      values[id] = "keep";
      continue;
    }
    if (item.review_status) values[id] = item.review_status;
    else delete values[id];
  }

  await activeAdapter.set(key, {
    updated_at: nowIso(),
    values
  });
}

export async function loadWhitelistSet(sourceUserId: string): Promise<Set<string>> {
  if (!isNumericId(sourceUserId)) return new Set();
  const list = await activeAdapter.get<string[]>(STORAGE_KEYS.whitelistStore(sourceUserId), []);
  return new Set(Array.isArray(list) ? list.map(String) : []);
}

export async function updateWhitelist(
  sourceUserId: string,
  accountIds: string[],
  whitelisted: boolean
): Promise<Set<string>> {
  if (!isNumericId(sourceUserId)) throw new Error("没有活动账号，无法更新白名单。");
  const set = await loadWhitelistSet(sourceUserId);
  const protectedChanges: Array<{ account_id: string; review_status: ReviewStatus }> = [];

  for (const rawId of accountIds) {
    const id = String(rawId || "").trim();
    if (!isNumericId(id)) continue;
    if (whitelisted) {
      set.add(id);
      protectedChanges.push({ account_id: id, review_status: "keep" });
    } else {
      set.delete(id);
    }
  }

  await activeAdapter.set(STORAGE_KEYS.whitelistStore(sourceUserId), Array.from(set));
  if (protectedChanges.length > 0) {
    await Promise.all([
      saveReviewChanges(sourceUserId, protectedChanges, { scope: "following" }),
      saveReviewChanges(sourceUserId, protectedChanges, { scope: "followers" })
    ]);
    await Promise.all([
      rebuildUnfollowQueue(sourceUserId, "following"),
      rebuildUnfollowQueue(sourceUserId, "followers")
    ]);
  }
  return set;
}

export async function saveAiTags(
  sourceUserId: string,
  tags: Array<{ account_id: string } & AiTagRecord>,
  options: { replace?: boolean } = {}
): Promise<void> {
  if (!isNumericId(sourceUserId)) return;
  const key = STORAGE_KEYS.aiTagStore(sourceUserId);
  const current = options.replace
    ? { updated_at: "", values: {} }
    : await activeAdapter.get<MapEnvelope<AiTagRecord>>(key, {
        updated_at: "",
        values: {}
      });
  const values = { ...(current.values || {}) };
  for (const tag of tags) {
    const id = String(tag.account_id || "").trim();
    if (!isNumericId(id)) continue;
    values[id] = {
      category: tag.category,
      confidence: tag.confidence,
      reason: tag.reason,
      source: tag.source,
      tagged_at: tag.tagged_at || nowIso()
    };
  }
  await activeAdapter.set(key, { updated_at: nowIso(), values });
}

export async function saveUnfollowHistory(
  sourceUserId: string,
  items: Array<{ account_id: string } & Partial<UnfollowHistoryRecord>>,
  options: { replace?: boolean; scope?: ListScope } = {}
): Promise<void> {
  if (!isNumericId(sourceUserId)) return;
  const scope: ListScope = options.scope === "followers" ? "followers" : "following";
  const key = STORAGE_KEYS.historyStoreByScope(sourceUserId, scope);
  const current = options.replace
    ? { updated_at: "", values: {} }
    : await activeAdapter.get<MapEnvelope<UnfollowHistoryRecord>>(key, {
        updated_at: "",
        values: {}
      });
  const values = { ...(current.values || {}) };
  for (const item of items) {
    const id = String(item.account_id || "").trim();
    if (!isNumericId(id)) continue;
    const prev = values[id] || {
      unfollow_status: "",
      unfollowed_at: "",
      unfollow_http_status: "",
      unfollow_error: "",
      unfollow_attempt_count: 0,
      unfollow_started_at: ""
    };
    values[id] = { ...prev, ...item };
  }
  await activeAdapter.set(key, { updated_at: nowIso(), values });
}

export async function loadDataset(
  sourceUserId = "",
  scope: ListScope = "following"
): Promise<DatasetSnapshot> {
  const resolvedSource = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(resolvedSource)) return createEmptyDataset(resolvedSource);

  const [base, probeEnv, reviewEnv, whitelistArr, aiEnv, historyEnv] =
    await Promise.all([
      activeAdapter.get<BaseStoreEnvelope | null>(
        STORAGE_KEYS.baseDatasetByScope(resolvedSource, scope),
        null
      ),
      activeAdapter.get<MapEnvelope<ProbeRecord>>(
        STORAGE_KEYS.probeStore(resolvedSource),
        { updated_at: "", values: {}, task: null }
      ),
      activeAdapter.get<MapEnvelope<ReviewStatus>>(
        STORAGE_KEYS.reviewStoreByScope(resolvedSource, scope),
        { updated_at: "", values: {} }
      ),
      activeAdapter.get<string[]>(STORAGE_KEYS.whitelistStore(resolvedSource), []),
      activeAdapter.get<MapEnvelope<AiTagRecord>>(
        STORAGE_KEYS.aiTagStore(resolvedSource),
        { updated_at: "", values: {} }
      ),
      activeAdapter.get<MapEnvelope<UnfollowHistoryRecord>>(
        STORAGE_KEYS.historyStoreByScope(resolvedSource, scope),
        { updated_at: "", values: {} }
      )
    ]);

  if (!base || !Array.isArray(base.accounts)) {
    return createEmptyDataset(resolvedSource);
  }

  const whitelistSet = new Set(Array.isArray(whitelistArr) ? whitelistArr.map(String) : []);
  const nowMs = Date.now();
  const backfillTags: Array<{ account_id: string } & AiTagRecord> = [];

  const accounts: MergedAccount[] = base.accounts.map((acc) => {
    const id = String(acc.account_id);
    const probe = probeEnv.values?.[id];
    const history = historyEnv.values?.[id];
    let ai = aiEnv.values?.[id];
    if (!ai?.category) {
      ai = classifyAccountWithHeuristics(acc);
      backfillTags.push({ account_id: id, ...ai });
    }
    const isWhitelisted = whitelistSet.has(id);
    const isProcessed =
      history?.unfollow_status === "success" || Boolean(history?.unfollowed_at);

    const rawReview = reviewEnv.values?.[id] || "";
    const reviewStatus: ReviewStatus = isProcessed
      ? "done"
      : isWhitelisted && rawReview === "remove"
        ? "keep"
        : rawReview;

    const lastPostAt = probe?.last_post_at || "";
    const inactiveDays = lastPostAt
      ? computeInactiveDays(lastPostAt, nowMs)
      : probe?.inactive_days ?? null;

    return {
      source_user_id: resolvedSource,
      ...acc,
      whitelisted: isWhitelisted,
      ai_category: ai?.category || "",
      ai_reason: ai?.reason || "",
      ai_source: ai?.source || "",
      last_post_at: lastPostAt,
      last_own_post_at: probe?.last_own_post_at || "",
      inactive_days: inactiveDays,
      last_post_id: probe?.last_post_id || "",
      last_post_url: probe?.last_post_url || "",
      is_repost_only: probe?.is_repost_only || false,
      data_status: probe?.data_status || "",
      fetched_at: probe?.fetched_at || "",
      review_status: reviewStatus,
      unfollow_status: history?.unfollow_status || "",
      unfollowed_at: history?.unfollowed_at || "",
      unfollow_http_status: history?.unfollow_http_status ?? "",
      unfollow_error: history?.unfollow_error || "",
      unfollow_attempt_count: history?.unfollow_attempt_count ?? 0,
      unfollow_started_at: history?.unfollow_started_at || ""
    };
  });

  const updatedAt =
    [
      base.updated_at,
      probeEnv.updated_at,
      reviewEnv.updated_at,
      aiEnv.updated_at,
      historyEnv.updated_at
    ]
      .filter(Boolean)
      .sort()
      .at(-1) || nowIso();

  if (backfillTags.length > 0) {
    await saveAiTags(resolvedSource, backfillTags);
  }

  return {
    schema_version: "x-follow-cleaner-pro-v4",
    source_user_id: resolvedSource,
    source_screen_name: base.source_screen_name,
    updated_at: updatedAt,
    completed_following: base.completed_following,
    following_cursor: base.following_cursor || "",
    following_page: base.following_page || 0,
    captured_template: base.captured_template || null,
    profile_probe: probeEnv.task || null,
    accounts
  };
}

export async function restoreFullDatasetFromAccounts(
  sourceUserId: string,
  accounts: MergedAccount[],
  scope: ListScope = "following"
): Promise<DatasetSnapshot> {
  if (!isNumericId(sourceUserId)) {
    throw new Error("缺少有效的 source_user_id，无法导入恢复数据集。");
  }
  await setActiveSourceId(sourceUserId);

  const baseAccounts: BaseAccountRecord[] = accounts.map((a) => ({
    account_id: a.account_id,
    screen_name: a.screen_name,
    name: a.name,
    profile_url: a.profile_url,
    avatar_url: a.avatar_url || "",
    bio: a.bio || "",
    followed_by: Boolean(a.followed_by),
    following: Boolean(a.following),
    is_blue_verified: Boolean(a.is_blue_verified),
    verified_type: a.verified_type || "",
    followers_count: a.followers_count,
    following_count: a.following_count,
    statuses_count: a.statuses_count,
    account_created_at: a.account_created_at || "",
    protected: Boolean(a.protected),
    default_profile_image: Boolean(a.default_profile_image)
  }));

  await activeAdapter.set(STORAGE_KEYS.baseDatasetByScope(sourceUserId, scope), {
    schema_version: "x-follow-cleaner-pro-v4",
    source_user_id: sourceUserId,
    updated_at: nowIso(),
    completed_following: false,
    following_cursor: "",
    following_page: 0,
    captured_template: null,
    accounts: baseAccounts
  } satisfies BaseStoreEnvelope);

  const existingWhitelist = await loadWhitelistSet(sourceUserId);
  const whitelistIds = accounts.filter((a) => a.whitelisted).map((a) => a.account_id);
  for (const id of whitelistIds) existingWhitelist.add(String(id));
  await activeAdapter.set(
    STORAGE_KEYS.whitelistStore(sourceUserId),
    Array.from(existingWhitelist)
  );

  await saveProbeResults(
    sourceUserId,
    accounts
      .filter((a) => a.fetched_at || a.data_status || a.last_post_at)
      .map((a) => ({
        account_id: a.account_id,
        last_post_at: a.last_post_at,
        inactive_days: a.inactive_days,
        last_post_id: a.last_post_id,
        last_post_url: a.last_post_url,
        data_status: a.data_status,
        fetched_at: a.fetched_at
      })),
    null,
    { replace: false }
  );

  await saveAiTags(
    sourceUserId,
    accounts
      .filter((a) => a.ai_category)
      .map((a) => ({
        account_id: a.account_id,
        category: a.ai_category,
        confidence: 0.9,
        reason: a.ai_reason || "",
        source: a.ai_source || "manual",
        tagged_at: nowIso()
      })),
    { replace: false }
  );

  await saveUnfollowHistory(
    sourceUserId,
    accounts
      .filter((a) => a.unfollow_status || a.unfollowed_at)
      .map((a) => ({
        account_id: a.account_id,
        unfollow_status: a.unfollow_status,
        unfollowed_at: a.unfollowed_at,
        unfollow_http_status: a.unfollow_http_status,
        unfollow_error: a.unfollow_error,
        unfollow_attempt_count: a.unfollow_attempt_count,
        unfollow_started_at: a.unfollow_started_at
      })),
    { replace: true, scope }
  );

  await saveReviewChanges(
    sourceUserId,
    accounts.map((a) => ({
      account_id: a.account_id,
      review_status: a.review_status
    })),
    { replace: true, scope }
  );

  await rebuildUnfollowQueue(sourceUserId, scope);
  return loadDataset(sourceUserId, scope);
}

export async function rebuildUnfollowQueue(
  sourceUserId = "",
  scope: ListScope = "following"
): Promise<{
  queue: UnfollowQueueItem[];
  queued: number;
  ignored_processed: number;
  ignored_whitelisted: number;
}> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) {
    return { queue: [], queued: 0, ignored_processed: 0, ignored_whitelisted: 0 };
  }
  const dataset = await loadDataset(uid, scope);
  const existingQueue = await activeAdapter.get<UnfollowQueueItem[]>(
    STORAGE_KEYS.queueStoreByScope(uid, scope),
    []
  );
  const prevMap = new Map(existingQueue.map((q) => [String(q.account_id), q]));

  const queue: UnfollowQueueItem[] = [];
  let ignoredProcessed = 0;
  let ignoredWhitelisted = 0;

  for (const acc of dataset.accounts) {
    if (acc.whitelisted) {
      if (acc.review_status === "remove") ignoredWhitelisted += 1;
      continue;
    }
    if (acc.review_status !== "remove") continue;
    if (acc.unfollow_status === "success" || acc.unfollowed_at) {
      ignoredProcessed += 1;
      continue;
    }
    const prev = prevMap.get(acc.account_id);
    const carryStatuses = [
      "failed",
      "executing",
      "needs_review",
      "skipped_unknown",
      "skipped_unavailable"
    ];
    const durable = carryStatuses.includes(acc.unfollow_status)
      ? acc.unfollow_status
      : prev && carryStatuses.includes(prev.status)
        ? prev.status
        : "pending";

    queue.push({
      account_id: acc.account_id,
      screen_name: acc.screen_name,
      name: acc.name,
      status: durable,
      last_error: acc.unfollow_error || prev?.last_error
    });
  }

  await activeAdapter.set(STORAGE_KEYS.queueStoreByScope(uid, scope), queue);
  return {
    queue,
    queued: queue.length,
    ignored_processed: ignoredProcessed,
    ignored_whitelisted: ignoredWhitelisted
  };
}

export async function loadUnfollowQueue(
  sourceUserId = "",
  scope: ListScope = "following"
): Promise<UnfollowQueueItem[]> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return [];
  const result = await rebuildUnfollowQueue(uid, scope);
  return result.queue;
}

export async function loadBatchCheckpoint(
  sourceUserId = "",
  scope: ListScope = "following"
): Promise<UnfollowBatchCheckpoint | null> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return null;
  return activeAdapter.get<UnfollowBatchCheckpoint | null>(
    STORAGE_KEYS.batchStoreByScope(uid, scope),
    null
  );
}

export async function saveBatchCheckpoint(
  checkpoint: UnfollowBatchCheckpoint,
  scope: ListScope = "following"
): Promise<UnfollowBatchCheckpoint> {
  const uid = String(checkpoint.source_user_id || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) throw new Error("缺少有效 source_user_id，无法保存批次检查点。");
  const next: UnfollowBatchCheckpoint = {
    ...checkpoint,
    source_user_id: uid,
    updated_at: nowIso()
  };
  await activeAdapter.set(STORAGE_KEYS.batchStoreByScope(uid, scope), next);
  return next;
}

export async function clearBatchCheckpoint(
  sourceUserId = "",
  batchId = "",
  scope: ListScope = "following"
): Promise<void> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return;
  if (batchId) {
    const current = await loadBatchCheckpoint(uid, scope);
    if (current && current.batch_id !== batchId) return;
  }
  await activeAdapter.remove(STORAGE_KEYS.batchStoreByScope(uid, scope));
}

export async function loadSchedulerSettings(
  sourceUserId = ""
): Promise<UnfollowSchedulerSettings> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return { ...DEFAULT_SCHEDULER_SETTINGS };
  const all = await activeAdapter.get<Record<string, UnfollowSchedulerSettings>>(
    STORAGE_KEYS.SETTINGS,
    {}
  );
  return {
    ...DEFAULT_SCHEDULER_SETTINGS,
    ...(all?.[uid] || {})
  };
}

export async function saveSchedulerSettings(
  patch: Partial<UnfollowSchedulerSettings>,
  sourceUserId = ""
): Promise<UnfollowSchedulerSettings> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) throw new Error("没有活动账号，无法保存自动取关计划。");
  const all = await activeAdapter.get<Record<string, UnfollowSchedulerSettings>>(
    STORAGE_KEYS.SETTINGS,
    {}
  );
  const prev = { ...DEFAULT_SCHEDULER_SETTINGS, ...(all?.[uid] || {}) };
  const next: UnfollowSchedulerSettings = {
    ...prev,
    ...patch,
    batch_size: Math.min(500, Math.max(1, Number(patch.batch_size ?? prev.batch_size ?? 200))),
    interval_seconds: Math.max(1, Number(patch.interval_seconds ?? prev.interval_seconds ?? 2.5)),
    batch_interval_hours: Math.max(
      1,
      Number(patch.batch_interval_hours ?? prev.batch_interval_hours ?? 6)
    ),
    daily_cap: Math.min(500, Math.max(5, Number(patch.daily_cap ?? prev.daily_cap ?? 200))),
    updated_at: nowIso()
  };
  await activeAdapter.set(STORAGE_KEYS.SETTINGS, {
    ...all,
    [uid]: next
  });
  return next;
}

export interface AutoStartTrigger {
  id: string;
  source_user_id: string;
  scope?: ListScope;
  requested_at: number;
}

export async function requestAutoStartUnfollow(
  sourceUserId: string,
  scope: ListScope = "following"
): Promise<AutoStartTrigger> {
  const cleanScope: ListScope = scope === "followers" ? "followers" : "following";
  await setActiveScope(cleanScope);
  const trigger: AutoStartTrigger = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    source_user_id: String(sourceUserId || "").trim(),
    scope: cleanScope,
    requested_at: Date.now()
  };
  await activeAdapter.set(STORAGE_KEYS.AUTO_START_TRIGGER, trigger);
  return trigger;
}

export async function consumeAutoStartUnfollow(
  maxAgeMs = 120_000
): Promise<AutoStartTrigger | null> {
  const trigger = await activeAdapter.get<AutoStartTrigger | null>(
    STORAGE_KEYS.AUTO_START_TRIGGER,
    null
  );
  if (!trigger) return null;
  await activeAdapter.remove(STORAGE_KEYS.AUTO_START_TRIGGER);
  if (Date.now() - Number(trigger.requested_at || 0) > maxAgeMs) {
    return null;
  }
  return trigger;
}

export async function loadAiSettings(): Promise<AiProviderSettings> {
  const stored = await activeAdapter.get<Partial<AiProviderSettings>>(
    STORAGE_KEYS.AI_SETTINGS,
    {}
  );
  const custom = Array.isArray(stored.categories) ? stored.categories : [];
  const mergedCategories = Array.from(
    new Set([...DEFAULT_AI_CATEGORIES, ...custom.filter(Boolean)])
  );
  return {
    ...DEFAULT_AI_SETTINGS,
    ...stored,
    categories: mergedCategories
  };
}

export async function saveAiSettings(
  patch: Partial<AiProviderSettings>
): Promise<AiProviderSettings> {
  const current = await loadAiSettings();
  const next: AiProviderSettings = {
    ...current,
    ...patch
  };
  await activeAdapter.set(STORAGE_KEYS.AI_SETTINGS, next);
  return next;
}

export async function appendLog(
  level: LogEntry["level"],
  scope: string,
  message: string,
  sourceUserId = ""
): Promise<void> {
  const entry: LogEntry = {
    at: nowIso(),
    level,
    scope: scope.slice(0, 32),
    message: String(message || "").slice(0, 480)
  };
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return;
  const key = STORAGE_KEYS.logs(uid);
  const existing = await activeAdapter.get<LogEntry[]>(key, []);
  const next = [...(Array.isArray(existing) ? existing.slice(-79) : []), entry];
  await activeAdapter.set(key, next);
}

export async function loadLogs(sourceUserId = ""): Promise<LogEntry[]> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return [];
  const logs = await activeAdapter.get<LogEntry[]>(STORAGE_KEYS.logs(uid), []);
  return Array.isArray(logs) ? logs.slice(-80) : [];
}

const activeLocalLeases = new Map<string, TaskLease>();
let leaseLivenessChecker: ((ownerId: string) => Promise<boolean>) | null = null;

export function setLeaseLivenessChecker(
  checker: ((ownerId: string) => Promise<boolean>) | null
): void {
  leaseLivenessChecker = checker;
}

export function getActiveLocalLeaseOwners(): string[] {
  return Array.from(activeLocalLeases.keys());
}

export async function releaseAllLocalLeases(): Promise<void> {
  const leases = Array.from(activeLocalLeases.values());
  activeLocalLeases.clear();
  await Promise.all(
    leases.map(async (lease) => {
      try {
        const current = await activeAdapter.get<TaskLease | null>(lease.key, null);
        if (current?.owner_id === lease.owner_id) {
          await activeAdapter.remove(lease.key);
        }
      } catch {
        // Ignore teardown storage errors
      }
    })
  );
}

export async function forceReleaseTaskLease(
  sourceUserId: string,
  taskType: TaskLease["task_type"]
): Promise<void> {
  if (!isNumericId(sourceUserId)) return;
  const key = STORAGE_KEYS.taskLease(sourceUserId, taskType);
  const current = await activeAdapter.get<TaskLease | null>(key, null);
  if (current?.owner_id) {
    activeLocalLeases.delete(current.owner_id);
  }
  await activeAdapter.remove(key);
}

export async function acquireTaskLease(
  sourceUserId: string,
  taskType: TaskLease["task_type"],
  ttlMs = 30_000,
  jitterVerify = true,
  forceSteal = false
): Promise<TaskLease> {
  if (!isNumericId(sourceUserId)) throw new Error("缺少活动账号，无法启动任务。");
  const key = STORAGE_KEYS.taskLease(sourceUserId, taskType);
  const now = Date.now();
  const existing = await activeAdapter.get<TaskLease | null>(key, null);
  if (!forceSteal && existing?.owner_id && Number(existing.expires_at || 0) > now) {
    const names: Record<TaskLease["task_type"], string> = {
      following: "关注列表导出",
      followers: "粉丝列表导出",
      "profile-probe": "最近推文探测",
      "metrics-enrich": "粉丝数与发推数补全",
      unfollow: "批量取消关注",
      "remove-follower": "批量移除粉丝",
      "ai-tag": "AI 智能分类"
    };

    if (activeLocalLeases.has(existing.owner_id)) {
      throw new Error(`当前页面正在运行「${names[taskType]}」任务，请勿重复启动。`);
    }

    // Verify whether the tab holding this lease is actually still alive!
    // If the old tab was refreshed, closed, or crashed, automatically reclaim the stale ghost lease.
    let ownerStillAlive = true;
    if (leaseLivenessChecker) {
      try {
        ownerStillAlive = await leaseLivenessChecker(existing.owner_id);
      } catch {
        ownerStillAlive = true;
      }
    }

    if (ownerStillAlive) {
      throw new Error(`另一个标签页正在运行「${names[taskType]}」任务，请勿重复启动。`);
    }
  }

  const ownerId = `${now}-${Math.random().toString(36).slice(2, 10)}`;
  const lease: TaskLease = {
    key,
    owner_id: ownerId,
    task_type: taskType,
    source_user_id: sourceUserId,
    started_at: nowIso(),
    heartbeat_at: nowIso(),
    expires_at: now + ttlMs,
    ttl_ms: ttlMs,
    last_heartbeat: now
  };
  await activeAdapter.set(key, lease);
  if (jitterVerify) {
    await sleep(20 + Math.floor(Math.random() * 25));
    const check = await activeAdapter.get<TaskLease | null>(key, null);
    if (check?.owner_id !== ownerId) {
      throw new Error("多标签页任务锁抢占冲突，请稍后重试。");
    }
  }
  activeLocalLeases.set(ownerId, lease);
  return lease;
}

export async function heartbeatTaskLease(lease: TaskLease | null): Promise<boolean> {
  if (!lease) return false;
  const current = await activeAdapter.get<TaskLease | null>(lease.key, null);
  if (!current || current.owner_id !== lease.owner_id) {
    activeLocalLeases.delete(lease.owner_id);
    return false;
  }
  const now = Date.now();
  if (now - lease.last_heartbeat < Math.min(8_000, lease.ttl_ms / 3)) return true;
  const updated: TaskLease = {
    ...current,
    heartbeat_at: nowIso(),
    expires_at: now + lease.ttl_ms,
    last_heartbeat: now
  };
  await activeAdapter.set(lease.key, updated);
  lease.last_heartbeat = now;
  return true;
}

export async function releaseTaskLease(lease: TaskLease | null): Promise<void> {
  if (!lease) return;
  activeLocalLeases.delete(lease.owner_id);
  const current = await activeAdapter.get<TaskLease | null>(lease.key, null);
  if (current?.owner_id === lease.owner_id) {
    await activeAdapter.remove(lease.key);
  }
}

export async function clearActiveAccountData(
  sourceUserId = "",
  scope?: ListScope
): Promise<string> {
  const uid = String(sourceUserId || (await getActiveSourceId())).trim();
  if (!isNumericId(uid)) return "";
  if (scope === "following" || scope === "followers") {
    await Promise.all([
      activeAdapter.remove(STORAGE_KEYS.baseDatasetByScope(uid, scope)),
      activeAdapter.remove(STORAGE_KEYS.reviewStoreByScope(uid, scope)),
      activeAdapter.remove(STORAGE_KEYS.historyStoreByScope(uid, scope)),
      activeAdapter.remove(STORAGE_KEYS.queueStoreByScope(uid, scope)),
      activeAdapter.remove(STORAGE_KEYS.batchStoreByScope(uid, scope)),
      activeAdapter.remove(
        STORAGE_KEYS.taskLease(uid, scope === "followers" ? "followers" : "following")
      ),
      activeAdapter.remove(
        STORAGE_KEYS.taskLease(
          uid,
          scope === "followers" ? "remove-follower" : "unfollow"
        )
      )
    ]);
    return uid;
  }
  await Promise.all([
    activeAdapter.remove(STORAGE_KEYS.baseDatasetByScope(uid, "following")),
    activeAdapter.remove(STORAGE_KEYS.baseDatasetByScope(uid, "followers")),
    activeAdapter.remove(STORAGE_KEYS.probeStore(uid)),
    activeAdapter.remove(STORAGE_KEYS.reviewStoreByScope(uid, "following")),
    activeAdapter.remove(STORAGE_KEYS.reviewStoreByScope(uid, "followers")),
    activeAdapter.remove(STORAGE_KEYS.whitelistStore(uid)),
    activeAdapter.remove(STORAGE_KEYS.aiTagStore(uid)),
    activeAdapter.remove(STORAGE_KEYS.historyStoreByScope(uid, "following")),
    activeAdapter.remove(STORAGE_KEYS.historyStoreByScope(uid, "followers")),
    activeAdapter.remove(STORAGE_KEYS.queueStoreByScope(uid, "following")),
    activeAdapter.remove(STORAGE_KEYS.queueStoreByScope(uid, "followers")),
    activeAdapter.remove(STORAGE_KEYS.batchStoreByScope(uid, "following")),
    activeAdapter.remove(STORAGE_KEYS.batchStoreByScope(uid, "followers")),
    activeAdapter.remove(STORAGE_KEYS.unfollowTemplate(uid)),
    activeAdapter.remove(STORAGE_KEYS.logs(uid)),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "following")),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "followers")),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "profile-probe")),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "metrics-enrich")),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "unfollow")),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "remove-follower")),
    activeAdapter.remove(STORAGE_KEYS.taskLease(uid, "ai-tag"))
  ]);
  return uid;
}
