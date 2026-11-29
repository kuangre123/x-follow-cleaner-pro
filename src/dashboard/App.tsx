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
  Download,
  ExternalLink,
  Play,
  Rocket,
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
  requestAutoStartUnfollow,
  restoreFullDatasetFromAccounts,
  saveAiTags,
  saveReviewChanges,
  updateWhitelist
} from "../shared/storage";
import { computeRolling24hQuota } from "../shared/anti-ban";
import {
  nowIso,
  normalizeCsvRowsToAccounts,
  parseCSV,
  toCSV
} from "../shared/utils";
import {
  DEFAULT_FILTERS,
  filterAndSortAccounts,
  type FilterCriteria,
  SMART_PRESET_RULES,
  type SmartPresetRule
} from "../shared/smart-rules";
import { runAiClassification } from "../shared/ai-classifier";
import { TaskController } from "../shared/engines";
import { buildDemoAccounts } from "../shared/demo-data";
import { AccountCard } from "./components/AccountCard";
import { AiSettingsModal } from "./components/AiSettingsModal";

type WizardStep = 1 | 2 | 3;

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
  const [intervalSec, setIntervalSec] = useState<number>(
    DEFAULT_SCHEDULER_SETTINGS.interval_seconds
  );
  const [availableCategories, setAvailableCategories] = useState<string[]>(() => [
    ...DEFAULT_AI_CATEGORIES
  ]);
  const [filters, setFilters] = useState<FilterCriteria>(DEFAULT_FILTERS);
  const deferredFilters = useDeferredValue(filters);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize] = useState(50);
  const [undoStack, setUndoStack] = useState<UndoSnapshot | null>(null);
  const [toast, setToast] = useState<string>("");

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
      setIntervalSec(sched.interval_seconds);
    }

    if (!stepInitializedRef.current && ds.accounts.length > 0) {
      stepInitializedRef.current = true;
      const toRemove = ds.accounts.filter(
        (a) => a.review_status === "remove" && !a.whitelisted
      ).length;
      setStep(toRemove > 0 ? 3 : 2);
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
      toRemove,
      done,
      categories: Array.from(categoryCounts.entries())
    };
  }, [accounts, availableCategories]);

  const quota = useMemo(
    () => computeRolling24hQuota(accounts, dailyCap),
    [accounts, dailyCap]
  );

  const filtered = useMemo(
    () => filterAndSortAccounts(accounts, deferredFilters),
    [accounts, deferredFilters]
  );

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
    showNotice(`已标记 ${matched.length} 人为取消关注（当前共 ${q.queued} 人）。`);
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
      label:
        targetStatus === "remove"
          ? `全部标记为取消关注 (${candidates.length}人)`
          : `全部标记为保留 (${candidates.length}人)`,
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
    showNotice(
      targetStatus === "remove"
        ? `已将当前筛选的 ${candidates.length} 个账号全部标记为取消关注！`
        : `已将当前筛选的 ${candidates.length} 个账号全部标记为保留。`
    );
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

  // Jump to X AND automatically trigger immediate unfollow execution!
  const handleJumpAndAutoExecute = async () => {
    if (!dataset.source_user_id || stats.toRemove === 0) return;
    await rebuildUnfollowQueue(dataset.source_user_id);

    const hasChromeRuntime =
      typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);

    if (hasChromeRuntime) {
      await chrome.runtime.sendMessage({
        type: "XFC_LAUNCH_AND_RUN_UNFOLLOW",
        sourceUserId: dataset.source_user_id
      });
    } else {
      await requestAutoStartUnfollow(dataset.source_user_id);
      window.open("https://x.com/following", "_blank", "noopener,noreferrer");
    }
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
    showNotice("已载入 14 条高仿真演示账号，并自动完成 12 大领域分类！");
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
      title: "第二步：按分类挑选账号",
      subtitle:
        stats.toRemove > 0 ? `已标记 ${stats.toRemove} 人取消关注` : "12 大领域分类筛选",
      done: stats.toRemove > 0
    },
    {
      num: 3,
      title: "第三步：自动执行取消关注",
      subtitle: `间隔 ~${intervalSec} 秒 · 跳转即自动开跑`,
      done: stats.done > 0 && stats.toRemove === 0
    }
  ];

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
              <p className="text-[11px] text-slate-500">三步极简关注清理向导</p>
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
        {/* Horizontal 3-Step Stepper */}
        <nav aria-label="操作步骤" className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {stepsMeta.map((item) => {
            const active = step === item.num;
            return (
              <button
                key={item.num}
                type="button"
                onClick={() => setStep(item.num)}
                className={`text-left rounded-2xl border p-4 transition cursor-pointer ${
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
                <div className="font-bold text-sm mt-2">{item.title}</div>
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
                    不需要复制任何代码。点击下方按钮打开你的 X「正在关注」页面，点击右下角悬浮向导即可自动滚动收集全部关注人，并自动按简介归入 Web3、编程、创作者、投资、金融、八卦等 12 大分类。
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <a
                    href="https://x.com/following"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold shadow-sm transition"
                  >
                    <span>打开 X 关注列表页采集</span>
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
                    其中互相关注好友 <strong className="text-emerald-700">{stats.mutuals} 人</strong>，所有账号已自动完成 12 大领域分类。
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold shadow-sm transition cursor-pointer"
                  >
                    <span>进入第二步：按分类挑选要取消关注的账号</span>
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

        {/* ==================== STEP 2: SIMPLE FILTER & SELECT ==================== */}
        {step === 2 ? (
          <section className="space-y-4 pb-20">
            {/* Mutual Friend Protection Banner */}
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
                <span>
                  已永久白名单锁定保护 {stats.whitelisted} 位账号，后续任何全选或批量取消关注均不会误伤。
                </span>
              </div>
            ) : null}

            {/* Streamlined Selection Card */}
            <div className="rounded-2xl bg-white border border-slate-200 p-5 space-y-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold">第二步：按分类或智能条件挑选账号</h2>
                  <p className="text-xs text-slate-500">
                    点选下方「领域分类胶囊」或「快捷智能挑选」，可一键将筛选出的账号标记为取消关注。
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
                <span className="text-xs text-slate-400 font-medium">快捷挑选：</span>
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
                <span className="text-slate-400 font-medium mr-1">领域分类：</span>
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
                    仅看对方未回关
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setFilters((p) => ({
                        ...p,
                        zeroPostsOnly: !p.zeroPostsOnly
                      }));
                      setPage(1);
                    }}
                    className={`px-2.5 py-1.5 rounded-xl border font-medium cursor-pointer ${
                      filters.zeroPostsOnly
                        ? "bg-amber-600 text-white border-amber-600"
                        : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    仅看 0 推文空号
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowAdvancedFilters((v) => !v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 font-medium cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>{showAdvancedFilters ? "收起更多条件" : "更多筛选"}</span>
                  </button>
                </div>
              </div>

              {/* Collapsible Advanced Filters */}
              {showAdvancedFilters ? (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 text-xs">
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
                    <span className="text-slate-500">蓝标认证</span>
                    <select
                      value={filters.verifiedFilter}
                      onChange={(e) => {
                        setFilters((p) => ({
                          ...p,
                          verifiedFilter: e.target.value as FilterCriteria["verifiedFilter"]
                        }));
                        setPage(1);
                      }}
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="all">全部</option>
                      <option value="unverified">仅非蓝标</option>
                      <option value="verified">仅蓝标认证</option>
                    </select>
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
                      <option value="undecided">未标记</option>
                      <option value="remove">已标记取消关注</option>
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
                      <option value="statuses_asc">总发推数：从少到多</option>
                      <option value="followers_asc">粉丝数：从少到多</option>
                      <option value="followers_desc">粉丝数：从多到少</option>
                      <option value="name_asc">用户名 A → Z</option>
                    </select>
                  </label>
                </div>
              ) : null}
            </div>

            {/* Compact Result Header + Clear Bulk Action Labels */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
              <div className="flex items-center gap-2 text-slate-600">
                <span>
                  当前筛选结果：<strong className="text-slate-900">{filtered.length}</strong> 人
                </span>
                {filters.aiCategory !== "all" ||
                filters.query ||
                filters.zeroPostsOnly ||
                filters.relationship !== "all" ||
                filters.maxFollowers != null ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilters(DEFAULT_FILTERS);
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
                    className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-semibold cursor-pointer"
                  >
                    全部标记为保留
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBulkCurrentList("remove")}
                    className="px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold shadow-xs cursor-pointer"
                  >
                    全部标记为取消关注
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
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 w-[min(92vw,760px)] rounded-2xl bg-slate-900 text-white px-5 py-3.5 shadow-2xl flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs sm:text-sm">
                已标记 <strong className="text-rose-400 text-base">{stats.toRemove}</strong> 人取消关注
                <span className="text-slate-400 ml-2">（白名单保护 {stats.whitelisted} 人）</span>
              </div>
              <div className="flex items-center gap-2">
                {stats.toRemove > 0 ? (
                  <button
                    type="button"
                    onClick={handleJumpAndAutoExecute}
                    className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-rose-500 hover:bg-rose-400 text-white text-xs sm:text-sm font-bold cursor-pointer shadow-sm"
                  >
                    <Rocket className="w-4 h-4" />
                    <span>前往 X 自动开始取消关注 ({stats.toRemove}人)</span>
                  </button>
                ) : (
                  <span className="text-xs text-slate-400">请先在上方标记要取消关注的账号</span>
                )}
              </div>
            </div>
          </section>
        ) : null}

        {/* ==================== STEP 3: ONE-CLICK JUMP & AUTO-EXECUTE ==================== */}
        {step === 3 ? (
          <section className="rounded-3xl bg-white border border-slate-200 p-6 sm:p-8 space-y-6 shadow-xs">
            <div className="space-y-1.5">
              <span className="text-xs font-bold text-emerald-600 uppercase tracking-wider">
                STEP 3 · 跳转即自动开始执行
              </span>
              <h2 className="text-lg sm:text-xl font-bold">第三步：自动分批取消关注</h2>
              <p className="text-xs sm:text-sm text-slate-500">
                点击下方红色主按钮后，将自动切到 X 页面、自动展开向导并<strong>立即开始自动取消关注</strong>（无需再手动点第二次），每人间隔约 {intervalSec} 秒。
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-2xl bg-rose-50/70 border border-rose-200 p-4">
                <div className="text-xs font-semibold text-rose-800">已标记取消关注</div>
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
                  即将取消关注名单预览（前 {Math.min(15, removeQueuePreview.length)} 位）：
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {removeQueuePreview.slice(0, 15).map((acc) => (
                    <span
                      key={acc.account_id}
                      className="px-2.5 py-1 rounded-full bg-white border border-slate-200 text-xs text-slate-700"
                    >
                      @{acc.screen_name}
                    </span>
                  ))}
                  {removeQueuePreview.length > 15 ? (
                    <span className="px-2.5 py-1 text-xs text-slate-400">
                      …共 {removeQueuePreview.length} 人
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-900">
                当前还没有标记要取消关注的账号，请先返回「第二步」勾选。
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-600 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>返回第二步调整名单</span>
              </button>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>保存 CSV 备份</span>
                </button>

                <button
                  type="button"
                  disabled={stats.toRemove === 0 || quota.exhausted}
                  onClick={handleJumpAndAutoExecute}
                  className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-sm font-bold shadow-sm transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Rocket className="w-4 h-4" />
                  <span>
                    {quota.exhausted
                      ? "今日 24h 安全额度已满"
                      : "前往 X 并自动开始取消关注"}
                  </span>
                </button>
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
