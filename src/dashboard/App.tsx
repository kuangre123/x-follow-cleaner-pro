import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Filter,
  Play,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  Wand2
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

interface UndoSnapshot {
  label: string;
  reviews: Array<{ account_id: string; review_status: ReviewStatus }>;
  whitelistRestore?: { ids: string[]; value: boolean };
}

export function DashboardApp() {
  const [dataset, setDataset] = useState<DatasetSnapshot>(() => createEmptyDataset());
  const [dailyCap, setDailyCap] = useState<number>(DEFAULT_SCHEDULER_SETTINGS.daily_cap);
  const [availableCategories, setAvailableCategories] = useState<string[]>(() => [
    ...DEFAULT_AI_CATEGORIES
  ]);
  const [filters, setFilters] = useState<FilterCriteria>(DEFAULT_FILTERS);
  const deferredFilters = useDeferredValue(filters);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [overwriteBulk, setOverwriteBulk] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoSnapshot | null>(null);
  const [banner, setBanner] = useState<string>(
    "数据实时与浏览器扩展本地存储同步；X 登录凭据绝不离开 x.com 页面。"
  );

  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [aiRunning, setAiRunning] = useState(false);
  const [aiProgress, setAiProgress] = useState<ProgressUpdate | null>(null);
  const aiCtrlRef = useRef<TaskController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const reload = useCallback(async () => {
    const [ds, aiCfg] = await Promise.all([loadDataset(), loadAiSettings()]);
    setDataset(ds);
    setAvailableCategories(aiCfg.categories);
    if (ds.source_user_id) {
      const sched = await loadSchedulerSettings(ds.source_user_id);
      setDailyCap(sched.daily_cap);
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

  // Derived stats
  const stats = useMemo(() => {
    let mutuals = 0;
    let whitelisted = 0;
    let probed = 0;
    let toRemove = 0;
    let done = 0;
    let aiTagged = 0;
    const categoryCounts = new Map<string, number>();
    for (const preset of availableCategories) {
      categoryCounts.set(preset, 0);
    }

    for (const acc of accounts) {
      if (acc.followed_by) mutuals += 1;
      if (acc.whitelisted) whitelisted += 1;
      if (acc.fetched_at || acc.statuses_count === 0) probed += 1;
      if (acc.review_status === "remove" && !acc.whitelisted) toRemove += 1;
      if (acc.review_status === "done") done += 1;
      if (acc.ai_category) {
        aiTagged += 1;
        categoryCounts.set(
          acc.ai_category,
          (categoryCounts.get(acc.ai_category) || 0) + 1
        );
      }
    }

    return {
      total: accounts.length,
      mutuals,
      whitelisted,
      probed,
      toRemove,
      done,
      aiTagged,
      categories: Array.from(categoryCounts.entries())
    };
  }, [accounts, availableCategories]);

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

  const handleReviewChange = useCallback(
    async (accountId: string, nextStatus: ReviewStatus) => {
      if (!dataset.source_user_id) return;
      await saveReviewChanges(dataset.source_user_id, [
        { account_id: accountId, review_status: nextStatus }
      ]);
      const q = await rebuildUnfollowQueue(dataset.source_user_id);
      setBanner(`已更新标记并实时同步至待执行队列（当前待取关 ${q.queued} 人）。`);
      await reload();
    },
    [dataset.source_user_id, reload]
  );

  const handleToggleWhitelist = useCallback(
    async (accountId: string, nextWhitelisted: boolean) => {
      if (!dataset.source_user_id) return;
      await updateWhitelist(dataset.source_user_id, [accountId], nextWhitelisted);
      setBanner(
        nextWhitelisted
          ? "已加入永久白名单，自动锁定为「保留」并从任何取关队列排除。"
          : "已移出永久白名单。"
      );
      await reload();
    },
    [dataset.source_user_id, reload]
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
      setBanner(`已将该账号分类修改为「${nextCategory}」。`);
      await reload();
    },
    [dataset.source_user_id, reload]
  );

  const applySmartRule = async (rule: SmartPresetRule) => {
    if (!dataset.source_user_id) return;
    const matched = accounts.filter(rule.match);
    if (matched.length === 0) {
      setBanner(`当前没有符合「${rule.title}」的未处理账号。`);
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
      setBanner(`已将 ${matched.length} 位互关好友加入永久白名单保护！`);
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
    setBanner(
      `智能规则「${rule.title}」已将 ${matched.length} 个账号加入待取关队列（当前队列共 ${q.queued} 人）。`
    );
    await reload();
  };

  const handleBulkReview = async (targetStatus: ReviewStatus) => {
    if (!dataset.source_user_id || filtered.length === 0) return;
    const candidates = filtered.filter((acc) => {
      if (acc.review_status === "done") return false;
      if (targetStatus === "remove" && acc.whitelisted) return false;
      if (!overwriteBulk && targetStatus !== "" && acc.review_status !== "") return false;
      return true;
    });
    if (candidates.length === 0) {
      setBanner("当前筛选结果中没有可变更的账号（白名单与已完成项自动受保护）。");
      return;
    }

    setUndoStack({
      label: `批量设置 ${candidates.length} 人`,
      reviews: candidates.map((a) => ({
        account_id: a.account_id,
        review_status: a.review_status
      }))
    });

    await saveReviewChanges(
      dataset.source_user_id,
      candidates.map((a) => ({
        account_id: a.account_id,
        review_status: targetStatus
      }))
    );
    const q = await rebuildUnfollowQueue(dataset.source_user_id);
    setBanner(
      `已批量更新 ${candidates.length} 个账号标记；当前待取消队列共 ${q.queued} 人。`
    );
    await reload();
  };

  const handleBulkWhitelist = async () => {
    if (!dataset.source_user_id || filtered.length === 0) return;
    const targets = filtered.filter((a) => !a.whitelisted);
    if (targets.length === 0) return;
    setUndoStack({
      label: `批量白名单 ${targets.length} 人`,
      reviews: targets.map((a) => ({
        account_id: a.account_id,
        review_status: a.review_status
      })),
      whitelistRestore: {
        ids: targets.map((a) => a.account_id),
        value: false
      }
    });
    await updateWhitelist(
      dataset.source_user_id,
      targets.map((a) => a.account_id),
      true
    );
    setBanner(`已将筛选出的 ${targets.length} 个账号加入永久白名单！`);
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
    setBanner(`已撤销「${undoStack.label}」。`);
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
      if (rows.length === 0) throw new Error("CSV 文件中没有有效数据行。");
      const { sourceUserId, accounts: imported } = normalizeCsvRowsToAccounts(
        rows,
        dataset.source_user_id || "10000001"
      );
      if (!sourceUserId) {
        throw new Error("CSV 缺少 source_user_id，请先导出一次关注列表或确认备份格式。");
      }
      await restoreFullDatasetFromAccounts(sourceUserId, imported);
      setBanner(`成功从 ${file.name} 导入恢复 ${imported.length} 个账号及审核标记！`);
      await reload();
    } catch (err: any) {
      setBanner(`CSV 导入失败：${err?.message || String(err)}`);
    }
  };

  const handleLoadDemoData = async () => {
    const demoAccounts = buildDemoAccounts("88482026");
    await restoreFullDatasetFromAccounts("88482026", demoAccounts);
    setBanner(
      "已载入 12 条高仿真演示账号（含互关开发者、停更项目、抽奖号、0 推小号与封禁号），可直接体验智能规则与 AI 分类！"
    );
    await reload();
  };

  const handleClearData = async () => {
    if (!dataset.source_user_id) return;
    if (
      !window.confirm(
        `确定清空当前账号 (${dataset.source_user_id}) 在本地保存的插件数据吗？不会对你的 X 账号执行任何取关。`
      )
    ) {
      return;
    }
    await clearActiveAccountData(dataset.source_user_id);
    setUndoStack(null);
    setBanner("当前账号的本地缓存数据已清空。");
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
      setBanner(`AI 领域打标完成，共更新 ${count} 个账号标签！`);
      await reload();
    } catch (err: any) {
      setAiProgress({
        phase: "error",
        message: err?.message || String(err)
      });
    } finally {
      aiCtrlRef.current = null;
      setAiRunning(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Sticky Top Navbar */}
      <header className="sticky top-0 z-30 bg-white/90 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-slate-900 text-white font-black flex items-center justify-center shadow-xs">
              X
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold tracking-tight">
                  X Follow Cleaner Pro
                </h1>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 font-semibold">
                  本地零后端工作台
                </span>
              </div>
              <p className="text-xs text-slate-500">
                {dataset.source_user_id
                  ? `当前绑定 UID: ${dataset.source_user_id}`
                  : "尚未绑定账号 · 可前往 x.com 一键自动捕获或导入 CSV"}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAiModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold shadow-xs transition cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>AI 智能分类 ({stats.aiTagged})</span>
            </button>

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
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>导入 CSV</span>
            </button>

            <button
              type="button"
              disabled={accounts.length === 0}
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition cursor-pointer disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
              <span>导出备份 CSV</span>
            </button>

            <a
              href="https://x.com/following"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition"
            >
              <span>返回 X 执行取关 ({stats.toRemove})</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      </header>

      <main className="max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 space-y-6 flex-1">
        {/* Status Banner */}
        <div className="rounded-2xl bg-sky-50/90 border border-sky-200 px-4 py-3 text-xs text-sky-950 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-sky-600 shrink-0" />
            <span>{banner}</span>
          </div>
          {accounts.length === 0 ? (
            <button
              type="button"
              onClick={handleLoadDemoData}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-semibold cursor-pointer"
            >
              <Play className="w-3 h-3" />
              <span>载入演示数据体验全流程</span>
            </button>
          ) : null}
        </div>

        {/* Metrics Overview Cards */}
        <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="rounded-2xl bg-white border border-slate-200 p-4">
            <div className="text-xs text-slate-500">全部关注</div>
            <div className="text-2xl font-black mt-1">{stats.total.toLocaleString("zh-CN")}</div>
          </div>
          <div className="rounded-2xl bg-white border border-slate-200 p-4">
            <div className="text-xs text-slate-500">互相关注好友</div>
            <div className="text-2xl font-black text-emerald-600 mt-1">
              {stats.mutuals.toLocaleString("zh-CN")}
            </div>
          </div>
          <div className="rounded-2xl bg-white border border-slate-200 p-4">
            <div className="text-xs text-slate-500">永久白名单保护</div>
            <div className="text-2xl font-black text-teal-600 mt-1">
              {stats.whitelisted.toLocaleString("zh-CN")}
            </div>
          </div>
          <div className="rounded-2xl bg-white border border-slate-200 p-4">
            <div className="text-xs text-slate-500">活跃时间已探测</div>
            <div className="text-2xl font-black text-sky-600 mt-1">
              {stats.probed} <span className="text-sm font-normal text-slate-400">/ {stats.total}</span>
            </div>
          </div>
          <div className="rounded-2xl bg-white border border-slate-200 p-4">
            <div className="text-xs text-slate-500">待取关队列</div>
            <div className="text-2xl font-black text-rose-600 mt-1">
              {stats.toRemove.toLocaleString("zh-CN")}
            </div>
          </div>
          <div className="rounded-2xl bg-white border border-slate-200 p-4">
            <div className="text-xs text-slate-500">24h 安全熔断额度</div>
            <div className="text-2xl font-black text-slate-700 mt-1">
              {computeRolling24hQuota(accounts, dailyCap).usedLast24h}{" "}
              <span className="text-sm font-normal text-slate-400">/ {dailyCap}</span>
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              累计已清 {stats.done.toLocaleString("zh-CN")} 人
            </div>
          </div>
        </section>

        {/* Smart Preset Rules */}
        <section className="rounded-2xl bg-white border border-slate-200 p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Wand2 className="w-4 h-4 text-amber-500" />
              <h2 className="text-sm font-bold">一键智能规则包（自动跳过永久白名单）</h2>
            </div>
            {undoStack ? (
              <button
                type="button"
                onClick={handleUndo}
                className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-800 cursor-pointer"
              >
                <Undo2 className="w-3.5 h-3.5" />
                <span>撤销「{undoStack.label}」</span>
              </button>
            ) : null}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3">
            {SMART_PRESET_RULES.map((rule) => {
              const count = ruleMatchCounts[rule.id] || 0;
              const isProtect = rule.actionType === "add_whitelist";
              return (
                <div
                  key={rule.id}
                  className={`rounded-xl border p-3.5 flex flex-col justify-between gap-3 ${
                    isProtect
                      ? "border-emerald-200 bg-emerald-50/40"
                      : "border-slate-200 bg-slate-50/60"
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                          isProtect
                            ? "bg-emerald-100 text-emerald-800"
                            : "bg-amber-100 text-amber-900"
                        }`}
                      >
                        {rule.badge}
                      </span>
                      <span className="text-xs font-bold text-slate-700">
                        命中 {count} 人
                      </span>
                    </div>
                    <h3 className="text-xs font-bold text-slate-900">{rule.title}</h3>
                    <p className="text-[11px] text-slate-600 leading-relaxed">
                      {rule.description}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={count === 0}
                    onClick={() => applySmartRule(rule)}
                    className={`w-full py-1.5 px-3 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      isProtect
                        ? "bg-emerald-600 hover:bg-emerald-700 text-white"
                        : "bg-slate-900 hover:bg-slate-800 text-white"
                    }`}
                  >
                    {isProtect ? `一键保护 (${count})` : `一键加入待取关 (${count})`}
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        {/* Multi-Dimensional Filters */}
        <section className="rounded-2xl bg-white border border-slate-200 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Filter className="w-4 h-4 text-sky-600" />
              <h2 className="text-sm font-bold">多维组合筛选器</h2>
            </div>
            <button
              type="button"
              onClick={() => {
                setFilters(DEFAULT_FILTERS);
                setPage(1);
              }}
              className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>重置全部筛选</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 gap-3 text-xs">
            <label className="sm:col-span-2 space-y-1">
              <span className="text-slate-500 font-medium">搜索昵称 / @用户名 / 简介关键词 / ID</span>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={filters.query}
                  onChange={(e) => {
                    setFilters((p) => ({ ...p, query: e.target.value }));
                    setPage(1);
                  }}
                  placeholder="例如：web3、giveaway、AI、用户名…"
                  className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-sky-500"
                />
              </div>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">互关关系</span>
              <select
                value={filters.relationship}
                onChange={(e) => {
                  setFilters((p) => ({
                    ...p,
                    relationship: e.target.value as FilterCriteria["relationship"]
                  }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">全部关系</option>
                <option value="one_way">单向关注（对方未回关）</option>
                <option value="mutual">互相关注（好友）</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">AI 领域分类</span>
              <select
                value={filters.aiCategory}
                onChange={(e) => {
                  setFilters((p) => ({ ...p, aiCategory: e.target.value }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">全部分类</option>
                <option value="untagged">未分类</option>
                {stats.categories.map(([cat, cnt]) => (
                  <option key={cat} value={cat}>
                    {cat} ({cnt})
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">审核与处理状态</span>
              <select
                value={filters.reviewFilter}
                onChange={(e) => {
                  setFilters((p) => ({
                    ...p,
                    reviewFilter: e.target.value as FilterCriteria["reviewFilter"]
                  }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">全部状态</option>
                <option value="undecided">未决定</option>
                <option value="remove">待取消</option>
                <option value="keep">保留</option>
                <option value="done">已取关完成</option>
                <option value="skipped">异常跳过</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">排序方式</span>
              <select
                value={filters.sortBy}
                onChange={(e) => {
                  setFilters((p) => ({
                    ...p,
                    sortBy: e.target.value as FilterCriteria["sortBy"]
                  }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="inactive_desc">停更最久优先（含 0 推文）</option>
                <option value="inactive_asc">最近活跃优先</option>
                <option value="followers_asc">粉丝数：由低到高</option>
                <option value="followers_desc">粉丝数：由高到低</option>
                <option value="statuses_asc">总推文数：由少到多</option>
                <option value="name_asc">用户名 A → Z</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">停更至少 (天)</span>
              <input
                type="number"
                min={0}
                value={filters.minInactive ?? ""}
                onChange={(e) => {
                  const v = e.target.value === "" ? null : Number(e.target.value);
                  setFilters((p) => ({ ...p, minInactive: v }));
                  setPage(1);
                }}
                placeholder="不限"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">粉丝至多 (人)</span>
              <input
                type="number"
                min={0}
                value={filters.maxFollowers ?? ""}
                onChange={(e) => {
                  const v = e.target.value === "" ? null : Number(e.target.value);
                  setFilters((p) => ({ ...p, maxFollowers: v }));
                  setPage(1);
                }}
                placeholder="不限"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">探测状态</span>
              <select
                value={filters.probeState}
                onChange={(e) => {
                  setFilters((p) => ({
                    ...p,
                    probeState: e.target.value as FilterCriteria["probeState"]
                  }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">全部探测状态</option>
                <option value="ok">成功获取动态</option>
                <option value="empty">0 推文 / 空时间线</option>
                <option value="pending">尚未探测</option>
                <option value="abnormal">冻结 / 不存在 / 受保护</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">蓝标认证</span>
              <select
                value={filters.verifiedFilter}
                onChange={(e) => {
                  setFilters((p) => ({
                    ...p,
                    verifiedFilter: e.target.value as FilterCriteria["verifiedFilter"]
                  }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">全部</option>
                <option value="unverified">仅非蓝标</option>
                <option value="verified">仅蓝标认证</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-slate-500 font-medium">白名单状态</span>
              <select
                value={filters.whitelistFilter}
                onChange={(e) => {
                  setFilters((p) => ({
                    ...p,
                    whitelistFilter: e.target.value as FilterCriteria["whitelistFilter"]
                  }));
                  setPage(1);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">全部</option>
                <option value="not_whitelisted">不含白名单</option>
                <option value="whitelisted">仅看白名单</option>
              </select>
            </label>
          </div>

          {/* Category Quick Pills */}
          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100 text-xs">
            <span className="text-slate-400 font-medium mr-1">领域快筛：</span>
            <button
              type="button"
              onClick={() => {
                setFilters((p) => ({ ...p, aiCategory: "all" }));
                setPage(1);
              }}
              className={`px-2.5 py-1 rounded-full border font-medium transition cursor-pointer ${
                filters.aiCategory === "all"
                  ? "bg-violet-600 text-white border-violet-600"
                  : "bg-violet-50/50 text-slate-700 border-slate-200 hover:bg-violet-50"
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
                      : "bg-white text-slate-700 border-slate-200 hover:border-violet-300 hover:bg-violet-50/40"
                  }`}
                >
                  {cat} ({cnt})
                </button>
              );
            })}
          </div>

          {/* Quick Filter Chips */}
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <span className="text-slate-400 font-medium">快捷筛选：</span>
            {[30, 90, 180, 365, 730].map((d) => {
              const active = filters.minInactive === d;
              return (
                <button
                  key={d}
                  type="button"
                  onClick={() => {
                    setFilters((p) => ({ ...p, minInactive: active ? null : d }));
                    setPage(1);
                  }}
                  className={`px-3 py-1 rounded-full border font-medium transition cursor-pointer ${
                    active
                      ? "bg-slate-900 text-white border-slate-900"
                      : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                  }`}
                >
                  {d >= 365 ? `${d / 365} 年+停更` : `${d} 天+停更`}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => {
                setFilters((p) => ({ ...p, zeroPostsOnly: !p.zeroPostsOnly }));
                setPage(1);
              }}
              className={`px-3 py-1 rounded-full border font-medium transition cursor-pointer ${
                filters.zeroPostsOnly
                  ? "bg-amber-600 text-white border-amber-600"
                  : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
              }`}
            >
              0 推文潜水号
            </button>
            <button
              type="button"
              onClick={() => {
                setFilters((p) => ({
                  ...p,
                  relationship: p.relationship === "one_way" ? "all" : "one_way"
                }));
                setPage(1);
              }}
              className={`px-3 py-1 rounded-full border font-medium transition cursor-pointer ${
                filters.relationship === "one_way"
                  ? "bg-sky-600 text-white border-sky-600"
                  : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
              }`}
            >
              仅看未回关
            </button>
          </div>
        </section>

        {/* Results Batch Toolbar */}
        <section className="space-y-3">
          <div className="rounded-2xl bg-white border border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <span className="font-bold text-slate-900 text-sm">
                当前符合条件：{filtered.length.toLocaleString("zh-CN")} 人
              </span>
              <label className="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overwriteBulk}
                  onChange={(e) => setOverwriteBulk(e.target.checked)}
                />
                <span>批量操作覆盖已标记项（白名单始终受保护）</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button
                type="button"
                disabled={filtered.length === 0}
                onClick={handleBulkWhitelist}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-semibold cursor-pointer disabled:opacity-40"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>全部进白名单</span>
              </button>
              <button
                type="button"
                disabled={filtered.length === 0}
                onClick={() => handleBulkReview("keep")}
                className="px-3 py-1.5 rounded-xl bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 font-semibold cursor-pointer disabled:opacity-40"
              >
                全部保留
              </button>
              <button
                type="button"
                disabled={filtered.length === 0}
                onClick={() => handleBulkReview("remove")}
                className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold cursor-pointer disabled:opacity-40"
              >
                全部标为待取消
              </button>
              <button
                type="button"
                disabled={filtered.length === 0}
                onClick={() => handleBulkReview("")}
                className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 font-semibold cursor-pointer disabled:opacity-40"
              >
                清空标记
              </button>
            </div>
          </div>

          {/* Account Cards List */}
          {pageRows.length > 0 ? (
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
            </div>
          ) : (
            <div className="rounded-2xl bg-white border border-dashed border-slate-300 p-12 text-center space-y-3">
              <p className="text-base font-bold text-slate-800">
                {accounts.length > 0
                  ? "没有匹配当前筛选条件的账号"
                  : "尚未载入关注账号数据"}
              </p>
              <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                {accounts.length > 0
                  ? "试试放宽筛选条件，或点击右上角「重置全部筛选」。"
                  : "安装扩展后打开 x.com 你的「正在关注」页面即可零配置一键导出，也可以导入已有 CSV 备份或载入演示数据体验。"}
              </p>
              {accounts.length === 0 ? (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={handleLoadDemoData}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>立即载入 12 条高仿真演示数据体验</span>
                  </button>
                </div>
              ) : null}
            </div>
          )}

          {/* Pagination Footer */}
          {filtered.length > 0 ? (
            <div className="rounded-2xl bg-white border border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3 text-slate-600">
                <span>
                  第 <strong>{safePage}</strong> / <strong>{totalPages}</strong> 页（共{" "}
                  {filtered.length} 人）
                </span>
                <label className="inline-flex items-center gap-1.5">
                  <span>每页</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                    className="border border-slate-200 rounded-lg px-2 py-1 bg-white"
                  >
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                    <option value={200}>200</option>
                  </select>
                </label>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold disabled:opacity-40 cursor-pointer"
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold disabled:opacity-40 cursor-pointer"
                >
                  下一页
                </button>
              </div>
            </div>
          ) : null}
        </section>
      </main>

      <footer className="border-t border-slate-200 bg-white py-4 px-6 mt-8">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500">
          <span>
            X Follow Cleaner Pro · Local-First Chrome/Edge MV3 扩展 · 所有凭据与关注数据仅保存在本地浏览器
          </span>
          {dataset.source_user_id ? (
            <button
              type="button"
              onClick={handleClearData}
              className="inline-flex items-center gap-1 text-rose-600 hover:text-rose-700 font-medium cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>清除当前账号本地缓存数据</span>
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
