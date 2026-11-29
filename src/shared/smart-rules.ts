import type { MergedAccount } from "./types";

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
  sortBy: "inactive_desc"
};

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
    id: "zombie_unilateral_180d",
    title: "单向关注 + 半年未发推 / 0 推文",
    badge: "高频清理",
    description: "对方未回关、非永久白名单、非蓝标认证，且停更 ≥ 180 天或从未发推（0 帖）。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      !acc.is_blue_verified &&
      acc.review_status !== "done" &&
      ((acc.inactive_days != null && acc.inactive_days >= 180) ||
        acc.statuses_count === 0 ||
        acc.data_status === "empty_timeline")
  },
  {
    id: "dormant_365d",
    title: "重度停更 1 年以上死号",
    badge: "深度瘦身",
    description: "非白名单账号，且最近可见推文距今 ≥ 365 天或时间线为空。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      acc.review_status !== "done" &&
      ((acc.inactive_days != null && acc.inactive_days >= 365) ||
        acc.data_status === "empty_timeline")
  },
  {
    id: "suspended_or_deleted",
    title: "已封禁 / 已注销失效账号",
    badge: "无损清理",
    description: "主页探测状态为账号已冻结 (suspended) 或账号不存在 (not_found)。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      acc.review_status !== "done" &&
      (acc.data_status === "suspended" || acc.data_status === "not_found")
  },
  {
    id: "spam_or_promo",
    title: "疑似营销 / 抽奖 / 批量互粉号",
    badge: "AI 协同",
    description: "未回关且命中「营销 / 抽奖号」分类，或关注超 1500 人但粉丝不足 150 人。",
    actionType: "mark_remove",
    match: (acc) =>
      !acc.whitelisted &&
      !acc.followed_by &&
      acc.review_status !== "done" &&
      (acc.ai_category === "福利 / 营销号" ||
        acc.ai_category === "营销 / 抽奖号" ||
        ((acc.following_count ?? 0) >= 1500 && (acc.followers_count ?? 0) < 150))
  }
];

export const MAX_PROBE_BATCH_SIZE = 200;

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
  criteria: FilterCriteria
): MergedAccount[] {
  const q = criteria.query.trim().toLowerCase();

  const filtered = accounts.filter((acc) => {
    if (q) {
      const hay = `${acc.name} ${acc.screen_name} ${acc.bio} ${acc.account_id} ${acc.ai_category}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }

    if (criteria.relationship === "mutual" && !acc.followed_by) return false;
    if (criteria.relationship === "one_way" && acc.followed_by) return false;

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
