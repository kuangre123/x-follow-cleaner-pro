import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import panelStyles from "./panel-shadow.css?inline";
import type {
  DatasetSnapshot,
  ExportMethod,
  ListScope,
  ProgressUpdate,
  UnfollowExecutionMethod,
  UnfollowQueueItem,
  UnfollowSchedulerSettings
} from "../shared/types";
import {
  consumeAutoStartUnfollow,
  createEmptyDataset,
  DEFAULT_SCHEDULER_SETTINGS,
  forceReleaseTaskLease,
  getActiveLocalLeaseOwners,
  getActiveScope,
  getLocale,
  getStorageAdapter,
  loadBatchCheckpoint,
  loadDataset,
  loadSchedulerSettings,
  loadUnfollowQueue,
  releaseAllLocalLeases,
  resetFollowingProgress,
  saveCapturedFollowingTemplate,
  saveSchedulerSettings,
  setActiveScope,
  setLeaseLivenessChecker,
  setLocale as persistLocale,
  STORAGE_KEYS,
  upsertBaseAccounts
} from "../shared/storage";
import {
  extractBottomCursor,
  extractUsersFromFollowingPayload,
  parseFollowingTemplateFromRequest
} from "../shared/x-parser";
import {
  type PageRpcBridge,
  runFollowingExport,
  runPassiveScrollExport,
  runUnfollowBatch,
  TaskController
} from "../shared/engines";
import { detectDefaultLocale, t, type Locale } from "../shared/i18n";
import { computeRolling24hQuota } from "../shared/anti-ban";
import { nowIso } from "../shared/utils";

const MAIN_SOURCE = "xfc-pro-main";
const ISOLATED_SOURCE = "xfc-pro-isolated";

function createMainWorldRpc(): PageRpcBridge {
  const callMain = <T,>(action: string, payload: unknown = {}, timeoutMs = 35_000): Promise<T> =>
    new Promise((resolve, reject) => {
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error(`Page RPC timeout (${action}). Keep this X tab active.`));
      }, timeoutMs);

      function onMessage(event: MessageEvent) {
        if (
          event.source !== window ||
          event.data?.source !== MAIN_SOURCE ||
          event.data?.type !== "RPC_RESPONSE" ||
          event.data?.requestId !== requestId
        ) {
          return;
        }
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        if (event.data.error) reject(new Error(event.data.error));
        else resolve(event.data.result as T);
      }

      window.addEventListener("message", onMessage);
      window.postMessage(
        { source: ISOLATED_SOURCE, requestId, action, payload },
        window.location.origin
      );
    });

  return {
    getAuthState: () => callMain("GET_AUTH_STATE"),
    passiveScrollStep: (args) => callMain("PASSIVE_SCROLL_STEP", args, 20_000),
    replayCaptured: () => callMain("REPLAY_CAPTURED", {}, 10_000),
    discoverListTemplate: (args) => callMain("DISCOVER_LIST_TEMPLATE", args, 15_000),
    domUnfollowUser: (args) => callMain("DOM_UNFOLLOW_USER", args, 35_000),
    removeFollower: (args) => callMain("REMOVE_FOLLOWER", args, 35_000),
    fetchFollowingPage: (args) => callMain("FETCH_FOLLOWING_PAGE", args),
    fetchUserDetails: (args) => callMain("FETCH_USER_DETAILS", args, 25_000),
    scanXInteractions: () => callMain("SCAN_X_INTERACTIONS", {}, 25_000),
    destroyFriendship: (args) => callMain("DESTROY_FRIENDSHIP", args)
  };
}

const rpc = createMainWorldRpc();

type PanelStep = 1 | 2 | 3;

function detectPathnameScope(): ListScope | null {
  const p = window.location.pathname.toLowerCase();
  if (/\/(followers|verified_followers)\/?$/.test(p)) return "followers";
  if (/\/following\/?$/.test(p)) return "following";
  return null;
}

function FloatingPanelApp() {
  const [open, setOpen] = useState(false);
  const [retracted, setRetracted] = useState(false);
  const [locale, setLocaleState] = useState<Locale>(() => detectDefaultLocale());
  const [scope, setScopeState] = useState<ListScope>("following");
  const scopeRef = useRef<ListScope>("following");
  const [step, setStep] = useState<PanelStep>(1);
  const stepInitRef = useRef(false);

  const [dataset, setDataset] = useState<DatasetSnapshot>(() => createEmptyDataset());
  const [queue, setQueue] = useState<UnfollowQueueItem[]>([]);
  const [scheduler, setScheduler] = useState<UnfollowSchedulerSettings>(
    DEFAULT_SCHEDULER_SETTINGS
  );
  const [authInfo, setAuthInfo] = useState<{
    authenticated: boolean;
    loggedUserId: string;
    screenName: string;
  }>({ authenticated: false, loggedUserId: "", screenName: "" });

  const [exportRunning, setExportRunning] = useState(false);
  const [unfollowRunning, setUnfollowRunning] = useState(false);

  const [exportProgress, setExportProgress] = useState<ProgressUpdate | null>(null);
  const [unfollowProgress, setUnfollowProgress] = useState<ProgressUpdate | null>(null);

  const exportCtrlRef = useRef<TaskController | null>(null);
  const unfollowCtrlRef = useRef<TaskController | null>(null);
  const autoStartTimerRef = useRef<number | null>(null);
  const checkingAutoRef = useRef(false);
  const apiRejectedScopesRef = useRef<Set<ListScope>>(new Set());

  const isFollowers = scope === "followers";
  const actionLabel = isFollowers
    ? t(locale, "移除粉丝", "Remove Followers")
    : t(locale, "取消关注", "Unfollow");
  const shortVerb = isFollowers
    ? t(locale, "移除", "Remove")
    : t(locale, "取关", "Unfollow");
  const listLabel = isFollowers
    ? t(locale, "粉丝名单", "Followers")
    : t(locale, "关注名单", "Following");

  const reloadAll = useCallback(async (explicitScope?: ListScope) => {
    const savedLocale = await getLocale();
    setLocaleState(savedLocale);

    let activeScope = explicitScope;
    if (!activeScope) {
      const urlScope =
        !exportCtrlRef.current && !unfollowCtrlRef.current
          ? detectPathnameScope()
          : null;
      if (urlScope) {
        activeScope = urlScope;
        await setActiveScope(urlScope);
      } else {
        activeScope = await getActiveScope();
      }
    }
    scopeRef.current = activeScope;
    setScopeState(activeScope);

    const ds = await loadDataset("", activeScope);
    setDataset(ds);
    const activeUid = ds.source_user_id;
    let q: UnfollowQueueItem[] = [];
    if (activeUid) {
      const [loadedQueue, sched] = await Promise.all([
        loadUnfollowQueue(activeUid, activeScope),
        loadSchedulerSettings(activeUid)
      ]);
      q = loadedQueue;
      setQueue(loadedQueue);
      setScheduler(sched);
    } else {
      setQueue([]);
    }
    if (!stepInitRef.current && ds.accounts.length > 0) {
      stepInitRef.current = true;
      const runnable = q.filter(
        (item) => !["success", "skipped_unknown", "skipped_unavailable"].includes(item.status)
      );
      setStep(runnable.length > 0 ? 3 : 2);
    }
    rpc
      .getAuthState()
      .then(setAuthInfo)
      .catch(() => {});
  }, []);

  const handleToggleLocale = async () => {
    const next: Locale = locale === "zh" ? "en" : "zh";
    setLocaleState(next);
    await persistLocale(next);
  };

  const handleSwitchScope = async (nextScope: ListScope) => {
    if (exportRunning || unfollowRunning) return;
    await setActiveScope(nextScope);
    scopeRef.current = nextScope;
    setScopeState(nextScope);
    setExportProgress(null);
    setUnfollowProgress(null);
    stepInitRef.current = false;
    await reloadAll(nextScope);
  };

  const patchScheduler = async (patch: Partial<UnfollowSchedulerSettings>) => {
    const uid = dataset.source_user_id || authInfo.loggedUserId;
    if (!uid) {
      setScheduler((prev) => ({ ...prev, ...patch }));
      return;
    }
    const saved = await saveSchedulerSettings(patch, uid);
    setScheduler(saved);
  };

  const launchUnfollowBatchNow = useCallback(
    async (
      explicitSourceId?: string,
      explicitScope?: ListScope,
      forceStealLease = false
    ) => {
      // CRITICAL: Claim synchronous in-tab lock BEFORE any await to prevent
      // double-trigger self-collision (storage event + runtime message + focus)!
      if (unfollowCtrlRef.current) return;
      if (autoStartTimerRef.current != null) {
        window.clearTimeout(autoStartTimerRef.current);
        autoStartTimerRef.current = null;
      }

      const ctrl = new TaskController();
      unfollowCtrlRef.current = ctrl;
      setUnfollowRunning(true);

      const runScope: ListScope = explicitScope || scopeRef.current || "following";
      try {
        await setActiveScope(runScope);
        scopeRef.current = runScope;
        setScopeState(runScope);

        const ds = await loadDataset(explicitSourceId, runScope);
        if (!ds.source_user_id) return;
        const sched = await loadSchedulerSettings(ds.source_user_id);

        setRetracted(false);
        setOpen(true);
        setStep(3);

        if (forceStealLease) {
          await forceReleaseTaskLease(
            ds.source_user_id,
            runScope === "followers" ? "remove-follower" : "unfollow"
          );
        }

        if (sched.mode === "auto") {
          await saveSchedulerSettings(
            {
              mode: "auto",
              auto_status: "running",
              next_run_at: nowIso(),
              pause_reason: ""
            },
            ds.source_user_id
          );
        }
        await runUnfollowBatch({
          sourceUserId: ds.source_user_id,
          scope: runScope,
          batchSize: sched.batch_size,
          intervalMs: sched.interval_seconds * 1000,
          deferMs: sched.batch_interval_hours * 3600_000,
          mode: sched.mode,
          unfollowMethod: sched.unfollow_method,
          dailyCap: sched.daily_cap,
          humanJitter: sched.human_jitter,
          coffeeBreak: sched.coffee_break,
          rpc,
          controller: ctrl,
          onProgress: setUnfollowProgress,
          forceStealLease
        });
      } catch (err: any) {
        setUnfollowProgress({ phase: "error", message: err?.message || String(err) });
      } finally {
        unfollowCtrlRef.current = null;
        setUnfollowRunning(false);
        await reloadAll(runScope);
      }
    },
    [reloadAll]
  );

  const checkDashboardAutoStartTrigger = useCallback(async () => {
    if (unfollowCtrlRef.current || autoStartTimerRef.current != null) return;
    const trigger = await consumeAutoStartUnfollow();
    if (!trigger) return;
    const targetScope: ListScope =
      trigger.scope === "followers" ? "followers" : "following";
    autoStartTimerRef.current = window.setTimeout(() => {
      autoStartTimerRef.current = null;
      if (!unfollowCtrlRef.current) {
        void launchUnfollowBatchNow(trigger.source_user_id, targetScope);
      }
    }, 600);
  }, [launchUnfollowBatchNow]);

  useEffect(() => {
    const onWindowMessage = async (event: MessageEvent) => {
      if (event.source !== window || event.data?.source !== MAIN_SOURCE) return;
      const { type, payload } = event.data;

      if (type === "FOLLOWING_REQUEST_SEEN") {
        const tpl = parseFollowingTemplateFromRequest(
          payload?.url || "",
          payload?.headers || {},
          "auto_hook",
          payload?.loggedUserId || ""
        );
        if (tpl) {
          await saveCapturedFollowingTemplate(tpl);
          await reloadAll(scopeRef.current);
        }
      }

      if (type === "FOLLOWING_RESPONSE_SEEN") {
        const rawUrl = String(payload?.url || "");
        const tpl = parseFollowingTemplateFromRequest(
          rawUrl,
          payload?.headers || {},
          "auto_hook",
          payload?.loggedUserId || ""
        );
        if (!tpl) return;
        const tplScope: ListScope =
          tpl.scope === "followers" ? "followers" : "following";

        let requestHadCursor = false;
        try {
          const u = new URL(rawUrl, window.location.origin);
          const vars = JSON.parse(u.searchParams.get("variables") || "{}");
          requestHadCursor = Boolean(vars.cursor);
        } catch {
          requestHadCursor = false;
        }

        const users = extractUsersFromFollowingPayload(
          payload?.payload,
          tpl.source_user_id
        );
        const cursor = extractBottomCursor(payload?.payload);
        if (users.length > 0) {
          const endReached = !cursor || cursor.startsWith("0|");
          await upsertBaseAccounts(tpl.source_user_id, users, {
            scope: tplScope,
            captured_template: tpl,
            source_screen_name: tpl.source_screen_name,
            following_cursor: endReached ? "" : cursor,
            completed_following: endReached ? true : undefined,
            preserveExistingCursor: !requestHadCursor
          });
          await reloadAll(scopeRef.current);
        }
      }
    };

    window.addEventListener("message", onWindowMessage);
    const unsubStorage = getStorageAdapter().subscribe((changedKeys) => {
      void reloadAll(scopeRef.current);
      if (changedKeys.includes(STORAGE_KEYS.AUTO_START_TRIGGER)) {
        void checkDashboardAutoStartTrigger();
      }
    });
    // Replay any /Following or /Followers GraphQL responses captured during document_start before React mounted!
    void rpc.replayCaptured?.().catch(() => {});
    void reloadAll();
    void checkDashboardAutoStartTrigger();

    return () => {
      window.removeEventListener("message", onWindowMessage);
      unsubStorage();
    };
  }, [reloadAll, checkDashboardAutoStartTrigger]);

  const checkAutoAndRecovery = useCallback(async () => {
    if (checkingAutoRef.current || unfollowCtrlRef.current) return;
    checkingAutoRef.current = true;
    try {
      const currentScope = scopeRef.current;
      const ds = await loadDataset("", currentScope);
      if (!ds.source_user_id) return;
      const [checkpoint, sched] = await Promise.all([
        loadBatchCheckpoint(ds.source_user_id, currentScope),
        loadSchedulerSettings(ds.source_user_id)
      ]);

      // Re-check synchronously after awaits so we never collide with a batch started in this tab while awaiting!
      if (unfollowCtrlRef.current) return;

      if (checkpoint && checkpoint.status === "running") {
        const ctrl = new TaskController();
        unfollowCtrlRef.current = ctrl;
        setUnfollowRunning(true);
        try {
          await runUnfollowBatch({
            sourceUserId: ds.source_user_id,
            scope: currentScope,
            resumeBatchId: checkpoint.batch_id,
            mode: checkpoint.mode,
            unfollowMethod: sched.unfollow_method,
            dailyCap: sched.daily_cap,
            humanJitter: sched.human_jitter,
            coffeeBreak: sched.coffee_break,
            intervalMs: checkpoint.interval_ms,
            deferMs: sched.batch_interval_hours * 3600_000,
            rpc,
            controller: ctrl,
            onProgress: setUnfollowProgress
          });
        } catch {
          // Logged
        } finally {
          unfollowCtrlRef.current = null;
          setUnfollowRunning(false);
          await reloadAll(currentScope);
        }
        return;
      }

      if (
        !unfollowCtrlRef.current &&
        sched.mode === "auto" &&
        sched.auto_status === "scheduled" &&
        sched.next_run_at
      ) {
        const dueMs = Date.parse(sched.next_run_at);
        if (Number.isFinite(dueMs) && dueMs <= Date.now()) {
          void launchUnfollowBatchNow(ds.source_user_id, currentScope);
        }
      }
    } finally {
      checkingAutoRef.current = false;
    }
  }, [reloadAll, launchUnfollowBatchNow]);

  useEffect(() => {
    // Wire live cross-tab lease owner verification so crashed/refreshed tabs never leave ghost locks!
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      setLeaseLivenessChecker(async (ownerId: string) => {
        try {
          const resp: any = await chrome.runtime.sendMessage({
            type: "XFC_CHECK_LEASE_ALIVE",
            ownerId
          });
          return Boolean(resp?.alive);
        } catch {
          return false;
        }
      });
    }

    const handlePageTeardown = () => {
      exportCtrlRef.current?.stop();
      unfollowCtrlRef.current?.stop();
      void releaseAllLocalLeases();
    };
    window.addEventListener("pagehide", handlePageTeardown);
    window.addEventListener("beforeunload", handlePageTeardown);

    const timer = setInterval(() => void checkAutoAndRecovery(), 60_000);
    const onFocus = () => void checkAutoAndRecovery();
    window.addEventListener("focus", onFocus);
    const onRuntimeMsg = (
      msg: any,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: any) => void
    ) => {
      if (msg?.type === "XFC_PING_LEASE_OWNER") {
        const ownerId = String(msg.ownerId || "").trim();
        sendResponse({ alive: Boolean(ownerId && getActiveLocalLeaseOwners().includes(ownerId)) });
        return false;
      }
      if (msg?.type === "XFC_CHECK_AUTO_UNFOLLOW") void checkAutoAndRecovery();
      if (msg?.type === "XFC_AUTO_START_UNFOLLOW_NOW") {
        if (unfollowCtrlRef.current) return false;
        if (autoStartTimerRef.current != null) {
          window.clearTimeout(autoStartTimerRef.current);
          autoStartTimerRef.current = null;
        }
        const targetScope: ListScope =
          msg.scope === "followers" ? "followers" : "following";
        void consumeAutoStartUnfollow().then(() => {
          if (!unfollowCtrlRef.current) {
            void launchUnfollowBatchNow(msg.sourceUserId, targetScope);
          }
        });
      }
      if (msg?.type === "XFC_RELAY_SCAN_X_INTERACTIONS") {
        if (!rpc.scanXInteractions) {
          sendResponse({ ok: false, status: 0, errorText: "UNSUPPORTED" });
          return false;
        }
        rpc
          .scanXInteractions()
          .then((res) => sendResponse(res))
          .catch((err) =>
            sendResponse({
              ok: false,
              status: 0,
              errorText: err?.message || String(err)
            })
          );
        return true;
      }
      if (msg?.type === "XFC_RELAY_FETCH_USER_DETAILS") {
        const screenName = String(msg.screenName || "").trim();
        if (!rpc.fetchUserDetails) {
          sendResponse({ ok: false, status: 0, errorText: "UNSUPPORTED" });
          return false;
        }
        rpc
          .fetchUserDetails({ screenName })
          .then((res) => sendResponse(res))
          .catch((err) =>
            sendResponse({
              ok: false,
              status: 0,
              data: null,
              errorText: err?.message || String(err)
            })
          );
        return true;
      }
      return false;
    };
    if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMsg);
    }
    void checkAutoAndRecovery();
    return () => {
      clearInterval(timer);
      if (autoStartTimerRef.current != null) {
        window.clearTimeout(autoStartTimerRef.current);
        autoStartTimerRef.current = null;
      }
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", handlePageTeardown);
      window.removeEventListener("beforeunload", handlePageTeardown);
      if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
        chrome.runtime.onMessage.removeListener(onRuntimeMsg);
      }
    };
  }, [checkAutoAndRecovery, launchUnfollowBatchNow]);

  const handleStartExport = async (forceRestart = false) => {
    if (exportCtrlRef.current) return;
    const runScope = scopeRef.current;
    const targetPageName =
      runScope === "followers"
        ? t(locale, "粉丝 (Followers)", "Followers")
        : t(locale, "正在关注 (Following)", "Following");
    const ctrl = new TaskController();
    exportCtrlRef.current = ctrl;
    setExportRunning(true);
    try {
      if (forceRestart && dataset.source_user_id) {
        await resetFollowingProgress(dataset.source_user_id, runScope);
      }

      if (
        scheduler.export_method === "passive_scroll" ||
        apiRejectedScopesRef.current.has(runScope)
      ) {
        await runPassiveScrollExport({
          scope: runScope,
          rpc,
          controller: ctrl,
          onProgress: setExportProgress
        });
        return;
      }

      // 1. Replay any buffered document_start events first
      await rpc.replayCaptured?.().catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
      let tpl = (await loadDataset("", runScope)).captured_template;

      // 2. Instant lookup from Performance Resource Timing / loaded bundles (works immediately for api.x.com Relay URLs!)
      if (!tpl && rpc.discoverListTemplate) {
        const discovered = await rpc.discoverListTemplate({ scope: runScope }).catch(() => null);
        if (discovered?.template) {
          await saveCapturedFollowingTemplate(discovered.template);
          tpl = discovered.template;
        }
      }

      // 3. If still no template, jump to bottom of the list to trigger X's native page-2 request
      if (!tpl) {
        setExportProgress({
          phase: "request",
          message: t(
            locale,
            `正在自动滚动触发「${targetPageName}」接口捕获，请稍候…`,
            `Triggering ${targetPageName} capture automatically...`
          )
        });
        if (rpc.passiveScrollStep) {
          await rpc.passiveScrollStep({
            screenName: authInfo.screenName,
            scope: runScope,
            jumpToBottom: true
          });
        }
        const waitDeadline = Date.now() + 5_000;
        while (Date.now() < waitDeadline && !ctrl.stopRequested) {
          await new Promise((r) => setTimeout(r, 400));
          tpl = (await loadDataset("", runScope)).captured_template;
          if (!tpl && rpc.discoverListTemplate) {
            const retryDiscovered = await rpc
              .discoverListTemplate({ scope: runScope })
              .catch(() => null);
            if (retryDiscovered?.template) {
              await saveCapturedFollowingTemplate(retryDiscovered.template);
              tpl = retryDiscovered.template;
            }
          }
          if (tpl) break;
        }
      }

      if (!tpl) {
        throw new Error(
          t(
            locale,
            `未能自动捕获接口，请按一次 F5 刷新当前「${targetPageName}」页面后再点开始！`,
            `Could not capture template. Please press F5 to refresh this ${targetPageName} page and try again.`
          )
        );
      }

      try {
        await runFollowingExport({
          scope: runScope,
          template: tpl,
          rpc,
          controller: ctrl,
          forceRestart,
          onProgress: setExportProgress
        });
      } catch (apiErr: any) {
        if (apiErr?.code !== "GRAPHQL_REJECTED" || ctrl.stopRequested) throw apiErr;
        apiRejectedScopesRef.current.add(runScope);
        setExportProgress({
          phase: "request",
          message: t(
            locale,
            `X 拒绝了接口翻页 (HTTP ${apiErr.status})，已自动切换为「页面滚动采集」：由 X 页面自己加载${runScope === "followers" ? "粉丝" : "关注"}，插件静默接收，已采的人不会重复计算…`,
            `X rejected API pagination (HTTP ${apiErr.status}). Auto-switching to native scroll capture...`
          )
        });
        await runPassiveScrollExport({
          scope: runScope,
          rpc,
          controller: ctrl,
          onProgress: setExportProgress
        });
      }
    } catch (err: any) {
      setExportProgress({ phase: "error", message: err?.message || String(err) });
    } finally {
      exportCtrlRef.current = null;
      setExportRunning(false);
      await reloadAll(runScope);
    }
  };

  const openDashboard = (hash?: unknown) => {
    const hashStr = typeof hash === "string" ? hash : "";
    void setActiveScope(scopeRef.current);
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({ type: "XFC_OPEN_DASHBOARD", hash: hashStr });
    }
  };

  const runnableQueue = queue.filter(
    (q) => !["success", "skipped_unknown", "skipped_unavailable"].includes(q.status)
  );
  const totalCount = dataset.accounts.length;
  const autoActive =
    scheduler.mode === "auto" &&
    ["scheduled", "running"].includes(scheduler.auto_status);

  const quota = computeRolling24hQuota(dataset.accounts, scheduler.daily_cap);
  const effectiveNextCount = Math.min(
    scheduler.batch_size,
    runnableQueue.length,
    quota.remaining
  );

  const handleStopUnfollowOrAuto = async () => {
    unfollowCtrlRef.current?.stop();
    if (autoActive && dataset.source_user_id) {
      await saveSchedulerSettings(
        {
          auto_status: "paused",
          next_run_at: "",
          pause_reason: t(locale, "用户手动停止了自动计划", "Stopped by user")
        },
        dataset.source_user_id
      );
      await reloadAll(scopeRef.current);
    }
  };

  return (
    <>
      {retracted ? (
        <button
          type="button"
          className="xfc-edge-tab"
          title={t(locale, "展开 X 清理向导", "Expand X Cleaner Wizard")}
          onClick={() => setRetracted(false)}
        >
          ‹
        </button>
      ) : (
        <div className="xfc-launcher">
          <button
            type="button"
            className="xfc-launch-btn"
            onClick={() => setOpen((prev) => !prev)}
          >
            <span className="xfc-dot ready" />
            <span>
              {isFollowers
                ? t(locale, "👥 X 粉丝向导", "👥 X Followers")
                : t(locale, "🛡 X 取关向导", "🛡 X Cleaner")}
            </span>
            {runnableQueue.length > 0 ? (
              <span style={{ opacity: 0.85 }}>({runnableQueue.length})</span>
            ) : null}
          </button>
          <button
            type="button"
            className="xfc-retract-btn"
            title={t(locale, "收起至边缘", "Collapse")}
            onClick={() => {
              setOpen(false);
              setRetracted(true);
            }}
          >
            ›
          </button>
        </div>
      )}

      {open ? (
        <aside className="xfc-panel">
          <header className="xfc-header">
            <div className="xfc-header-title">
              <span>🛡 X Cleaner Pro</span>
              <span className="xfc-badge">
                {isFollowers
                  ? t(locale, "粉丝分析与清理", "Followers")
                  : t(locale, "关注清理", "Following")}
              </span>
            </div>
            <div className="xfc-header-actions">
              <button
                type="button"
                className="xfc-icon-btn"
                title={t(locale, "生成 X 好友圣诞树贺卡", "Generate X Friends Christmas Tree Card")}
                onClick={() => openDashboard("#christmas")}
              >
                🎄
              </button>
              <button
                type="button"
                className="xfc-icon-btn"
                onClick={() => void handleToggleLocale()}
              >
                {locale === "zh" ? "EN" : "中文"}
              </button>
              <button type="button" className="xfc-icon-btn" onClick={() => setOpen(false)}>
                {t(locale, "关闭", "Close")}
              </button>
            </div>
          </header>

          <div className="xfc-body">
            {/* Dual Mode Switcher */}
            <div className="xfc-mode-switch">
              <button
                type="button"
                disabled={exportRunning || unfollowRunning}
                className={`xfc-mode-btn ${!isFollowers ? "active" : ""}`}
                onClick={() => void handleSwitchScope("following")}
              >
                {t(locale, "🎯 管理关注 (取关)", "🎯 Following")}
              </button>
              <button
                type="button"
                disabled={exportRunning || unfollowRunning}
                className={`xfc-mode-btn followers ${isFollowers ? "active" : ""}`}
                onClick={() => void handleSwitchScope("followers")}
              >
                {t(locale, "👥 分析粉丝 (移除)", "👥 Followers")}
              </button>
            </div>

            {/* Clean 3-Step Wizard Tabs */}
            <div className="xfc-stepper">
              <button
                type="button"
                className={`xfc-step-tab ${step === 1 ? "active" : totalCount > 0 ? "done" : ""}`}
                onClick={() => setStep(1)}
              >
                {isFollowers
                  ? t(locale, "① 采集粉丝", "① Collect")
                  : t(locale, "① 采集名单", "① Collect")}
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 2 ? "active" : runnableQueue.length > 0 ? "done" : ""}`}
                onClick={() => {
                  setStep(2);
                  openDashboard();
                }}
              >
                {isFollowers
                  ? t(locale, "② 画像筛选页 ↗", "② Dashboard ↗")
                  : t(locale, "② 打开筛选页 ↗", "② Dashboard ↗")}
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 3 ? "active" : ""}`}
                onClick={() => setStep(3)}
              >
                {t(locale, `③ 自动${shortVerb}`, `③ Auto ${shortVerb}`)}
              </button>
            </div>

            {/* STEP 1 */}
            {step === 1 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">1</span>
                  <span>
                    {t(locale, `第一步：断点续传采集${listLabel}`, `Step 1: Collect ${listLabel}`)}
                  </span>
                </h3>
                <p className="xfc-note" style={{ marginBottom: 8 }}>
                  {dataset.completed_following && totalCount > 0 ? (
                    <strong>
                      {t(
                        locale,
                        `✅ 全部 ${totalCount} 位${listLabel}已采集完成！`,
                        `✅ All ${totalCount} ${listLabel.toLowerCase()} collected!`
                      )}
                    </strong>
                  ) : totalCount > 0 && dataset.following_cursor ? (
                    t(
                      locale,
                      `📍 已锁定断点进度（已存 ${totalCount} 人）：点下方继续将直接从第 ${totalCount + 1} 人往后拉取，不会重扫前 ${totalCount} 人。`,
                      `📍 Checkpoint saved (${totalCount} collected). Resume to continue from #${totalCount + 1}.`
                    )
                  ) : (
                    t(
                      locale,
                      `当前已存 ${totalCount} 人。点击下方按钮快速拉取并自动完成 13 大领域归类。`,
                      `${totalCount} saved so far. Click below to collect and auto-categorize.`
                    )
                  )}
                </p>
                <div className="xfc-row">
                  <button
                    type="button"
                    className="xfc-btn primary"
                    disabled={exportRunning}
                    onClick={() => void handleStartExport(false)}
                  >
                    {exportRunning
                      ? t(locale, "正在从断点拉取中…", "Collecting...")
                      : dataset.completed_following && totalCount > 0
                        ? t(locale, `重新从头同步最新${listLabel}`, `Re-sync ${listLabel}`)
                        : totalCount > 0 && dataset.following_cursor
                          ? t(
                              locale,
                              `继续断点采集（跳过前 ${totalCount} 人）`,
                              `Resume (Skip first ${totalCount})`
                            )
                          : t(locale, `开始采集${listLabel}`, `Start Collecting ${listLabel}`)}
                  </button>
                  {exportRunning ? (
                    <button
                      type="button"
                      className="xfc-btn"
                      onClick={() => exportCtrlRef.current?.stop()}
                    >
                      {t(locale, "暂停（保存断点）", "Pause")}
                    </button>
                  ) : totalCount > 0 && dataset.following_cursor && !dataset.completed_following ? (
                    <button
                      type="button"
                      className="xfc-btn"
                      onClick={() => void handleStartExport(true)}
                    >
                      {t(locale, "从头重采", "Restart")}
                    </button>
                  ) : null}
                </div>

                {exportProgress ? (
                  <div className="xfc-progress">
                    <span className="xfc-progress-text">{exportProgress.message}</span>
                  </div>
                ) : null}

                <details className="xfc-details">
                  <summary>{t(locale, "切换采集方式", "Collection method")}</summary>
                  <div className="xfc-pill-group">
                    <label
                      className={`xfc-pill-choice ${scheduler.export_method === "graphql_api" ? "active" : ""}`}
                    >
                      <input
                        type="radio"
                        checked={scheduler.export_method === "graphql_api"}
                        onChange={() =>
                          void patchScheduler({ export_method: "graphql_api" as ExportMethod })
                        }
                      />
                      <span>
                        {t(locale, "📍 游标断点续采（推荐）", "📍 Cursor Resume (Recommended)")}
                      </span>
                    </label>
                    <label
                      className={`xfc-pill-choice ${scheduler.export_method === "passive_scroll" ? "active" : ""}`}
                    >
                      <input
                        type="radio"
                        checked={scheduler.export_method === "passive_scroll"}
                        onChange={() =>
                          void patchScheduler({ export_method: "passive_scroll" as ExportMethod })
                        }
                      />
                      <span>{t(locale, "模拟网页滚轮", "Native Page Scroll")}</span>
                    </label>
                  </div>
                </details>

                {totalCount > 0 ? (
                  <div className="xfc-wizard-nav">
                    <span className="xfc-note">
                      {t(locale, `已同步 ${totalCount} 人`, `${totalCount} synced`)}
                    </span>
                    <button
                      type="button"
                      className="xfc-btn accent"
                      onClick={openDashboard}
                    >
                      {isFollowers
                        ? t(locale, "下一步：打开粉丝画像与清理页 ↗", "Next: Open Analytics ↗")
                        : t(locale, "下一步：打开分类挑选页 ↗", "Next: Open Dashboard ↗")}
                    </button>
                  </div>
                ) : null}
              </section>
            ) : null}

            {/* STEP 2 */}
            {step === 2 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">2</span>
                  <span>
                    {isFollowers
                      ? t(locale, "第二步：查看粉丝画像并勾选要移除的粉丝", "Step 2: Select Followers in Dashboard")
                      : t(locale, "第二步：在全屏筛选页勾选要取关的人", "Step 2: Select Accounts in Dashboard")}
                  </span>
                </h3>
                <p className="xfc-note" style={{ marginBottom: 10 }}>
                  {isFollowers
                    ? t(
                        locale,
                        "已为你打开全屏工作台！可查看粉丝健康度、领域画像、疑似僵尸粉占比，勾选后点底部「前往 X 自动开始移除粉丝」即可自动开跑。",
                        "Review follower health, categories, and suspected bots in the Dashboard, then click Go to X to auto-run."
                      )
                    : t(
                        locale,
                        "已为你打开全屏筛选向导页！请在筛选页按 Web3 / 编程 / AI / 成人 / 投资 / 金融 / 八卦等分类勾选，再点底部的「前往 X 自动开始取消关注」即可自动开跑。",
                        "Filter accounts by 13 categories (Web3, Coding, AI, Adult/NSFW, Finance, etc.) in the Dashboard, then click Go to X to auto-run."
                      )}
                </p>
                <div className="xfc-row">
                  <button type="button" className="xfc-btn accent" onClick={openDashboard}>
                    {t(locale, "重新打开全屏筛选向导页 ↗", "Open Full-Screen Dashboard ↗")}
                  </button>
                </div>

                {runnableQueue.length > 0 ? (
                  <div className="xfc-wizard-nav">
                    <span className="xfc-note">
                      {t(
                        locale,
                        `已选定 ${runnableQueue.length} 人待${shortVerb}`,
                        `${runnableQueue.length} queued`
                      )}
                    </span>
                    <button
                      type="button"
                      className="xfc-btn danger"
                      onClick={() => void launchUnfollowBatchNow()}
                    >
                      {t(
                        locale,
                        `立即开始自动${shortVerb} (${runnableQueue.length}人) →`,
                        `Start Auto ${shortVerb} (${runnableQueue.length}) →`
                      )}
                    </button>
                  </div>
                ) : null}
              </section>
            ) : null}

            {/* STEP 3 */}
            {step === 3 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">3</span>
                  <span>
                    {t(locale, `第三步：自动分批${actionLabel}`, `Step 3: Auto Batch ${actionLabel}`)}
                  </span>
                </h3>

                <div className="xfc-safety-shield" style={{ marginBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                    <span>
                      {t(locale, `待${shortVerb}：${runnableQueue.length} 人`, `Queued: ${runnableQueue.length}`)}
                    </span>
                    <span>
                      {t(
                        locale,
                        `24h 安全额度：${quota.usedLast24h} / ${quota.dailyCap} 人`,
                        `24h Quota: ${quota.usedLast24h} / ${quota.dailyCap}`
                      )}
                    </span>
                  </div>
                  <div style={{ opacity: 0.85 }}>
                    {t(
                      locale,
                      `🎲 非周期随机间隔（约 ${(scheduler.interval_seconds * 0.65).toFixed(1)}～${(scheduler.interval_seconds * 3.5).toFixed(0)} 秒${scheduler.coffee_break ? " + 每 7~13 人随机停顿" : ""}）`,
                      `🎲 Random pacing (~${(scheduler.interval_seconds * 0.65).toFixed(1)}–${(scheduler.interval_seconds * 3.5).toFixed(0)}s${scheduler.coffee_break ? " + random pauses" : ""})`
                    )}
                  </div>
                </div>

                <div className="xfc-row">
                  {unfollowRunning || autoActive ? (
                    <button
                      type="button"
                      className="xfc-btn danger"
                      onClick={handleStopUnfollowOrAuto}
                    >
                      {autoActive
                        ? t(locale, "停止自动执行计划", "Stop Auto Schedule")
                        : t(locale, `暂停当前${actionLabel}`, `Pause ${actionLabel}`)}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="xfc-btn danger"
                      disabled={runnableQueue.length === 0 || quota.exhausted}
                      onClick={() => void launchUnfollowBatchNow()}
                    >
                      {quota.exhausted
                        ? t(locale, "今日 24h 安全额度已满（明日继续）", "24h Safety Cap Reached")
                        : t(
                            locale,
                            `立即开始${actionLabel}（本批 ${effectiveNextCount} 人）`,
                            `Start ${actionLabel} (${effectiveNextCount})`
                          )}
                    </button>
                  )}
                </div>

                {unfollowProgress ? (
                  <div className="xfc-progress">
                    <div className="xfc-progress-track">
                      <div
                        className={`xfc-progress-fill ${unfollowProgress.phase === "complete" ? "complete" : unfollowProgress.phase === "error" ? "error" : ""}`}
                        style={{
                          width:
                            unfollowProgress.total && unfollowProgress.current != null
                              ? `${Math.min(100, Math.round((unfollowProgress.current / unfollowProgress.total) * 100))}%`
                              : "50%"
                        }}
                      />
                    </div>
                    <span className="xfc-progress-text">{unfollowProgress.message}</span>
                    {!unfollowRunning &&
                    unfollowProgress.phase === "error" &&
                    /标签页|任务锁|租约|tab|lease/i.test(unfollowProgress.message) ? (
                      <button
                        type="button"
                        className="xfc-btn"
                        style={{ marginTop: 6, fontSize: 11, padding: "4px 10px" }}
                        onClick={() => void launchUnfollowBatchNow(undefined, undefined, true)}
                      >
                        {t(locale, "🔓 清除残留锁并立即重试", "🔓 Clear Stuck Lock & Retry")}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <details className="xfc-details">
                  <summary>
                    {t(
                      locale,
                      `调节防风控速度与单批人数（基准 ${scheduler.interval_seconds} 秒 · 已开随机抖动）`,
                      `Anti-Ban Pacing & Batch Size (base ${scheduler.interval_seconds}s)`
                    )}
                  </summary>
                  <div className="xfc-row">
                    <label className="xfc-field">
                      <span>{t(locale, "每批人数", "Batch size")}</span>
                      <input
                        type="number"
                        min={1}
                        max={500}
                        disabled={unfollowRunning}
                        value={scheduler.batch_size}
                        onChange={(e) =>
                          void patchScheduler({ batch_size: Number(e.target.value) || 200 })
                        }
                      />
                    </label>
                    <label className="xfc-field">
                      <span>{t(locale, "基准间隔(秒)", "Base delay(s)")}</span>
                      <input
                        type="number"
                        min={1}
                        step={0.5}
                        disabled={unfollowRunning}
                        value={scheduler.interval_seconds}
                        onChange={(e) =>
                          void patchScheduler({ interval_seconds: Number(e.target.value) || 3.5 })
                        }
                      />
                    </label>
                    <label className="xfc-field">
                      <span>{t(locale, "24h 上限", "24h Cap")}</span>
                      <input
                        type="number"
                        min={5}
                        max={500}
                        disabled={unfollowRunning}
                        value={scheduler.daily_cap}
                        onChange={(e) =>
                          void patchScheduler({ daily_cap: Number(e.target.value) || 200 })
                        }
                      />
                    </label>
                  </div>
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      marginTop: 8,
                      fontSize: 11,
                      color: "#334155",
                      cursor: "pointer"
                    }}
                  >
                    <input
                      type="checkbox"
                      disabled={unfollowRunning}
                      checked={scheduler.coffee_break}
                      onChange={(e) =>
                        void patchScheduler({ coffee_break: e.target.checked })
                      }
                    />
                    <span>
                      {t(
                        locale,
                        "每 7~13 人随机防风控停顿 12~26 秒（推荐开启）",
                        "Random 12–26s anti-bot pause every 7–13 accounts"
                      )}
                    </span>
                  </label>
                  {!isFollowers ? (
                    <div className="xfc-pill-group" style={{ marginTop: 8 }}>
                      <label
                        className={`xfc-pill-choice ${scheduler.unfollow_method === "dom_click" ? "active" : ""}`}
                      >
                        <input
                          type="radio"
                          checked={scheduler.unfollow_method === "dom_click"}
                          onChange={() =>
                            void patchScheduler({
                              unfollow_method: "dom_click" as UnfollowExecutionMethod
                            })
                          }
                        />
                        <span>{t(locale, "🔒 原生拟人点击", "🔒 Smart Hybrid")}</span>
                      </label>
                      <label
                        className={`xfc-pill-choice ${scheduler.unfollow_method === "rest_api" ? "active" : ""}`}
                      >
                        <input
                          type="radio"
                          checked={scheduler.unfollow_method === "rest_api"}
                          onChange={() =>
                            void patchScheduler({
                              unfollow_method: "rest_api" as UnfollowExecutionMethod
                            })
                          }
                        />
                        <span>{t(locale, "⚡ 接口极速模式", "⚡ Direct REST")}</span>
                      </label>
                    </div>
                  ) : null}
                </details>

                <div className="xfc-wizard-nav">
                  <button type="button" className="xfc-btn" onClick={openDashboard}>
                    {t(locale, "← 返回工作台调整名单", "← Back to Dashboard")}
                  </button>
                </div>
              </section>
            ) : null}
          </div>
        </aside>
      ) : null}
    </>
  );
}

function mountShadowPanel(): void {
  if (document.getElementById("xfc-pro-shadow-host")) return;
  const host = document.createElement("div");
  host.id = "xfc-pro-shadow-host";
  document.body.appendChild(host);

  const shadow = host.attachShadow({ mode: "open" });
  const styleEl = document.createElement("style");
  styleEl.textContent = panelStyles;
  shadow.appendChild(styleEl);

  const appContainer = document.createElement("div");
  shadow.appendChild(appContainer);
  createRoot(appContainer).render(<FloatingPanelApp />);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", mountShadowPanel, { once: true });
} else {
  mountShadowPanel();
}
