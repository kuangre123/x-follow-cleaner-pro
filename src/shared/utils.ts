import type { MergedAccount, ReviewStatus } from "./types";

export const TWITTER_EPOCH_MS = 1288834974657n;

export const PUBLIC_WEB_BEARER_TOKEN =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

export const CSV_COLUMNS = [
  "source_user_id",
  "account_id",
  "screen_name",
  "name",
  "profile_url",
  "avatar_url",
  "bio",
  "followed_by",
  "whitelisted",
  "ai_category",
  "ai_reason",
  "is_blue_verified",
  "verified_type",
  "followers_count",
  "following_count",
  "statuses_count",
  "account_created_at",
  "protected",
  "last_post_at",
  "inactive_days",
  "last_post_id",
  "last_post_url",
  "data_status",
  "fetched_at",
  "review_status",
  "unfollow_status",
  "unfollowed_at",
  "unfollow_http_status"
] as const;

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const nowIso = (): string => new Date().toISOString();

export const isNumericId = (value: unknown): boolean =>
  /^\d+$/.test(String(value ?? "").trim());

export function snowflakeToDate(tweetId: string | bigint): Date | null {
  try {
    const id = typeof tweetId === "bigint" ? tweetId : BigInt(String(tweetId).trim());
    if (id <= 0n) return null;
    const timestampMs = Number((id >> 22n) + TWITTER_EPOCH_MS);
    const date = new Date(timestampMs);
    if (
      Number.isNaN(date.getTime()) ||
      date.getUTCFullYear() < 2006 ||
      date.getTime() > Date.now() + 2 * 86_400_000
    ) {
      return null;
    }
    return date;
  } catch {
    return null;
  }
}

export function computeInactiveDays(isoDate: string | null | undefined, nowMs = Date.now()): number | null {
  if (!isoDate) return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.max(0, Math.floor((nowMs - parsed.getTime()) / 86_400_000));
}

export function tokenizeCurl(curlText: string): string[] {
  const source = String(curlText || "").replace(/\\\r?\n/g, " ");
  const tokens: string[] = [];
  let token = "";
  let quote = "";

  const push = () => {
    if (token) tokens.push(token);
    token = "";
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else token += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\" && i + 1 < source.length) token += source[++i];
      else token += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < source.length) {
      token += source[++i];
    } else if (/\s/.test(ch)) {
      push();
    } else {
      token += ch;
    }
  }
  if (quote) throw new Error("cURL 中存在未闭合的引号。");
  push();
  return tokens;
}

export interface ParsedCurl {
  url: URL;
  headers: Record<string, string>;
  body: string;
}

export function parseCurl(curlText: string): ParsedCurl {
  const tokens = tokenizeCurl(curlText);
  let url = "";
  const headers: Record<string, string> = {};
  const dataParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if ((token === "--url" || token === "-X" || token === "--request") && i + 1 < tokens.length) {
      const value = tokens[++i];
      if (token === "--url") url = value;
      continue;
    }
    if (token.startsWith("--url=")) url = token.slice(6);
    if (!url && /^https?:\/\//i.test(token)) url = token;

    let header = "";
    if ((token === "-H" || token === "--header") && i + 1 < tokens.length) {
      header = tokens[++i];
    } else if (token.startsWith("--header=")) {
      header = token.slice(9);
    }
    if (header) {
      const colon = header.indexOf(":");
      if (colon > 0) {
        headers[header.slice(0, colon).trim().toLowerCase()] = header.slice(colon + 1).trim();
      }
    }

    if (
      (token === "--data" ||
        token === "--data-raw" ||
        token === "--data-urlencode" ||
        token === "-d") &&
      i + 1 < tokens.length
    ) {
      dataParts.push(tokens[++i]);
    } else if (token.startsWith("--data=")) {
      dataParts.push(token.slice(7));
    } else if (token.startsWith("--data-raw=")) {
      dataParts.push(token.slice(11));
    }
  }

  if (!url) throw new Error("未能在 cURL 中解析出请求 URL。");
  return { url: new URL(url), headers, body: dataParts.join("&") };
}

export function getCookieFromString(cookieHeader: string, name: string): string {
  const prefix = `${name}=`;
  for (const part of String(cookieHeader || "").split(/;\s*/)) {
    if (part.startsWith(prefix)) {
      try {
        return decodeURIComponent(part.slice(prefix.length));
      } catch {
        return part.slice(prefix.length);
      }
    }
  }
  return "";
}

export function extractTwidUserId(cookieHeader: string): string {
  const twid = getCookieFromString(cookieHeader, "twid");
  const match = /u=(\d+)/.exec(twid) || /u%3D(\d+)/i.exec(twid);
  return match?.[1] || "";
}

export function csvCell(value: unknown): string {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

export function toCSV(accounts: MergedAccount[], sourceUserId = ""): string {
  const lines = [
    CSV_COLUMNS.join(","),
    ...accounts.map((account) =>
      CSV_COLUMNS.map((col) => {
        if (col === "source_user_id") {
          return csvCell(sourceUserId || account.source_user_id || "");
        }
        const val = account[col as keyof MergedAccount];
        return csvCell(val ?? "");
      }).join(",")
    )
  ];
  return `\uFEFF${lines.join("\n")}`;
}

export function parseCSV(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  const source = String(text || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"') {
      if (quoted && next === '"') {
        value += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (ch === "," && !quoted) {
      row.push(value);
      value = "";
    } else if ((ch === "\n" || ch === "\r") && !quoted) {
      if (ch === "\r" && next === "\n") i += 1;
      row.push(value);
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      value = "";
    } else {
      value += ch;
    }
  }
  if (value || row.length) {
    row.push(value);
    if (row.some((cell) => cell !== "")) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cells) =>
    Object.fromEntries(headers.map((header, idx) => [header, cells[idx] ?? ""]))
  );
}

function toNullableNumber(val: unknown): number | null {
  if (val === "" || val == null) return null;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : null;
}

function toBool(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  const s = String(val ?? "").trim().toLowerCase();
  return s === "true" || s === "1";
}

export function normalizeCsvRowsToAccounts(
  rows: Record<string, string>[],
  fallbackSourceId = ""
): { sourceUserId: string; accounts: MergedAccount[] } {
  const declaredSources = new Set(
    rows.map((r) => String(r.source_user_id || "").trim()).filter(Boolean)
  );
  if (declaredSources.size > 1) {
    throw new Error("CSV 中包含多个不同的 source_user_id，为避免串号已拒绝导入。");
  }
  const sourceUserId =
    declaredSources.size === 1
      ? Array.from(declaredSources)[0]
      : fallbackSourceId;

  const seen = new Set<string>();
  const accounts: MergedAccount[] = [];

  for (const row of rows) {
    const id = String(row.account_id || "").trim();
    if (!isNumericId(id)) {
      throw new Error(`CSV 中存在无效的 account_id: "${id || "空"}"`);
    }
    if (seen.has(id)) {
      throw new Error(`CSV 中存在重复的 account_id: ${id}`);
    }
    seen.add(id);

    const screenName = String(row.screen_name || "").trim();
    const rawReview = String(row.review_status || "").trim();
    const reviewStatus: ReviewStatus = ["", "keep", "remove", "done"].includes(rawReview)
      ? (rawReview as ReviewStatus)
      : "";
    const lastPostAt = String(row.last_post_at || "").trim();
    const inactive =
      toNullableNumber(row.inactive_days) ?? computeInactiveDays(lastPostAt);

    accounts.push({
      source_user_id: sourceUserId,
      account_id: id,
      screen_name: screenName,
      name: String(row.name || screenName || id),
      profile_url: String(row.profile_url || (screenName ? `https://x.com/${screenName}` : "")),
      avatar_url: String(row.avatar_url || ""),
      bio: String(row.bio || ""),
      followed_by: toBool(row.followed_by),
      whitelisted: toBool(row.whitelisted),
      ai_category: String(row.ai_category || ""),
      ai_reason: String(row.ai_reason || ""),
      ai_source: row.ai_category ? "manual" : "",
      is_blue_verified: toBool(row.is_blue_verified),
      verified_type: String(row.verified_type || ""),
      followers_count: toNullableNumber(row.followers_count),
      following_count: toNullableNumber(row.following_count),
      statuses_count: toNullableNumber(row.statuses_count),
      account_created_at: String(row.account_created_at || ""),
      protected: toBool(row.protected),
      default_profile_image: toBool(row.default_profile_image),
      last_post_at: lastPostAt,
      inactive_days: inactive,
      last_post_id: String(row.last_post_id || ""),
      last_post_url: String(row.last_post_url || ""),
      data_status: (row.data_status || "") as MergedAccount["data_status"],
      fetched_at: String(row.fetched_at || ""),
      review_status: reviewStatus,
      unfollow_status: (row.unfollow_status || "") as MergedAccount["unfollow_status"],
      unfollowed_at: String(row.unfollowed_at || ""),
      unfollow_http_status: toNullableNumber(row.unfollow_http_status) ?? "",
      unfollow_error: String(row.unfollow_error || ""),
      unfollow_attempt_count: toNullableNumber(row.unfollow_attempt_count) ?? 0,
      unfollow_started_at: String(row.unfollow_started_at || "")
    });
  }

  return { sourceUserId, accounts };
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("zh-CN", {
    notation: "compact",
    maximumFractionDigits: 1
  }).format(value);
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "无可见时间";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "无可见时间";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric"
  }).format(d);
}
