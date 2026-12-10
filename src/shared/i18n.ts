import type { SmartPresetRule } from "./smart-rules";

export type Locale = "zh" | "en";

export function detectDefaultLocale(): Locale {
  if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
    return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
  }
  return "zh";
}

export function t(locale: Locale, zh: string, en: string): string {
  return locale === "en" ? en : zh;
}

export const CATEGORY_LABELS_EN: Record<string, string> = {
  "Web3 / 加密": "Web3 / Crypto",
  "编程 / 开发": "Coding / Dev",
  "AI / 科技": "AI / Tech",
  "创作者 / 自媒体": "Creators / Media",
  "投资 / 交易": "Investing / Trading",
  "金融 / 宏观": "Finance / Macro",
  "吃瓜 / 八卦": "Gossip / Drama",
  "商业 / 创业": "Business / Startup",
  "新闻 / 时政": "News / Politics",
  "游戏 / 二次元": "Gaming / Anime",
  "成人 / NSFW": "Adult / NSFW",
  "福利 / 营销号": "Promo / Giveaways",
  "生活 / 其他": "Lifestyle / Other"
};

export function localizeCategory(category: string, locale: Locale): string {
  if (!category) return locale === "en" ? "Uncategorized" : "未分类";
  if (locale === "en") {
    return CATEGORY_LABELS_EN[category] || category;
  }
  return category;
}

const RULE_TRANSLATIONS_EN: Record<
  string,
  { title: string; badge: string; description: string }
> = {
  protect_mutuals: {
    title: "Whitelist all mutual friends",
    badge: "Recommended",
    description:
      "Add everyone who follows you back to the permanent whitelist so batch unfollow never touches them."
  },
  dormant_180d: {
    title: "Inactive 180d+ / Suspended dead accounts",
    badge: "Dead accounts",
    description:
      "Not following you back, not whitelisted, and last posted 180+ days ago (or suspended/deleted)."
  },
  zero_post_unilateral: {
    title: "One-way + 0-post ghost accounts",
    badge: "Quick clean",
    description:
      "Not following you back, not whitelisted, and has 0 total posts."
  },
  low_tweet_unilateral: {
    title: "One-way + fewer than 10 posts",
    badge: "Low activity",
    description:
      "Not following you back, unverified, not whitelisted, with fewer than 10 total posts."
  },
  spam_or_promo: {
    title: "Promo / Giveaway / Shill accounts",
    badge: "AI detected",
    description:
      "Not following you back and tagged as Promo/Giveaways, or following 1,500+ with fewer than 150 followers."
  },
  all_unverified_one_way: {
    title: "All unverified one-way accounts",
    badge: "Fast slim",
    description:
      "Everyone not following you back who is unverified and not whitelisted."
  },
  protect_follower_mutuals: {
    title: "Whitelist all mutual followers",
    badge: "Recommended",
    description:
      "Protect all followers you also follow back with the permanent whitelist."
  },
  zombie_bot_followers: {
    title: "Suspected zombie / bot followers",
    badge: "High priority",
    description:
      "Unfollowed by you, not whitelisted, matching 0-post + default avatar/empty bio or 800+ following with <20 followers."
  },
  promo_spam_followers: {
    title: "Giveaway / Promo spam followers",
    badge: "AI detected",
    description:
      "Not followed back and tagged as Promo/Giveaways, or following 1,800+ with fewer than 120 followers."
  },
  blank_zero_followers: {
    title: "No bio + 0-post blank followers",
    badge: "Clean audience",
    description:
      "Not followed back, empty bio, and 0 total posts."
  },
  low_follower_lurkers: {
    title: "Unfollowed + <5 followers accounts",
    badge: "Deep clean",
    description:
      "Not followed back, unverified, and has fewer than 5 followers."
  }
};

export function localizeRule(
  rule: SmartPresetRule,
  locale: Locale
): { title: string; badge: string; description: string } {
  if (locale === "en" && RULE_TRANSLATIONS_EN[rule.id]) {
    return RULE_TRANSLATIONS_EN[rule.id];
  }
  return {
    title: rule.title,
    badge: rule.badge,
    description: rule.description
  };
}
