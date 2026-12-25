import type {
  DatasetSnapshot,
  FollowingCaptureTemplate,
  ListScope,
  ProbeRecord,
  ProgressUpdate,
  UnfollowBatchCheckpoint,
  UnfollowExecutionMethod
} from "./types";
import {
  acquireTaskLease,
  appendLog,
  clearBatchCheckpoint,
  heartbeatTaskLease,
  loadBatchCheckpoint,
  loadDataset,
  loadSchedulerSettings,
  loadUnfollowQueue,
  loadWhitelistSet,
  rebuildUnfollowQueue,
  releaseTaskLease,
  saveBatchCheckpoint,
  saveProbeResults,
  saveSchedulerSettings,
  saveUnfollowHistory,
  upsertBaseAccounts
} from "./storage";
import { isNumericId, nowIso, sleep } from "./utils";
import {
  extractBottomCursor,
  extractSingleUserFromPayload,
  extractUsersFromFollowingPayload
} from "./x-parser";
import {
  isAccountChecked,
  isMutualForScope,
  MAX_METRICS_ENRICH_BATCH_SIZE,
  MAX_PROBE_BATCH_SIZE,
  needsMetricsEnrichment
} from "./smart-rules";
import {
  computeCoffeeBreakMs,
  computeHumanizedDelayMs,
  computeRolling24hQuota,
  nextCoffeeBreakThreshold
} from "./anti-ban";

export interface PageRpcBridge {
  getAuthState(): Promise<{
    authenticated: boolean;
    loggedUserId: string;
    screenName: string;
    pathname?: string;
  }>;
  passiveScrollStep?(args: {
    screenName?: string;
    scope?: ListScope;
    jumpToBottom?: boolean;
  }): Promise<{
    onFollowingPage: boolean;
    reachedBottom: boolean;
    rateLimitedOrChallenge?: boolean;
    scrollHeight: number;
  }>;
  replayCaptured?(): Promise<{ replayed: number }>;
  discoverListTemplate?(args: { scope?: ListScope }): Promise<{
    template: FollowingCaptureTemplate | null;
  }>;
  domUnfollowUser?(args: {
    targetUserId: string;
    targetScreenName: string;
    expectedSourceUserId: string;
  }): Promise<{
    ok: boolean;
    status: number;
    bodyText: string;
  }>;
  removeFollower?(args: {
    targetUserId: string;
    targetScreenName?: string;
    expectedSourceUserId: string;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    status: number;
    bodyText: string;
  }>;
  fetchFollowingPage(args: {
    endpoint: string;
    variables: Record<string, unknown>;
    features?: string;
    field_toggles?: string;
    headers: Record<string, string>;
  }): Promise<{
    ok: boolean;
    status: number;
    data: unknown;
    errorText: string;
  }>;
  fetchUserDetails?(args: { screenName: string }): Promise<{
    ok: boolean;
    status: number;
    data: unknown;
    errorText: string;
  }>;
  scanXInteractions?(): Promise<{
    ok: boolean;
    status: number;
    self?: {
      user_id: string;
      screen_name: string;
      name: string;
      avatar_url: string;
    };
    payloads?: unknown[];
    errorText?: string;
  }>;
  destroyFriendship(args: {
    targetUserId: string;
    expectedSourceUserId: string;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    status: number;
    bodyText: string;
  }>;
}

export type ProfileProbeFetcher = (screenName: string) => Promise<{
  status: number;
  record?: ProbeRecord;
  error?: string;
}>;

export type UserDetailsFetcher = (screenName: string) => Promise<{
  ok: boolean;
  status: number;
  data: unknown;
  errorText?: string;
}>;

function parseDestroyErrorSummary(bodyText: string): string {
  const compact = String(bodyText || "").replace(/\s+/g, " ").trim();
  if (!compact) return "";
  try {
    const parsed = JSON.parse(compact);
    const first = Array.isArray(parsed?.errors) ? parsed.errors[0] : parsed?.error || parsed;
    const code = first?.code ?? parsed?.code;
    const msg = first?.message || first?.detail || parsed?.message || "";
    if (msg) return `${code != null ? `Code ${code}: ` : ""}${String(msg).trim()}`.slice(0, 200);
  } catch {
    // Keep raw text snippet
  }
  return compact.slice(0, 200);
}

export function isDeferredHttpStatus(status: number): boolean {
  return [401, 403, 429].includes(status) || (status >= 500 && status <= 599);
}

export function isUnavailableAccountError(status: number, detail: string): boolean {
  if (status === 410) return true;
  if (![400, 404, 409, 422].includes(status)) return false;
  return /user not found|account (?:does not|doesn't) exist|page does not exist|no user matches|not following|not friends|not a follower|isn't following|suspend|deactivat|账号不存在|用户不存在|已注销|已冻结|未关注/i.test(
    detail
  );
}

export class TaskController {
  stopRequested = false;
  stop(): void {
    this.stopRequested = true;
  }
  async waitInterruptible(ms: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, ms);
    while (!this.stopRequested) {
      const rem = deadline - Date.now();
      if (rem <= 0) return true;
      await sleep(Math.min(200, rem));
    }
    return false;
  }
}

/**
 * Anti-Ban #1: Zero-Synthetic-Request Humanized Passive Scroll Export.
 * Scrolls the native /following page slowly like a human reader while MAIN world
 * passively records X's own GraphQL responses.
 */
export async function runPassiveScrollExport(options: {
  scope?: ListScope;
  rpc: PageRpcBridge;
  controller: TaskController;
  onProgress?: (u: ProgressUpdate) => void;
}): Promise<DatasetSnapshot> {
  const { rpc, controller, onProgress } = options;
  const scope: ListScope = options.scope === "followers" ? "followers" : "following";
  const pageTitle = scope === "followers" ? "粉丝" : "正在关注";
  if (!rpc.passiveScrollStep) {
    throw new Error("当前环境不支持页面平滑滚动辅助。");
  }

  const auth = await rpc.getAuthState();
  if (!auth.authenticated || !auth.loggedUserId) {
    throw new Error("请先在当前浏览器登录 X。");
  }

  onProgress?.({
    phase: "start",
    message: `🛡 零请求防封滚动已启动：完全由 X 原生页面加载「${pageTitle}」数据…`
  });

  let idleRounds = 0;
  let lastCount = (await loadDataset(auth.loggedUserId, scope)).accounts.length;

  while (!controller.stopRequested) {
    const step = await rpc.passiveScrollStep({ screenName: auth.screenName, scope });

    if (step.rateLimitedOrChallenge) {
      throw new Error("检测到 X 页面限流提示或验证框，已立即停止滚动保护账号。");
    }

    if (!step.onFollowingPage) {
      onProgress?.({
        phase: "request",
        message: `正在切入你的「${pageTitle}」列表页，请保持页面在前台…`
      });
      await controller.waitInterruptible(2600);
      continue;
    }

    // Wait human reading pause (2.3s - 4.8s) so X's native GraphQL response arrives naturally
    const pauseMs = 2300 + Math.floor(Math.random() * 2500);
    await controller.waitInterruptible(pauseMs);

    const ds = await loadDataset(auth.loggedUserId, scope);
    const currentCount = ds.accounts.length;
    const mutuals = ds.accounts.filter((a) => isMutualForScope(a, scope)).length;

    if (currentCount > lastCount) {
      idleRounds = 0;
      lastCount = currentCount;
    } else if (step.reachedBottom) {
      idleRounds += 1;
    }

    onProgress?.({
      phase: "progress",
      message: `🛡 拟人平滑浏览中：已静默收集${pageTitle} ${currentCount} 人（互关 ${mutuals} 人，0 额外请求）`,
      current: currentCount
    });

    if (idleRounds >= 3) {
      await upsertBaseAccounts(auth.loggedUserId, [], {
        scope,
        completed_following: true
      });
      const finalDs = await loadDataset(auth.loggedUserId, scope);
      await appendLog(
        "info",
        "PassiveExport",
        `零请求拟人滚动采集「${pageTitle}」到底部完成，共收集 ${finalDs.accounts.length} 人。`,
        auth.loggedUserId
      );
      onProgress?.({
        phase: "complete",
        message: `✓ 零请求采集完成！共导出${pageTitle} ${finalDs.accounts.length} 人（互关 ${mutuals} 人）`,
        current: finalDs.accounts.length,
        total: finalDs.accounts.length
      });
      return finalDs;
    }
  }

  const stoppedDs = await loadDataset(auth.loggedUserId, scope);
  onProgress?.({
    phase: "stopped",
    message: `已停止滚动辅助，当前已静默收集${pageTitle} ${stoppedDs.accounts.length} 人`,
    current: stoppedDs.accounts.length
  });
  return stoppedDs;
}

export async function runFollowingExport(options: {
  scope?: ListScope;
  template: FollowingCaptureTemplate;
  rpc: PageRpcBridge;
  controller: TaskController;
  forceRestart?: boolean;
  onProgress?: (u: ProgressUpdate) => void;
  jitterVerifyLease?: boolean;
}): Promise<DatasetSnapshot> {
  const { template, rpc, controller, onProgress } = options;
  const scope: ListScope =
    options.scope || (template.scope === "followers" ? "followers" : "following");
  const listLabel = scope === "followers" ? "粉丝列表" : "关注列表";
  const logScope = scope === "followers" ? "Followers" : "Following";
  const sourceUserId = template.source_user_id;
  if (!isNumericId(sourceUserId)) {
    throw new Error(`${listLabel}请求模板缺少有效的 userId。`);
  }

  const lease = await acquireTaskLease(
    sourceUserId,
    scope === "followers" ? "followers" : "following",
    35_000,
    options.jitterVerifyLease ?? true
  );
  const leaseKeepalive = setInterval(() => {
    void heartbeatTaskLease(lease).catch(() => {});
  }, 8_000);

  try {
    let dataset = await loadDataset(sourceUserId, scope);
    const restartFromTop = Boolean(options.forceRestart) || dataset.completed_following;
    let cursor = restartFromTop ? "" : dataset.following_cursor || "";
    let page = restartFromTop ? 0 : dataset.following_page || 0;
    let completed = false;

    onProgress?.({
      phase: "start",
      message: cursor
        ? `📍 已定位断点（跳过已采的 ${dataset.accounts.length} 人，直接从第 ${page + 1} 页接着采）…`
        : `准备导出${listLabel}（当前已存 ${dataset.accounts.length} 人）…`,
      current: dataset.accounts.length
    });
    await appendLog(
      "info",
      logScope,
      cursor
        ? `从断点游标继续导出${listLabel}（已存 ${dataset.accounts.length} 人，页码 ${page + 1}）`
        : `从头开始分页导出${listLabel}`,
      sourceUserId
    );

    while (!controller.stopRequested && !completed) {
      if (!(await heartbeatTaskLease(lease))) {
        throw new Error(`${listLabel}导出任务锁已失效，已安全停止。`);
      }

      const isRelayStyle =
        ("screenName" in template.variables || "screen_name" in template.variables) &&
        !("userId" in template.variables);

      const variables: Record<string, unknown> = isRelayStyle
        ? {
            ...template.variables,
            count: Math.max(20, Number(template.variables.count || 20)),
            cursor: cursor || null
          }
        : {
            ...template.variables,
            userId: sourceUserId,
            count: 100,
            includePromotedContent: false
          };
      if (!isRelayStyle) {
        if (cursor) variables.cursor = cursor;
        else delete variables.cursor;
      }

      onProgress?.({
        phase: "request",
        message: cursor
          ? `正在从断点向后拉取第 ${page + 1} 页…（累计已存 ${dataset.accounts.length} 人）`
          : `正在拉取第 1 页${listLabel}数据…`,
        current: dataset.accounts.length
      });

      let resp = await rpc.fetchFollowingPage({
        endpoint: template.endpoint,
        variables,
        features: template.features,
        field_toggles: template.field_toggles,
        headers: template.headers
      });

      // A reused one-time x-client-transaction-id is often rejected with 404/400/403.
      // Retry once without it before giving up.
      if (
        !resp.ok &&
        [400, 403, 404].includes(resp.status) &&
        template.headers?.["x-client-transaction-id"]
      ) {
        const { ["x-client-transaction-id"]: _drop, ...headersWithoutTx } = template.headers;
        resp = await rpc.fetchFollowingPage({
          endpoint: template.endpoint,
          variables,
          features: template.features,
          field_toggles: template.field_toggles,
          headers: headersWithoutTx
        });
      }

      if (resp.status === 429) {
        await appendLog("warn", logScope, "触发 429 频率限制，已保存精确断点游标。", sourceUserId);
        throw new Error("X 接口返回 429 限流，已锁定当前断点位置，稍后点继续将直接从此处接着采！");
      }
      if (!resp.ok) {
        await appendLog(
          "warn",
          logScope,
          `${listLabel}接口翻页被 X 拒绝 (HTTP ${resp.status})，需改用页面滚动采集。`,
          sourceUserId
        );
        const rejectErr: any = new Error(
          `${listLabel}接口翻页被 X 拒绝 (HTTP ${resp.status})`
        );
        rejectErr.code = "GRAPHQL_REJECTED";
        rejectErr.status = resp.status;
        throw rejectErr;
      }

      const incoming = extractUsersFromFollowingPayload(resp.data, sourceUserId);
      const prevCursor = cursor;
      cursor = extractBottomCursor(resp.data);
      page += 1;
      completed =
        !cursor ||
        cursor === prevCursor ||
        cursor.startsWith("0|") ||
        incoming.length === 0;

      const savedBase = await upsertBaseAccounts(sourceUserId, incoming, {
        scope,
        completed_following: completed,
        following_cursor: completed ? "" : cursor,
        following_page: page,
        captured_template: { ...template, scope }
      });

      const mutualCount = savedBase.accounts.filter((a) =>
        isMutualForScope(a, scope)
      ).length;
      const newlyAdded = savedBase.newly_added_count;

      onProgress?.({
        phase: completed ? "complete" : "progress",
        message: completed
          ? `✅ 全部采集完成！共 ${savedBase.accounts.length} 人（互关 ${mutualCount} 人）`
          : newlyAdded === 0
            ? `⏩ 快速越过已采集区间（第 ${page} 页，累计 ${savedBase.accounts.length} 人）…`
            : `📥 第 ${page} 页：新增 ${newlyAdded} 人，累计 ${savedBase.accounts.length} 人`,
        current: savedBase.accounts.length,
        total: completed ? savedBase.accounts.length : undefined
      });

      dataset = await loadDataset(sourceUserId, scope);

      if (!completed && !controller.stopRequested) {
        // Fast-forward slightly quicker (700ms) if skipping already-known pages, otherwise 1.1~1.9s
        const waitMs =
          newlyAdded === 0
            ? 650 + Math.floor(Math.random() * 250)
            : 1100 + Math.floor(Math.random() * 800);
        await controller.waitInterruptible(waitMs);
      }
    }

    if (controller.stopRequested && !completed) {
      onProgress?.({
        phase: "stopped",
        message: `已暂停导出，当前保存 ${dataset.accounts.length} 人，随时可断点续传`,
        current: dataset.accounts.length
      });
      await appendLog("warn", logScope, `用户手动暂停，已保存 ${dataset.accounts.length} 人。`, sourceUserId);
    } else {
      await appendLog("info", logScope, `${listLabel}全部导出完成，共 ${dataset.accounts.length} 人。`, sourceUserId);
    }

    return dataset;
  } finally {
    clearInterval(leaseKeepalive);
    await releaseTaskLease(lease);
  }
}

export async function runProfileProbe(options: {
  sourceUserId?: string;
  scope?: ListScope;
  limit?: number;
  intervalMs?: number;
  concurrency?: number;
  retryErrors?: boolean;
  fetcher: ProfileProbeFetcher;
  controller: TaskController;
  onProgress?: (u: ProgressUpdate) => void;
  jitterVerifyLease?: boolean;
}): Promise<DatasetSnapshot> {
  const { controller, onProgress } = options;
  const scope: ListScope = options.scope === "followers" ? "followers" : "following";
  const dataset = await loadDataset(options.sourceUserId, scope);
  const sourceUserId = dataset.source_user_id;
  if (!isNumericId(sourceUserId) || dataset.accounts.length === 0) {
    throw new Error("当前尚无列表数据，请先在 X 页面采集名单。");
  }

  const lease = await acquireTaskLease(
    sourceUserId,
    "profile-probe",
    35_000,
    options.jitterVerifyLease ?? true
  );
  const leaseKeepalive = setInterval(() => {
    void heartbeatTaskLease(lease).catch(() => {});
  }, 8_000);

  const intervalMs = Math.max(500, Number(options.intervalMs || 1000));
  const concurrency = Math.min(8, Math.max(1, Number(options.concurrency || 5)));
  // Hard cap each probe run to at most 200 accounts to avoid IP rate-limiting!
  const requestedLimit = Number(options.limit || MAX_PROBE_BATCH_SIZE);
  const limit =
    requestedLimit > 0
      ? Math.min(MAX_PROBE_BATCH_SIZE, requestedLimit)
      : MAX_PROBE_BATCH_SIZE;
  const retryErrors = Boolean(options.retryErrors);

  const alreadyCheckedCount = dataset.accounts.filter((acc) => isAccountChecked(acc)).length;
  let targets = dataset.accounts.filter((acc) => {
    // Accounts with a definitive "checked" marker are ALWAYS skipped!
    if (isAccountChecked(acc)) return false;
    if (!retryErrors && acc.fetched_at) {
      // Had a previous transient error; only include if retryErrors is true or default unchecked
      return true;
    }
    return true;
  });
  targets = targets.slice(0, limit);

  const overallTotal = dataset.accounts.length;
  let alreadyProbed = alreadyCheckedCount;
  let batchCompleted = 0;
  let nextIdx = 0;
  let fatalError: Error | null = null;
  let buffer: Array<{ account_id: string } & Partial<ProbeRecord>> = [];

  const buildTaskState = (
    status: "running" | "paused" | "complete" | "error",
    currentHandle?: string,
    errText?: string
  ) => ({
    status,
    completed: alreadyProbed,
    total: overallTotal,
    batch_completed: batchCompleted,
    batch_total: targets.length,
    concurrency,
    interval_ms: intervalMs,
    current_screen_name: currentHandle,
    error: errText,
    started_at: nowIso(),
    updated_at: nowIso()
  });

  const flushBuffer = async (
    status: "running" | "paused" | "complete" | "error" = "running",
    errText?: string
  ) => {
    const chunk = buffer;
    buffer = [];
    await saveProbeResults(
      sourceUserId,
      chunk,
      buildTaskState(status, undefined, errText)
    );
    await heartbeatTaskLease(lease);
  };

  try {
    await saveProbeResults(sourceUserId, [], buildTaskState(targets.length ? "running" : "complete"));
    onProgress?.({
      phase: targets.length ? "start" : "complete",
      message: targets.length
        ? `已自动跳过 ${alreadyCheckedCount} 个「已检测」账号 · 本批将检测 ${targets.length} 人（单次上限 ${MAX_PROBE_BATCH_SIZE} 人）`
        : `全部 ${alreadyCheckedCount}/${overallTotal} 人均带有「已检测」标记，无需重复检测！`,
      current: alreadyCheckedCount,
      total: overallTotal,
      batch_current: 0,
      batch_total: targets.length
    });

    const worker = async (slot: number) => {
      if (slot > 0) {
        await controller.waitInterruptible(slot * Math.min(240, Math.max(80, intervalMs / concurrency)));
      }
      while (!controller.stopRequested && !fatalError) {
        const idx = nextIdx++;
        if (idx >= targets.length) return;
        const target = targets[idx];
        const hadFetchedBefore = Boolean(target.fetched_at);

        const res = await options.fetcher(target.screen_name);
        if (res.status === 429) {
          buffer.push({
            account_id: target.account_id,
            data_status: "rate_limited",
            fetched_at: nowIso()
          });
          fatalError = new Error("匿名主页探测遇到 HTTP 429（仅匿名 IP 限流，不影响你的 X 账号），已保存进度并暂停。");
          return;
        }

        const record: ProbeRecord =
          res.record || {
            last_post_at: "",
            inactive_days: null,
            last_post_id: "",
            last_post_url: "",
            data_status: res.status ? (`http_${res.status}` as const) : "request_error",
            fetched_at: nowIso()
          };

        if (isAccountChecked({ ...target, ...record })) {
          alreadyProbed += 1;
        }
        batchCompleted += 1;
        buffer.push({ account_id: target.account_id, ...record });

        if (buffer.length >= 5) {
          await flushBuffer("running");
        }

        onProgress?.({
          phase: "progress",
          message: `已探测 ${alreadyProbed}/${overallTotal}（本轮 ${batchCompleted}/${targets.length}）：@${target.screen_name} → ${record.data_status}`,
          current: alreadyProbed,
          total: overallTotal,
          batch_current: batchCompleted,
          batch_total: targets.length
        });

        if (!controller.stopRequested && !fatalError && nextIdx < targets.length) {
          const jitter = Math.floor(Math.random() * Math.min(intervalMs * 0.45, 1500));
          await controller.waitInterruptible(intervalMs + jitter);
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, targets.length));
    if (targets.length > 0) {
      await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));
    }

    if (fatalError) {
      await flushBuffer("error", (fatalError as Error).message);
      await appendLog("warn", "Probe", (fatalError as Error).message, sourceUserId);
      throw fatalError;
    }

    const finalDone = alreadyProbed >= overallTotal;
    const finalStatus = controller.stopRequested ? "paused" : finalDone ? "complete" : "paused";
    await flushBuffer(finalStatus);

    onProgress?.({
      phase: finalDone && !controller.stopRequested ? "complete" : "stopped",
      message: controller.stopRequested
        ? `已暂停探测（整体进度 ${alreadyProbed}/${overallTotal}）`
        : `本轮探测完成（整体进度 ${alreadyProbed}/${overallTotal}）`,
      current: alreadyProbed,
      total: overallTotal
    });
    await appendLog(
      "info",
      "Probe",
      `推文探测本轮完成 ${batchCompleted} 人，整体进度 ${alreadyProbed}/${overallTotal}。`,
      sourceUserId
    );

    return loadDataset(sourceUserId, scope);
  } finally {
    clearInterval(leaseKeepalive);
    await releaseTaskLease(lease);
  }
}

/**
 * Batch-enriches missing follower/following/post counts, verified badges, and account creation dates
 * for accounts collected from X's new Relay frontend (whose list endpoint omits numeric counts).
 * Automatically skips accounts that already have counts and caps each run to protect against 429s.
 */
export async function runMetricsEnrichment(options: {
  sourceUserId?: string;
  scope?: ListScope;
  limit?: number;
  intervalMs?: number;
  concurrency?: number;
  priorityAccountIds?: string[];
  fetcher: UserDetailsFetcher;
  controller: TaskController;
  onProgress?: (u: ProgressUpdate) => void;
  jitterVerifyLease?: boolean;
  forceStealLease?: boolean;
}): Promise<{
  enriched: number;
  unavailable: number;
  failed: number;
  remainingMissing: number;
  dataset: DatasetSnapshot;
}> {
  const { controller, onProgress } = options;
  const scope: ListScope = options.scope === "followers" ? "followers" : "following";
  const dataset = await loadDataset(options.sourceUserId, scope);
  const sourceUserId = dataset.source_user_id;
  if (!isNumericId(sourceUserId) || dataset.accounts.length === 0) {
    throw new Error("当前尚无列表数据，请先在 X 页面采集名单。");
  }

  const lease = await acquireTaskLease(
    sourceUserId,
    "metrics-enrich",
    35_000,
    options.jitterVerifyLease ?? true
  );
  const leaseKeepalive = setInterval(() => {
    void heartbeatTaskLease(lease).catch(() => {});
  }, 8_000);

  const requestedLimit = Number(options.limit || MAX_METRICS_ENRICH_BATCH_SIZE);
  const limit =
    requestedLimit > 0
      ? Math.min(MAX_METRICS_ENRICH_BATCH_SIZE, requestedLimit)
      : MAX_METRICS_ENRICH_BATCH_SIZE;
  const intervalMs = Math.max(250, Number(options.intervalMs || 480));
  const concurrency = Math.min(3, Math.max(1, Number(options.concurrency || 2)));

  const missingAll = dataset.accounts.filter((acc) => needsMetricsEnrichment(acc));
  const priorityOrder = new Map<string, number>();
  (options.priorityAccountIds || []).forEach((id, idx) => {
    if (!priorityOrder.has(id)) priorityOrder.set(id, idx);
  });

  const sortedMissing =
    priorityOrder.size > 0
      ? [...missingAll].sort((a, b) => {
          const pa = priorityOrder.has(a.account_id)
            ? priorityOrder.get(a.account_id)!
            : Number.MAX_SAFE_INTEGER;
          const pb = priorityOrder.has(b.account_id)
            ? priorityOrder.get(b.account_id)!
            : Number.MAX_SAFE_INTEGER;
          return pa - pb;
        })
      : missingAll;

  const targets = sortedMissing.slice(0, limit);
  const alreadyHaveMetrics = dataset.accounts.length - missingAll.length;
  const overallTotal = dataset.accounts.length;

  let enriched = 0;
  let unavailable = 0;
  let failed = 0;
  let batchDone = 0;
  let nextIdx = 0;
  let fatalError: Error | null = null;
  let accountBuffer: import("./types").BaseAccountRecord[] = [];
  let probeBuffer: Array<{ account_id: string } & Partial<ProbeRecord>> = [];

  const flushBuffers = async () => {
    const accChunk = accountBuffer;
    const probeChunk = probeBuffer;
    accountBuffer = [];
    probeBuffer = [];
    if (accChunk.length > 0) {
      await upsertBaseAccounts(sourceUserId, accChunk, {
        scope,
        preserveExistingCursor: true
      });
    }
    if (probeChunk.length > 0) {
      await saveProbeResults(sourceUserId, probeChunk);
    }
    await heartbeatTaskLease(lease);
  };

  try {
    onProgress?.({
      phase: targets.length ? "start" : "complete",
      message: targets.length
        ? `正在分批补全粉丝数、发推数与蓝标（本批 ${targets.length} 人，已跳过 ${alreadyHaveMetrics} 人）…`
        : `全部 ${overallTotal} 位账号均已有粉丝数与发推数，无需补全！`,
      current: alreadyHaveMetrics,
      total: overallTotal,
      batch_current: 0,
      batch_total: targets.length
    });

    const worker = async (slot: number) => {
      if (slot > 0) {
        await controller.waitInterruptible(slot * 260);
      }
      while (!controller.stopRequested && !fatalError) {
        const idx = nextIdx++;
        if (idx >= targets.length) return;
        const target = targets[idx];

        const res = await options.fetcher(target.screen_name);

        if (res.errorText === "NO_X_TAB") {
          fatalError = new Error(
            "未检测到已打开的 x.com 页面，请先在浏览器打开任意 X 页面并保持登录状态后再点补全。"
          );
          return;
        }
        if (res.errorText === "X_TAB_NEEDS_REFRESH") {
          fatalError = new Error(
            "检测到你刚刚更新了扩展：请先刷新一下已打开的 x.com 页面，再点「补全粉丝数与发推数」。"
          );
          return;
        }
        if (res.status === 401 || res.errorText === "NO_AUTH") {
          fatalError = new Error("未检测到 X 登录态，请先在 x.com 登录账号后再点补全。");
          return;
        }
        if (res.status === 429) {
          fatalError = new Error(
            `X 接口触发临时限流 (HTTP 429)，已自动保存本批成功补全的 ${enriched} 人数据，稍等 5-15 分钟再点继续即可！`
          );
          return;
        }

        let summaryText = "";
        if (res.ok && res.data) {
          const parsed = extractSingleUserFromPayload(res.data);
          if (parsed.user) {
            accountBuffer.push({
              ...parsed.user,
              account_id: target.account_id,
              screen_name: parsed.user.screen_name || target.screen_name,
              followed_by: parsed.user.followed_by || target.followed_by,
              following: parsed.user.following ?? target.following
            });
            enriched += 1;
            const fc = parsed.user.followers_count ?? "—";
            const sc = parsed.user.statuses_count ?? "—";
            summaryText = `粉丝 ${fc} · 推文 ${sc}`;
          } else if (parsed.unavailableStatus) {
            unavailable += 1;
            probeBuffer.push({
              account_id: target.account_id,
              data_status: parsed.unavailableStatus,
              last_post_at: "",
              inactive_days: null,
              last_post_id: "",
              last_post_url: "",
              fetched_at: nowIso()
            });
            summaryText =
              parsed.unavailableStatus === "suspended" ? "账号已冻结" : "账号不存在";
          } else {
            failed += 1;
            summaryText = "未返回详情";
          }
        } else {
          failed += 1;
          summaryText = `HTTP ${res.status || 0}`;
        }

        batchDone += 1;
        if (accountBuffer.length + probeBuffer.length >= 5) {
          await flushBuffers();
        }

        onProgress?.({
          phase: "progress",
          message: `已补全 ${alreadyHaveMetrics + enriched + unavailable}/${overallTotal}（本批 ${batchDone}/${targets.length}）：@${target.screen_name} → ${summaryText}`,
          current: alreadyHaveMetrics + enriched + unavailable,
          total: overallTotal,
          batch_current: batchDone,
          batch_total: targets.length
        });

        if (!controller.stopRequested && !fatalError && nextIdx < targets.length) {
          const jitter = Math.floor(Math.random() * 360);
          await controller.waitInterruptible(intervalMs + jitter);
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, targets.length));
    if (targets.length > 0) {
      await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));
    }

    await flushBuffers();

    if (fatalError) {
      await appendLog("warn", "MetricsEnrich", (fatalError as Error).message, sourceUserId);
      throw fatalError;
    }

    const updatedDataset = await loadDataset(sourceUserId, scope);
    const remainingMissing = updatedDataset.accounts.filter((acc) =>
      needsMetricsEnrichment(acc)
    ).length;

    onProgress?.({
      phase: remainingMissing === 0 && !controller.stopRequested ? "complete" : "stopped",
      message: controller.stopRequested
        ? `已暂停补全：本批成功 ${enriched} 人，已自动保存（剩余待补 ${remainingMissing} 人）`
        : remainingMissing === 0
          ? `✅ 全部补全完成！本批更新 ${enriched} 人（异常/冻结 ${unavailable} 人）`
          : `✅ 本批补全完成：成功 ${enriched} 人${unavailable ? `，异常/冻结 ${unavailable} 人` : ""}，剩余待补 ${remainingMissing} 人，可继续点击下一批`,
      current: overallTotal - remainingMissing,
      total: overallTotal,
      batch_current: batchDone,
      batch_total: targets.length
    });

    await appendLog(
      "info",
      "MetricsEnrich",
      `分批补全完成：成功 ${enriched} 人，冻结/注销 ${unavailable} 人，失败 ${failed} 人，剩余 ${remainingMissing} 人。`,
      sourceUserId
    );

    return {
      enriched,
      unavailable,
      failed,
      remainingMissing,
      dataset: updatedDataset
    };
  } finally {
    clearInterval(leaseKeepalive);
    await releaseTaskLease(lease);
  }
}

export async function runUnfollowBatch(options: {
  sourceUserId?: string;
  scope?: ListScope;
  batchSize?: number;
  intervalMs?: number;
  deferMs?: number;
  mode?: "manual" | "auto";
  unfollowMethod?: UnfollowExecutionMethod;
  dailyCap?: number;
  humanJitter?: boolean;
  coffeeBreak?: boolean;
  resumeBatchId?: string;
  rpc: PageRpcBridge;
  controller: TaskController;
  onProgress?: (u: ProgressUpdate) => void;
  jitterVerifyLease?: boolean;
  forceStealLease?: boolean;
}): Promise<{
  succeeded: number;
  failed: number;
  skipped: number;
  total: number;
}> {
  const { controller, onProgress } = options;
  const scope: ListScope = options.scope === "followers" ? "followers" : "following";
  const isFollowers = scope === "followers";
  const actionLabel = isFollowers ? "移除粉丝" : "取消关注";
  const shortVerb = isFollowers ? "移除" : "取关";
  const logScope = isFollowers ? "RemoveFollower" : "Unfollow";

  const dataset = await loadDataset(options.sourceUserId, scope);
  const sourceUserId = dataset.source_user_id;
  if (!isNumericId(sourceUserId)) {
    throw new Error(`没有活动账号，请先导出${isFollowers ? "粉丝" : "关注"}列表。`);
  }

  const auth = await options.rpc.getAuthState();
  if (!auth.authenticated || !auth.loggedUserId) {
    throw new Error("未检测到 X 登录态，请先在当前浏览器登录 X。");
  }
  if (auth.loggedUserId !== sourceUserId) {
    throw new Error(
      `防串号拦截：当前登录 X 账号 (${auth.loggedUserId}) 与待清理数据集 (${sourceUserId}) 不一致！`
    );
  }

  const savedSettings = await loadSchedulerSettings(sourceUserId);
  const mode = options.mode === "auto" ? "auto" : "manual";
  const unfollowMethod: UnfollowExecutionMethod =
    options.unfollowMethod ?? savedSettings.unfollow_method ?? "dom_click";
  const dailyCap = Math.max(1, Number(options.dailyCap ?? savedSettings.daily_cap ?? 30));
  const humanJitter = options.humanJitter ?? savedSettings.human_jitter ?? true;
  const coffeeBreak = options.coffeeBreak ?? savedSettings.coffee_break ?? true;
  const baseIntervalMs = Math.max(1000, Number(options.intervalMs || savedSettings.interval_seconds * 1000 || 12_000));
  const baseIntervalSeconds = baseIntervalMs / 1000;

  // Anti-Ban #4: Pre-flight Rolling 24h Daily Safety Cap Check!
  const initialQuota = computeRolling24hQuota(dataset.accounts, dailyCap);
  if (initialQuota.exhausted) {
    const capMsg = `🛡 已触发 24 小时防封安全熔断（过去 24h 已${shortVerb} ${initialQuota.usedLast24h}/${initialQuota.dailyCap} 人）`;
    if (mode === "auto") {
      const resumeIso =
        initialQuota.nextSlotFreeAt ||
        new Date(Date.now() + 4 * 3600_000).toISOString();
      await saveSchedulerSettings(
        {
          auto_status: "scheduled",
          next_run_at: resumeIso,
          pause_reason: `${capMsg}，顺延至额度恢复后继续`
        },
        sourceUserId
      );
      await appendLog(
        "warn",
        "SafetyCap",
        `${capMsg}，自动计划已顺延至 ${new Date(resumeIso).toLocaleString()}。`,
        sourceUserId
      );
      const capErr: any = new Error(`${capMsg}，自动计划已安全顺延。`);
      capErr.deferred = true;
      throw capErr;
    }
    throw new Error(`${capMsg}。为保护你的 X 账号安全，请等待满 24 小时额度释放后再继续！`);
  }

  const lease = await acquireTaskLease(
    sourceUserId,
    isFollowers ? "remove-follower" : "unfollow",
    35_000,
    options.jitterVerifyLease ?? true,
    Boolean(options.forceStealLease)
  );
  // Keep lease alive smoothly even during 12-26s anti-bot coffee breaks, while ensuring crashed tabs expire quickly!
  const leaseKeepalive = setInterval(() => {
    void heartbeatTaskLease(lease).catch(() => {});
  }, 8_000);

  const maxAttempts = 3;
  let checkpoint: UnfollowBatchCheckpoint | null = null;

  try {
    const whitelist = await loadWhitelistSet(sourceUserId);
    const queue = await loadUnfollowQueue(sourceUserId, scope);

    if (options.resumeBatchId) {
      const saved = await loadBatchCheckpoint(sourceUserId, scope);
      if (!saved || saved.batch_id !== options.resumeBatchId) {
        throw new Error("未找到可恢复的原批次检查点。");
      }
      checkpoint = await saveBatchCheckpoint(
        {
          ...saved,
          status: "running",
          interrupt_reason: "",
          defer_reason: "",
          resume_after: ""
        },
        scope
      );
    } else {
      // Cap batchSize to remaining 24h quota so all queued items up to dailyCap execute in one continuous run!
      const requestedBatchSize = Math.min(
        500,
        Math.max(1, Number(options.batchSize || savedSettings.batch_size || 200))
      );
      const effectiveBatchSize = Math.min(requestedBatchSize, initialQuota.remaining);

      const runnable = queue
        .filter(
          (item) =>
            !whitelist.has(item.account_id) &&
            !["success", "needs_review", "skipped_unknown", "skipped_unavailable"].includes(
              item.status
            )
        )
        .slice(0, effectiveBatchSize);

      if (runnable.length === 0) {
        throw new Error(
          `当前待${shortVerb}队列中没有可执行的账号（请先在管理工作台标记「待${shortVerb}」）。`
        );
      }

      checkpoint = await saveBatchCheckpoint(
        {
          schema_version: 2,
          batch_id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          source_user_id: sourceUserId,
          mode,
          status: "running",
          started_at: nowIso(),
          updated_at: nowIso(),
          interval_ms: baseIntervalMs,
          targets: runnable.map((r) => ({
            account_id: r.account_id,
            screen_name: r.screen_name,
            name: r.name
          })),
          results: {},
          attempts: {},
          current_account_id: ""
        },
        scope
      );
    }

    const targets = checkpoint.targets;
    let succeeded = Object.values(checkpoint.results).filter((v) => v === "success").length;
    let failed = Object.values(checkpoint.results).filter((v) => v === "failed").length;
    let skipped = Object.values(checkpoint.results).filter((v) =>
      v.startsWith("skipped_")
    ).length;

    let itemsSinceCoffeeBreak = 0;
    let nextBreakThreshold = nextCoffeeBreakThreshold();

    const methodLabel = isFollowers
      ? "🛡 官方移除粉丝接口"
      : unfollowMethod === "dom_click"
        ? "🔒 原生 DOM 拟人点击"
        : "⚡ REST 接口";

    onProgress?.({
      phase: options.resumeBatchId ? "resume" : "start",
      message: options.resumeBatchId
        ? `恢复未完成批次（${methodLabel}）…`
        : `启动${actionLabel}批次（${methodLabel}）：共 ${targets.length} 人 · 24h 剩余额度 ${initialQuota.remaining}/${initialQuota.dailyCap}`,
      current: Object.keys(checkpoint.results).length,
      total: targets.length
    });

    for (let i = 0; i < targets.length; i += 1) {
      if (controller.stopRequested) break;
      const target = targets[i];
      const id = String(target.account_id);
      if (checkpoint.results[id]) continue;

      if (!(await heartbeatTaskLease(lease))) {
        throw new Error(`${actionLabel}任务租约已失效，批次安全中止。`);
      }

      // Per-item rolling 24h quota check + whitelist hard-guard
      const liveDs = await loadDataset(sourceUserId, scope);
      const liveQuota = computeRolling24hQuota(liveDs.accounts, dailyCap);
      if (liveQuota.exhausted) {
        await appendLog(
          "warn",
          "SafetyCap",
          `已达 24h 安全熔断上限 (${liveQuota.usedLast24h}/${liveQuota.dailyCap})，本批提前安全收尾。`,
          sourceUserId
        );
        break;
      }

      const freshWhitelist = await loadWhitelistSet(sourceUserId);
      if (freshWhitelist.has(id)) {
        checkpoint.results[id] = "skipped_whitelisted";
        checkpoint.current_account_id = "";
        checkpoint = await saveBatchCheckpoint(checkpoint, scope);
        skipped += 1;
        await appendLog(
          "info",
          logScope,
          `@${target.screen_name} 位于永久白名单中，已自动保护跳过。`,
          sourceUserId
        );
        continue;
      }

      let finishedTarget = false;
      while (!finishedTarget && !controller.stopRequested) {
        const prevAttempts = Number(checkpoint.attempts[id] || 0);
        if (prevAttempts >= maxAttempts) {
          await saveUnfollowHistory(
            sourceUserId,
            [
              {
                account_id: id,
                unfollow_status: "skipped_unknown",
                unfollow_error: "连续重试后结果仍无法确认，已安全跳过"
              }
            ],
            { scope }
          );
          checkpoint.results[id] = "skipped_unknown";
          checkpoint.current_account_id = "";
          checkpoint = await saveBatchCheckpoint(checkpoint, scope);
          skipped += 1;
          finishedTarget = true;
          break;
        }

        checkpoint.attempts[id] = prevAttempts + 1;
        checkpoint.current_account_id = id;
        checkpoint = await saveBatchCheckpoint(checkpoint, scope);

        await saveUnfollowHistory(
          sourceUserId,
          [
            {
              account_id: id,
              unfollow_status: "executing",
              unfollow_started_at: nowIso(),
              unfollow_attempt_count: prevAttempts + 1,
              unfollow_error: ""
            }
          ],
          { scope }
        );

        onProgress?.({
          phase: "request",
          message: `${isFollowers ? "🧹 移除粉丝" : unfollowMethod === "dom_click" ? "🖱 拟人点击" : "请求"} (${i + 1}/${targets.length})：@${target.screen_name}${prevAttempts > 0 ? ` [重试 ${prevAttempts}/2]` : ""}`,
          current: Object.keys(checkpoint.results).length,
          total: targets.length
        });

        let destroyRes: { ok: boolean; status: number; bodyText: string } | null = null;
        let transportError = "";

        try {
          if (isFollowers) {
            if (!options.rpc.removeFollower) {
              throw new Error("当前运行桥接缺少移除粉丝接口 (removeFollower)。");
            }
            destroyRes = await options.rpc.removeFollower({
              targetUserId: id,
              targetScreenName: target.screen_name,
              expectedSourceUserId: sourceUserId,
              timeoutMs: 25_000
            });
          } else if (unfollowMethod === "dom_click" && options.rpc.domUnfollowUser) {
            destroyRes = await options.rpc.domUnfollowUser({
              targetUserId: id,
              targetScreenName: target.screen_name,
              expectedSourceUserId: sourceUserId
            });
          } else {
            destroyRes = await options.rpc.destroyFriendship({
              targetUserId: id,
              expectedSourceUserId: sourceUserId,
              timeoutMs: 25_000
            });
          }
        } catch (err: any) {
          transportError = err?.message || String(err);
          if (
            transportError.includes("防串号") ||
            transportError.includes("账号不一致") ||
            transportError.includes("缺少移除粉丝接口")
          ) {
            throw err;
          }
        }

        if (!destroyRes) {
          if (checkpoint.attempts[id] >= maxAttempts || controller.stopRequested) {
            await saveUnfollowHistory(
              sourceUserId,
              [
                {
                  account_id: id,
                  unfollow_status: "skipped_unknown",
                  unfollow_error: transportError || "网络中断或超时，结果未知"
                }
              ],
              { scope }
            );
            checkpoint.results[id] = "skipped_unknown";
            checkpoint.current_account_id = "";
            checkpoint = await saveBatchCheckpoint(checkpoint, scope);
            skipped += 1;
            finishedTarget = true;
            break;
          }
          await controller.waitInterruptible(baseIntervalMs);
          continue;
        }

        const errSummary = destroyRes.ok ? "" : parseDestroyErrorSummary(destroyRes.bodyText);
        const formattedErr = destroyRes.ok
          ? ""
          : `HTTP ${destroyRes.status}${errSummary ? ` · ${errSummary}` : ""}`;

        // Auto-mode rate-limit / challenge deferral
        if (!destroyRes.ok && mode === "auto" && isDeferredHttpStatus(destroyRes.status)) {
          const deferMs = Math.max(60_000, Number(options.deferMs || 8 * 3600_000));
          const resumeAfter = new Date(Date.now() + deferMs).toISOString();
          checkpoint.status = "deferred";
          checkpoint.deferred_at = nowIso();
          checkpoint.resume_after = resumeAfter;
          checkpoint.defer_reason = formattedErr;
          checkpoint.deferred_http_status = destroyRes.status;
          checkpoint.attempts[id] = 0;
          await saveBatchCheckpoint(checkpoint, scope);
          await saveUnfollowHistory(
            sourceUserId,
            [
              {
                account_id: id,
                unfollow_status: "failed",
                unfollow_http_status: destroyRes.status,
                unfollow_error: `${formattedErr}（自动计划已延后）`
              }
            ],
            { scope }
          );
          await saveSchedulerSettings(
            {
              auto_status: "scheduled",
              next_run_at: resumeAfter,
              pause_reason: `${formattedErr}，已延后重试`
            },
            sourceUserId
          );
          await appendLog(
            "warn",
            "AutoUnfollow",
            `遇到 ${formattedErr}，自动批次已延后至 ${new Date(resumeAfter).toLocaleString()}。`,
            sourceUserId
          );
          const deferErr: any = new Error(`${formattedErr}，当前自动批次已安全延后。`);
          deferErr.deferred = true;
          throw deferErr;
        }

        if (!destroyRes.ok && isUnavailableAccountError(destroyRes.status, errSummary)) {
          await saveUnfollowHistory(
            sourceUserId,
            [
              {
                account_id: id,
                unfollow_status: "skipped_unavailable",
                unfollow_http_status: destroyRes.status,
                unfollow_error: `${formattedErr}（账号不可用或状态已变更）`
              }
            ],
            { scope }
          );
          checkpoint.results[id] = "skipped_unavailable";
          checkpoint.current_account_id = "";
          checkpoint = await saveBatchCheckpoint(checkpoint, scope);
          skipped += 1;
          finishedTarget = true;
          break;
        }

        const finalStatus = destroyRes.ok ? "success" : "failed";
        await saveUnfollowHistory(
          sourceUserId,
          [
            {
              account_id: id,
              unfollow_status: finalStatus,
              unfollowed_at: destroyRes.ok ? nowIso() : "",
              unfollow_http_status: destroyRes.status,
              unfollow_error: formattedErr
            }
          ],
          { scope }
        );
        await rebuildUnfollowQueue(sourceUserId, scope);

        checkpoint.results[id] = finalStatus;
        checkpoint.current_account_id = "";
        checkpoint = await saveBatchCheckpoint(checkpoint, scope);

        if (destroyRes.ok) {
          succeeded += 1;
          itemsSinceCoffeeBreak += 1;
        } else {
          failed += 1;
        }
        finishedTarget = true;

        const doneCount = Object.keys(checkpoint.results).length;
        onProgress?.({
          phase: doneCount >= targets.length ? "complete" : "progress",
          message: `进度 ${doneCount}/${targets.length}：@${target.screen_name} ${destroyRes.ok ? `已安全${actionLabel} ✓` : `未完成 (${formattedErr})`}`,
          current: doneCount,
          total: targets.length,
          skipped
        });

        await appendLog(
          destroyRes.ok ? "info" : "warn",
          logScope,
          `[${isFollowers ? "RemoveFollower" : unfollowMethod === "dom_click" ? "DOM点击" : "API"}] @${target.screen_name} ${destroyRes.ok ? `${actionLabel}成功` : formattedErr}`,
          sourceUserId
        );

        if (!destroyRes.ok && mode === "manual" && isDeferredHttpStatus(destroyRes.status)) {
          throw new Error(`遇到 ${formattedErr}，为保护账号安全已立即停止本轮批次。`);
        }
      }

      // Anti-Ban #3: Humanized Jitter + Periodic Coffee Break between items!
      if (!controller.stopRequested && i + 1 < targets.length) {
        if (coffeeBreak && itemsSinceCoffeeBreak >= nextBreakThreshold) {
          const restMs = computeCoffeeBreakMs();
          itemsSinceCoffeeBreak = 0;
          nextBreakThreshold = nextCoffeeBreakThreshold();
          onProgress?.({
            phase: "progress",
            message: `☕ 拟人防封阅读停顿中（随机休息 ${Math.round(restMs / 1000)} 秒消除机器特征）…`,
            current: Object.keys(checkpoint.results).length,
            total: targets.length
          });
          await heartbeatTaskLease(lease);
          await controller.waitInterruptible(restMs);
        } else {
          const waitDelay = computeHumanizedDelayMs(baseIntervalSeconds, humanJitter);
          if (humanJitter && waitDelay >= 2200) {
            onProgress?.({
              phase: "progress",
              message: `🎲 拟人随机间隔 ${(waitDelay / 1000).toFixed(1)} 秒后处理下一位…`,
              current: Object.keys(checkpoint.results).length,
              total: targets.length
            });
          }
          await controller.waitInterruptible(waitDelay);
        }
      }
    }

    const summaryMsg = `本批结束：成功 ${succeeded} 人，失败 ${failed} 人，跳过 ${skipped} 人。`;
    if (!controller.stopRequested) {
      await clearBatchCheckpoint(sourceUserId, checkpoint.batch_id, scope);
      if (mode === "auto") {
        const remainingQueue = (await loadUnfollowQueue(sourceUserId, scope)).filter(
          (q) => !["skipped_unknown", "skipped_unavailable"].includes(q.status)
        );
        const settings = await loadSchedulerSettings(sourceUserId);
        if (remainingQueue.length === 0) {
          await saveSchedulerSettings(
            {
              auto_status: "completed",
              last_run_at: nowIso(),
              next_run_at: "",
              pause_reason: ""
            },
            sourceUserId
          );
          await appendLog("info", "AutoUnfollow", `待${shortVerb}队列已全部执行完毕！`, sourceUserId);
        } else {
          const jitterHoursMs = Math.floor((Math.random() - 0.3) * 25 * 60_000);
          const nextIso = new Date(
            Date.now() + settings.batch_interval_hours * 3600_000 + jitterHoursMs
          ).toISOString();
          await saveSchedulerSettings(
            {
              auto_status: "scheduled",
              last_run_at: nowIso(),
              next_run_at: nextIso,
              pause_reason: ""
            },
            sourceUserId
          );
          await appendLog(
            "info",
            "AutoUnfollow",
            `${summaryMsg} 下一批预计于 ${new Date(nextIso).toLocaleString()} 执行。`,
            sourceUserId
          );
        }
      }
      onProgress?.({
        phase: "complete",
        message: summaryMsg,
        current: targets.length,
        total: targets.length,
        skipped
      });
    } else {
      await clearBatchCheckpoint(sourceUserId, checkpoint.batch_id, scope);
      onProgress?.({
        phase: "stopped",
        message: `已手动停止；${summaryMsg}`,
        current: succeeded + failed + skipped,
        total: targets.length,
        skipped
      });
    }

    return { succeeded, failed, skipped, total: targets.length };
  } finally {
    clearInterval(leaseKeepalive);
    await releaseTaskLease(lease);
  }
}
