import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Play,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
  Upload
} from "lucide-react";
import type {
  DatasetSnapshot,
  ProgressUpdate,
  ReviewStatus
} from "../shared/types";
import {
  clearActiveAccountData,
  createEmptyDataset,
  DEFAULT_AI_CATEGORIES,
  DEFAULT_SCHEDULER_SETTINGS,
  getStorageAdapter,
  loadAiSettings,
  loadDataset,
  loadSchedulerSettings,
  rebuildUnfollowQueue,
  restoreFullDatasetFromAccounts,
  saveAiTags,
  saveProbeResults,
  saveReviewChanges,
  updateWhitelist
} from "../shared/storage";
import { computeRolling24hQuota } from "../shared/anti-ban";
import {
  nowIso,
  normalizeCsvRowsToAccounts,
  parseCSV,
  sleep,
  toCSV
} from "../shared/utils";
import {
  DEFAULT_FILTERS,
  filterAndSortAccounts,
  type FilterCriteria,
  isAccountChecked,
  MAX_PROBE_BATCH_SIZE,
  SMART_PRESET_RULES,
  type SmartPresetRule
} from "../shared/smart-rules";
import { runAiClassification } from "../shared/ai-classifier";
import { runProfileProbe, TaskController } from "../shared/engines";
import { buildDemoAccounts } from "../shared/demo-data";
import { AccountCard } from "./components/AccountCard";
import { AiSettingsModal } from "./components/AiSettingsModal";

type WizardStep = 1 | 2 | 3 | 4;

interface UndoSnapshot {
  label: string;
  reviews: Array<{ account_id: string; review_status: ReviewStatus }>;
  whitelistRestore?: { ids: string[]; value: boolean };
}

export function DashboardApp() {
  const [dataset, setDataset] = useState<DatasetSnapshot>(() => createEmptyDataset());
  const [step, setStep] = useState<WizardStep>(1);
  const stepInitializedRef = useRef(false);

  const [dailyCap, setDailyCap] = useState<number>(DEFAULT_SCHEDULER_SETTINGS.daily_cap);
  const [availableCategories, setAvailableCategories] = useState<string[]>(() => [
    ...DEFAULT_AI_CATEGORIES
  ]);
  const [filters, setFilters] = useState<FilterCriteria>(DEFAULT_FILTERS);
  const deferredFilters = useDeferredValue(filters);
  const [checkedFilter, setCheckedFilter] = useState<"all" | "checked" | "unchecked">("all");
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize] = useState(50);
  const [undoStack, setUndoStack] = useState<UndoSnapshot | null>(null);
  const [toast, setToast] = useState<string>("");

  // Step 2 Probe controls (capped at 200 per batch!)
  const [probeBatchLimit, setProbeBatchLimit] = useState<number>(MAX_PROBE_BATCH_SIZE);
  const [probeRunning, setProbeRunning] = useState(false);
  const [probeProgress, setProbeProgress] = useState<ProgressUpdate | null>(null);
  const probeCtrlRef = useRef<TaskController | null>(null);

  // Optional AI Modal
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [aiRunning, setAiRunning] = useState(false);
  const [aiProgress, setAiProgress] = useState<ProgressUpdate | null>(null);
  const aiCtrlRef = useRef<TaskController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const showNotice = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  const reload = useCallback(async () => {
    const [ds, aiCfg] = await Promise.all([loadDataset(), loadAiSettings()]);
    setDataset(ds);
    setAvailableCategories(aiCfg.categories);
    if (ds.source_user_id) {
      const sched = await loadSchedulerSettings(ds.source_user_id);
      setDailyCap(sched.daily_cap);
    }

    if (!stepInitializedRef.current && ds.accounts.length > 0) {
      stepInitializedRef.current = true;
      const unchecked = ds.accounts.filter((a) => !isAccountChecked(a)).length;
      const toRemove = ds.accounts.filter((a) => a.review_status === "remove" && !a.whitelisted).length;
      if (toRemove > 0) setStep(4);
      else if (unchecked > 0) setStep(2);
      else setStep(3);
    }
  }, []);

  useEffect(() => {
    void reload();
    const unsub = getStorageAdapter().subscribe(() => {
      void reload();
    });
    return unsub;
  }, [reload]);

  const accounts = dataset.accounts;

  const stats = useMemo(() => {
    let mutuals = 0;
    let unprotectedMutuals = 0;
    let whitelisted = 0;
    let checked = 0;
    let toRemove = 0;
    let done = 0;
    const categoryCounts = new Map<string, number>();
    for (const preset of availableCategories) {
      categoryCounts.set(preset, 0);
    }

    for (const acc of accounts) {
      if (acc.followed_by) {
        mutuals += 1;
        if (!acc.whitelisted) unprotectedMutuals += 1;
      }
      if (acc.whitelisted) whitelisted += 1;
      if (isAccountChecked(acc)) checked += 1;
      if (acc.review_status === "remove" && !acc.whitelisted) toRemove += 1;
      if (acc.review_status === "done") done += 1;
      if (acc.ai_category) {
        categoryCounts.set(
          acc.ai_category,
          (categoryCounts.get(acc.ai_category) || 0) + 1
        );
      }
    }

    return {
      total: accounts.length,
      mutuals,
      unprotectedMutuals,
      whitelisted,
      checked,
      unchecked: Math.max(0, accounts.length - checked),
      toRemove,
      done,
      categories: Array.from(categoryCounts.entries())
    };
  }, [accounts, availableCategories]);

  const quota = useMemo(
    () => computeRolling24hQuota(accounts, dailyCap),
    [accounts, dailyCap]
  );

  const filtered = useMemo(() => {
    const base = filterAndSortAccounts(accounts, deferredFilters);
    if (checkedFilter === "checked") return base.filter((a) => isAccountChecked(a));
    if (checkedFilter === "unchecked") return base.filter((a) => !isAccountChecked(a));
    return base;
  }, [accounts, deferredFilters, checkedFilter]);

  const ruleMatchCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const rule of SMART_PRESET_RULES) {
      map[rule.id] = accounts.filter(rule.match).length;
    }
    return map;
  }, [accounts]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, safePage, pageSize]
  );

  const removeQueuePreview = useMemo(
    () => accounts.filter((a) => a.review_status === "remove" && !a.whitelisted),
    [accounts]
  );

  // Step 2: Run batch probe (max 200, skipping already-checked!) directly from Dashboard!
  const handleStartBatchProbe = async () => {
    if (!dataset.source_user_id || stats.unchecked === 0) return;
    const ctrl = new TaskController();
    probeCtrlRef.current = ctrl;
    setProbeRunning(true);

    const hasExtensionRuntime =
      typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);

    try {
      await runProfileProbe({
        sourceUserId: dataset.source_user_id,
        limit: Math.min(MAX_PROBE_BATCH_SIZE, Math.max(1, probeBatchLimit)),
        intervalMs: 1200,
        concurrency: 5,
        retryErrors: false,
        controller: ctrl,
        onProgress: setProbeProgress,
        fetcher: async (screenName) => {
          if (hasExtensionRuntime) {
            const resp: any = await chrome.runtime.sendMessage({
              type: "XFC_PROBE_PUBLIC_PROFILE",
              screenName
            });
            return resp || { status: 0 };
          }
          // Standalone demo preview simulation
          await sleep(300);
          const iso = new Date(Date.now() - 5 * 86_400_000).toISOString();
          return {
            status: 200,
            record: {
              last_post_at: iso,
              inactive_days: 5,
              last_post_id: "1880000000000000000",
              last_post_url: `https://x.com/${screenName}/status/1880000000000000000`,
              data_status: "ok",
              fetched_at: nowIso()
            }
          };
        }
      });
      await reload();
    } catch (err: any) {
      setProbeProgress({
        phase: "error",
        message: err?.message || String(err)
      });
    } finally {
      probeCtrlRef.current = null;
      setProbeRunning(false);
    }
  };

  const handleReviewChange = useCallback(
    async (accountId: string, nextStatus: ReviewStatus) => {
      if (!dataset.source_user_id) return;
      await saveReviewChanges(dataset.source_user_id, [
        { account_id: accountId, review_status: nextStatus }
      ]);
      await rebuildUnfollowQueue(dataset.source_user_id);
      await reload();
    },
    [dataset.source_user_id, reload]
  );

  const handleToggleWhitelist = useCallback(
    async (accountId: string, nextWhitelisted: boolean) => {
      if (!dataset.source_user_id) return;
      await updateWhitelist(dataset.source_user_id, [accountId], nextWhitelisted);
      showNotice(nextWhitelisted ? "已加入永久白名单保护。" : "已移出白名单。");
      await reload();
    },
    [dataset.source_user_id, reload, showNotice]
  );

  const handleCategoryChange = useCallback(
    async (accountId: string, nextCategory: string) => {
      if (!dataset.source_user_id || !nextCategory) return;
      await saveAiTags(dataset.source_user_id, [
        {
          account_id: accountId,
          category: nextCategory,
          confidence: 1,
          reason: "手动修改分类",
          source: "manual",
          tagged_at: nowIso()
        }
      ]);
      await reload();
    },
    [dataset.source_user_id, reload]
  );

  const applySmartRule = async (rule: SmartPresetRule) => {
    if (!dataset.source_user_id) return;
    const matched = accounts.filter(rule.match);
    if (matched.length === 0) {
      showNotice(`当前没有符合「${rule.title}」的账号。`);
      return;
    }

    if (rule.actionType === "add_whitelist") {
      setUndoStack({
        label: rule.title,
        reviews: matched.map((a) => ({
          account_id: a.account_id,
          review_status: a.review_status
        })),
        whitelistRestore: {
          ids: matched.map((a) => a.account_id),
          value: false
        }
      });
      await updateWhitelist(
        dataset.source_user_id,
        matched.map((a) => a.account_id),
        true
      );
      showNotice(`已将 ${matched.length} 位互关好友加入永久白名单！`);
      await reload();
      return;
    }

    setUndoStack({
      label: rule.title,
      reviews: matched.map((a) => ({
        account_id: a.account_id,
        review_status: a.review_status
      }))
    });
    await saveReviewChanges(
      dataset.source_user_id,
      matched.map((a) => ({ account_id: a.account_id, review_status: "remove" }))
    );
    const q = await rebuildUnfollowQueue(dataset.source_user_id);
    showNotice(`已勾选 ${matched.length} 人加入待取关名单（当前共 ${q.queued} 人）。`);
    await reload();
  };

  const handleBulkCurrentList = async (targetStatus: ReviewStatus) => {
    if (!dataset.source_user_id || filtered.length === 0) return;
    const candidates = filtered.filter((acc) => {
      if (acc.review_status === "done") return false;
      if (targetStatus === "remove" && acc.whitelisted) return false;
      return true;
    });
    if (candidates.length === 0) return;

    setUndoStack({
      label: `批量标记 ${candidates.length} 人`,
      reviews: candidates.map((a) => ({
        account_id: a.account_id,
        review_status: a.review_status
      }))
    });
    await saveReviewChanges(
      dataset.source_user_id,
      candidates.map((a) => ({ account_id: a.account_id, review_status: targetStatus }))
    );
    await rebuildUnfollowQueue(dataset.source_user_id);
    showNotice(`已批量更新当前筛选下的 ${candidates.length} 个账号。`);
    await reload();
  };

  const handleUndo = async () => {
    if (!undoStack || !dataset.source_user_id) return;
    if (undoStack.whitelistRestore) {
      await updateWhitelist(
        dataset.source_user_id,
        undoStack.whitelistRestore.ids,
        undoStack.whitelistRestore.value
      );
    }
    await saveReviewChanges(dataset.source_user_id, undoStack.reviews);
    await rebuildUnfollowQueue(dataset.source_user_id);
    showNotice(`已撤销「${undoStack.label}」。`);
    setUndoStack(null);
    await reload();
  };

  const handleExportCsv = () => {
    if (accounts.length === 0) return;
    const csv = toCSV(accounts, dataset.source_user_id);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `x_follow_cleaner_pro_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportCsv = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const rows = parseCSV(text);
      if (rows.length === 0) throw new Error("CSV 文件为空。");
      const { sourceUserId, accounts: imported } = normalizeCsvRowsToAccounts(
        rows,
        dataset.source_user_id || "10000001"
      );
      stepInitializedRef.current = true;
      await restoreFullDatasetFromAccounts(sourceUserId, imported);
      showNotice(`成功导入 ${imported.length} 个账号！`);
      setStep(2);
      await reload();
    } catch (err: any) {
      showNotice(`导入失败：${err?.message || String(err)}`);
    }
  };

  const handleLoadDemoData = async () => {
    stepInitializedRef.current = true;
    const demoAccounts = buildDemoAccounts("88482026");
    await restoreFullDatasetFromAccounts("88482026", demoAccounts);
    showNotice("已载入 14 条演示账号（其中 12 条已检测、2 条未检测），请按上方步骤体验！");
    setStep(2);
    await reload();
  };

  const handleClearData = async () => {
    if (!dataset.source_user_id) return;
    if (!window.confirm("确定清空当前浏览器内的本地关注缓存吗？不会影响你的 X 账号。")) return;
    await clearActiveAccountData(dataset.source_user_id);
    setUndoStack(null);
    setStep(1);
    showNotice("本地缓存已清空。");
    await reload();
  };

  const startAiTask = async (mode: "heuristic" | "llm", overwrite: boolean) => {
    const ctrl = new TaskController();
    aiCtrlRef.current = ctrl;
    setAiRunning(true);
    try {
      const count = await runAiClassification({
        sourceUserId: dataset.source_user_id,
        mode,
        overwriteExisting: overwrite,
        controller: ctrl,
        onProgress: setAiProgress
      });
      showNotice(`已完成 ${count} 个账号的 AI 分类更新。`);
      await reload();
    } catch (err: any) {
      setAiProgress({ phase: "error", message: err?.message || String(err) });
    } finally {
      aiCtrlRef.current = null;
      setAiRunning(false);
    }
  };

  const protectRule = SMART_PRESET_RULES.find((r) => r.id === "protect_mutuals")!;
  const removeRules = SMART_PRESET_RULES.filter((r) => r.actionType === "mark_remove");

  const stepsMeta: Array<{
    num: WizardStep;
    title: string;
    subtitle: string;
    done: boolean;
  }> = [
    {
      num: 1,
      title: "第一步：获取关注名单",
      subtitle: stats.total > 0 ? `已同步 ${stats.total} 人` : "去 X 采集或导入",
      done: stats.total > 0
    },
    {
      num: 2,
      title: "第二步：分批检测活跃度",
      subtitle:
        stats.total > 0
          ? `已检测 ${stats.checked}/${stats.total}（每次≤200）`
          : "自动跳过已检测",
      done: stats.total > 0 && stats.unchecked === 0
    },
    {
      num: 3,
      title: "第三步：按分类挑选账号",
      subtitle: stats.toRemove > 0 ? `已选 ${stats.toRemove} 人待取关` : "白名单保护 + 领域筛选",
      done: stats.toRemove > 0
    },
    {
      num: 4,
      title: "第四步：安全分批取关",
      subtitle: `24h 额度 ${quota.usedLast24h}/${dailyCap}`,
      done: stats.done > 0 && stats.toRemove === 0
    }
  ];

  const checkedPercent = stats.total > 0 ? Math.round((stats.checked / stats.total) * 100) : 0;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Minimalist Top Bar */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-slate-900 text-white font-black flex items-center justify-center text-sm">
              X
            </div>
            <div>
              <h1 className="text-sm font-bold">X Follow Cleaner Pro</h1>
              <p className="text-[11px] text-slate-500">四步引导式安全清理向导</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              onChange={handleImportCsv}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-600 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>导入 CSV</span>
            </button>
            {stats.total > 0 ? (
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-600 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>备份 CSV</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setAiModalOpen(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-violet-50 hover:bg-violet-100 text-violet-700 border border-violet-200 text-xs font-semibold cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>AI 分类设置</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-5xl w-full mx-auto px-4 sm:px-6 py-6 space-y-6 flex-1">
        {/* Horizontal 4-Step Stepper */}
        <nav aria-label="操作步骤" className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
          {stepsMeta.map((item) => {
            const active = step === item.num;
            return (
              <button
                key={item.num}
                type="button"
                onClick={() => setStep(item.num)}
                className={`text-left rounded-2xl border p-3.5 transition cursor-pointer ${
                  active
                    ? "bg-slate-900 text-white border-slate-900 shadow-md"
                    : item.done
                      ? "bg-white text-slate-900 border-emerald-200 hover:border-emerald-300"
                      : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`w-6 h-6 rounded-full text-xs font-bold inline-flex items-center justify-center ${
                      active
                        ? "bg-sky-400 text-slate-950"
                        : item.done
                          ? "bg-emerald-100 text-emerald-700"
                          : "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {item.done && !active ? <Check className="w-3.5 h-3.5" /> : item.num}
                  </span>
                  <span
                    className={`text-[11px] font-medium truncate ${
                      active ? "text-slate-300" : "text-slate-400"
                    }`}
                  >
                    {item.subtitle}
                  </span>
                </div>
                <div className="font-bold text-xs sm:text-sm mt-2">{item.title}</div>
              </button>
            );
          })}
        </nav>

        {toast ? (
          <div className="rounded-xl bg-sky-50 border border-sky-200 px-4 py-2.5 text-xs text-sky-900 flex items-center justify-between">
            <span>{toast}</span>
            <button
              type="button"
              onClick={() => setToast("")}
              className="text-sky-600 hover:text-sky-800 font-semibold cursor-pointer"
            >
              知道了
            </button>
          </div>
        ) : null}

        {/* ==================== STEP 1: COLLECT FOLLOWING ==================== */}
        {step === 1 ? (
          <section className="rounded-3xl bg-white border border-slate-200 p-8 sm:p-10 text-center space-y-6 shadow-xs">
            {stats.total === 0 ? (
              <>
                <div className="w-14 h-14 rounded-2xl bg-slate-900 text-white font-black text-xl flex items-center justify-center mx-auto">
                  1
                </div>
                <div className="space-y-2 max-w-lg mx-auto">
                  <h2 className="text-xl font-bold">第一步：获取你的 X 关注列表</h2>
                  <p className="text-sm text-slate-500 leading-relaxed">
                    不需要复制任何代码或配置参数。点击下方按钮打开你的 X「正在关注」页面，点右下角悬浮球即可自动平滑滚动收集全部关注人，并自动完成领域分类。
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <a
                    href="https://x.com/following"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold shadow-sm transition"
                  >
                    <span>打开 X 关注列表页自动采集</span>
                    <ExternalLink className="w-4 h-4" />
                  </a>

                  <button
                    type="button"
                    onClick={handleLoadDemoData}
                    className="inline-flex items-center gap-2 px-5 py-3 rounded-2xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold cursor-pointer"
                  >
                    <Play className="w-4 h-4" />
                    <span>先用演示数据体验流程</span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-8 h-8" />
                </div>
                <div className="space-y-2 max-w-lg mx-auto">
                  <h2 className="text-xl font-bold">
                    已同步 {stats.total.toLocaleString("zh-CN")} 位关注账号
                  </h2>
                  <p className="text-sm text-slate-500">
                    其中互相关注好友 <strong className="text-emerald-700">{stats.mutuals} 人</strong>，所有账号已自动打上 Web3、编程、创作者、投资、金融、八卦等领域分类。
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold shadow-sm transition cursor-pointer"
                  >
                    <span>进入第二步：分批检测发推活跃度</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                  <a
                    href="https://x.com/following"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-3 rounded-2xl border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-semibold"
                  >
                    <span>去 X 继续补充采集</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </>
            )}
          </section>
        ) : null}

        {/* ==================== STEP 2: BATCH PROBE (MAX 200, SKIP CHECKED) ==================== */}
        {step === 2 ? (
          <section className="rounded-3xl bg-white border border-slate-200 p-6 sm:p-8 space-y-6 shadow-xs">
            <div className="space-y-1.5">
              <span className="text-xs font-bold text-sky-600 uppercase tracking-wider">
                STEP 2 · 免登录态安全检测
              </span>
              <h2 className="text-lg sm:text-xl font-bold">
                第二步：分批检测最近发推时间（每次最多 200 个）
              </h2>
              <p className="text-xs sm:text-sm text-slate-500">
                检测过的账号会自动打上 <strong className="text-emerald-700">「✓ 已检测」</strong> 标记，下次点击永远自动跳过、绝不重复请求；每次默认最多检测 200 个，安全不伤号。
              </p>
            </div>

            {/* Checked vs Unchecked Counter Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-4">
                <div className="text-xs font-semibold text-emerald-800 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>已检测（已锁定跳过）</span>
                </div>
                <div className="text-2xl font-black text-emerald-700 mt-1">
                  {stats.checked.toLocaleString("zh-CN")} <span className="text-sm font-normal">人</span>
                </div>
              </div>

              <div className="rounded-2xl bg-amber-50/70 border border-amber-200 p-4">
                <div className="text-xs font-semibold text-amber-800 flex items-center gap-1.5">
                  <Clock className="w-4 h-4" />
                  <span>未检测（待处理剩余）</span>
                </div>
                <div className="text-2xl font-black text-amber-700 mt-1">
                  {stats.unchecked.toLocaleString("zh-CN")} <span className="text-sm font-normal">人</span>
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs font-semibold text-slate-600">本批检测数量上限</div>
                <div className="flex items-center gap-2 mt-1.5">
                  <input
                    type="number"
                    min={10}
                    max={MAX_PROBE_BATCH_SIZE}
                    disabled={probeRunning}
                    value={probeBatchLimit}
                    onChange={(e) =>
                      setProbeBatchLimit(
                        Math.min(MAX_PROBE_BATCH_SIZE, Math.max(1, Number(e.target.value) || 200))
                      )
                    }
                    className="w-24 px-3 py-1 rounded-xl border border-slate-300 bg-white font-bold text-base"
                  />
                  <span className="text-xs text-slate-500">人 / 批（最高 200）</span>
                </div>
              </div>
            </div>

            {/* Progress Track */}
            <div className="space-y-2">
              <div className="flex justify-between text-xs font-medium text-slate-600">
                <span>总检测覆盖率：{checkedPercent}%</span>
                <span>
                  {stats.checked} / {stats.total} 人已带检测标记
                </span>
              </div>
              <div className="h-3 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${checkedPercent}%` }}
                />
              </div>
              {probeProgress ? (
                <p className="text-xs text-slate-600 pt-1">{probeProgress.message}</p>
              ) : null}
            </div>

            {/* Primary Action */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-600 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>上一步</span>
              </button>

              <div className="flex flex-wrap items-center gap-3">
                {probeRunning ? (
                  <button
                    type="button"
                    onClick={() => probeCtrlRef.current?.stop()}
                    className="px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-bold cursor-pointer"
                  >
                    暂停本批检测（已测进度自动保留）
                  </button>
                ) : stats.unchecked > 0 ? (
                  <button
                    type="button"
                    disabled={stats.total === 0}
                    onClick={handleStartBatchProbe}
                    className="px-5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-sm font-bold shadow-xs cursor-pointer disabled:opacity-40"
                  >
                    开始检测下一批（{Math.min(probeBatchLimit, stats.unchecked)} 人）
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold cursor-pointer"
                >
                  <span>
                    {stats.unchecked === 0
                      ? "全部检测完成，进入第三步筛选"
                      : "进入第三步：先筛选已检测账号"}
                  </span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {/* ==================== STEP 3: SIMPLE FILTER & SELECT ==================== */}
        {step === 3 ? (
          <section className="space-y-4 pb-20">
            {/* 3A: One-click Mutual Friend Protection Banner */}
            {stats.unprotectedMutuals > 0 ? (
              <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 text-xs sm:text-sm text-emerald-950">
                  <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0" />
                  <span>
                    防误删建议：你有 <strong>{stats.unprotectedMutuals} 位互相关注的好友</strong> 尚未锁定保护，建议先一键加入永久白名单。
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => applySmartRule(protectRule)}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer shrink-0"
                >
                  一键保护全部互关好友 ({stats.unprotectedMutuals})
                </button>
              </div>
            ) : stats.whitelisted > 0 ? (
              <div className="rounded-xl bg-emerald-50/60 border border-emerald-200/80 px-4 py-2 text-xs text-emerald-800 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
                <span>已永久白名单锁定保护 {stats.whitelisted} 位账号，后续任何筛选或批量取关均不会误伤。</span>
              </div>
            ) : null}

            {/* 3B: Streamlined Selection Card */}
            <div className="rounded-2xl bg-white border border-slate-200 p-5 space-y-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold">第三步：挑选要清理的账号</h2>
                  <p className="text-xs text-slate-500">
                    用下方「一键智能勾选」或点击「领域分类胶囊」快速定位，点右侧「待取消」加入清理名单。
                  </p>
                </div>
                {undoStack ? (
                  <button
                    type="button"
                    onClick={handleUndo}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-sky-50 text-sky-700 text-xs font-semibold cursor-pointer"
                  >
                    <Undo2 className="w-3.5 h-3.5" />
                    <span>撤销上一步</span>
                  </button>
                ) : null}
              </div>

              {/* 1-Click Smart Rules Row */}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-xs text-slate-400 font-medium">一键勾选待取关：</span>
                {removeRules.map((rule) => {
                  const cnt = ruleMatchCounts[rule.id] || 0;
                  return (
                    <button
                      key={rule.id}
                      type="button"
                      disabled={cnt === 0}
                      title={rule.description}
                      onClick={() => applySmartRule(rule)}
                      className="px-3 py-1.5 rounded-xl border border-rose-200 bg-rose-50/60 hover:bg-rose-100 text-rose-900 text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      + {rule.title} ({cnt})
                    </button>
                  );
                })}
              </div>

              {/* Clean Category Pills */}
              <div className="flex flex-wrap items-center gap-1.5 pt-3 border-t border-slate-100 text-xs">
                <span className="text-slate-400 font-medium mr-1">按领域看：</span>
                <button
                  type="button"
                  onClick={() => {
                    setFilters((p) => ({ ...p, aiCategory: "all" }));
                    setPage(1);
                  }}
                  className={`px-2.5 py-1 rounded-full border font-medium transition cursor-pointer ${
                    filters.aiCategory === "all"
                      ? "bg-violet-600 text-white border-violet-600"
                      : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-violet-50"
                  }`}
                >
                  全部 ({stats.total})
                </button>
                {stats.categories.map(([cat, cnt]) => {
                  const active = filters.aiCategory === cat;
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => {
                        setFilters((p) => ({ ...p, aiCategory: active ? "all" : cat }));
                        setPage(1);
                      }}
                      className={`px-2.5 py-1 rounded-full border font-medium transition cursor-pointer ${
                        active
                          ? "bg-violet-600 text-white border-violet-600"
                          : "bg-white text-slate-700 border-slate-200 hover:border-violet-300"
                      }`}
                    >
                      {cat} ({cnt})
                    </button>
                  );
                })}
              </div>

              {/* Primary Search + Quick View Toggles */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100">
                <div className="relative flex-1 min-w-[220px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={filters.query}
                    onChange={(e) => {
                      setFilters((p) => ({ ...p, query: e.target.value }));
                      setPage(1);
                    }}
                    placeholder="搜名字、@用户名、简介关键词…"
                    className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-sky-500"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {(
                    [
                      ["all", "全部"],
                      ["checked", `✓ 已检测 (${stats.checked})`],
                      ["unchecked", `⏳ 未检测 (${stats.unchecked})`]
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => {
                        setCheckedFilter(val);
                        setPage(1);
                      }}
                      className={`px-2.5 py-1.5 rounded-xl border font-medium cursor-pointer ${
                        checkedFilter === val
                          ? "bg-slate-900 text-white border-slate-900"
                          : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                      }`}
                    >
                      {label}
                    </button>
                  ))}

                  <button
                    type="button"
                    onClick={() => {
                      setFilters((p) => ({
                        ...p,
                        relationship: p.relationship === "one_way" ? "all" : "one_way"
                      }));
                      setPage(1);
                    }}
                    className={`px-2.5 py-1.5 rounded-xl border font-medium cursor-pointer ${
                      filters.relationship === "one_way"
                        ? "bg-sky-600 text-white border-sky-600"
                        : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    仅看未回关
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowAdvancedFilters((v) => !v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 font-medium cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>{showAdvancedFilters ? "收起细分条件" : "更多筛选"}</span>
                  </button>
                </div>
              </div>

              {/* Collapsible Advanced Filters (hidden by default to keep UI super clean!) */}
              {showAdvancedFilters ? (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 text-xs">
                  <label className="space-y-1">
                    <span className="text-slate-500">停更至少 (天)</span>
                    <input
                      type="number"
                      min={0}
                      value={filters.minInactive ?? ""}
                      onChange={(e) => {
                        setFilters((p) => ({
                          ...p,
                          minInactive: e.target.value === "" ? null : Number(e.target.value)
                        }));
                        setPage(1);
                      }}
                      placeholder="如 180"
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">粉丝至多 (人)</span>
                    <input
                      type="number"
                      min={0}
                      value={filters.maxFollowers ?? ""}
                      onChange={(e) => {
                        setFilters((p) => ({
                          ...p,
                          maxFollowers: e.target.value === "" ? null : Number(e.target.value)
                        }));
                        setPage(1);
                      }}
                      placeholder="不限"
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">标记状态</span>
                    <select
                      value={filters.reviewFilter}
                      onChange={(e) => {
                        setFilters((p) => ({
                          ...p,
                          reviewFilter: e.target.value as FilterCriteria["reviewFilter"]
                        }));
                        setPage(1);
                      }}
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="all">全部</option>
                      <option value="undecided">未决定</option>
                      <option value="remove">已选待取消</option>
                      <option value="keep">保留</option>
                      <option value="done">已取关完成</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">排序方式</span>
                    <select
                      value={filters.sortBy}
                      onChange={(e) => {
                        setFilters((p) => ({
                          ...p,
                          sortBy: e.target.value as FilterCriteria["sortBy"]
                        }));
                        setPage(1);
                      }}
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="inactive_desc">停更最久优先</option>
                      <option value="inactive_asc">最近活跃优先</option>
                      <option value="followers_asc">粉丝从少到多</option>
                      <option value="followers_desc">粉丝从多到少</option>
                    </select>
                  </label>
                </div>
              ) : null}
            </div>

            {/* Compact Result Header + Bulk Buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
              <div className="flex items-center gap-2 text-slate-600">
                <span>
                  当前筛选结果：<strong className="text-slate-900">{filtered.length}</strong> 人
                </span>
                {filters.aiCategory !== "all" ||
                filters.query ||
                checkedFilter !== "all" ||
                filters.relationship !== "all" ||
                filters.minInactive != null ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilters(DEFAULT_FILTERS);
                      setCheckedFilter("all");
                      setPage(1);
                    }}
                    className="inline-flex items-center gap-1 text-sky-600 hover:text-sky-800 font-semibold cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>清空筛选</span>
                  </button>
                ) : null}
              </div>

              {filtered.length > 0 ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleBulkCurrentList("keep")}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium cursor-pointer"
                  >
                    当前结果全标保留
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBulkCurrentList("remove")}
                    className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold cursor-pointer"
                  >
                    当前结果全标待取消
                  </button>
                </div>
              ) : null}
            </div>

            {/* Account Cards */}
            <div className="space-y-2.5">
              {pageRows.map((acc) => (
                <AccountCard
                  key={acc.account_id}
                  account={acc}
                  availableCategories={availableCategories}
                  onReviewChange={handleReviewChange}
                  onToggleWhitelist={handleToggleWhitelist}
                  onCategoryChange={handleCategoryChange}
                />
              ))}
              {pageRows.length === 0 ? (
                <div className="rounded-2xl bg-white border border-dashed border-slate-300 p-10 text-center text-sm text-slate-500">
                  没有匹配当前筛选条件的账号。
                </div>
              ) : null}
            </div>

            {/* Pagination */}
            {totalPages > 1 ? (
              <div className="flex items-center justify-between pt-2 text-xs text-slate-600">
                <span>
                  第 {safePage} / {totalPages} 页
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                  >
                    下一页
                  </button>
                </div>
              </div>
            ) : null}

            {/* Floating Bottom Wizard Action Bar */}
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 w-[min(92vw,720px)] rounded-2xl bg-slate-900 text-white px-5 py-3.5 shadow-2xl flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs sm:text-sm">
                已选定 <strong className="text-rose-400 text-base">{stats.toRemove}</strong> 人待取消关注
                <span className="text-slate-400 ml-2">（白名单保护 {stats.whitelisted} 人）</span>
              </div>
              <button
                type="button"
                onClick={() => setStep(4)}
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-sky-400 hover:bg-sky-300 text-slate-950 text-xs sm:text-sm font-bold cursor-pointer"
              >
                <span>下一步：安全执行取关</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </section>
        ) : null}

        {/* ==================== STEP 4: SAFE UNFOLLOW EXECUTION ==================== */}
        {step === 4 ? (
          <section className="rounded-3xl bg-white border border-slate-200 p-6 sm:p-8 space-y-6 shadow-xs">
            <div className="space-y-1.5">
              <span className="text-xs font-bold text-emerald-600 uppercase tracking-wider">
                STEP 4 · 原生拟人点击防封护航
              </span>
              <h2 className="text-lg sm:text-xl font-bold">第四步：前往 X 安全分批执行取关</h2>
              <p className="text-xs sm:text-sm text-slate-500">
                你的待取关名单已实时保存在浏览器扩展中。为了模拟真人手点防止风控，每天默认最多取关 {dailyCap} 人，每批慢慢清理最稳妥。
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-2xl bg-rose-50/70 border border-rose-200 p-4">
                <div className="text-xs font-semibold text-rose-800">待执行取关队列</div>
                <div className="text-2xl font-black text-rose-600 mt-1">
                  {stats.toRemove} <span className="text-sm font-normal">人</span>
                </div>
              </div>
              <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-4">
                <div className="text-xs font-semibold text-emerald-800">24h 防封安全额度</div>
                <div className="text-2xl font-black text-emerald-700 mt-1">
                  已用 {quota.usedLast24h} <span className="text-sm font-normal">/ {dailyCap} 人</span>
                </div>
              </div>
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs font-semibold text-slate-600">历史累计已清理</div>
                <div className="text-2xl font-black text-slate-800 mt-1">
                  {stats.done} <span className="text-sm font-normal">人</span>
                </div>
              </div>
            </div>

            {removeQueuePreview.length > 0 ? (
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-2">
                <div className="text-xs font-bold text-slate-700">
                  即将清理名单预览（前 {Math.min(12, removeQueuePreview.length)} 位）：
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {removeQueuePreview.slice(0, 12).map((acc) => (
                    <span
                      key={acc.account_id}
                      className="px-2.5 py-1 rounded-full bg-white border border-slate-200 text-xs text-slate-700"
                    >
                      @{acc.screen_name}
                    </span>
                  ))}
                  {removeQueuePreview.length > 12 ? (
                    <span className="px-2.5 py-1 text-xs text-slate-400">
                      …共 {removeQueuePreview.length} 人
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-900">
                当前待取关名单为空，请先返回「第三步」勾选需要取消关注的账号。
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setStep(3)}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-600 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>返回第三步调整名单</span>
              </button>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>保存 CSV 进度备份</span>
                </button>

                <a
                  href="https://x.com/following"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-sm font-bold shadow-sm transition"
                >
                  <span>打开 X 页面启动安全取关</span>
                  <ExternalLink className="w-4 h-4" />
                </a>
              </div>
            </div>
          </section>
        ) : null}
      </main>

      <footer className="border-t border-slate-200 bg-white py-3.5 px-6 mt-8">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <span>X Follow Cleaner Pro · 数据 100% 存储于当前浏览器本地</span>
          {dataset.source_user_id ? (
            <button
              type="button"
              onClick={handleClearData}
              className="inline-flex items-center gap-1 text-slate-400 hover:text-rose-600 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>重置本地缓存</span>
            </button>
          ) : null}
        </div>
      </footer>

      <AiSettingsModal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        running={aiRunning}
        progress={aiProgress}
        onRunHeuristic={(ov) => void startAiTask("heuristic", ov)}
        onRunLlm={(ov) => void startAiTask("llm", ov)}
        onStop={() => aiCtrlRef.current?.stop()}
      />
    </div>
  );
}
