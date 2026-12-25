import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Check,
  CheckCircle2,
  Clock,
  Coffee,
  Download,
  ExternalLink,
  Globe,
  Play,
  Rocket,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Trees,
  Undo2,
  Upload,
  UserCheck,
  Users
} from "lucide-react";
import type {
  DatasetSnapshot,
  ListScope,
  ProgressUpdate,
  ReviewStatus
} from "../shared/types";
import {
  clearActiveAccountData,
  createEmptyDataset,
  DEFAULT_AI_CATEGORIES,
  DEFAULT_SCHEDULER_SETTINGS,
  getActiveScope,
  getLocale,
  getStorageAdapter,
  loadAiSettings,
  loadDataset,
  loadSchedulerSettings,
  rebuildUnfollowQueue,
  releaseAllLocalLeases,
  requestAutoStartUnfollow,
  restoreFullDatasetFromAccounts,
  saveAiTags,
  saveReviewChanges,
  setActiveScope,
  setLocale as persistLocale,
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
  computeFollowersAnalytics,
  DEFAULT_FILTERS,
  filterAndSortAccounts,
  type FilterCriteria,
  getSmartRulesForScope,
  isAccountChecked,
  isMutualForScope,
  MAX_METRICS_ENRICH_BATCH_SIZE,
  MAX_PROBE_BATCH_SIZE,
  needsMetricsEnrichment,
  type SmartPresetRule
} from "../shared/smart-rules";
import {
  detectDefaultLocale,
  localizeCategory,
  localizeRule,
  t,
  type Locale
} from "../shared/i18n";
import { runAiClassification } from "../shared/ai-classifier";
import {
  runMetricsEnrichment,
  runProfileProbe,
  TaskController
} from "../shared/engines";
import { buildDemoAccounts, buildDemoFollowers } from "../shared/demo-data";
import { AccountCard } from "./components/AccountCard";
import { AiSettingsModal } from "./components/AiSettingsModal";
import { ChristmasTreeStudio } from "../christmas/ChristmasTreeStudio";
import {
  mergeFriendsForChristmasTree,
  parseInteractionsFromXPayloads,
  upgradeXAvatarUrl
} from "../christmas/interaction-ranker";
import type { ChristmasTreeDataPayload } from "../christmas/types";

type WizardStep = 1 | 2 | 3;

interface UndoSnapshot {
  label: string;
  scope: ListScope;
  reviews: Array<{ account_id: string; review_status: ReviewStatus }>;
  whitelistRestore?: { ids: string[]; value: boolean };
}

export function DashboardApp() {
  const [locale, setLocaleState] = useState<Locale>(() => detectDefaultLocale());
  const [scope, setScopeState] = useState<ListScope>("following");
  const scopeRef = useRef<ListScope>("following");
  const [followingCountBadge, setFollowingCountBadge] = useState<number>(0);
  const [followersCountBadge, setFollowersCountBadge] = useState<number>(0);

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

  const [probeRunning, setProbeRunning] = useState(false);
  const [probeProgress, setProbeProgress] = useState<ProgressUpdate | null>(null);
  const probeCtrlRef = useRef<TaskController | null>(null);

  const [enrichRunning, setEnrichRunning] = useState(false);
  const [enrichProgress, setEnrichProgress] = useState<ProgressUpdate | null>(null);
  const enrichCtrlRef = useRef<TaskController | null>(null);

  const [showChristmasView, setShowChristmasView] = useState<boolean>(
    () => typeof window !== "undefined" && window.location.hash === "#christmas"
  );
  const [allSyncedAccounts, setAllSyncedAccounts] = useState<DatasetSnapshot["accounts"]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isFollowers = scope === "followers";
  const actionLabel = isFollowers
    ? t(locale, "移除粉丝", "Remove Followers")
    : t(locale, "取消关注", "Unfollow");
  const listNoun = isFollowers
    ? t(locale, "粉丝", "Followers")
    : t(locale, "关注", "Following");

  const showNotice = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  const reload = useCallback(async (explicitScope?: ListScope) => {
    const [activeScope, savedLocale, dsFollowing, dsFollowers, aiCfg] =
      await Promise.all([
        explicitScope ? Promise.resolve(explicitScope) : getActiveScope(),
        getLocale(),
        loadDataset("", "following"),
        loadDataset("", "followers"),
        loadAiSettings()
      ]);

    scopeRef.current = activeScope;
    setScopeState(activeScope);
    setLocaleState(savedLocale);

    setFollowingCountBadge(dsFollowing.accounts.length);
    setFollowersCountBadge(dsFollowers.accounts.length);
    setAllSyncedAccounts([...dsFollowing.accounts, ...dsFollowers.accounts]);

    const ds = activeScope === "followers" ? dsFollowers : dsFollowing;
    setDataset(ds);
    setAvailableCategories(aiCfg.categories);

    const resolvedUid =
      ds.source_user_id ||
      dsFollowing.source_user_id ||
      dsFollowers.source_user_id;
    if (resolvedUid) {
      const sched = await loadSchedulerSettings(resolvedUid);
      setDailyCap(sched.daily_cap);
      setIntervalSec(sched.interval_seconds);
    }

    if (!stepInitializedRef.current) {
      stepInitializedRef.current = true;
      if (ds.accounts.length === 0) {
        setStep(1);
      } else {
        const toRemove = ds.accounts.filter(
          (a) => a.review_status === "remove" && !a.whitelisted
        ).length;
        setStep(toRemove > 0 ? 3 : 2);
      }
    }
  }, []);

  useEffect(() => {
    void reload();
    const unsub = getStorageAdapter().subscribe(() => {
      void reload(scopeRef.current);
    });
    const onUnload = () => {
      void releaseAllLocalLeases();
    };
    const onHash = () => {
      if (window.location.hash === "#christmas") {
        setShowChristmasView(true);
      }
    };
    window.addEventListener("pagehide", onUnload);
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("hashchange", onHash);
    return () => {
      unsub();
      window.removeEventListener("pagehide", onUnload);
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("hashchange", onHash);
    };
  }, [reload]);

  const handleToggleLocale = async () => {
    const next: Locale = locale === "zh" ? "en" : "zh";
    setLocaleState(next);
    await persistLocale(next);
  };

  const handleSwitchScope = async (nextScope: ListScope) => {
    if (nextScope === scopeRef.current) return;
    await setActiveScope(nextScope);
    scopeRef.current = nextScope;
    setScopeState(nextScope);
    setFilters(DEFAULT_FILTERS);
    setPage(1);
    setUndoStack(null);
    stepInitializedRef.current = false;
    await reload(nextScope);
  };

  const accounts = dataset.accounts;
  const activeRules = useMemo(() => getSmartRulesForScope(scope), [scope]);

  const stats = useMemo(() => {
    let mutuals = 0;
    let unprotectedMutuals = 0;
    let whitelisted = 0;
    let toRemove = 0;
    let done = 0;
    let checked = 0;
    let missingMetrics = 0;
    const categoryCounts = new Map<string, number>();
    for (const preset of availableCategories) {
      categoryCounts.set(preset, 0);
    }

    for (const acc of accounts) {
      if (isMutualForScope(acc, scope)) {
        mutuals += 1;
        if (!acc.whitelisted) unprotectedMutuals += 1;
      }
      if (acc.whitelisted) whitelisted += 1;
      if (acc.review_status === "remove" && !acc.whitelisted) toRemove += 1;
      if (acc.review_status === "done") done += 1;
      if (isAccountChecked(acc)) checked += 1;
      if (needsMetricsEnrichment(acc)) missingMetrics += 1;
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
      checked,
      missingMetrics,
      categories: Array.from(categoryCounts.entries())
    };
  }, [accounts, availableCategories, scope]);

  const followerAnalytics = useMemo(
    () => (isFollowers ? computeFollowersAnalytics(accounts) : null),
    [accounts, isFollowers]
  );

  const quota = useMemo(
    () => computeRolling24hQuota(accounts, dailyCap),
    [accounts, dailyCap]
  );

  const filtered = useMemo(
    () => filterAndSortAccounts(accounts, deferredFilters, scope),
    [accounts, deferredFilters, scope]
  );

  const ruleMatchCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const rule of activeRules) {
      map[rule.id] = accounts.filter(rule.match).length;
    }
    return map;
  }, [accounts, activeRules]);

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
      await saveReviewChanges(
        dataset.source_user_id,
        [{ account_id: accountId, review_status: nextStatus }],
        { scope }
      );
      await rebuildUnfollowQueue(dataset.source_user_id, scope);
      await reload(scope);
    },
    [dataset.source_user_id, reload, scope]
  );

  const handleToggleWhitelist = useCallback(
    async (accountId: string, nextWhitelisted: boolean) => {
      if (!dataset.source_user_id) return;
      await updateWhitelist(dataset.source_user_id, [accountId], nextWhitelisted);
      showNotice(
        nextWhitelisted
          ? t(
              locale,
              "已加入永久白名单保护（关注与粉丝模式同步生效）。",
              "Added to permanent whitelist (shared across Following & Followers)."
            )
          : t(locale, "已移出白名单。", "Removed from whitelist.")
      );
      await reload(scope);
    },
    [dataset.source_user_id, locale, reload, scope, showNotice]
  );

  const handleCategoryChange = useCallback(
    async (accountId: string, nextCategory: string) => {
      if (!dataset.source_user_id || !nextCategory) return;
      await saveAiTags(dataset.source_user_id, [
        {
          account_id: accountId,
          category: nextCategory,
          confidence: 1,
          reason: t(locale, "手动修改分类", "Manually categorized"),
          source: "manual",
          tagged_at: nowIso()
        }
      ]);
      await reload(scope);
    },
    [dataset.source_user_id, locale, reload, scope]
  );

  const applySmartRule = async (rule: SmartPresetRule) => {
    if (!dataset.source_user_id) return;
    const ruleText = localizeRule(rule, locale);
    const matched = accounts.filter(rule.match);
    if (matched.length === 0) {
      showNotice(
        t(
          locale,
          `当前没有符合「${ruleText.title}」的账号。`,
          `No accounts match "${ruleText.title}".`
        )
      );
      return;
    }

    if (rule.actionType === "add_whitelist") {
      setUndoStack({
        label: ruleText.title,
        scope,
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
      showNotice(
        t(
          locale,
          `已将 ${matched.length} 位互关好友加入永久白名单！`,
          `Added ${matched.length} mutual friends to the permanent whitelist!`
        )
      );
      await reload(scope);
      return;
    }

    setUndoStack({
      label: ruleText.title,
      scope,
      reviews: matched.map((a) => ({
        account_id: a.account_id,
        review_status: a.review_status
      }))
    });
    await saveReviewChanges(
      dataset.source_user_id,
      matched.map((a) => ({ account_id: a.account_id, review_status: "remove" })),
      { scope }
    );
    const q = await rebuildUnfollowQueue(dataset.source_user_id, scope);
    showNotice(
      t(
        locale,
        `已标记 ${matched.length} 人为${actionLabel}（当前共 ${q.queued} 人）。`,
        `Marked ${matched.length} accounts for ${actionLabel} (${q.queued} total in queue).`
      )
    );
    await reload(scope);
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
          ? t(
              locale,
              `全部标记为${actionLabel} (${candidates.length}人)`,
              `Mark all to ${actionLabel} (${candidates.length})`
            )
          : t(
              locale,
              `全部标记为保留 (${candidates.length}人)`,
              `Mark all as Keep (${candidates.length})`
            ),
      scope,
      reviews: candidates.map((a) => ({
        account_id: a.account_id,
        review_status: a.review_status
      }))
    });
    await saveReviewChanges(
      dataset.source_user_id,
      candidates.map((a) => ({ account_id: a.account_id, review_status: targetStatus })),
      { scope }
    );
    await rebuildUnfollowQueue(dataset.source_user_id, scope);
    showNotice(
      targetStatus === "remove"
        ? t(
            locale,
            `已将当前筛选的 ${candidates.length} 个账号全部标记为${actionLabel}！`,
            `Marked all ${candidates.length} filtered accounts for ${actionLabel}!`
          )
        : t(
            locale,
            `已将当前筛选的 ${candidates.length} 个账号全部标记为保留。`,
            `Marked all ${candidates.length} filtered accounts as Keep.`
          )
    );
    await reload(scope);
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
    await saveReviewChanges(dataset.source_user_id, undoStack.reviews, {
      scope: undoStack.scope
    });
    await rebuildUnfollowQueue(dataset.source_user_id, undoStack.scope);
    showNotice(
      t(locale, `已撤销「${undoStack.label}」。`, `Undid "${undoStack.label}".`)
    );
    setUndoStack(null);
    await reload(scope);
  };

  const handleJumpAndAutoExecute = async () => {
    if (!dataset.source_user_id || stats.toRemove === 0) return;
    await setActiveScope(scope);
    await rebuildUnfollowQueue(dataset.source_user_id, scope);

    const hasChromeRuntime =
      typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);

    if (hasChromeRuntime) {
      await chrome.runtime.sendMessage({
        type: "XFC_LAUNCH_AND_RUN_UNFOLLOW",
        sourceUserId: dataset.source_user_id,
        scope
      });
    } else {
      await requestAutoStartUnfollow(dataset.source_user_id, scope);
      window.open(
        isFollowers ? "https://x.com/followers" : "https://x.com/following",
        "_blank",
        "noopener,noreferrer"
      );
    }
  };

  const handleExportCsv = () => {
    if (accounts.length === 0) return;
    const csv = toCSV(accounts, dataset.source_user_id);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `x_${scope}_cleaner_pro_${new Date().toISOString().slice(0, 10)}.csv`;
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
      if (rows.length === 0) throw new Error(t(locale, "CSV 文件为空。", "CSV file is empty."));
      const { sourceUserId, accounts: imported } = normalizeCsvRowsToAccounts(
        rows,
        dataset.source_user_id || "10000001"
      );
      stepInitializedRef.current = true;
      await restoreFullDatasetFromAccounts(sourceUserId, imported, scope);
      showNotice(
        t(
          locale,
          `成功导入 ${imported.length} 个${listNoun}账号！`,
          `Imported ${imported.length} ${listNoun.toLowerCase()} accounts!`
        )
      );
      setStep(2);
      await reload(scope);
    } catch (err: any) {
      showNotice(
        t(locale, `导入失败：${err?.message || String(err)}`, `Import failed: ${err?.message || String(err)}`)
      );
    }
  };

  const handleLoadDemoData = async () => {
    stepInitializedRef.current = true;
    const demoAccounts = isFollowers
      ? buildDemoFollowers("88482026")
      : buildDemoAccounts("88482026");
    await restoreFullDatasetFromAccounts("88482026", demoAccounts, scope);
    showNotice(
      isFollowers
        ? t(
            locale,
            `已载入 ${demoAccounts.length} 条仿真粉丝样本，自动生成粉丝健康度、僵尸粉占比与受众领域画像！`,
            `Loaded ${demoAccounts.length} demo followers with health score, bot ratio, and audience categories!`
          )
        : t(
            locale,
            `已载入 ${demoAccounts.length} 条仿真关注样本，并自动完成 13 大领域分类！`,
            `Loaded ${demoAccounts.length} demo accounts across 13 categories!`
          )
    );
    setStep(2);
    await reload(scope);
  };

  const handleClearData = async () => {
    if (!dataset.source_user_id) return;
    const confirmed = window.confirm(
      t(
        locale,
        `确定清空当前「${isFollowers ? "我的粉丝" : "我关注的人"}」本地缓存吗？不会影响你的 X 账号。`,
        `Clear local cache for "${isFollowers ? "Followers" : "Following"}"? This does not affect your X account.`
      )
    );
    if (!confirmed) return;
    await clearActiveAccountData(dataset.source_user_id, scope);
    setUndoStack(null);
    setStep(1);
    showNotice(t(locale, `当前${listNoun}缓存已清空。`, "Local cache cleared."));
    await reload(scope);
  };

  const startAiTask = async (mode: "heuristic" | "llm", overwrite: boolean) => {
    const ctrl = new TaskController();
    aiCtrlRef.current = ctrl;
    setAiRunning(true);
    try {
      const count = await runAiClassification({
        sourceUserId: dataset.source_user_id,
        scope,
        mode,
        overwriteExisting: overwrite,
        controller: ctrl,
        onProgress: setAiProgress
      });
      showNotice(
        t(
          locale,
          `已完成 ${count} 个${listNoun}账号的 AI 分类更新。`,
          `Updated categories for ${count} accounts.`
        )
      );
      await reload(scope);
    } catch (err: any) {
      setAiProgress({ phase: "error", message: err?.message || String(err) });
    } finally {
      aiCtrlRef.current = null;
      setAiRunning(false);
    }
  };

  const handleStartLastPostProbe = async () => {
    if (!dataset.source_user_id || probeRunning) return;
    const hasChromeRuntime =
      typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);
    if (!hasChromeRuntime) {
      showNotice(
        t(
          locale,
          "请在已安装的 Chrome/Edge 扩展工作台中使用「检测最后发推时间」（需后台免 Cookie 请求）。",
          "Last-post probing requires the installed Chrome/Edge extension background worker."
        )
      );
      return;
    }

    const ctrl = new TaskController();
    probeCtrlRef.current = ctrl;
    setProbeRunning(true);
    setProbeProgress({
      phase: "start",
      message: t(
        locale,
        `正在免 Cookie 探测最后发推时间（本批最多 ${MAX_PROBE_BATCH_SIZE} 人，已检测自动跳过）…`,
        `Probing last post dates anonymously (up to ${MAX_PROBE_BATCH_SIZE}, skipping checked)...`
      )
    });

    try {
      await runProfileProbe({
        sourceUserId: dataset.source_user_id,
        scope,
        limit: MAX_PROBE_BATCH_SIZE,
        intervalMs: 900,
        concurrency: 5,
        fetcher: async (screenName) => {
          const res: any = await chrome.runtime.sendMessage({
            type: "XFC_PROBE_PUBLIC_PROFILE",
            screenName
          });
          return res || { status: 0, error: "No response" };
        },
        controller: ctrl,
        onProgress: setProbeProgress
      });
      await reload(scope);
    } catch (err: any) {
      setProbeProgress({ phase: "error", message: err?.message || String(err) });
    } finally {
      probeCtrlRef.current = null;
      setProbeRunning(false);
    }
  };

  const handleStartMetricsEnrich = async () => {
    if (!dataset.source_user_id || enrichRunning) return;
    const hasChromeRuntime =
      typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);
    if (!hasChromeRuntime) {
      showNotice(
        t(
          locale,
          "请在已安装的 Chrome/Edge 扩展工作台中使用「补全粉丝数与发推数」。",
          "Enriching metrics requires the installed Chrome/Edge extension."
        )
      );
      return;
    }

    const ctrl = new TaskController();
    enrichCtrlRef.current = ctrl;
    setEnrichRunning(true);
    setEnrichProgress({
      phase: "start",
      message: t(
        locale,
        `正在通过新版 X 接口补全粉丝数、发推数与蓝标（本批最多 ${MAX_METRICS_ENRICH_BATCH_SIZE} 人，已补全自动跳过）…`,
        `Enriching follower counts, post counts & badges (up to ${MAX_METRICS_ENRICH_BATCH_SIZE}, skipping completed)...`
      )
    });

    try {
      await runMetricsEnrichment({
        sourceUserId: dataset.source_user_id,
        scope,
        limit: MAX_METRICS_ENRICH_BATCH_SIZE,
        intervalMs: 480,
        concurrency: 2,
        priorityAccountIds: filtered.map((a) => a.account_id),
        fetcher: async (screenName) => {
          const res: any = await chrome.runtime.sendMessage({
            type: "XFC_FETCH_USER_DETAILS",
            screenName
          });
          return res || { ok: false, status: 0, data: null, errorText: "NO_X_TAB" };
        },
        controller: ctrl,
        onProgress: setEnrichProgress
      });
      await reload(scope);
    } catch (err: any) {
      setEnrichProgress({ phase: "error", message: err?.message || String(err) });
      await reload(scope);
    } finally {
      enrichCtrlRef.current = null;
      setEnrichRunning(false);
    }
  };

  const christmasInitialData = useMemo<ChristmasTreeDataPayload | null>(() => {
    if (allSyncedAccounts.length === 0) return null;
    const selfHandle = dataset.source_screen_name || "CrazyAIAgent";
    const ranked = mergeFriendsForChristmasTree({
      localAccounts: allSyncedAccounts,
      selfScreenName: selfHandle,
      limit: 24
    });
    if (ranked.length === 0) return null;
    return {
      self: {
        screen_name: selfHandle,
        name: selfHandle,
        avatar_url: upgradeXAvatarUrl("", selfHandle)
      },
      friends: ranked,
      source: "extension_mutuals"
    };
  }, [allSyncedAccounts, dataset.source_screen_name]);

  const handleScanLiveXForChristmas = useCallback(async (): Promise<ChristmasTreeDataPayload> => {
    const hasChromeRuntime =
      typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);
    if (!hasChromeRuntime) {
      throw new Error(
        t(
          locale,
          "请在已安装的 Chrome/Edge 扩展工作台中使用一键读取功能。",
          "Live X scan requires the installed Chrome/Edge extension."
        )
      );
    }

    const res: any = await chrome.runtime.sendMessage({
      type: "XFC_SCAN_X_INTERACTIONS"
    });
    if (!res?.ok) {
      if (res?.errorText === "NO_X_TAB") {
        throw new Error(
          t(
            locale,
            "请先在浏览器打开任意一个已登录的 x.com 页面，再点「一键获取」。",
            "Please keep any logged-in x.com tab open, then click Scan again."
          )
        );
      }
      if (res?.errorText === "X_TAB_NEEDS_REFRESH") {
        throw new Error(
          t(
            locale,
            "请先刷新一下已打开的 x.com 页面（让最新版扩展生效），再点「一键获取」。",
            "Please refresh your open x.com tab so the updated extension loads, then try again."
          )
        );
      }
      if (res?.status === 401 || res?.errorText === "NO_AUTH") {
        throw new Error(
          t(locale, "未检测到 X 登录态，请先登录 x.com。", "Please log into x.com first.")
        );
      }
      throw new Error(res?.errorText || "扫描 X 互动失败，请刷新 x.com 后重试。");
    }

    const selfHandle = res.self?.screen_name || dataset.source_screen_name || "me";
    const selfUid = String(res.self?.user_id || dataset.source_user_id || "");
    const liveInteractions = parseInteractionsFromXPayloads(
      Array.isArray(res.payloads) ? res.payloads : [],
      selfHandle,
      selfUid
    );
    const merged = mergeFriendsForChristmasTree({
      liveInteractions,
      localAccounts: allSyncedAccounts,
      selfScreenName: selfHandle,
      limit: 24
    });

    return {
      self: {
        screen_name: selfHandle,
        name: res.self?.name || selfHandle,
        avatar_url: upgradeXAvatarUrl(res.self?.avatar_url || "", selfHandle)
      },
      friends: merged,
      source: liveInteractions.length > 0 ? "live_x" : "extension_mutuals",
      scannedAt: nowIso()
    };
  }, [allSyncedAccounts, dataset.source_screen_name, dataset.source_user_id, locale]);

  const protectRule = activeRules.find((r) => r.actionType === "add_whitelist")!;
  const removeRules = activeRules.filter((r) => r.actionType === "mark_remove");
  const zombieFollowerRule = activeRules.find((r) => r.id === "zombie_bot_followers");

  const xTargetUrl = isFollowers
    ? dataset.source_screen_name
      ? `https://x.com/${dataset.source_screen_name}/followers`
      : "https://x.com/followers"
    : dataset.source_screen_name
      ? `https://x.com/${dataset.source_screen_name}/following`
      : "https://x.com/following";

  const stepsMeta: Array<{
    num: WizardStep;
    title: string;
    subtitle: string;
    done: boolean;
  }> = [
    {
      num: 1,
      title: isFollowers
        ? t(locale, "第一步：获取粉丝名单", "Step 1: Collect Followers")
        : t(locale, "第一步：获取关注名单", "Step 1: Collect Following"),
      subtitle:
        stats.total > 0
          ? t(locale, `已同步 ${stats.total} 人`, `${stats.total} synced`)
          : t(locale, `去 X 采集${listNoun}或导入`, "Collect on X or import CSV"),
      done: stats.total > 0
    },
    {
      num: 2,
      title: isFollowers
        ? t(locale, "第二步：粉丝画像分析 & 挑选", "Step 2: Analyze & Select")
        : t(locale, "第二步：按分类挑选账号", "Step 2: Filter & Select"),
      subtitle:
        stats.toRemove > 0
          ? t(
              locale,
              `已标记 ${stats.toRemove} 人${actionLabel}`,
              `${stats.toRemove} queued`
            )
          : isFollowers
            ? t(locale, "画像分析与僵尸粉识别", "Health score & bot detection")
            : t(locale, "13 大领域分类筛选", "13 categories & smart rules"),
      done: stats.toRemove > 0
    },
    {
      num: 3,
      title: isFollowers
        ? t(locale, "第三步：自动执行移除粉丝", "Step 3: Auto Remove Followers")
        : t(locale, "第三步：自动执行取消关注", "Step 3: Auto Unfollow"),
      subtitle: t(
        locale,
        `随机拟人间隔 ~${(intervalSec * 0.65).toFixed(1)}–${(intervalSec * 3).toFixed(0)} 秒 · 自动停顿防风控`,
        `Random ~${(intervalSec * 0.65).toFixed(1)}–${(intervalSec * 3).toFixed(0)}s + anti-bot pauses`
      ),
      done: stats.done > 0 && stats.toRemove === 0
    }
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Top Header */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-slate-900 text-white font-black flex items-center justify-center text-sm">
              X
            </div>
            <div>
              <h1 className="text-sm font-bold">X Follow Cleaner Pro</h1>
              <p className="text-[11px] text-slate-500">
                {t(
                  locale,
                  "关注清理 & 粉丝画像移除向导",
                  "Following Cleaner & Follower Analytics"
                )}
              </p>
            </div>
          </div>

          {/* Dual-Mode Segmented Switcher */}
          <div className="inline-flex rounded-2xl bg-slate-100 p-1 border border-slate-200">
            <button
              type="button"
              onClick={() => void handleSwitchScope("following")}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                !isFollowers
                  ? "bg-slate-900 text-white shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <UserCheck className="w-3.5 h-3.5" />
              <span>{t(locale, "管理我关注的人", "Following")}</span>
              {followingCountBadge > 0 ? (
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                    !isFollowers
                      ? "bg-white/20 text-white"
                      : "bg-slate-200 text-slate-600"
                  }`}
                >
                  {followingCountBadge}
                </span>
              ) : null}
            </button>

            <button
              type="button"
              onClick={() => void handleSwitchScope("followers")}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                isFollowers
                  ? "bg-indigo-600 text-white shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>{t(locale, "分析与清理粉丝", "Followers")}</span>
              {followersCountBadge > 0 ? (
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                    isFollowers
                      ? "bg-white/20 text-white"
                      : "bg-slate-200 text-slate-600"
                  }`}
                >
                  {followersCountBadge}
                </span>
              ) : null}
            </button>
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
              <span>{t(locale, "导入 CSV", "Import")}</span>
            </button>
            {stats.total > 0 ? (
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-600 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t(locale, "备份 CSV", "Export")}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setShowChristmasView((prev) => !prev);
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-bold cursor-pointer transition ${
                showChristmasView
                  ? "bg-emerald-700 text-amber-200 border-emerald-600 shadow-xs"
                  : "bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-200"
              }`}
            >
              <Trees className="w-3.5 h-3.5" />
              <span>{t(locale, "🎄 圣诞树贺卡", "🎄 Xmas Tree")}</span>
            </button>
            <button
              type="button"
              onClick={() => setAiModalOpen(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-violet-50 hover:bg-violet-100 text-violet-700 border border-violet-200 text-xs font-semibold cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{t(locale, "AI 分类", "AI Tags")}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleToggleLocale()}
              title={t(locale, "Switch to English", "切换为中文")}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
            >
              <Globe className="w-3.5 h-3.5 text-slate-500" />
              <span>{locale === "zh" ? "EN" : "中文"}</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-5xl w-full mx-auto px-4 sm:px-6 py-6 space-y-6 flex-1">
        {showChristmasView ? (
          <ChristmasTreeStudio
            locale={locale}
            mode="extension"
            initialData={christmasInitialData}
            onScanLiveX={handleScanLiveXForChristmas}
            onClose={() => {
              setShowChristmasView(false);
              if (window.location.hash === "#christmas") {
                window.history.replaceState(null, "", window.location.pathname);
              }
            }}
          />
        ) : null}

        {!showChristmasView ? (
        <>
        {/* Horizontal 3-Step Stepper */}
        <nav aria-label="Wizard steps" className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {stepsMeta.map((item) => {
            const active = step === item.num;
            return (
              <button
                key={item.num}
                type="button"
                onClick={() => setStep(item.num)}
                className={`text-left rounded-2xl border p-4 transition cursor-pointer ${
                  active
                    ? isFollowers
                      ? "bg-indigo-950 text-white border-indigo-900 shadow-md"
                      : "bg-slate-900 text-white border-slate-900 shadow-md"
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
              {t(locale, "知道了", "Dismiss")}
            </button>
          </div>
        ) : null}

        {/* ==================== STEP 1: COLLECT LIST ==================== */}
        {step === 1 ? (
          <section className="rounded-3xl bg-white border border-slate-200 p-8 sm:p-10 text-center space-y-6 shadow-xs">
            {stats.total === 0 ? (
              <>
                <div
                  className={`w-14 h-14 rounded-2xl text-white font-black text-xl flex items-center justify-center mx-auto ${
                    isFollowers ? "bg-indigo-600" : "bg-slate-900"
                  }`}
                >
                  1
                </div>
                <div className="space-y-2 max-w-lg mx-auto">
                  <h2 className="text-xl font-bold">
                    {isFollowers
                      ? t(
                          locale,
                          "第一步：采集你的 X 粉丝名单并分析受众画像",
                          "Step 1: Collect & Analyze Your X Followers"
                        )
                      : t(
                          locale,
                          "第一步：获取你的 X 关注列表",
                          "Step 1: Collect Your X Following List"
                        )}
                  </h2>
                  <p className="text-sm text-slate-500 leading-relaxed">
                    {isFollowers
                      ? t(
                          locale,
                          "不需要复制任何代码。点击下方按钮打开你的 X「粉丝 (Followers)」页面，点击右下角悬浮向导即可断点续采粉丝名单，自动分析粉丝健康度、受众领域分布、识别僵尸假粉与营销号并支持一键移除。",
                          "No cURL copy needed. Open your X Followers page, click the floating wizard at the bottom-right to collect followers with checkpoint resume, analyze health & bot ratio, and remove unwanted followers in one click."
                        )
                      : t(
                          locale,
                          "不需要复制任何代码。点击下方按钮打开你的 X「正在关注 (Following)」页面，点击右下角悬浮向导即可断点续采全部关注人，并自动按简介归入 Web3、编程、AI、成人/NSFW、投资、金融、八卦等 13 大分类。",
                          "No cURL copy needed. Open your X Following page, click the floating wizard at the bottom-right to collect accounts with checkpoint resume, and auto-tag them into 13 categories including Web3, Coding, AI, Adult/NSFW, Finance, and more."
                        )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <a
                    href={xTargetUrl}
                    onClick={() => void setActiveScope(scope)}
                    target="_blank"
                    rel="noreferrer"
                    className={`inline-flex items-center gap-2 px-6 py-3 rounded-2xl text-white text-sm font-bold shadow-sm transition ${
                      isFollowers
                        ? "bg-indigo-600 hover:bg-indigo-700"
                        : "bg-slate-900 hover:bg-slate-800"
                    }`}
                  >
                    <span>
                      {isFollowers
                        ? t(locale, "打开 X 粉丝列表页采集", "Open X Followers Page")
                        : t(locale, "打开 X 关注列表页采集", "Open X Following Page")}
                    </span>
                    <ExternalLink className="w-4 h-4" />
                  </a>

                  <button
                    type="button"
                    onClick={handleLoadDemoData}
                    className="inline-flex items-center gap-2 px-5 py-3 rounded-2xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold cursor-pointer"
                  >
                    <Play className="w-4 h-4" />
                    <span>
                      {isFollowers
                        ? t(locale, "用仿真粉丝数据体验画像分析", "Try Demo Followers")
                        : t(locale, "先用演示数据体验流程", "Try Demo Data")}
                    </span>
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
                    {t(
                      locale,
                      `已同步 ${stats.total.toLocaleString("zh-CN")} 位${listNoun}账号`,
                      `Synced ${stats.total.toLocaleString("en-US")} ${listNoun} Accounts`
                    )}
                  </h2>
                  <p className="text-sm text-slate-500">
                    {locale === "en" ? (
                      <>
                        Includes <strong className="text-emerald-700">{stats.mutuals} mutuals</strong>
                        {isFollowers && followerAnalytics
                          ? ` · Health score ${followerAnalytics.healthyScore}/100 · ${followerAnalytics.suspectedBotCount} suspected bots`
                          : " · Auto-tagged across 13 categories."}
                      </>
                    ) : (
                      <>
                        其中互相关注好友 <strong className="text-emerald-700">{stats.mutuals} 人</strong>
                        {isFollowers && followerAnalytics
                          ? ` · 粉丝健康度 ${followerAnalytics.healthyScore} 分 · 疑似僵尸粉 ${followerAnalytics.suspectedBotCount} 人`
                          : "，所有账号已自动完成 13 大领域分类。"}
                      </>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className={`inline-flex items-center gap-2 px-6 py-3 rounded-2xl text-white text-sm font-bold shadow-sm transition cursor-pointer ${
                      isFollowers
                        ? "bg-indigo-600 hover:bg-indigo-700"
                        : "bg-slate-900 hover:bg-slate-800"
                    }`}
                  >
                    <span>
                      {isFollowers
                        ? t(
                            locale,
                            "进入第二步：查看粉丝画像分析 & 挑选移除粉丝",
                            "Next: Analyze Followers & Select"
                          )
                        : t(
                            locale,
                            "进入第二步：按分类挑选要取消关注的账号",
                            "Next: Filter by Category & Select"
                          )}
                    </span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                  <a
                    href={xTargetUrl}
                    onClick={() => void setActiveScope(scope)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-3 rounded-2xl border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-semibold"
                  >
                    <span>
                      {t(locale, "去 X 继续断点补充采集", "Continue Collecting on X")}
                    </span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </>
            )}
          </section>
        ) : null}

        {step === 1 ? (
          <section className="rounded-3xl bg-white border border-slate-200 p-6 sm:p-7 shadow-xs">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-6">
              <div className="space-y-3 text-center sm:text-left max-w-lg">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-semibold">
                  <Coffee className="w-3.5 h-3.5" />
                  <span>
                    {t(
                      locale,
                      "免费开源 · 欢迎关注 & 打赏支持",
                      "Free & Open Source · Follow & Support"
                    )}
                  </span>
                </div>
                <div className="space-y-1">
                  <h3 className="text-base font-bold text-slate-900">
                    {t(locale, "作者 X 主页：@CrazyAIAgent", "Author on X: @CrazyAIAgent")}
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-500 leading-relaxed">
                    {t(
                      locale,
                      "本插件 100% 本地运行、完全免费。如果帮你省下了大量整理关注和清理僵尸粉的时间，欢迎关注我的推特交流，或右侧微信扫码请我喝杯咖啡 ☕",
                      "100% local-first & free. If this tool saved you hours cleaning your X list, follow me on X or buy me a coffee via WeChat Pay ☕"
                    )}
                  </p>
                </div>
                <div className="pt-1 flex flex-wrap items-center justify-center sm:justify-start gap-2.5">
                  <a
                    href="https://x.com/CrazyAIAgent"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shadow-xs transition"
                  >
                    <span>
                      {t(locale, "关注推特 @CrazyAIAgent", "Follow @CrazyAIAgent on X")}
                    </span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  <span className="text-[11px] text-slate-400">
                    https://x.com/CrazyAIAgent
                  </span>
                </div>
              </div>

              <div className="shrink-0 flex flex-col items-center gap-1.5">
                <div className="p-2 rounded-2xl bg-emerald-50/70 border border-emerald-200 shadow-xs">
                  <img
                    src="./wechat-tip.jpg"
                    alt={t(locale, "微信赞赏收款码", "WeChat Pay Tip QR Code")}
                    className="w-36 sm:w-40 rounded-xl object-contain bg-white"
                  />
                </div>
                <span className="text-[11px] font-medium text-slate-500">
                  {t(locale, "微信扫码赞赏支持", "Scan with WeChat to Tip")}
                </span>
              </div>
            </div>
          </section>
        ) : null}

        {/* ==================== STEP 2: ANALYZE, FILTER & SELECT ==================== */}
        {step === 2 ? (
          <section className="space-y-4 pb-20">
            {/* Followers Quality & Audience Persona Analytics Card */}
            {isFollowers && followerAnalytics && followerAnalytics.total > 0 ? (
              <div className="rounded-2xl bg-white border border-indigo-200/80 p-5 space-y-4 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600">
                      <BarChart3 className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        {t(locale, "粉丝质量与受众画像分析", "Follower Quality & Audience Analytics")}
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        {t(
                          locale,
                          `基于已同步的 ${followerAnalytics.total} 位粉丝实时统计，点击下方领域条可直接筛选对应受众`,
                          `Live breakdown of ${followerAnalytics.total} synced followers. Click any category bar to filter.`
                        )}
                      </p>
                    </div>
                  </div>

                  {followerAnalytics.suspectedBotCount > 0 && zombieFollowerRule ? (
                    <button
                      type="button"
                      onClick={() => void applySmartRule(zombieFollowerRule)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold cursor-pointer shadow-xs"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>
                        {t(
                          locale,
                          `一键标记清理疑似僵尸粉 (${ruleMatchCounts[zombieFollowerRule.id] || 0})`,
                          `Mark Suspected Bots (${ruleMatchCounts[zombieFollowerRule.id] || 0})`
                        )}
                      </span>
                    </button>
                  ) : null}
                </div>

                {/* 4 Metric Tiles */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3">
                    <div className="text-[11px] text-slate-500 font-medium">
                      {t(locale, "粉丝健康度评分", "Health Score")}
                    </div>
                    <div
                      className={`text-xl font-black mt-0.5 ${
                        followerAnalytics.healthyScore >= 80
                          ? "text-emerald-600"
                          : followerAnalytics.healthyScore >= 60
                            ? "text-amber-600"
                            : "text-rose-600"
                      }`}
                    >
                      {followerAnalytics.healthyScore}{" "}
                      <span className="text-xs font-normal text-slate-500">
                        {t(locale, "/ 100 分", "/ 100")}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {t(
                        locale,
                        `总计已分析 ${followerAnalytics.total} 人`,
                        `${followerAnalytics.total} analyzed`
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl bg-emerald-50/60 border border-emerald-200/70 p-3">
                    <div className="text-[11px] text-emerald-800 font-medium">
                      {t(locale, "互相关注率", "Mutual Rate")}
                    </div>
                    <div className="text-xl font-black text-emerald-700 mt-0.5">
                      {followerAnalytics.mutualRate}%
                    </div>
                    <div className="text-[11px] text-emerald-700/80 mt-0.5">
                      {t(
                        locale,
                        `已回关好友 ${followerAnalytics.mutualCount} 人`,
                        `${followerAnalytics.mutualCount} mutuals`
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl bg-orange-50/70 border border-orange-200/80 p-3">
                    <div className="text-[11px] text-orange-900 font-medium">
                      {t(locale, "疑似僵尸 / 空壳粉", "Suspected Bots")}
                    </div>
                    <div className="text-xl font-black text-orange-600 mt-0.5">
                      {followerAnalytics.suspectedBotCount}{" "}
                      <span className="text-xs font-semibold">
                        ({followerAnalytics.suspectedBotRate}%)
                      </span>
                    </div>
                    <div className="text-[11px] text-orange-800/80 mt-0.5">
                      {t(
                        locale,
                        `0 推文空号共 ${followerAnalytics.zeroTweetCount} 人`,
                        `${followerAnalytics.zeroTweetCount} zero-post accounts`
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl bg-sky-50/70 border border-sky-200/80 p-3">
                    <div className="text-[11px] text-sky-900 font-medium">
                      {t(locale, "蓝标认证 / 万粉大V", "Verified / 10K+ KOLs")}
                    </div>
                    <div className="text-xl font-black text-sky-700 mt-0.5">
                      {followerAnalytics.verifiedOrKolCount}{" "}
                      <span className="text-xs font-normal">
                        {t(locale, "人", "")}
                      </span>
                    </div>
                    <div className="text-[11px] text-sky-800/80 mt-0.5">
                      {t(locale, "高影响力真实粉丝", "High-signal followers")}
                    </div>
                  </div>
                </div>

                {/* Top 6 Audience Domain Distribution Bars */}
                {followerAnalytics.topCategories.length > 0 ? (
                  <div className="pt-2 border-t border-slate-100 space-y-2">
                    <div className="text-xs font-semibold text-slate-600">
                      {t(
                        locale,
                        "粉丝受众领域分布（点击任意领域可筛选查看）：",
                        "Top Audience Categories (click to filter):"
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                      {followerAnalytics.topCategories.map((item) => {
                        const active = filters.aiCategory === item.category;
                        return (
                          <button
                            key={item.category}
                            type="button"
                            onClick={() => {
                              setFilters((p) => ({
                                ...p,
                                aiCategory: active ? "all" : item.category
                              }));
                              setPage(1);
                            }}
                            className={`text-left rounded-xl border p-2.5 transition cursor-pointer ${
                              active
                                ? "border-indigo-500 bg-indigo-50/70"
                                : "border-slate-200 bg-slate-50/50 hover:bg-slate-50"
                            }`}
                          >
                            <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
                              <span className="truncate">
                                {localizeCategory(item.category, locale)}
                              </span>
                              <span className="text-indigo-600 shrink-0 ml-2">
                                {item.percent}% ({item.count})
                              </span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                              <div
                                className="h-full rounded-full bg-indigo-500 transition-all"
                                style={{ width: `${Math.max(4, item.percent)}%` }}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Mutual Friend Protection Banner */}
            {stats.unprotectedMutuals > 0 ? (
              <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 text-xs sm:text-sm text-emerald-950">
                  <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0" />
                  <span>
                    {locale === "en" ? (
                      <>
                        Safety Tip: <strong>{stats.unprotectedMutuals} mutuals</strong> are not whitelisted yet. Protect them before batch cleaning.
                      </>
                    ) : (
                      <>
                        防误删建议：你有{" "}
                        <strong>
                          {stats.unprotectedMutuals} 位互相关注的{isFollowers ? "好友粉丝" : "好友"}
                        </strong>{" "}
                        尚未锁定保护，建议先一键加入永久白名单。
                      </>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => applySmartRule(protectRule)}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer shrink-0"
                >
                  {t(
                    locale,
                    `一键保护全部互关好友 (${stats.unprotectedMutuals})`,
                    `Whitelist All Mutuals (${stats.unprotectedMutuals})`
                  )}
                </button>
              </div>
            ) : stats.whitelisted > 0 ? (
              <div className="rounded-xl bg-emerald-50/60 border border-emerald-200/80 px-4 py-2 text-xs text-emerald-800 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
                <span>
                  {t(
                    locale,
                    `已永久白名单锁定保护 ${stats.whitelisted} 位账号，后续任何全选或批量${actionLabel}均不会误伤。`,
                    `${stats.whitelisted} accounts are permanently whitelisted and protected from bulk actions.`
                  )}
                </span>
              </div>
            ) : null}

            {/* Missing Metrics Enrichment Banner (for X's new Relay frontend which omits counts in list items) */}
            {stats.missingMetrics > 0 || enrichRunning || enrichProgress ? (
              <div className="rounded-2xl bg-sky-50 border border-sky-200 p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-start gap-2.5 text-xs sm:text-sm text-sky-950">
                    <BarChart3 className="w-5 h-5 text-sky-600 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-bold">
                        {stats.missingMetrics > 0
                          ? t(
                              locale,
                              `有 ${stats.missingMetrics} 个账号缺少粉丝数与总发推数（新版 X 列表接口默认隐藏）`,
                              `${stats.missingMetrics} accounts are missing follower & post counts (omitted by new X list API)`
                            )
                          : t(
                              locale,
                              "粉丝数与总发推数补全完成！",
                              "Follower & post counts enriched!"
                            )}
                      </div>
                      <p className="text-[11px] sm:text-xs text-sky-800/90 mt-0.5">
                        {t(
                          locale,
                          `可点击右侧按每批 ${MAX_METRICS_ENRICH_BATCH_SIZE} 人安全补全粉丝数、发推数与蓝标认证（自动跳过已补全，优先补全当前筛选列表；请保持任意一个 x.com 标签页处于登录打开状态）。`,
                          `Enrich in safe batches of ${MAX_METRICS_ENRICH_BATCH_SIZE} (auto-skips completed, prioritizes current filtered view, also fills verified badges; keep any logged-in x.com tab open).`
                        )}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {enrichRunning ? (
                      <button
                        type="button"
                        onClick={() => enrichCtrlRef.current?.stop()}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-xs font-bold cursor-pointer"
                      >
                        <Clock className="w-3.5 h-3.5 animate-spin" />
                        <span>{t(locale, "暂停补全", "Stop Enriching")}</span>
                      </button>
                    ) : stats.missingMetrics > 0 ? (
                      <button
                        type="button"
                        onClick={() => void handleStartMetricsEnrich()}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold cursor-pointer shadow-xs"
                      >
                        <BarChart3 className="w-3.5 h-3.5" />
                        <span>
                          {t(
                            locale,
                            `补全粉丝数与发推数（每次 ${Math.min(MAX_METRICS_ENRICH_BATCH_SIZE, stats.missingMetrics)} 人）`,
                            `Enrich Metrics (${Math.min(MAX_METRICS_ENRICH_BATCH_SIZE, stats.missingMetrics)} batch)`
                          )}
                        </span>
                      </button>
                    ) : null}
                  </div>
                </div>

                {enrichProgress ? (
                  <div className="rounded-xl bg-white/85 border border-sky-200/80 px-3.5 py-2.5 text-xs text-sky-950 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{enrichProgress.message}</span>
                      {!enrichRunning ? (
                        <button
                          type="button"
                          onClick={() => setEnrichProgress(null)}
                          className="text-sky-700 hover:text-sky-900 font-semibold cursor-pointer shrink-0"
                        >
                          {t(locale, "关闭", "Hide")}
                        </button>
                      ) : null}
                    </div>
                    {enrichProgress.batch_total && enrichProgress.batch_current != null ? (
                      <div className="h-1.5 rounded-full bg-sky-100 overflow-hidden">
                        <div
                          className="h-full bg-sky-600 transition-all"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                (enrichProgress.batch_current / enrichProgress.batch_total) * 100
                              )
                            )}%`
                          }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Streamlined Selection Card */}
            <div className="rounded-2xl bg-white border border-slate-200 p-5 space-y-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold">
                    {isFollowers
                      ? t(
                          locale,
                          "第二步：按领域或异常特征挑选要移除的粉丝",
                          "Step 2: Filter & Select Followers to Remove"
                        )
                      : t(
                          locale,
                          "第二步：按分类或智能条件挑选账号",
                          "Step 2: Filter by Category & Select Accounts"
                        )}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {t(
                      locale,
                      `点选下方「快捷挑选」或「领域分类胶囊」，可一键将筛选出的账号标记为${actionLabel}。`,
                      "Use Smart Presets or Category Pills below to quickly select accounts."
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {probeRunning ? (
                    <button
                      type="button"
                      onClick={() => probeCtrlRef.current?.stop()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer"
                    >
                      <Clock className="w-3.5 h-3.5 animate-spin" />
                      <span>{t(locale, "暂停发推时间探测", "Stop Probe")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={stats.total === 0}
                      onClick={() => void handleStartLastPostProbe()}
                      title={t(
                        locale,
                        "免 Cookie 匿名获取公开主页最后发推时间（单批最多 200 人，已检测自动跳过，不影响 X 账号安全）",
                        "Cookie-free anonymous last-post date probe (up to 200 per batch, skips already checked)"
                      )}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold cursor-pointer disabled:opacity-40"
                    >
                      <Clock className="w-3.5 h-3.5 text-amber-600" />
                      <span>
                        {stats.checked >= stats.total && stats.total > 0
                          ? t(
                              locale,
                              `已测全部最后发推时间 (${stats.checked}/${stats.total})`,
                              `All Last Posts Checked (${stats.checked}/${stats.total})`
                            )
                          : t(
                              locale,
                              `检测最后发推时间 (${stats.checked}/${stats.total})`,
                              `Check Last Post (${stats.checked}/${stats.total})`
                            )}
                      </span>
                    </button>
                  )}

                  {undoStack ? (
                    <button
                      type="button"
                      onClick={handleUndo}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-sky-50 text-sky-700 text-xs font-semibold cursor-pointer"
                    >
                      <Undo2 className="w-3.5 h-3.5" />
                      <span>{t(locale, "撤销上一步", "Undo")}</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {probeProgress ? (
                <div className="rounded-xl bg-amber-50/80 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-950 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{probeProgress.message}</span>
                    {!probeRunning ? (
                      <button
                        type="button"
                        onClick={() => setProbeProgress(null)}
                        className="text-amber-700 hover:text-amber-900 font-semibold cursor-pointer shrink-0"
                      >
                        {t(locale, "关闭", "Hide")}
                      </button>
                    ) : null}
                  </div>
                  {probeProgress.batch_total && probeProgress.batch_current != null ? (
                    <div className="h-1.5 rounded-full bg-amber-200/70 overflow-hidden">
                      <div
                        className="h-full bg-amber-600 transition-all"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.round((probeProgress.batch_current / probeProgress.batch_total) * 100)
                          )}%`
                        }}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* 1-Click Smart Rules Row */}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-xs text-slate-400 font-medium">
                  {t(locale, "快捷挑选：", "Smart Presets:")}
                </span>
                {removeRules.map((rule) => {
                  const cnt = ruleMatchCounts[rule.id] || 0;
                  const ruleText = localizeRule(rule, locale);
                  return (
                    <button
                      key={rule.id}
                      type="button"
                      disabled={cnt === 0}
                      title={ruleText.description}
                      onClick={() => applySmartRule(rule)}
                      className="px-3 py-1.5 rounded-xl border border-rose-200 bg-rose-50/60 hover:bg-rose-100 text-rose-900 text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      + {ruleText.title} ({cnt})
                    </button>
                  );
                })}
              </div>

              {/* Clean Category Pills */}
              <div className="flex flex-wrap items-center gap-1.5 pt-3 border-t border-slate-100 text-xs">
                <span className="text-slate-400 font-medium mr-1">
                  {t(locale, "领域分类：", "Categories:")}
                </span>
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
                  {t(locale, `全部 (${stats.total})`, `All (${stats.total})`)}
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
                      {localizeCategory(cat, locale)} ({cnt})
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
                    placeholder={t(
                      locale,
                      "搜名字、@用户名、简介关键词…",
                      "Search name, @handle, bio keywords..."
                    )}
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
                    {isFollowers
                      ? t(locale, "仅看未回关的纯粉丝", "Non-mutuals only")
                      : t(locale, "仅看对方未回关", "Not following back")}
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
                    {t(locale, "仅看 0 推文空号", "0 posts only")}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setFilters((p) => ({
                        ...p,
                        minInactive: p.minInactive === 180 ? null : 180
                      }));
                      setPage(1);
                    }}
                    className={`px-2.5 py-1.5 rounded-xl border font-medium cursor-pointer ${
                      filters.minInactive === 180
                        ? "bg-rose-600 text-white border-rose-600"
                        : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    {t(locale, "180 天+ 未发推", "Inactive 180d+")}
                  </button>

                  <select
                    value={filters.sortBy}
                    aria-label={t(locale, "排序方式", "Sort By")}
                    onChange={(e) => {
                      setFilters((p) => ({
                        ...p,
                        sortBy: e.target.value as FilterCriteria["sortBy"]
                      }));
                      setPage(1);
                    }}
                    className="px-2.5 py-1.5 rounded-xl border border-slate-200 bg-white text-slate-700 font-semibold cursor-pointer"
                  >
                    <option value="cleanup_priority">
                      {t(
                        locale,
                        "综合排序：推少+粉少优先",
                        "Smart: Low Posts + Low Followers"
                      )}
                    </option>
                    <option value="inactive_desc">
                      {t(locale, "最久未发推优先（死号）", "Longest Inactive First")}
                    </option>
                    <option value="inactive_asc">
                      {t(locale, "最近活跃优先", "Most Recently Active")}
                    </option>
                    <option value="statuses_asc">
                      {t(locale, "总发推数：从少到多", "Posts: Low → High")}
                    </option>
                    <option value="followers_asc">
                      {t(locale, "粉丝数：从少到多", "Followers: Low → High")}
                    </option>
                    <option value="followers_desc">
                      {t(locale, "粉丝数：从多到少", "Followers: High → Low")}
                    </option>
                    <option value="name_asc">
                      {t(locale, "用户名 A → Z", "Handle A → Z")}
                    </option>
                  </select>

                  <button
                    type="button"
                    onClick={() => setShowAdvancedFilters((v) => !v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 font-medium cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>
                      {showAdvancedFilters
                        ? t(locale, "收起更多条件", "Hide Filters")
                        : t(locale, "更多筛选", "More Filters")}
                    </span>
                  </button>
                </div>
              </div>

              {/* Collapsible Advanced Filters */}
              {showAdvancedFilters ? (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 text-xs">
                  <label className="space-y-1">
                    <span className="text-slate-500">
                      {t(locale, "粉丝至多 (人)", "Max Followers")}
                    </span>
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
                      placeholder={t(locale, "不限", "Any")}
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">
                      {t(locale, "蓝标认证", "Verification")}
                    </span>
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
                      <option value="all">{t(locale, "全部", "All")}</option>
                      <option value="unverified">{t(locale, "仅非蓝标", "Unverified only")}</option>
                      <option value="verified">{t(locale, "仅蓝标认证", "Verified only")}</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">
                      {t(locale, "标记状态", "Review Status")}
                    </span>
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
                      <option value="all">{t(locale, "全部", "All")}</option>
                      <option value="undecided">{t(locale, "未标记", "Unreviewed")}</option>
                      <option value="remove">
                        {t(locale, `已标记${actionLabel}`, `Marked to ${actionLabel}`)}
                      </option>
                      <option value="keep">{t(locale, "保留", "Keep")}</option>
                      <option value="done">{t(locale, "已处理完成", "Done")}</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">
                      {t(locale, "至少停更 (天)", "Min Inactive Days")}
                    </span>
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
                      placeholder={t(locale, "如 180", "e.g. 180")}
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
                    />
                  </label>
                </div>
              ) : null}
            </div>

            {/* Compact Result Header + Clear Bulk Action Labels */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
              <div className="flex items-center gap-2 text-slate-600">
                <span>
                  {t(locale, "当前筛选结果：", "Showing:")}{" "}
                  <strong className="text-slate-900">{filtered.length}</strong>{" "}
                  {t(locale, "人", "accounts")}
                </span>
                {filters.aiCategory !== "all" ||
                filters.query ||
                filters.zeroPostsOnly ||
                filters.relationship !== "all" ||
                filters.maxFollowers != null ||
                filters.minInactive != null ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilters(DEFAULT_FILTERS);
                      setPage(1);
                    }}
                    className="inline-flex items-center gap-1 text-sky-600 hover:text-sky-800 font-semibold cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>{t(locale, "清空筛选", "Reset")}</span>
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
                    {t(locale, "全部标记为保留", "Mark All as Keep")}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBulkCurrentList("remove")}
                    className="px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold shadow-xs cursor-pointer"
                  >
                    {isFollowers
                      ? t(locale, "全部标记为移除粉丝", "Mark All to Remove")
                      : t(locale, "全部标记为取消关注", "Mark All to Unfollow")}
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
                  scope={scope}
                  locale={locale}
                  availableCategories={availableCategories}
                  onReviewChange={handleReviewChange}
                  onToggleWhitelist={handleToggleWhitelist}
                  onCategoryChange={handleCategoryChange}
                />
              ))}
              {pageRows.length === 0 ? (
                <div className="rounded-2xl bg-white border border-dashed border-slate-300 p-10 text-center text-sm text-slate-500">
                  {t(locale, "没有匹配当前筛选条件的账号。", "No accounts match the current filters.")}
                </div>
              ) : null}
            </div>

            {/* Pagination */}
            {totalPages > 1 ? (
              <div className="flex items-center justify-between pt-2 text-xs text-slate-600">
                <span>
                  {t(locale, `第 ${safePage} / ${totalPages} 页`, `Page ${safePage} of ${totalPages}`)}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                  >
                    {t(locale, "上一页", "Prev")}
                  </button>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                  >
                    {t(locale, "下一页", "Next")}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Floating Bottom Wizard Action Bar */}
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 w-[min(92vw,760px)] rounded-2xl bg-slate-900 text-white px-5 py-3.5 shadow-2xl flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs sm:text-sm">
                {locale === "en" ? (
                  <>
                    Queued <strong className="text-rose-400 text-base">{stats.toRemove}</strong> to{" "}
                    {actionLabel.toLowerCase()}
                    <span className="text-slate-400 ml-2">({stats.whitelisted} whitelisted)</span>
                  </>
                ) : (
                  <>
                    已标记 <strong className="text-rose-400 text-base">{stats.toRemove}</strong> 人
                    {actionLabel}
                    <span className="text-slate-400 ml-2">（白名单保护 {stats.whitelisted} 人）</span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                {stats.toRemove > 0 ? (
                  <button
                    type="button"
                    onClick={handleJumpAndAutoExecute}
                    className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-rose-500 hover:bg-rose-400 text-white text-xs sm:text-sm font-bold cursor-pointer shadow-sm"
                  >
                    <Rocket className="w-4 h-4" />
                    <span>
                      {t(
                        locale,
                        `前往 X 自动开始${actionLabel} (${stats.toRemove}人)`,
                        `Go to X & Auto ${actionLabel} (${stats.toRemove})`
                      )}
                    </span>
                  </button>
                ) : (
                  <span className="text-xs text-slate-400">
                    {t(
                      locale,
                      `请先在上方标记要${actionLabel}的账号`,
                      "Select accounts above first"
                    )}
                  </span>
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
                {t(locale, "STEP 3 · 跳转即自动开始执行", "STEP 3 · AUTO-RUN ON X")}
              </span>
              <h2 className="text-lg sm:text-xl font-bold">
                {t(locale, `第三步：自动分批${actionLabel}`, `Step 3: Auto Batch ${actionLabel}`)}
              </h2>
              <p className="text-xs sm:text-sm text-slate-500">
                {locale === "en" ? (
                  <>
                    Clicking the red button switches to X, opens the floating wizard, and{" "}
                    <strong>starts automatically</strong> with non-periodic human delays (~
                    {(intervalSec * 0.65).toFixed(1)}–{(intervalSec * 3.5).toFixed(0)}s) plus random 12–26s reading pauses every 7–13 accounts.
                    {isFollowers ? " Removed followers are not notified." : ""}
                  </>
                ) : (
                  <>
                    点击下方红色主按钮后，将自动切到 X 页面、自动展开向导并
                    <strong>立即开始自动{actionLabel}</strong>
                    。采用<strong>非周期三段随机拟人间隔</strong>（约 {(intervalSec * 0.65).toFixed(1)}～{(intervalSec * 3.5).toFixed(0)} 秒，每 7～13 人额外随机停顿 12～26 秒），避免固定频率触发风控。
                    {isFollowers ? " 移除粉丝不会向对方发送任何通知。" : ""}
                  </>
                )}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-2xl bg-rose-50/70 border border-rose-200 p-4">
                <div className="text-xs font-semibold text-rose-800">
                  {t(locale, `已标记${actionLabel}`, `Queued to ${actionLabel}`)}
                </div>
                <div className="text-2xl font-black text-rose-600 mt-1">
                  {stats.toRemove} <span className="text-sm font-normal">{t(locale, "人", "")}</span>
                </div>
              </div>
              <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-4">
                <div className="text-xs font-semibold text-emerald-800">
                  {t(locale, "24h 防封安全额度", "24h Safety Quota")}
                </div>
                <div className="text-2xl font-black text-emerald-700 mt-1">
                  {t(locale, `已用 ${quota.usedLast24h}`, `${quota.usedLast24h} used`)}{" "}
                  <span className="text-sm font-normal">/ {dailyCap}</span>
                </div>
              </div>
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs font-semibold text-slate-600">
                  {t(locale, "历史累计已清理", "Total Completed")}
                </div>
                <div className="text-2xl font-black text-slate-800 mt-1">
                  {stats.done} <span className="text-sm font-normal">{t(locale, "人", "")}</span>
                </div>
              </div>
            </div>

            {removeQueuePreview.length > 0 ? (
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-2">
                <div className="text-xs font-bold text-slate-700">
                  {t(
                    locale,
                    `即将${actionLabel}名单预览（前 ${Math.min(15, removeQueuePreview.length)} 位）：`,
                    `Queue preview (first ${Math.min(15, removeQueuePreview.length)}):`
                  )}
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
                      {t(locale, `…共 ${removeQueuePreview.length} 人`, `...${removeQueuePreview.length} total`)}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-900">
                {t(
                  locale,
                  `当前还没有标记要${actionLabel}的账号，请先返回「第二步」勾选。`,
                  "No accounts queued yet. Go back to Step 2 to select accounts."
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-600 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{t(locale, "返回第二步调整名单", "Back to Step 2")}</span>
              </button>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>{t(locale, "保存 CSV 备份", "Export CSV Backup")}</span>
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
                      ? t(locale, "今日 24h 安全额度已满", "24h Safety Cap Reached")
                      : t(
                          locale,
                          `前往 X 并自动开始${actionLabel}`,
                          `Go to X & Auto ${actionLabel}`
                        )}
                  </span>
                </button>
              </div>
            </div>
          </section>
        ) : null}
        </>
        ) : null}
      </main>

      <footer className="border-t border-slate-200 bg-white py-3.5 px-6 mt-8">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex flex-wrap items-center gap-3">
            <span>
              {t(
                locale,
                "X Follow Cleaner Pro · 数据 100% 存储于当前浏览器本地",
                "X Follow Cleaner Pro · 100% Local-First in Your Browser"
              )}
            </span>
            <a
              href="https://x.com/CrazyAIAgent"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 font-medium"
            >
              <span>{t(locale, "作者 X：@CrazyAIAgent", "Author: @CrazyAIAgent")}</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
          {dataset.source_user_id ? (
            <button
              type="button"
              onClick={handleClearData}
              className="inline-flex items-center gap-1 text-slate-400 hover:text-rose-600 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{t(locale, `清空当前${listNoun}缓存`, `Clear ${listNoun} Cache`)}</span>
            </button>
          ) : null}
        </div>
      </footer>

      <AiSettingsModal
        open={aiModalOpen}
        locale={locale}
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
