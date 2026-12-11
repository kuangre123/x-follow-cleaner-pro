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

function toNonNegInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return null;
}

function toIsoDate(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    if (/^\d{10,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      const ms = trimmed.length === 10 ? num * 1000 : num;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? "" : d.toISOString();
    }
    return trimmed;
  }
  return "";
}

export const LIST_GRAPHQL_PATH_RE =
  /(?:\/i\/api)?\/graphql\/([^/]+)\/((?:Following|following|Followers|followers|BlueVerifiedFollowers|VerifiedFollowers|verifiedFollowers|blueVerifiedFollowers)[A-Za-z0-9_]*)(?:\?|$)/;

function unwrapUserNode(raw: unknown): Record<string, any> | null {
  let current: any = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== "object") return null;
    const hasId = Boolean(current.rest_id || current.restId);
    const hasHandle = Boolean(
      current.core?.screen_name ||
        current.core?.screenName ||
        current.legacy?.screen_name ||
        current.legacy?.screenName ||
        current.screen_name ||
        current.screenName
    );
    if (hasId && hasHandle) {
      return current;
    }
    current =
      current.user ||
      current.result ||
      current.node ||
      current.user_results?.result ||
      current.userResults?.result ||
      null;
  }
  return null;
}

export function extractUsersFromFollowingPayload(
  payload: unknown,
  excludeUserId = ""
): BaseAccountRecord[] {
  const users = new Map<string, BaseAccountRecord>();
  const skipId = String(excludeUserId || "").trim();

  walkObject(payload, (node: any) => {
    const candidate =
      node?.user_results?.result ??
      node?.userResults?.result ??
      (node?.__typename === "User" ||
      ((node?.rest_id || node?.restId) &&
        (node?.core || node?.legacy || node?.screen_name || node?.screenName))
        ? node
        : null);
    if (!candidate) return;
    const user = unwrapUserNode(candidate);
    if (!user) return;

    const accountId = String(user.rest_id || user.restId || "").trim();
    if (!isNumericId(accountId) || (skipId && accountId === skipId)) return;

    const legacy = user.legacy || {};
    const core = user.core || {};
    const screenName = String(
      core.screen_name ||
        core.screenName ||
        legacy.screen_name ||
        legacy.screenName ||
        user.screen_name ||
        user.screenName ||
        ""
    ).trim();
    if (!screenName) return;

    const counts = user.relationship_counts || user.relationshipCounts || {};
    const perspectives =
      user.relationship_perspectives ||
      user.relationshipPerspectives ||
      user.viewer_relationship ||
      user.viewerRelationship ||
      {};
    const tweetCounts = user.tweet_counts || user.tweetCounts || {};
    const avatarUrl = String(
      user.avatar?.image_url ||
        user.avatar?.imageUrl ||
        legacy.profile_image_url_https ||
        legacy.profileImageUrlHttps ||
        user.profile_image_url_https ||
        user.profileImageUrlHttps ||
        ""
    ).replace("_normal.", "_bigger.");

    const bio = String(
      user.profile_bio?.description ??
        user.profileBio?.description ??
        legacy.description ??
        user.description ??
        ""
    ).trim();

    const followedBy = Boolean(
      perspectives.followed_by ??
        perspectives.followedBy ??
        user.is_followed_by ??
        user.isFollowedBy ??
        legacy.followed_by ??
        legacy.followedBy ??
        user.followed_by ??
        user.followedBy ??
        false
    );
    const following = Boolean(
      perspectives.following ??
        user.is_following ??
        user.isFollowing ??
        legacy.following ??
        user.following ??
        false
    );

    const followersCount = toNonNegInt(
      counts.followers ??
        counts.followersCount ??
        counts.followers_count ??
        legacy.followers_count ??
        legacy.followersCount ??
        user.followers_count ??
        user.followersCount ??
        null
    );
    const followingCount = toNonNegInt(
      counts.following ??
        counts.followingCount ??
        counts.following_count ??
        legacy.friends_count ??
        legacy.friendsCount ??
        legacy.following_count ??
        user.friends_count ??
        user.following_count ??
        user.followingCount ??
        null
    );
    const statusesCount = toNonNegInt(
      tweetCounts.tweets ??
        tweetCounts.statusesCount ??
        tweetCounts.statuses_count ??
        legacy.statuses_count ??
        legacy.statusesCount ??
        user.statuses_count ??
        user.statusesCount ??
        null
    );

    users.set(accountId, {
      account_id: accountId,
      screen_name: screenName,
      name: String(core.name || legacy.name || user.name || screenName),
      profile_url: `https://x.com/${screenName}`,
      avatar_url: avatarUrl,
      bio,
      followed_by: followedBy,
      following,
      is_blue_verified: Boolean(
        user.verification?.is_blue_verified ??
          user.verification?.isBlueVerified ??
          user.is_blue_verified ??
          user.isBlueVerified ??
          legacy.is_blue_verified ??
          false
      ),
      verified_type: String(
        user.verification?.verified_type ||
          user.verification?.verifiedType ||
          legacy.verified_type ||
          legacy.verifiedType ||
          ""
      ),
      followers_count: followersCount,
      following_count: followingCount,
      statuses_count: statusesCount,
      account_created_at:
        toIsoDate(core.created_at) ||
        toIsoDate(core.createdAt) ||
        toIsoDate(core.created_at_ms) ||
        toIsoDate(core.createdAtMs) ||
        toIsoDate(legacy.created_at) ||
        toIsoDate(legacy.createdAt) ||
        toIsoDate(user.created_at) ||
        "",
      protected: Boolean(
        user.privacy?.protected ?? legacy.protected ?? user.protected ?? false
      ),
      default_profile_image: Boolean(
        legacy.default_profile_image ??
          legacy.defaultProfileImage ??
          user.default_profile_image ??
          user.defaultProfileImage ??
          false
      )
    });
  });

  return Array.from(users.values());
}

export function extractSingleUserFromPayload(payload: unknown): {
  user: BaseAccountRecord | null;
  unavailableStatus?: "suspended" | "not_found";
} {
  const users = extractUsersFromFollowingPayload(payload);
  if (users.length > 0) {
    return { user: users[0] };
  }

  let unavailableStatus: "suspended" | "not_found" | undefined;
  walkObject(payload, (node: any) => {
    if (unavailableStatus) return;
    if (node?.__typename === "UserUnavailable") {
      const reasonText = String(node.reason || node.message || "").toLowerCase();
      unavailableStatus = reasonText.includes("suspend") ? "suspended" : "not_found";
    }
  });
  return { user: null, unavailableStatus };
}

export function extractBottomCursor(payload: unknown): string {
  let cursor = "";
  let relayCursor = "";
  let relayHasNoNextPage = false;

  walkObject(payload, (node: any) => {
    if (
      (node.cursorType === "Bottom" || node.cursor_type === "Bottom") &&
      typeof node.value === "string" &&
      node.value
    ) {
      cursor = node.value;
    }

    const entryIdStr =
      typeof node.entryId === "string"
        ? node.entryId
        : typeof node.entry_id === "string"
          ? node.entry_id
          : "";
    if (
      entryIdStr.toLowerCase().startsWith("cursor-bottom-") &&
      typeof node.content?.value === "string" &&
      node.content.value
    ) {
      cursor = node.content.value;
    }

    const pi = node.pageInfo || node.page_info;
    if (pi && typeof pi === "object") {
      const endCur = pi.endCursor ?? pi.end_cursor;
      if (pi.hasNextPage === false || pi.has_next_page === false) {
        relayHasNoNextPage = true;
      } else if (typeof endCur === "string" && endCur) {
        relayCursor = endCur;
      }
    }

    const directCur =
      node.bottomCursor ?? node.bottom_cursor ?? node.nextCursor ?? node.next_cursor;
    if (!relayCursor && typeof directCur === "string" && directCur) {
      relayCursor = directCur;
    }
  });

  if (cursor) return cursor;
  if (relayHasNoNextPage && !relayCursor) return "";
  return relayCursor;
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
  method: "auto_hook" | "manual_curl" = "auto_hook",
  fallbackSourceUserId = ""
): FollowingCaptureTemplate | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, "https://x.com");
  } catch {
    return null;
  }

  const match = LIST_GRAPHQL_PATH_RE.exec(parsedUrl.pathname);
  if (!match) return null;

  const queryId = match[1];
  const opName = match[2];
  const scope = /^following/i.test(opName) ? "following" : "followers";
  const variablesText = parsedUrl.searchParams.get("variables");
  if (!variablesText) return null;

  let variables: Record<string, unknown>;
  try {
    variables = JSON.parse(variablesText);
  } catch {
    return null;
  }

  const sourceUserId = String(variables.userId || fallbackSourceUserId || "").trim();
  if (!isNumericId(sourceUserId)) return null;

  const sourceScreenName = String(
    variables.screenName || variables.screen_name || ""
  ).trim();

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
  if ("userId" in cleanVariables) {
    delete cleanVariables.cursor;
  } else {
    cleanVariables.cursor = null;
  }

  return {
    scope,
    endpoint: `${parsedUrl.origin}${parsedUrl.pathname}`,
    query_id: queryId,
    source_user_id: sourceUserId,
    source_screen_name: sourceScreenName || undefined,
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
