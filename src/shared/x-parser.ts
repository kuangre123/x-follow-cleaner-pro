import type {
  BaseAccountRecord,
  FollowingCaptureTemplate,
  ProbeDataStatus,
  ProbeRecord
} from "./types";
import {
  computeInactiveDays,
  isNumericId,
  nowIso,
  parseCurl,
  PUBLIC_WEB_BEARER_TOKEN,
  snowflakeToDate
} from "./utils";

function walkObject(value: unknown, visitor: (node: Record<string, unknown>) => void): void {
  if (!value || typeof value !== "object") return;
  if (!Array.isArray(value)) {
    visitor(value as Record<string, unknown>);
  }
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    walkObject(child, visitor);
  }
}

function unwrapUserNode(raw: unknown): Record<string, any> | null {
  let current: any = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== "object") return null;
    if (
      current.rest_id &&
      (current.core?.screen_name || current.legacy?.screen_name)
    ) {
      return current;
    }
    current =
      current.user ||
      current.result ||
      current.user_results?.result ||
      null;
  }
  return null;
}

export function extractUsersFromFollowingPayload(payload: unknown): BaseAccountRecord[] {
  const users = new Map<string, BaseAccountRecord>();

  walkObject(payload, (node: any) => {
    const candidate = node?.user_results?.result ?? (node?.__typename === "User" ? node : null);
    if (!candidate) return;
    const user = unwrapUserNode(candidate);
    if (!user) return;

    const accountId = String(user.rest_id || "").trim();
    const legacy = user.legacy || {};
    const core = user.core || {};
    const screenName = String(core.screen_name || legacy.screen_name || "").trim();
    if (!isNumericId(accountId) || !screenName) return;

    const counts = user.relationship_counts || {};
    const perspectives = user.relationship_perspectives || {};
    const tweetCounts = user.tweet_counts || {};
    const avatarUrl = String(
      user.avatar?.image_url || legacy.profile_image_url_https || ""
    ).replace("_normal.", "_bigger.");

    const bio = String(
      user.profile_bio?.description ?? legacy.description ?? ""
    ).trim();

    const followedBy = Boolean(
      perspectives.followed_by ?? legacy.followed_by ?? false
    );
    const following = Boolean(
      perspectives.following ?? legacy.following ?? false
    );

    const followersCount =
      counts.followers ?? legacy.followers_count ?? null;
    const followingCount =
      counts.following ?? legacy.friends_count ?? null;
    const statusesCount =
      tweetCounts.tweets ?? legacy.statuses_count ?? null;

    users.set(accountId, {
      account_id: accountId,
      screen_name: screenName,
      name: String(core.name || legacy.name || screenName),
      profile_url: `https://x.com/${screenName}`,
      avatar_url: avatarUrl,
      bio,
      followed_by: followedBy,
      following,
      is_blue_verified: Boolean(user.is_blue_verified),
      verified_type: String(
        user.verification?.verified_type || legacy.verified_type || ""
      ),
      followers_count:
        typeof followersCount === "number" ? followersCount : null,
      following_count:
        typeof followingCount === "number" ? followingCount : null,
      statuses_count:
        typeof statusesCount === "number" ? statusesCount : null,
      account_created_at: String(core.created_at || legacy.created_at || ""),
      protected: Boolean(user.privacy?.protected ?? legacy.protected ?? false),
      default_profile_image: Boolean(legacy.default_profile_image ?? false)
    });
  });

  return Array.from(users.values());
}

export function extractBottomCursor(payload: unknown): string {
  let cursor = "";
  walkObject(payload, (node: any) => {
    if (
      (node.cursorType === "Bottom" || node.cursor_type === "Bottom") &&
      typeof node.value === "string" &&
      node.value
    ) {
      cursor = node.value;
    }
  });
  return cursor;
}

const ALLOWED_TEMPLATE_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "x-twitter-active-user",
  "x-twitter-auth-type",
  "x-twitter-client-language",
  "x-client-transaction-id"
] as const;

export function parseFollowingTemplateFromRequest(
  rawUrl: string,
  rawHeaders: Record<string, string> = {},
  method: "auto_hook" | "manual_curl" = "auto_hook"
): FollowingCaptureTemplate | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, "https://x.com");
  } catch {
    return null;
  }

  const match =
    /(?:\/i\/api)?\/graphql\/([^/]+)\/(Following|Followers|BlueVerifiedFollowers)(?:\?|$)/.exec(
      parsedUrl.pathname
    );
  if (!match) return null;

  const queryId = match[1];
  const opName = match[2];
  const scope = opName === "Following" ? "following" : "followers";
  const variablesText = parsedUrl.searchParams.get("variables");
  if (!variablesText) return null;

  let variables: Record<string, unknown>;
  try {
    variables = JSON.parse(variablesText);
  } catch {
    return null;
  }

  const sourceUserId = String(variables.userId || "").trim();
  if (!isNumericId(sourceUserId)) return null;

  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lower = k.toLowerCase().trim();
    if (
      (ALLOWED_TEMPLATE_HEADERS as readonly string[]).includes(lower) &&
      v
    ) {
      normalizedHeaders[lower] = String(v).trim();
    }
  }
  if (!normalizedHeaders.authorization) {
    normalizedHeaders.authorization = `Bearer ${PUBLIC_WEB_BEARER_TOKEN}`;
  }

  const cleanVariables = { ...variables };
  delete cleanVariables.cursor;

  return {
    scope,
    endpoint: `${parsedUrl.origin}${parsedUrl.pathname}`,
    query_id: queryId,
    source_user_id: sourceUserId,
    variables: cleanVariables,
    features: parsedUrl.searchParams.get("features") || undefined,
    field_toggles: parsedUrl.searchParams.get("fieldToggles") || undefined,
    headers: normalizedHeaders,
    captured_at: nowIso(),
    capture_method: method
  };
}

export function parseFollowingTemplateFromCurl(curlText: string): FollowingCaptureTemplate {
  const parsed = parseCurl(curlText);
  const template = parseFollowingTemplateFromRequest(
    parsed.url.toString(),
    parsed.headers,
    "manual_curl"
  );
  if (!template) {
    throw new Error("请粘贴 Network 中名称包含 Following 或 Followers 的有效 GraphQL cURL。");
  }
  return template;
}

/**
 * Pure TypeScript balanced <article> scanner (works in Service Workers, Node, and Browsers
 * without requiring DOMParser). Excludes nested <article> blocks (quoted tweets) and
 * distinguishes own posts from reposts.
 */
export function extractTopLevelArticleBodies(html: string): string[] {
  const tagRegex = /<\/?article\b[^>]*>/gi;
  const results: string[] = [];

  let depth = 0;
  let topBodyStart = 0;
  let nestedSlices: Array<[number, number]> = [];
  let currentNestedStart = 0;

  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const isClosing = match[0].startsWith("</");
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;

    if (!isClosing) {
      if (depth === 0) {
        topBodyStart = tagEnd;
        nestedSlices = [];
      } else if (depth === 1) {
        currentNestedStart = tagStart;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 1) {
        nestedSlices.push([currentNestedStart, tagEnd]);
      } else if (depth === 0) {
        let stripped = "";
        let cursor = topBodyStart;
        for (const [nStart, nEnd] of nestedSlices) {
          if (nStart > cursor) {
            stripped += html.slice(cursor, nStart);
          }
          cursor = nEnd;
        }
        if (tagStart > cursor) {
          stripped += html.slice(cursor, tagStart);
        }
        results.push(stripped);
      }
    }
  }

  return results;
}

function stripHtmlToLowerText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function classifyEmptyProfileStatus(html: string): ProbeDataStatus {
  const text = stripHtmlToLowerText(html);
  if (text.includes("these posts are protected") || text.includes("这些帖子受到保护")) {
    return "protected";
  }
  if (text.includes("account suspended") || text.includes("账号已被冻结")) {
    return "suspended";
  }
  if (
    text.includes("this account doesn't exist") ||
    text.includes("this account doesn’t exist") ||
    text.includes("此账号不存在")
  ) {
    return "not_found";
  }
  if (
    text.includes("hasn't posted") ||
    text.includes("hasn’t posted") ||
    text.includes("尚未发帖")
  ) {
    return "empty_timeline";
  }
  return "no_visible_posts";
}

export function parsePublicProfileHtml(
  html: string,
  targetScreenName: string
): ProbeRecord {
  const articles = extractTopLevelArticleBodies(html);
  const hrefRegex =
    /href\s*=\s*["'](?:https?:\/\/(?:x|twitter)\.com)?\/([^/"'?#]+)\/status\/(\d+)(?:[/?#"']|$)/gi;

  interface Candidate {
    id: string;
    author: string;
    iso: string;
    url: string;
    isOwn: boolean;
  }

  const candidates = new Map<string, Candidate>();
  const normalizedTarget = String(targetScreenName || "").trim().toLowerCase();

  for (const articleHtml of articles) {
    hrefRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = hrefRegex.exec(articleHtml)) !== null) {
      const author = m[1];
      const id = m[2];
      const date = snowflakeToDate(id);
      if (!date) continue;
      candidates.set(id, {
        id,
        author,
        iso: date.toISOString(),
        url: `https://x.com/${author}/status/${id}`,
        isOwn: Boolean(normalizedTarget) && author.toLowerCase() === normalizedTarget
      });
    }
  }

  const allSorted = Array.from(candidates.values()).sort((a, b) =>
    b.iso.localeCompare(a.iso)
  );
  const ownSorted = allSorted.filter((c) => c.isOwn);

  // Prefer user's own posts/replies so reposting an old viral post doesn't skew activity!
  const chosen = ownSorted[0] || allSorted[0] || null;
  const isRepostOnly = Boolean(chosen && ownSorted.length === 0);

  const status: ProbeDataStatus = chosen
    ? "ok"
    : classifyEmptyProfileStatus(html);

  return {
    last_post_at: chosen ? chosen.iso : "",
    last_own_post_at: ownSorted[0]?.iso || "",
    inactive_days: chosen ? computeInactiveDays(chosen.iso) : null,
    last_post_id: chosen ? chosen.id : "",
    last_post_url: chosen ? chosen.url : "",
    is_repost_only: isRepostOnly,
    data_status: status,
    fetched_at: nowIso()
  };
}
