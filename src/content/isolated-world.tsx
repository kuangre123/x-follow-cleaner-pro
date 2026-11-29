import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import panelStyles from "./panel-shadow.css?inline";
import type {
  DatasetSnapshot,
  ExportMethod,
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
  loadSchedulerSettings,
  loadUnfollowQueue,
  saveCapturedFollowingTemplate,
  saveSchedulerSettings,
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
  runProfileProbe,
  runUnfollowBatch,
  TaskController
} from "../shared/engines";
import { isAccountChecked, MAX_PROBE_BATCH_SIZE } from "../shared/smart-rules";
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
        reject(new Error(`页面响应超时 (${action})，请保持当前 X 标签页在前台可见。`));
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

type PanelStep = 1 | 2 | 3 | 4;

function FloatingPanelApp() {
  const [open, setOpen] = useState(false);
  const [retracted, setRetracted] = useState(false);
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
    let q: UnfollowQueueItem[] = [];
    if (activeUid) {
      const [loadedQueue, sched] = await Promise.all([
        loadUnfollowQueue(activeUid),
        loadSchedulerSettings(activeUid)
      ]);
      q = loadedQueue;
      setQueue(loadedQueue);
      setScheduler(sched);
    }
    if (!stepInitRef.current && ds.accounts.length > 0) {
      stepInitRef.current = true;
      const runnable = q.filter(
        (item) => !["success", "skipped_unknown", "skipped_unavailable"].includes(item.status)
      );
      const unchecked = ds.accounts.filter((a) => !isAccountChecked(a)).length;
      if (runnable.length > 0) setStep(4);
      else if (unchecked > 0) setStep(2);
      else setStep(3);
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
            `已同步 ${users.length} 个关注账号并自动完成领域分类。`,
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
          // Logged in engine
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
            // Logged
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
      if (msg?.type === "XFC_CHECK_AUTO_UNFOLLOW") void checkAutoAndRecovery();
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
      if (scheduler.export_method === "passive_scroll") {
        await runPassiveScrollExport({
          rpc,
          controller: ctrl,
          onProgress: setExportProgress
        });
        return;
      }
      if (!dataset.captured_template) {
        throw new Error("请先打开「正在关注」页自动捕获接口，或切回「零请求平滑滚动」。");
      }
      await runFollowingExport({
        template: dataset.captured_template,
        rpc,
        controller: ctrl,
        onProgress: setExportProgress
      });
    } catch (err: any) {
      setExportProgress({ phase: "error", message: err?.message || String(err) });
    } finally {
      exportCtrlRef.current = null;
      setExportRunning(false);
      await reloadAll();
    }
  };

  const handleStartProbe200 = async () => {
    const ctrl = new TaskController();
    probeCtrlRef.current = ctrl;
    setProbeRunning(true);
    try {
      await runProfileProbe({
        sourceUserId: dataset.source_user_id,
        limit: MAX_PROBE_BATCH_SIZE, // Strictly capped at 200 per click!
        intervalMs: 1200,
        concurrency: 5,
        retryErrors: false,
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
      setProbeProgress({ phase: "error", message: err?.message || String(err) });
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

  const runnableQueue = queue.filter(
    (q) => !["success", "skipped_unknown", "skipped_unavailable"].includes(q.status)
  );
  const totalCount = dataset.accounts.length;
  const checkedCount = dataset.accounts.filter((a) => isAccountChecked(a)).length;
  const uncheckedCount = Math.max(0, totalCount - checkedCount);
  const whitelistedCount = dataset.accounts.filter((a) => a.whitelisted).length;
  const autoActive =
    scheduler.mode === "auto" &&
    ["scheduled", "running"].includes(scheduler.auto_status);

  const quota = computeRolling24hQuota(dataset.accounts, scheduler.daily_cap);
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
      setUnfollowProgress({ phase: "error", message: err?.message || String(err) });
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
          pause_reason: "用户手动停止了自动计划"
        },
        dataset.source_user_id
      );
      await reloadAll();
    }
  };

  return (
    <>
      {retracted ? (
        <button
          type="button"
          className="xfc-edge-tab"
          title="展开 X 取关助手 Pro"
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
            <span>🛡 X 取关向导</span>
            {runnableQueue.length > 0 ? (
              <span style={{ opacity: 0.85 }}>({runnableQueue.length})</span>
            ) : null}
          </button>
          <button
            type="button"
            className="xfc-retract-btn"
            title="收起至边缘"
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
              <span>🛡 X 取关向导 Pro</span>
              <span className="xfc-badge">四步引导版</span>
            </div>
            <div className="xfc-header-actions">
              <button type="button" className="xfc-icon-btn" onClick={() => setOpen(false)}>
                关闭
              </button>
            </div>
          </header>

          <div className="xfc-body">
            {/* Clean 4-Step Wizard Tabs */}
            <div className="xfc-stepper">
              <button
                type="button"
                className={`xfc-step-tab ${step === 1 ? "active" : totalCount > 0 ? "done" : ""}`}
                onClick={() => setStep(1)}
              >
                ① 采集
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 2 ? "active" : totalCount > 0 && uncheckedCount === 0 ? "done" : ""}`}
                onClick={() => setStep(2)}
              >
                ② 检测
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 3 ? "active" : runnableQueue.length > 0 ? "done" : ""}`}
                onClick={() => setStep(3)}
              >
                ③ 挑选
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 4 ? "active" : ""}`}
                onClick={() => setStep(4)}
              >
                ④ 取关
              </button>
            </div>

            {/* STEP 1 */}
            {step === 1 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">1</span>
                  <span>第一步：采集关注名单</span>
                </h3>
                <p className="xfc-note" style={{ marginBottom: 8 }}>
                  当前已同步 <strong>{totalCount}</strong> 人。点击下方按钮自动平滑滚动你的关注列表并完成 12 大领域归类。
                </p>
                <div className="xfc-row">
                  <button
                    type="button"
                    className="xfc-btn primary"
                    disabled={exportRunning}
                    onClick={handleStartExport}
                  >
                    {exportRunning ? "正在平滑滚动采集中…" : "启动自动滚动采集"}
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

                {exportProgress ? (
                  <div className="xfc-progress">
                    <span className="xfc-progress-text">{exportProgress.message}</span>
                  </div>
                ) : null}

                <details className="xfc-details">
                  <summary>高级采集方式</summary>
                  <div className="xfc-pill-group">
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
                      <span>零请求滚动（防封）</span>
                    </label>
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
                      <span>API 快速翻页</span>
                    </label>
                  </div>
                </details>

                {totalCount > 0 ? (
                  <div className="xfc-wizard-nav">
                    <span className="xfc-note">已有 {totalCount} 人数据</span>
                    <button
                      type="button"
                      className="xfc-btn accent"
                      onClick={() => setStep(2)}
                    >
                      下一步：检测活跃度 →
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
                  <span>第二步：检测发推活跃度（每次≤200人）</span>
                </h3>
                <div className="xfc-safety-shield" style={{ marginBottom: 8 }}>
                  <div>
                    ✓ <strong>已检测锁定：{checkedCount} 人</strong>（下次自动跳过不重测）
                  </div>
                  <div>
                    ⏳ <strong>待检测剩余：{uncheckedCount} 人</strong>
                  </div>
                </div>

                <div className="xfc-row">
                  {probeRunning ? (
                    <button
                      type="button"
                      className="xfc-btn"
                      onClick={() => probeCtrlRef.current?.stop()}
                    >
                      暂停（已测标记自动保存）
                    </button>
                  ) : uncheckedCount > 0 ? (
                    <button
                      type="button"
                      className="xfc-btn primary"
                      disabled={totalCount === 0}
                      onClick={handleStartProbe200}
                    >
                      检测下一批（最多 {Math.min(MAX_PROBE_BATCH_SIZE, uncheckedCount)} 人）
                    </button>
                  ) : (
                    <span className="xfc-note" style={{ color: "#059669", fontWeight: 700 }}>
                      🎉 全部 {checkedCount} 人均已打上「已检测」标记！
                    </span>
                  )}
                </div>

                {probeProgress ? (
                  <div className="xfc-progress">
                    <div className="xfc-progress-track">
                      <div
                        className="xfc-progress-fill"
                        style={{
                          width:
                            totalCount > 0
                              ? `${Math.min(100, Math.round((checkedCount / totalCount) * 100))}%`
                              : "0%"
                        }}
                      />
                    </div>
                    <span className="xfc-progress-text">{probeProgress.message}</span>
                  </div>
                ) : null}

                <div className="xfc-wizard-nav">
                  <button type="button" className="xfc-btn" onClick={() => setStep(1)}>
                    ← 上一步
                  </button>
                  <button type="button" className="xfc-btn accent" onClick={() => setStep(3)}>
                    下一步：挑选要取关的人 →
                  </button>
                </div>
              </section>
            ) : null}

            {/* STEP 3 */}
            {step === 3 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">3</span>
                  <span>第三步：按分类挑选要取关的账号</span>
                </h3>
                <p className="xfc-note" style={{ marginBottom: 10 }}>
                  在大屏向导页按 <strong>Web3 / 编程 / 创作者 / 投资 / 金融 / 八卦</strong> 等分类或智能规则一键勾选（当前已选{" "}
                  <strong>{runnableQueue.length}</strong> 人待取关，白名单保护{" "}
                  <strong>{whitelistedCount}</strong> 人）。
                </p>
                <div className="xfc-row">
                  <button type="button" className="xfc-btn accent" onClick={openDashboard}>
                    打开全屏筛选向导页 ↗
                  </button>
                </div>

                <div className="xfc-wizard-nav">
                  <button type="button" className="xfc-btn" onClick={() => setStep(2)}>
                    ← 上一步
                  </button>
                  <button type="button" className="xfc-btn primary" onClick={() => setStep(4)}>
                    下一步：执行取关 ({runnableQueue.length}) →
                  </button>
                </div>
              </section>
            ) : null}

            {/* STEP 4 */}
            {step === 4 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">4</span>
                  <span>第四步：安全分批执行取关</span>
                </h3>

                <div className="xfc-safety-shield" style={{ marginBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                    <span>待取关：{runnableQueue.length} 人</span>
                    <span>
                      24h 安全额度：{quota.usedLast24h} / {quota.dailyCap} 人
                    </span>
                  </div>
                  <div style={{ opacity: 0.85 }}>
                    默认采用「原生按钮拟人点击 + 随机停顿」，防封护航已开启。
                  </div>
                </div>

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
                        ? "今日 24h 安全额度已满（明日继续）"
                        : `开始安全取关本批（${effectiveNextCount} 人）`}
                    </button>
                  )}
                </div>

                {unfollowProgress ? (
                  <div className="xfc-progress">
                    <span className="xfc-progress-text">{unfollowProgress.message}</span>
                  </div>
                ) : null}

                <details className="xfc-details">
                  <summary>高级防封参数设置（已配好默认安全值）</summary>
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
                      <span>间隔(秒)</span>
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
                      <span>24h 上限</span>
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
                  </div>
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
                      <span>🔒 原生拟人点击</span>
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
                      <span>⚡ 接口模式</span>
                    </label>
                  </div>
                </details>

                <div className="xfc-wizard-nav">
                  <button type="button" className="xfc-btn" onClick={() => setStep(3)}>
                    ← 返回调整名单
                  </button>
                </div>
              </section>
            ) : null}
          </div>
        </aside>
      ) : null}

      {confirmModalOpen ? (
        <div className="xfc-modal-backdrop">
          <div className="xfc-modal">
            <h4>确认执行本批安全取关</h4>
            <p className="xfc-note">
              即将取关 <strong>{effectiveNextCount} 人</strong>（24h 剩余额度：{quota.remaining}/
              {quota.dailyCap} 人，请保持当前页面在前台）：
            </p>
            <ol className="xfc-modal-list">
              {runnableQueue.slice(0, effectiveNextCount).slice(0, 8).map((item) => (
                <li key={item.account_id}>@{item.screen_name}</li>
              ))}
              {effectiveNextCount > 8 ? <li>…以及其余 {effectiveNextCount - 8} 人</li> : null}
            </ol>
            <div className="xfc-row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
              <button
                type="button"
                className="xfc-btn"
                onClick={() => setConfirmModalOpen(false)}
              >
                取消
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
                确认开始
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
