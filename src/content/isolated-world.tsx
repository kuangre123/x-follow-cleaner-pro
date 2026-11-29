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
  consumeAutoStartUnfollow,
  createEmptyDataset,
  DEFAULT_SCHEDULER_SETTINGS,
  getStorageAdapter,
  loadBatchCheckpoint,
  loadDataset,
  loadSchedulerSettings,
  loadUnfollowQueue,
  resetFollowingProgress,
  saveCapturedFollowingTemplate,
  saveSchedulerSettings,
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

type PanelStep = 1 | 2 | 3;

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
  const [unfollowRunning, setUnfollowRunning] = useState(false);

  const [exportProgress, setExportProgress] = useState<ProgressUpdate | null>(null);
  const [unfollowProgress, setUnfollowProgress] = useState<ProgressUpdate | null>(null);

  const exportCtrlRef = useRef<TaskController | null>(null);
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
      setStep(runnable.length > 0 ? 3 : 2);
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

  // Core helper to immediately start unfollow batch (used both by button AND by Dashboard jump auto-start!)
  const launchUnfollowBatchNow = useCallback(
    async (explicitSourceId?: string) => {
      if (unfollowCtrlRef.current) return;
      const ds = await loadDataset(explicitSourceId);
      if (!ds.source_user_id) return;
      const sched = await loadSchedulerSettings(ds.source_user_id);

      setRetracted(false);
      setOpen(true);
      setStep(3);

      const ctrl = new TaskController();
      unfollowCtrlRef.current = ctrl;
      setUnfollowRunning(true);

      try {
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
          onProgress: setUnfollowProgress
        });
      } catch (err: any) {
        setUnfollowProgress({ phase: "error", message: err?.message || String(err) });
      } finally {
        unfollowCtrlRef.current = null;
        setUnfollowRunning(false);
        await reloadAll();
      }
    },
    [reloadAll]
  );

  // Check if user just jumped here from Dashboard ("前往 X 并自动开始取消关注")
  const checkDashboardAutoStartTrigger = useCallback(async () => {
    if (unfollowCtrlRef.current) return;
    const trigger = await consumeAutoStartUnfollow();
    if (!trigger) return;
    // Give X SPA ~900ms to finish rendering auth/DOM if this tab just opened
    setTimeout(() => {
      void launchUnfollowBatchNow(trigger.source_user_id);
    }, 900);
  }, [launchUnfollowBatchNow]);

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
        const rawUrl = String(payload?.url || "");
        const tpl = parseFollowingTemplateFromRequest(
          rawUrl,
          payload?.headers || {},
          "auto_hook"
        );
        if (!tpl) return;

        // Check whether X's request carried a pagination cursor or was just a fresh Page-1 load
        let requestHadCursor = false;
        try {
          const u = new URL(rawUrl, window.location.origin);
          const vars = JSON.parse(u.searchParams.get("variables") || "{}");
          requestHadCursor = Boolean(vars.cursor);
        } catch {
          requestHadCursor = false;
        }

        const users = extractUsersFromFollowingPayload(payload?.payload);
        const cursor = extractBottomCursor(payload?.payload);
        if (users.length > 0) {
          const endReached = !cursor || cursor.startsWith("0|");
          await upsertBaseAccounts(tpl.source_user_id, users, {
            captured_template: tpl,
            following_cursor: endReached ? "" : cursor,
            completed_following: endReached ? true : undefined,
            // Never let a Page-1 reload overwrite an already-saved deep cursor at e.g. #250!
            preserveExistingCursor: !requestHadCursor
          });
          await reloadAll();
        }
      }
    };

    window.addEventListener("message", onWindowMessage);
    const unsubStorage = getStorageAdapter().subscribe((changedKeys) => {
      void reloadAll();
      if (changedKeys.includes(STORAGE_KEYS.AUTO_START_TRIGGER)) {
        void checkDashboardAutoStartTrigger();
      }
    });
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
          // Logged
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
          void launchUnfollowBatchNow(ds.source_user_id);
        }
      }
    } finally {
      checkingAutoRef.current = false;
    }
  }, [reloadAll, launchUnfollowBatchNow]);

  useEffect(() => {
    const timer = setInterval(() => void checkAutoAndRecovery(), 60_000);
    const onFocus = () => void checkAutoAndRecovery();
    window.addEventListener("focus", onFocus);
    const onRuntimeMsg = (msg: any) => {
      if (msg?.type === "XFC_CHECK_AUTO_UNFOLLOW") void checkAutoAndRecovery();
      if (msg?.type === "XFC_AUTO_START_UNFOLLOW_NOW") {
        void consumeAutoStartUnfollow().then(() => {
          void launchUnfollowBatchNow(msg.sourceUserId);
        });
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
  }, [checkAutoAndRecovery, launchUnfollowBatchNow]);

  const handleStartExport = async (forceRestart = false) => {
    const ctrl = new TaskController();
    exportCtrlRef.current = ctrl;
    setExportRunning(true);
    try {
      if (forceRestart && dataset.source_user_id) {
        await resetFollowingProgress(dataset.source_user_id);
      }

      if (scheduler.export_method === "passive_scroll") {
        await runPassiveScrollExport({
          rpc,
          controller: ctrl,
          onProgress: setExportProgress
        });
        return;
      }

      let tpl = (await loadDataset()).captured_template;

      // If no template captured yet, navigate to /following once to auto-capture it seamlessly!
      if (!tpl) {
        setExportProgress({
          phase: "request",
          message: "正在进入「正在关注」列表自动捕获接口参数，请稍候 2 秒…"
        });
        if (rpc.passiveScrollStep) {
          await rpc.passiveScrollStep({ screenName: authInfo.screenName });
        }
        const waitDeadline = Date.now() + 6_500;
        while (Date.now() < waitDeadline && !ctrl.stopRequested) {
          await new Promise((r) => setTimeout(r, 400));
          tpl = (await loadDataset()).captured_template;
          if (tpl) break;
        }
      }

      if (!tpl) {
        throw new Error("请先进入你的 X「正在关注 (Following)」列表页并向下轻滑一下以激活采集！");
      }

      await runFollowingExport({
        template: tpl,
        rpc,
        controller: ctrl,
        forceRestart,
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

  const openDashboard = () => {
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({ type: "XFC_OPEN_DASHBOARD" });
    }
  };

  const runnableQueue = queue.filter(
    (q) => !["success", "skipped_unknown", "skipped_unavailable"].includes(q.status)
  );
  const totalCount = dataset.accounts.length;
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
          title="展开 X 取关向导"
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
              <span className="xfc-badge">三步极简版</span>
            </div>
            <div className="xfc-header-actions">
              <button type="button" className="xfc-icon-btn" onClick={() => setOpen(false)}>
                关闭
              </button>
            </div>
          </header>

          <div className="xfc-body">
            {/* Clean 3-Step Wizard Tabs */}
            <div className="xfc-stepper">
              <button
                type="button"
                className={`xfc-step-tab ${step === 1 ? "active" : totalCount > 0 ? "done" : ""}`}
                onClick={() => setStep(1)}
              >
                ① 采集名单
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 2 ? "active" : runnableQueue.length > 0 ? "done" : ""}`}
                onClick={() => {
                  setStep(2);
                  openDashboard();
                }}
              >
                ② 打开筛选页 ↗
              </button>
              <button
                type="button"
                className={`xfc-step-tab ${step === 3 ? "active" : ""}`}
                onClick={() => setStep(3)}
              >
                ③ 自动取关
              </button>
            </div>

            {/* STEP 1 */}
            {step === 1 ? (
              <section className="xfc-card">
                <h3 className="xfc-card-title">
                  <span className="xfc-step-num">1</span>
                  <span>第一步：断点续传采集关注名单</span>
                </h3>
                <p className="xfc-note" style={{ marginBottom: 8 }}>
                  {dataset.completed_following && totalCount > 0 ? (
                    <>
                      ✅ <strong>全部 {totalCount} 位关注已采集完成！</strong>
                    </>
                  ) : totalCount > 0 && dataset.following_cursor ? (
                    <>
                      📍 <strong>已锁定断点进度（已存 {totalCount} 人）</strong>：点下方继续将直接从第{" "}
                      {totalCount + 1} 人往后拉取，<strong>不会重扫前 {totalCount} 人</strong>。
                    </>
                  ) : (
                    <>
                      当前已存 <strong>{totalCount}</strong> 人。点击下方按钮按游标分页快速拉取并自动完成 12 大领域归类。
                    </>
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
                      ? "正在从断点拉取中…"
                      : dataset.completed_following && totalCount > 0
                        ? "重新从头同步最新名单"
                        : totalCount > 0 && dataset.following_cursor
                          ? `继续断点采集（跳过前 ${totalCount} 人）`
                          : "开始采集关注名单"}
                  </button>
                  {exportRunning ? (
                    <button
                      type="button"
                      className="xfc-btn"
                      onClick={() => exportCtrlRef.current?.stop()}
                    >
                      暂停（保存当前断点）
                    </button>
                  ) : totalCount > 0 && dataset.following_cursor && !dataset.completed_following ? (
                    <button
                      type="button"
                      className="xfc-btn"
                      onClick={() => void handleStartExport(true)}
                    >
                      从头重采
                    </button>
                  ) : null}
                </div>

                {exportProgress ? (
                  <div className="xfc-progress">
                    <span className="xfc-progress-text">{exportProgress.message}</span>
                  </div>
                ) : null}

                <details className="xfc-details">
                  <summary>切换采集方式</summary>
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
                      <span>📍 游标断点续采（推荐）</span>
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
                      <span>模拟网页滚轮</span>
                    </label>
                  </div>
                </details>

                {totalCount > 0 ? (
                  <div className="xfc-wizard-nav">
                    <span className="xfc-note">已同步 {totalCount} 人</span>
                    <button
                      type="button"
                      className="xfc-btn accent"
                      onClick={openDashboard}
                    >
                      下一步：打开分类挑选页 ↗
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
                  <span>第二步：在全屏筛选页勾选要取关的人</span>
                </h3>
                <p className="xfc-note" style={{ marginBottom: 10 }}>
                  已为你打开全屏筛选向导页！请在筛选页按 <strong>Web3 / 编程 / 创作者 / 投资 / 金融 / 八卦</strong> 等分类勾选，再点底部的「前往 X 自动取消关注」即可自动开跑。
                </p>
                <div className="xfc-row">
                  <button type="button" className="xfc-btn accent" onClick={openDashboard}>
                    重新打开全屏筛选向导页 ↗
                  </button>
                </div>

                {runnableQueue.length > 0 ? (
                  <div className="xfc-wizard-nav">
                    <span className="xfc-note">已选定 {runnableQueue.length} 人待取关</span>
                    <button
                      type="button"
                      className="xfc-btn danger"
                      onClick={() => void launchUnfollowBatchNow()}
                    >
                      立即开始自动取关 ({runnableQueue.length}人) →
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
                  <span>第三步：自动分批取消关注</span>
                </h3>

                <div className="xfc-safety-shield" style={{ marginBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                    <span>待取关：{runnableQueue.length} 人</span>
                    <span>
                      24h 安全额度：{quota.usedLast24h} / {quota.dailyCap} 人
                    </span>
                  </div>
                  <div style={{ opacity: 0.85 }}>
                    每人间隔约 {scheduler.interval_seconds} 秒 · 请保持当前 X 页面在前台。
                  </div>
                </div>

                <div className="xfc-row">
                  {unfollowRunning || autoActive ? (
                    <button
                      type="button"
                      className="xfc-btn danger"
                      onClick={handleStopUnfollowOrAuto}
                    >
                      {autoActive ? "停止自动执行计划" : "暂停当前取消关注"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="xfc-btn danger"
                      disabled={runnableQueue.length === 0 || quota.exhausted}
                      onClick={() => void launchUnfollowBatchNow()}
                    >
                      {quota.exhausted
                        ? "今日 24h 安全额度已满（明日继续）"
                        : `立即开始取消关注（本批 ${effectiveNextCount} 人）`}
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

                <details className="xfc-details">
                  <summary>调节取关速度与单批人数（当前间隔 {scheduler.interval_seconds} 秒）</summary>
                  <div className="xfc-row">
                    <label className="xfc-field">
                      <span>每批人数</span>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        disabled={unfollowRunning}
                        value={scheduler.batch_size}
                        onChange={(e) =>
                          void patchScheduler({ batch_size: Number(e.target.value) || 15 })
                        }
                      />
                    </label>
                    <label className="xfc-field">
                      <span>间隔(秒)</span>
                      <input
                        type="number"
                        min={1}
                        disabled={unfollowRunning}
                        value={scheduler.interval_seconds}
                        onChange={(e) =>
                          void patchScheduler({ interval_seconds: Number(e.target.value) || 3 })
                        }
                      />
                    </label>
                    <label className="xfc-field">
                      <span>24h 上限</span>
                      <input
                        type="number"
                        min={5}
                        max={200}
                        disabled={unfollowRunning}
                        value={scheduler.daily_cap}
                        onChange={(e) =>
                          void patchScheduler({ daily_cap: Number(e.target.value) || 50 })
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
                      <span>⚡ 接口极速模式</span>
                    </label>
                  </div>
                </details>

                <div className="xfc-wizard-nav">
                  <button type="button" className="xfc-btn" onClick={openDashboard}>
                    ← 返回工作台调整名单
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
