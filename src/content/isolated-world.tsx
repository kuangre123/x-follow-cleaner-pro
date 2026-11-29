import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import panelStyles from "./panel-shadow.css?inline";
import type {
  DatasetSnapshot,
  ExportMethod,
  LogEntry,
  ProgressUpdate,
  UnfollowExecutionMethod,
  UnfollowQueueItem,
  UnfollowSchedulerSettings
} from "../shared/types";
import {
  appendLog,
  createEmptyDataset,
  DEFAULT_SCHEDULER_SETTINGS,
  getStorageAdapter,
  loadBatchCheckpoint,
  loadDataset,
  loadLogs,
  loadSchedulerSettings,
  loadUnfollowQueue,
  saveCapturedFollowingTemplate,
  saveSchedulerSettings,
  upsertBaseAccounts
} from "../shared/storage";
import {
  extractBottomCursor,
  extractUsersFromFollowingPayload,
  parseFollowingTemplateFromCurl,
  parseFollowingTemplateFromRequest
} from "../shared/x-parser";
import {
  type PageRpcBridge,
  runFollowingExport,
  runPassiveScrollExport,
  runProfileProbe,
  runUnfollowBatch,
  TaskController
} from "../shared/engines";
import {
  computeRolling24hQuota,
  evaluateSafetyPosture
} from "../shared/anti-ban";
import { nowIso, toCSV } from "../shared/utils";

const MAIN_SOURCE = "xfc-pro-main";
const ISOLATED_SOURCE = "xfc-pro-isolated";

function createMainWorldRpc(): PageRpcBridge {
  const callMain = <T,>(action: string, payload: unknown = {}, timeoutMs = 35_000): Promise<T> =>
    new Promise((resolve, reject) => {
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error(`页面桥接响应超时 (${action})，请保持 X 标签页处于激活状态后重试。`));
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
    domUnfollowUser: (args) => callMain("DOM_UNFOLLOW_USER", args, 35_000),
    fetchFollowingPage: (args) => callMain("FETCH_FOLLOWING_PAGE", args),
    destroyFriendship: (args) => callMain("DESTROY_FRIENDSHIP", args)
  };
}

const rpc = createMainWorldRpc();

function FloatingPanelApp() {
  const [open, setOpen] = useState(false);
  const [retracted, setRetracted] = useState(false);
  const [dataset, setDataset] = useState<DatasetSnapshot>(() => createEmptyDataset());
  const [queue, setQueue] = useState<UnfollowQueueItem[]>([]);
  const [scheduler, setScheduler] = useState<UnfollowSchedulerSettings>(
    DEFAULT_SCHEDULER_SETTINGS
  );
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [authInfo, setAuthInfo] = useState<{
    authenticated: boolean;
    loggedUserId: string;
    screenName: string;
    pathname?: string;
  }>({ authenticated: false, loggedUserId: "", screenName: "" });

  const [manualCurl, setManualCurl] = useState("");
  const [probeLimit, setProbeLimit] = useState(50);
  const [probeAll, setProbeAll] = useState(false);
  const [probeDelay, setProbeDelay] = useState(1.5);
  const [probeConcurrency, setProbeConcurrency] = useState(5);
  const [probeRetry, setProbeRetry] = useState(false);

  const [exportRunning, setExportRunning] = useState(false);
  const [probeRunning, setProbeRunning] = useState(false);
  const [unfollowRunning, setUnfollowRunning] = useState(false);

  const [exportProgress, setExportProgress] = useState<ProgressUpdate | null>(null);
  const [probeProgress, setProbeProgress] = useState<ProgressUpdate | null>(null);
  const [unfollowProgress, setUnfollowProgress] = useState<ProgressUpdate | null>(null);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);

  const exportCtrlRef = useRef<TaskController | null>(null);
  const probeCtrlRef = useRef<TaskController | null>(null);
  const unfollowCtrlRef = useRef<TaskController | null>(null);
  const checkingAutoRef = useRef(false);

  const reloadAll = useCallback(async () => {
    const ds = await loadDataset();
    setDataset(ds);
    const activeUid = ds.source_user_id;
    if (activeUid) {
      const [q, sched, l] = await Promise.all([
        loadUnfollowQueue(activeUid),
        loadSchedulerSettings(activeUid),
        loadLogs(activeUid)
      ]);
      setQueue(q);
      setScheduler(sched);
      setLogs(l);
    }
    rpc
      .getAuthState()
      .then(setAuthInfo)
      .catch(() => {});
  }, []);

  const patchScheduler = async (patch: Partial<UnfollowSchedulerSettings>) => {
    const uid = dataset.source_user_id || authInfo.loggedUserId;
    if (!uid) {
      setScheduler((prev) => ({ ...prev, ...patch }));
      return;
    }
    const saved = await saveSchedulerSettings(patch, uid);
    setScheduler(saved);
  };

  // Listen to passive GraphQL captures from MAIN world
  useEffect(() => {
    const onWindowMessage = async (event: MessageEvent) => {
      if (event.source !== window || event.data?.source !== MAIN_SOURCE) return;
      const { type, payload } = event.data;

      if (type === "FOLLOWING_REQUEST_SEEN") {
        const tpl = parseFollowingTemplateFromRequest(
          payload?.url || "",
          payload?.headers || {},
          "auto_hook"
        );
        if (tpl) {
          await saveCapturedFollowingTemplate(tpl);
          await reloadAll();
        }
      }

      if (type === "FOLLOWING_RESPONSE_SEEN") {
        const tpl = parseFollowingTemplateFromRequest(
          payload?.url || "",
          payload?.headers || {},
          "auto_hook"
        );
        if (!tpl) return;
        const users = extractUsersFromFollowingPayload(payload?.payload);
        const cursor = extractBottomCursor(payload?.payload);
        if (users.length > 0) {
          await upsertBaseAccounts(tpl.source_user_id, users, {
            captured_template: tpl,
            following_cursor: cursor || undefined
          });
          await appendLog(
            "info",
            "PassiveSync",
            `已静默同步原生页面加载的 ${users.length} 个关注账号（0 额外请求）。`,
            tpl.source_user_id
          );
          await reloadAll();
        }
      }
    };

    window.addEventListener("message", onWindowMessage);
    const unsubStorage = getStorageAdapter().subscribe(() => {
      void reloadAll();
    });
    void reloadAll();

    return () => {
      window.removeEventListener("message", onWindowMessage);
      unsubStorage();
    };
  }, [reloadAll]);

  // Auto-unfollow & interrupted batch recovery check
  const checkAutoAndRecovery = useCallback(async () => {
    if (checkingAutoRef.current || unfollowCtrlRef.current) return;
    checkingAutoRef.current = true;
    try {
      const ds = await loadDataset();
      if (!ds.source_user_id) return;
      const [checkpoint, sched] = await Promise.all([
        loadBatchCheckpoint(ds.source_user_id),
        loadSchedulerSettings(ds.source_user_id)
      ]);

      if (checkpoint && checkpoint.status === "running") {
        const ctrl = new TaskController();
        unfollowCtrlRef.current = ctrl;
        setUnfollowRunning(true);
        try {
          await runUnfollowBatch({
            sourceUserId: ds.source_user_id,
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
          // Handled in engine logs
        } finally {
          unfollowCtrlRef.current = null;
          setUnfollowRunning(false);
          await reloadAll();
        }
        return;
      }

      if (
        sched.mode === "auto" &&
        sched.auto_status === "scheduled" &&
        sched.next_run_at
      ) {
        const dueMs = Date.parse(sched.next_run_at);
        if (Number.isFinite(dueMs) && dueMs <= Date.now()) {
          const ctrl = new TaskController();
          unfollowCtrlRef.current = ctrl;
          setUnfollowRunning(true);
          try {
            await saveSchedulerSettings({ auto_status: "running" }, ds.source_user_id);
            await runUnfollowBatch({
              sourceUserId: ds.source_user_id,
              batchSize: sched.batch_size,
              intervalMs: sched.interval_seconds * 1000,
              deferMs: sched.batch_interval_hours * 3600_000,
              mode: "auto",
              unfollowMethod: sched.unfollow_method,
              dailyCap: sched.daily_cap,
              humanJitter: sched.human_jitter,
              coffeeBreak: sched.coffee_break,
              rpc,
              controller: ctrl,
              onProgress: setUnfollowProgress
            });
          } catch {
            // Logged in storage
          } finally {
            unfollowCtrlRef.current = null;
            setUnfollowRunning(false);
            await reloadAll();
          }
        }
      }
    } finally {
      checkingAutoRef.current = false;
    }
  }, [reloadAll]);

  useEffect(() => {
    const timer = setInterval(() => void checkAutoAndRecovery(), 60_000);
    const onFocus = () => void checkAutoAndRecovery();
    window.addEventListener("focus", onFocus);

    const onRuntimeMsg = (msg: any) => {
      if (msg?.type === "XFC_CHECK_AUTO_UNFOLLOW") {
        void checkAutoAndRecovery();
      }
    };
    if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMsg);
    }
    void checkAutoAndRecovery();

    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
        chrome.runtime.onMessage.removeListener(onRuntimeMsg);
      }
    };
  }, [checkAutoAndRecovery]);

  const handleStartExport = async () => {
    const ctrl = new TaskController();
    exportCtrlRef.current = ctrl;
    setExportRunning(true);

    try {
      if (scheduler.export_method === "passive_scroll" && !manualCurl.trim()) {
        await runPassiveScrollExport({
          rpc,
          controller: ctrl,
          onProgress: setExportProgress
        });
        return;
      }

      let tpl = dataset.captured_template;
      if (manualCurl.trim()) {
        tpl = parseFollowingTemplateFromCurl(manualCurl.trim());
        await saveCapturedFollowingTemplate(tpl);
        setManualCurl("");
      }
      if (!tpl) {
        if (authInfo.screenName) {
          window.location.href = `https://x.com/${authInfo.screenName}/following`;
          return;
        }
        throw new Error("请先进入你的「正在关注」列表页以捕获接口，或选择上方的「零请求滚动采集」！");
      }

      await runFollowingExport({
        template: tpl,
        rpc,
        controller: ctrl,
        onProgress: setExportProgress
      });
    } catch (err: any) {
      setExportProgress({
        phase: "error",
        message: err?.message || String(err)
      });
    } finally {
      exportCtrlRef.current = null;
      setExportRunning(false);
      await reloadAll();
    }
  };

  const handleStartProbe = async () => {
    const ctrl = new TaskController();
    probeCtrlRef.current = ctrl;
    setProbeRunning(true);
    try {
      await runProfileProbe({
        sourceUserId: dataset.source_user_id,
        limit: probeAll ? 0 : probeLimit,
        intervalMs: probeDelay * 1000,
        concurrency: probeConcurrency,
        retryErrors: probeRetry,
        controller: ctrl,
        onProgress: setProbeProgress,
        fetcher: async (screenName) => {
          const resp: any = await chrome.runtime.sendMessage({
            type: "XFC_PROBE_PUBLIC_PROFILE",
            screenName
          });
          return resp || { status: 0 };
        }
      });
    } catch (err: any) {
      setProbeProgress({
        phase: "error",
        message: err?.message || String(err)
      });
    } finally {
      probeCtrlRef.current = null;
      setProbeRunning(false);
      await reloadAll();
    }
  };

  const openDashboard = () => {
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({ type: "XFC_OPEN_DASHBOARD" });
    }
  };

  const downloadCsv = () => {
    const csv = toCSV(dataset.accounts, dataset.source_user_id);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `x_following_pro_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const runnableQueue = queue.filter(
    (q) => !["success", "skipped_unknown", "skipped_unavailable"].includes(q.status)
  );
  const probedCount = dataset.accounts.filter((a) => Boolean(a.fetched_at)).length;
  const mutualCount = dataset.accounts.filter((a) => a.followed_by).length;
  const whitelistedCount = dataset.accounts.filter((a) => a.whitelisted).length;
  const hasTemplate = Boolean(dataset.captured_template);
  const autoActive =
    scheduler.mode === "auto" &&
    ["scheduled", "running"].includes(scheduler.auto_status);

  const quota = computeRolling24hQuota(dataset.accounts, scheduler.daily_cap);
  const posture = evaluateSafetyPosture({
    unfollowMethod: scheduler.unfollow_method,
    intervalSeconds: scheduler.interval_seconds,
    dailyCap: scheduler.daily_cap,
    humanJitter: scheduler.human_jitter
  });
  const effectiveNextCount = Math.min(
    scheduler.batch_size,
    runnableQueue.length,
    quota.remaining
  );

  const handleConfirmUnfollow = async () => {
    setConfirmModalOpen(false);
    const ctrl = new TaskController();
    unfollowCtrlRef.current = ctrl;
    setUnfollowRunning(true);

    try {
      if (scheduler.mode === "auto") {
        await saveSchedulerSettings(
          {
            mode: "auto",
            auto_status: "running",
            next_run_at: nowIso(),
            pause_reason: ""
          },
          dataset.source_user_id
        );
      }
      await runUnfollowBatch({
        sourceUserId: dataset.source_user_id,
        batchSize: scheduler.batch_size,
        intervalMs: scheduler.interval_seconds * 1000,
        deferMs: scheduler.batch_interval_hours * 3600_000,
        mode: scheduler.mode,
        unfollowMethod: scheduler.unfollow_method,
        dailyCap: scheduler.daily_cap,
        humanJitter: scheduler.human_jitter,
        coffeeBreak: scheduler.coffee_break,
        rpc,
        controller: ctrl,
        onProgress: setUnfollowProgress
      });
    } catch (err: any) {
      setUnfollowProgress({
        phase: "error",
        message: err?.message || String(err)
      });
    } finally {
      unfollowCtrlRef.current = null;
      setUnfollowRunning(false);
      await reloadAll();
    }
  };

  const handleStopUnfollowOrAuto = async () => {
    unfollowCtrlRef.current?.stop();
    if (autoActive && dataset.source_user_id) {
      await saveSchedulerSettings(
        {
          auto_status: "paused",
          next_run_at: "",
          pause_reason: "用户手动停止了自动执行计划"
        },
        dataset.source_user_id
      );
      await reloadAll();
    }
  };

  const quotaRatio = Math.min(100, Math.round((quota.usedLast24h / quota.dailyCap) * 100));

  return (
    <>
      {retracted ? (
        <button
          type="button"
          className="xfc-edge-tab"
          title="展开 X Follow Cleaner Pro"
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
            <span>🛡 X 取关助手 Pro</span>
            {runnableQueue.length > 0 ? (
              <span style={{ opacity: 0.85 }}>({runnableQueue.length})</span>
            ) : null}
          </button>
          <button
            type="button"
            className="xfc-retract-btn"
            title="收起至屏幕右侧边缘"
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
              <span>🛡 X Follow Cleaner Pro</span>
              <span className="xfc-badge">防封加固版</span>
            </div>
            <div className="xfc-header-actions">
              <button type="button" className="xfc-icon-btn" onClick={openDashboard}>
                全屏管理台 ↗
              </button>
              <button type="button" className="xfc-icon-btn" onClick={() => setOpen(false)}>
                关闭
              </button>
            </div>
          </header>

          <div className="xfc-body">
            {/* Anti-Ban Shield Status Bar */}
            <div className={`xfc-safety-shield ${posture.level === "low" ? "" : posture.level}`}>
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                <span>🛡 {posture.label}</span>
                <span>
                  24h 熔断阀：已用 {quota.usedLast24h} / {quota.dailyCap} 人
                </span>
              </div>
              <div className="xfc-quota-bar">
                <div
                  className={`xfc-quota-fill ${quota.exhausted ? "exhausted" : quotaRatio >= 75 ? "warn" : ""}`}
                  style={{ width: `${quotaRatio}%` }}
                />
              </div>
              <div style={{ opacity: 0.88 }}>{posture.tip}</div>
            </div>

            <div className="xfc-summary-bar">
              <div>
                <strong>已采集关注：</strong>
                {dataset.source_user_id ? (
                  <>
                    <strong>{dataset.accounts.length}</strong> 人 · 互关{" "}
                    <strong>{mutualCount}</strong> · 白名单 <strong>{whitelistedCount}</strong> ·
                    已探测 <strong>{probedCount}</strong>/{dataset.accounts.length}
                  </>
                ) : (
                  "进入「正在关注」页滑动或点击下方按钮即可采集"
                )}
              </div>
            </div>

            {/* Step 1: Export Following */}
            <section className="xfc-card">
              <h3 className="xfc-card-title">
                <span className="xfc-step-num">1</span>
                <span>导出关注列表（含互关/简介/头像）</span>
              </h3>

              <div className="xfc-pill-group">
                <label
                  className={`xfc-pill-choice ${scheduler.export_method === "passive_scroll" ? "active" : ""}`}
                >
                  <input
                    type="radio"
                    name="xfc-export-method"
                    checked={scheduler.export_method === "passive_scroll"}
                    disabled={exportRunning}
                    onChange={() =>
                      void patchScheduler({ export_method: "passive_scroll" as ExportMethod })
                    }
                  />
                  <span>🛡 零请求滚动采集（最稳）</span>
                </label>
                <label
                  className={`xfc-pill-choice ${scheduler.export_method === "graphql_api" ? "active" : ""}`}
                >
                  <input
                    type="radio"
                    name="xfc-export-method"
                    checked={scheduler.export_method === "graphql_api"}
                    disabled={exportRunning}
                    onChange={() =>
                      void patchScheduler({ export_method: "graphql_api" as ExportMethod })
                    }
                  />
                  <span>⚡ API 分页（快速）</span>
                </label>
              </div>

              <p className="xfc-note">
                {scheduler.export_method === "passive_scroll"
                  ? "你自己手滑页面也会自动静默入库；点击下方按钮将模拟真人缓慢浏览滚动，0 伪造接口请求。"
                  : hasTemplate
                    ? "已捕获 Following 接口模板，将按 1.8~3.6 秒随机间隔分页请求。"
                    : "需先打开一次你的「正在关注」页以自动捕获接口参数。"}
              </p>

              <div className="xfc-row">
                <button
                  type="button"
                  className="xfc-btn primary"
                  disabled={exportRunning}
                  onClick={handleStartExport}
                >
                  {exportRunning
                    ? "正在采集中…"
                    : scheduler.export_method === "passive_scroll"
                      ? "启动拟人平滑滚动采集"
                      : "开始 API 分页导出"}
                </button>
                {exportRunning ? (
                  <button
                    type="button"
                    className="xfc-btn"
                    onClick={() => exportCtrlRef.current?.stop()}
                  >
                    暂停
                  </button>
                ) : null}
              </div>

              {scheduler.export_method === "graphql_api" ? (
                <details className="xfc-details">
                  <summary>备用兜底：手动粘贴 Following cURL</summary>
                  <textarea
                    className="xfc-textarea"
                    value={manualCurl}
                    onChange={(e) => setManualCurl(e.target.value)}
                    placeholder="仅在自动捕获未生效时粘贴 Copy as cURL (bash)"
                  />
                </details>
              ) : null}

              {exportProgress ? (
                <div className="xfc-progress">
                  <div className="xfc-progress-track">
                    <div
                      className={`xfc-progress-fill ${exportProgress.phase === "complete" ? "complete" : exportProgress.phase === "error" ? "error" : ""}`}
                      style={{ width: exportProgress.phase === "complete" ? "100%" : "60%" }}
                    />
                  </div>
                  <span className="xfc-progress-text">{exportProgress.message}</span>
                </div>
              ) : null}
            </section>

            {/* Step 2: Anonymous Probe */}
            <section className="xfc-card">
              <h3 className="xfc-card-title">
                <span className="xfc-step-num">2</span>
                <span>免 Cookie 匿名探测活跃度（零账号风险）</span>
              </h3>
              <div className="xfc-row">
                <label className="xfc-field">
                  <span>本次数量</span>
                  <input
                    type="number"
                    min={1}
                    disabled={probeAll || probeRunning}
                    value={probeLimit}
                    onChange={(e) => setProbeLimit(Number(e.target.value) || 50)}
                  />
                </label>
                <label className="xfc-field">
                  <span>间隔(秒)</span>
                  <input
                    type="number"
                    min={1}
                    step={0.5}
                    disabled={probeRunning}
                    value={probeDelay}
                    onChange={(e) => setProbeDelay(Math.max(1, Number(e.target.value) || 1.5))}
                  />
                </label>
                <label className="xfc-field">
                  <span>并发(1-8)</span>
                  <input
                    type="number"
                    min={1}
                    max={8}
                    disabled={probeRunning}
                    value={probeConcurrency}
                    onChange={(e) =>
                      setProbeConcurrency(Math.min(8, Math.max(1, Number(e.target.value) || 5)))
                    }
                  />
                </label>
              </div>
              <div className="xfc-row">
                <label className="xfc-check">
                  <input
                    type="checkbox"
                    checked={probeAll}
                    onChange={(e) => setProbeAll(e.target.checked)}
                  />
                  <span>探测全部剩余</span>
                </label>
                <label className="xfc-check">
                  <input
                    type="checkbox"
                    checked={probeRetry}
                    onChange={(e) => setProbeRetry(e.target.checked)}
                  />
                  <span>重试异常项</span>
                </label>
              </div>
              <div className="xfc-row">
                <button
                  type="button"
                  className="xfc-btn primary"
                  disabled={probeRunning || dataset.accounts.length === 0}
                  onClick={handleStartProbe}
                >
                  {probeRunning ? "正在匿名探测…" : "开始探测活跃时间"}
                </button>
                {probeRunning ? (
                  <button
                    type="button"
                    className="xfc-btn"
                    onClick={() => probeCtrlRef.current?.stop()}
                  >
                    停止
                  </button>
                ) : null}
              </div>
              {probeProgress ? (
                <div className="xfc-progress">
                  <div className="xfc-progress-track">
                    <div
                      className={`xfc-progress-fill ${probeProgress.phase === "complete" ? "complete" : probeProgress.phase === "error" ? "error" : ""}`}
                      style={{
                        width:
                          probeProgress.total && probeProgress.current != null
                            ? `${Math.min(100, Math.round((probeProgress.current / probeProgress.total) * 100))}%`
                            : "50%"
                      }}
                    />
                  </div>
                  <span className="xfc-progress-text">{probeProgress.message}</span>
                </div>
              ) : null}
            </section>

            {/* Step 3: Workspace */}
            <section className="xfc-card">
              <h3 className="xfc-card-title">
                <span className="xfc-step-num">3</span>
                <span>智能筛选、互关白名单与 AI 分类</span>
              </h3>
              <div className="xfc-row">
                <button type="button" className="xfc-btn accent" onClick={openDashboard}>
                  打开全屏智能管理台 ↗
                </button>
                <button
                  type="button"
                  className="xfc-btn"
                  disabled={dataset.accounts.length === 0}
                  onClick={downloadCsv}
                >
                  备份 CSV
                </button>
              </div>
            </section>

            {/* Step 4: Anti-Ban Hardened Unfollow */}
            <section className="xfc-card">
              <h3 className="xfc-card-title">
                <span className="xfc-step-num">4</span>
                <span>防封分批取关（待取关队列：{runnableQueue.length} 人）</span>
              </h3>

              {/* Unfollow Execution Method */}
              <div className="xfc-pill-group">
                <label
                  className={`xfc-pill-choice ${scheduler.unfollow_method === "dom_click" ? "active" : ""}`}
                >
                  <input
                    type="radio"
                    name="xfc-unfollow-method"
                    checked={scheduler.unfollow_method === "dom_click"}
                    disabled={unfollowRunning}
                    onChange={() =>
                      void patchScheduler({
                        unfollow_method: "dom_click" as UnfollowExecutionMethod
                      })
                    }
                  />
                  <span>🔒 原生 DOM 点击（推荐）</span>
                </label>
                <label
                  className={`xfc-pill-choice ${scheduler.unfollow_method === "rest_api" ? "active" : ""}`}
                >
                  <input
                    type="radio"
                    name="xfc-unfollow-method"
                    checked={scheduler.unfollow_method === "rest_api"}
                    disabled={unfollowRunning}
                    onChange={() =>
                      void patchScheduler({
                        unfollow_method: "rest_api" as UnfollowExecutionMethod
                      })
                    }
                  />
                  <span>⚡ REST 接口模式</span>
                </label>
              </div>

              <div className="xfc-mode-switch">
                <label className="xfc-check">
                  <input
                    type="radio"
                    name="xfc-mode"
                    checked={scheduler.mode === "manual"}
                    disabled={unfollowRunning || autoActive}
                    onChange={() =>
                      void patchScheduler({ mode: "manual", auto_status: "manual" })
                    }
                  />
                  <span>手动逐批确认</span>
                </label>
                <label className="xfc-check">
                  <input
                    type="radio"
                    name="xfc-mode"
                    checked={scheduler.mode === "auto"}
                    disabled={unfollowRunning || autoActive}
                    onChange={() =>
                      void patchScheduler({ mode: "auto", auto_status: "paused" })
                    }
                  />
                  <span>定时自动分批</span>
                </label>
              </div>

              <div className="xfc-row">
                <label className="xfc-field">
                  <span>每批人数</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    disabled={unfollowRunning}
                    value={scheduler.batch_size}
                    onChange={(e) =>
                      void patchScheduler({ batch_size: Number(e.target.value) || 8 })
                    }
                  />
                </label>
                <label className="xfc-field">
                  <span>基准间隔(秒)</span>
                  <input
                    type="number"
                    min={3}
                    disabled={unfollowRunning}
                    value={scheduler.interval_seconds}
                    onChange={(e) =>
                      void patchScheduler({ interval_seconds: Number(e.target.value) || 12 })
                    }
                  />
                </label>
                <label className="xfc-field">
                  <span>24h 熔断上限</span>
                  <input
                    type="number"
                    min={5}
                    max={100}
                    disabled={unfollowRunning}
                    value={scheduler.daily_cap}
                    onChange={(e) =>
                      void patchScheduler({ daily_cap: Number(e.target.value) || 30 })
                    }
                  />
                </label>
                {scheduler.mode === "auto" ? (
                  <label className="xfc-field">
                    <span>批间隔(小时)</span>
                    <input
                      type="number"
                      min={1}
                      disabled={unfollowRunning}
                      value={scheduler.batch_interval_hours}
                      onChange={(e) =>
                        void patchScheduler({
                          batch_interval_hours: Number(e.target.value) || 8
                        })
                      }
                    />
                  </label>
                ) : null}
              </div>

              <div className="xfc-row">
                <label className="xfc-check">
                  <input
                    type="checkbox"
                    disabled={unfollowRunning}
                    checked={scheduler.human_jitter}
                    onChange={(e) =>
                      void patchScheduler({ human_jitter: e.target.checked })
                    }
                  />
                  <span>拟人随机抖动 ({Math.round(scheduler.interval_seconds * 0.85)}~{Math.round(scheduler.interval_seconds * 1.9)}s)</span>
                </label>
                <label className="xfc-check">
                  <input
                    type="checkbox"
                    disabled={unfollowRunning}
                    checked={scheduler.coffee_break}
                    onChange={(e) =>
                      void patchScheduler({ coffee_break: e.target.checked })
                    }
                  />
                  <span>每 5~7 人自动停顿休息</span>
                </label>
              </div>

              {quota.exhausted ? (
                <p className="xfc-note" style={{ color: "#dc2626", fontWeight: 700 }}>
                  🛡 已达 24h 安全熔断上限 ({quota.usedLast24h}/{quota.dailyCap} 人)，预计{" "}
                  {quota.nextSlotFreeAt
                    ? new Date(quota.nextSlotFreeAt).toLocaleTimeString()
                    : "稍后"}{" "}
                  释放新名额。
                </p>
              ) : autoActive && scheduler.next_run_at ? (
                <p className="xfc-note" style={{ color: "#0369a1", fontWeight: 600 }}>
                  ⏰ 自动计划护航中 · 下一批预计：{new Date(scheduler.next_run_at).toLocaleString()}
                </p>
              ) : null}

              <div className="xfc-row">
                {unfollowRunning || autoActive ? (
                  <button
                    type="button"
                    className="xfc-btn danger"
                    onClick={handleStopUnfollowOrAuto}
                  >
                    {autoActive ? "停止自动执行计划" : "停止当前批次"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="xfc-btn danger"
                    disabled={runnableQueue.length === 0 || quota.exhausted}
                    onClick={() => setConfirmModalOpen(true)}
                  >
                    {quota.exhausted
                      ? "今日 24h 安全额度已满（保护中）"
                      : scheduler.mode === "auto"
                        ? "确认并开启防封自动取关"
                        : `安全执行本批（${effectiveNextCount} 人）`}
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
                </div>
              ) : null}
            </section>

            {/* Recent Logs */}
            <div className="xfc-log-box">
              {logs.length > 0
                ? logs
                    .slice(-25)
                    .map(
                      (l) =>
                        `[${new Date(l.at).toLocaleTimeString()}][${l.scope}] ${l.message}`
                    )
                    .join("\n")
                : "[XFC Pro 防封护航] 就绪。默认启用零请求滚动采集 + 原生按钮拟人点击 + 24h 熔断阀。"}
            </div>
          </div>
        </aside>
      ) : null}

      {confirmModalOpen ? (
        <div className="xfc-modal-backdrop">
          <div className="xfc-modal">
            <h4>确认执行安全分批取关</h4>
            <p className="xfc-note">
              执行方式：
              <strong>
                {scheduler.unfollow_method === "dom_click"
                  ? "🔒 真·原生 DOM 拟人点击（需保持当前标签页在前台）"
                  : "⚡ REST 接口调用"}
              </strong>
              <br />
              本批人数：<strong>{effectiveNextCount} 人</strong>（24h 剩余安全额度：{quota.remaining}/
              {quota.dailyCap} 人）
            </p>
            <ol className="xfc-modal-list">
              {runnableQueue.slice(0, effectiveNextCount).slice(0, 8).map((item) => (
                <li key={item.account_id}>@{item.screen_name}</li>
              ))}
              {effectiveNextCount > 8 ? <li>…以及本批其余 {effectiveNextCount - 8} 人</li> : null}
            </ol>
            {authInfo.loggedUserId &&
            dataset.source_user_id &&
            authInfo.loggedUserId !== dataset.source_user_id ? (
              <p className="xfc-note" style={{ color: "#dc2626", fontWeight: 700 }}>
                ⚠ 当前登录 X 账号与队列所属账号不一致，已拦截执行！
              </p>
            ) : (
              <p className="xfc-note">
                ✓ 已通过 twid 登录身份核验 · 白名单硬锁与拟人随机停顿已开启。
              </p>
            )}
            <div className="xfc-row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
              <button
                type="button"
                className="xfc-btn"
                onClick={() => setConfirmModalOpen(false)}
              >
                返回检查
              </button>
              <button
                type="button"
                className="xfc-btn danger"
                disabled={
                  effectiveNextCount <= 0 ||
                  Boolean(
                    authInfo.loggedUserId &&
                      dataset.source_user_id &&
                      authInfo.loggedUserId !== dataset.source_user_id
                  )
                }
                onClick={handleConfirmUnfollow}
              >
                确认安全取关
              </button>
            </div>
          </div>
        </div>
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
