import type { ListScope, MergedAccount } from "./types";

export interface FilterCriteria {
  query: string;
  relationship: "all" | "one_way" | "mutual";
  minInactive: number | null;
  maxInactive: number | null;
  minFollowers: number | null;
  maxFollowers: number | null;
  zeroPostsOnly: boolean;
  probeState: "all" | "ok" | "pending" | "empty" | "abnormal";
  verifiedFilter: "all" | "verified" | "unverified";
  whitelistFilter: "all" | "whitelisted" | "not_whitelisted";
  aiCategory: string; // "all" | "untagged" | category name
  reviewFilter:
    | "all"
    | "undecided"
    | "keep"
    | "remove"
    | "done"
    | "skipped";
  sortBy:
    | "cleanup_priority"
    | "inactive_desc"
    | "inactive_asc"
    | "followers_desc"
    | "followers_asc"
    | "statuses_asc"
    | "name_asc";
}

export const DEFAULT_FILTERS: FilterCriteria = {
  query: "",
  relationship: "all",
  minInactive: null,
  maxInactive: null,
  minFollowers: null,
  maxFollowers: null,
  zeroPostsOnly: false,
  probeState: "all",
  verifiedFilter: "all",
  whitelistFilter: "all",
  aiCategory: "all",
  reviewFilter: "all",
  sortBy: "cleanup_priority"
};

/**
 * Computes a composite retention index combining follower count (heavier weight),
 * total post count, blue verification, and probed inactivity.
 * Lower score = higher cleanup priority (low posts + low followers float to top,
 * while official big accounts with few posts but huge followers sink to bottom).
 */
export function computeRetentionScore(acc: MergedAccount): number {
  if (acc.data_status === "suspended" || acc.data_status === "not_found") {
    return -10;
  }
  const hasCounts = acc.followers_count != null || acc.statuses_count != null;
  if (!hasCounts && acc.inactive_days == null) {
    // Accounts whose metrics haven't been enriched yet sort after accounts with known counts,
    // while still keeping blue-verified accounts lower cleanup priority than unverified ones.
    return acc.is_blue_verified ? 101 : 100;
  }
  const followers = Math.max(0, acc.followers_count ?? 0);
  const posts = Math.max(0, acc.statuses_count ?? 0);
  let score = Math.log10(followers + 1) * 2.2 + Math.log10(posts + 1) * 1.1;
  if (acc.is_blue_verified) score += 1.0;
  if (acc.inactive_days != null && acc.inactive_days > 0) {
    score -= Math.min(4.5, acc.inactive_days / 180);
  }
  return score;
}

export interface SmartPresetRule {
  id: string;
  title: string;
  badge: string;
  description: string;
  actionType: "mark_remove" | "add_whitelist";
  match: (acc: MergedAccount) => boolean;
}

export const SMART_PRESET_RULES: SmartPresetRule[] = [
  {
    id: "protect_mutuals",
    title: "一键白名单保护全部互关好友",
    badge: "防误删必选",
    description: "将所有回关了你的互关账号（Follows You）加入永久白名单，任何批量取关均自动跳过。",
    actionType: "add_whitelist",
    match: (acc) => acc.followed_by && !acc.whitelisted
  },
  {
    id: "dormant_180d",
    title: "停更超 180 天 / 已冻结死号",
    badge: "死号识别",
    description: "对方未回关、非白名单，且探测到超过 180 天未发推，或账号已冻结/不存在。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      acc.review_status !== "done" &&
      ((acc.inactive_days != null && acc.inactive_days >= 180) ||
        acc.data_status === "suspended" ||
        acc.data_status === "not_found")
  },
  {
    id: "zero_post_unilateral",
    title: "单向关注 + 0 推文僵尸号",
    badge: "立即可清",
    description: "对方未回关、非白名单，且总发推数为 0（从未发帖的空壳号）。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      acc.review_status !== "done" &&
      (acc.statuses_count === 0 || acc.data_status === "empty_timeline")
  },
  {
    id: "low_tweet_unilateral",
    title: "单向关注 + 发推少于 10 条低活号",
    badge: "高频清理",
    description: "对方未回关、非蓝标、非白名单，且历史总发推数不足 10 条。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      !acc.is_blue_verified &&
      acc.review_status !== "done" &&
      acc.statuses_count != null &&
      acc.statuses_count < 10
  },
  {
    id: "spam_or_promo",
    title: "福利/营销号（或关注远大于粉丝）",
    badge: "AI 识别",
    description: "未回关且命中「福利 / 营销号」分类，或关注超 1500 人但粉丝不足 150 人。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      acc.review_status !== "done" &&
      (acc.ai_category === "福利 / 营销号" ||
        acc.ai_category === "营销 / 抽奖号" ||
        ((acc.following_count ?? 0) >= 1500 && (acc.followers_count ?? 0) < 150))
  },
  {
    id: "all_unverified_one_way",
    title: "全部未回关的非蓝标普通号",
    badge: "快速瘦身",
    description: "对方未回关、非蓝标认证且不在白名单中的所有单向关注账号。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      !acc.is_blue_verified &&
      acc.review_status !== "done"
  }
];

export function isMutualForScope(
  acc: Pick<MergedAccount, "followed_by" | "following">,
  scope: ListScope = "following"
): boolean {
  return scope === "followers" ? Boolean(acc.following) : Boolean(acc.followed_by);
}

export function isSuspectedBotFollower(acc: MergedAccount): boolean {
  if (acc.following || acc.is_blue_verified) return false;
  if (acc.data_status === "suspended" || acc.data_status === "not_found") return true;
  const zeroPosts = acc.statuses_count === 0 || acc.data_status === "empty_timeline";
  if (zeroPosts && (acc.default_profile_image || !acc.bio.trim())) return true;
  if ((acc.following_count ?? 0) >= 800 && (acc.followers_count ?? 0) < 20) return true;
  return false;
}

export const FOLLOWER_SMART_PRESET_RULES: SmartPresetRule[] = [
  {
    id: "protect_follower_mutuals",
    title: "一键白名单保护全部互关粉丝",
    badge: "防误删必选",
    description: "将所有你已回关的互关好友加入永久白名单，任何清理粉丝操作均自动跳过。",
    actionType: "add_whitelist",
    match: (acc) => Boolean(acc.following) && !acc.whitelisted
  },
  {
    id: "zombie_bot_followers",
    title: "疑似僵尸粉 / 默认头像空壳粉",
    badge: "高优清理",
    description: "未回关、非白名单，且命中「0推文+默认头像/无简介」或「关注>800但粉丝<20」的机器假粉。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.following &&
      acc.review_status !== "done" &&
      isSuspectedBotFollower(acc)
  },
  {
    id: "promo_spam_followers",
    title: "福利抽奖 / 广告营销号粉丝",
    badge: "AI 识别",
    description: "未回关且命中「福利 / 营销号」分类，或关注超 1800 人但粉丝不足 120 人的刷屏号。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.following &&
      acc.review_status !== "done" &&
      (acc.ai_category === "福利 / 营销号" ||
        acc.ai_category === "营销 / 抽奖号" ||
        ((acc.following_count ?? 0) >= 1800 && (acc.followers_count ?? 0) < 120))
  },
  {
    id: "blank_zero_followers",
    title: "无简介 + 0 推文「三无」粉丝",
    badge: "净化粉丝池",
    description: "未回关、无个人简介且历史发推数为 0 的沉默空白小号。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.following &&
      acc.review_status !== "done" &&
      !acc.bio.trim() &&
      (acc.statuses_count === 0 || acc.data_status === "empty_timeline")
  },
  {
    id: "low_follower_lurkers",
    title: "未回关 + 粉丝少于 5 人的极小号",
    badge: "深度瘦身",
    description: "未回关、非蓝标认证且自身粉丝数不足 5 人的边缘小号。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.following &&
      !acc.is_blue_verified &&
      acc.review_status !== "done" &&
      acc.followers_count != null &&
      acc.followers_count < 5
  }
];

export function getSmartRulesForScope(
  scope: ListScope = "following"
): SmartPresetRule[] {
  return scope === "followers" ? FOLLOWER_SMART_PRESET_RULES : SMART_PRESET_RULES;
}

export interface FollowersAnalyticsSummary {
  total: number;
  mutualCount: number;
  mutualRate: number;
  suspectedBotCount: number;
  suspectedBotRate: number;
  verifiedOrKolCount: number;
  zeroTweetCount: number;
  healthyScore: number;
  topCategories: Array<{
    category: string;
    count: number;
    percent: number;
  }>;
}

export function computeFollowersAnalytics(
  accounts: MergedAccount[]
): FollowersAnalyticsSummary {
  const total = accounts.length;
  if (total === 0) {
    return {
      total: 0,
      mutualCount: 0,
      mutualRate: 0,
      suspectedBotCount: 0,
      suspectedBotRate: 0,
      verifiedOrKolCount: 0,
      zeroTweetCount: 0,
      healthyScore: 100,
      topCategories: []
    };
  }

  let mutualCount = 0;
  let suspectedBotCount = 0;
  let verifiedOrKolCount = 0;
  let zeroTweetCount = 0;
  const catCounts = new Map<string, number>();

  for (const acc of accounts) {
    if (acc.following) mutualCount += 1;
    if (isSuspectedBotFollower(acc)) suspectedBotCount += 1;
    if (acc.is_blue_verified || (acc.followers_count ?? 0) >= 10_000) {
      verifiedOrKolCount += 1;
    }
    if (acc.statuses_count === 0 || acc.data_status === "empty_timeline") {
      zeroTweetCount += 1;
    }
    const cat = acc.ai_category || "生活 / 其他";
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
  }

  const topCategories = Array.from(catCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([category, count]) => ({
      category,
      count,
      percent: Math.round((count / total) * 100)
    }));

  const mutualRate = Math.round((mutualCount / total) * 100);
  const suspectedBotRate = Math.round((suspectedBotCount / total) * 100);
  const healthyScore = Math.max(0, Math.min(100, 100 - suspectedBotRate));

  return {
    total,
    mutualCount,
    mutualRate,
    suspectedBotCount,
    suspectedBotRate,
    verifiedOrKolCount,
    zeroTweetCount,
    healthyScore,
    topCategories
  };
}

export const MAX_PROBE_BATCH_SIZE = 200;
export const MAX_METRICS_ENRICH_BATCH_SIZE = 100;

export function needsMetricsEnrichment(
  acc: Pick<MergedAccount, "followers_count" | "statuses_count" | "data_status">
): boolean {
  if (acc.data_status === "suspended" || acc.data_status === "not_found") {
    return false;
  }
  return acc.followers_count == null || acc.statuses_count == null;
}

/**
 * Returns true if the account has already completed active probing (or was auto-detected as 0-tweets)
 * and has a definitive status, so future probe runs automatically skip it without repeating network calls.
 */
export function isAccountChecked(acc: Pick<MergedAccount, "fetched_at" | "data_status" | "statuses_count">): boolean {
  if (acc.statuses_count === 0 && acc.data_status === "empty_timeline") return true;
  if (!acc.fetched_at) return false;
  const ds = String(acc.data_status || "");
  if (!ds) return false;
  if (ds === "rate_limited" || ds === "request_error" || ds === "parse_error" || ds.startsWith("http_")) {
    return false;
  }
  return true;
}

export function getProbeKind(
  acc: MergedAccount
): "pending" | "ok" | "empty" | "abnormal" {
  if (!isAccountChecked(acc)) {
    return acc.fetched_at ? "abnormal" : "pending";
  }
  if (acc.data_status === "ok") return "ok";
  if (acc.data_status === "empty_timeline" || acc.statuses_count === 0) return "empty";
  return "abnormal";
}

export function getProbeStatusLabel(acc: MergedAccount): string {
  if (!acc.fetched_at && acc.statuses_count !== 0) return "待探测";
  const map: Record<string, string> = {
    ok: acc.is_repost_only ? "已获取（仅见转推）" : "已获取最近推文",
    protected: "锁推保护账号",
    suspended: "账号已冻结",
    not_found: "账号不存在",
    empty_timeline: "0 推文 / 从未发帖",
    no_visible_posts: "主页无公开可见帖",
    rate_limited: "429 请求受限",
    request_error: "网络请求异常",
    parse_error: "解析异常"
  };
  return map[acc.data_status] || acc.data_status || "异常状态";
}

export function filterAndSortAccounts(
  accounts: MergedAccount[],
  criteria: FilterCriteria,
  scope: ListScope = "following"
): MergedAccount[] {
  const q = criteria.query.trim().toLowerCase();

  const filtered = accounts.filter((acc) => {
    if (q) {
      const hay = `${acc.name} ${acc.screen_name} ${acc.bio} ${acc.account_id} ${acc.ai_category}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }

    const isMutual = isMutualForScope(acc, scope);
    if (criteria.relationship === "mutual" && !isMutual) return false;
    if (criteria.relationship === "one_way" && isMutual) return false;

    if (
      criteria.minInactive != null &&
      (acc.inactive_days == null || acc.inactive_days < criteria.minInactive)
    ) {
      return false;
    }
    if (
      criteria.maxInactive != null &&
      (acc.inactive_days == null || acc.inactive_days > criteria.maxInactive)
    ) {
      return false;
    }

    if (
      criteria.minFollowers != null &&
      (acc.followers_count == null || acc.followers_count < criteria.minFollowers)
    ) {
      return false;
    }
    if (
      criteria.maxFollowers != null &&
      (acc.followers_count == null || acc.followers_count > criteria.maxFollowers)
    ) {
      return false;
    }

    if (
      criteria.zeroPostsOnly &&
      acc.statuses_count !== 0 &&
      acc.data_status !== "empty_timeline"
    ) {
      return false;
    }

    if (criteria.probeState !== "all" && getProbeKind(acc) !== criteria.probeState) {
      return false;
    }

    if (criteria.verifiedFilter === "verified" && !acc.is_blue_verified) return false;
    if (criteria.verifiedFilter === "unverified" && acc.is_blue_verified) return false;

    if (criteria.whitelistFilter === "whitelisted" && !acc.whitelisted) return false;
    if (criteria.whitelistFilter === "not_whitelisted" && acc.whitelisted) return false;

    if (criteria.aiCategory === "untagged" && acc.ai_category) return false;
    if (
      criteria.aiCategory !== "all" &&
      criteria.aiCategory !== "untagged" &&
      acc.ai_category !== criteria.aiCategory
    ) {
      return false;
    }

    const effReview = acc.review_status || "undecided";
    if (criteria.reviewFilter !== "all") {
      if (criteria.reviewFilter === "skipped") {
        if (!acc.unfollow_status.startsWith("skipped_")) return false;
      } else if (effReview !== criteria.reviewFilter) {
        return false;
      }
    }

    return true;
  });

  return filtered.toSorted((a, b) => {
    switch (criteria.sortBy) {
      case "cleanup_priority":
        return computeRetentionScore(a) - computeRetentionScore(b);
      case "inactive_asc":
        return (a.inactive_days ?? Infinity) - (b.inactive_days ?? Infinity);
      case "followers_desc":
        return (b.followers_count ?? -1) - (a.followers_count ?? -1);
      case "followers_asc":
        return (a.followers_count ?? Infinity) - (b.followers_count ?? Infinity);
      case "statuses_asc":
        return (a.statuses_count ?? Infinity) - (b.statuses_count ?? Infinity);
      case "name_asc":
        return (a.screen_name || "").localeCompare(b.screen_name || "");
      case "inactive_desc":
      default: {
        // Put empty_timeline / 0-post accounts right alongside longest inactive!
        const scoreA =
          a.inactive_days ?? (a.data_status === "empty_timeline" ? 99999 : -1);
        const scoreB =
          b.inactive_days ?? (b.data_status === "empty_timeline" ? 99999 : -1);
        return scoreB - scoreA;
      }
    }
  });
}
