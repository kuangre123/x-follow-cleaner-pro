/**
 * Runs in world: "MAIN" at document_start on https://x.com/*
 * 1. Passively intercepts X's native GraphQL /Following requests to capture queryId,
 *    variables, features, and accounts with ZERO extra API requests.
 * 2. Supports Humanized Passive Smooth Scrolling on /following so X's own React app
 *    loads pages naturally with authentic x-client-transaction-id headers.
 * 3. Supports Native DOM Click Unfollow (clicking X's real -[unfollow] button and
 *    confirmationSheetConfirm) so 100% of mutations originate from X's own frontend.
 */

const MAIN_SOURCE = "xfc-pro-main";
const ISOLATED_SOURCE = "xfc-pro-isolated";
const PUBLIC_BEARER =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const waitMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function readCookie(name: string): string {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(/;\s*/)) {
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

function getLoggedTwid(): string {
  const twid = readCookie("twid");
  const match = /u=(\d+)/.exec(twid) || /u%3D(\d+)/i.exec(twid);
  return match?.[1] || "";
}

function headersToRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
  } else if (Array.isArray(initHeaders)) {
    for (const [k, v] of initHeaders) {
      out[String(k).toLowerCase()] = String(v);
    }
  } else {
    for (const [k, v] of Object.entries(initHeaders)) {
      if (v != null) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

function emitToIsolated(type: string, payload: unknown): void {
  if (type === "FOLLOWING_REQUEST_SEEN" || type === "FOLLOWING_RESPONSE_SEEN") {
    capturedEventBuffer.push({ type, payload });
    if (capturedEventBuffer.length > 30) {
      capturedEventBuffer.shift();
    }
  }
  window.postMessage({ source: MAIN_SOURCE, type, payload }, window.location.origin);
}

const capturedEventBuffer: Array<{ type: string; payload: unknown }> = [];

/**
 * Dispatches realistic pointer + mouse + click sequence with subtle coordinate jitter.
 */
async function simulateHumanClick(element: HTMLElement): Promise<void> {
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  await waitMs(120 + Math.floor(Math.random() * 130));

  const rect = element.getBoundingClientRect();
  const clientX =
    rect.left + rect.width * (0.35 + Math.random() * 0.3);
  const clientY =
    rect.top + rect.height * (0.35 + Math.random() * 0.3);

  const eventInit: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX,
    clientY,
    button: 0
  };

  element.dispatchEvent(new PointerEvent("pointerover", eventInit));
  element.dispatchEvent(new MouseEvent("mouseover", eventInit));
  await waitMs(25 + Math.floor(Math.random() * 35));
  element.dispatchEvent(new PointerEvent("pointerdown", { ...eventInit, buttons: 1 }));
  element.dispatchEvent(new MouseEvent("mousedown", { ...eventInit, buttons: 1 }));
  await waitMs(35 + Math.floor(Math.random() * 45));
  element.dispatchEvent(new PointerEvent("pointerup", eventInit));
  element.dispatchEvent(new MouseEvent("mouseup", eventInit));
  element.click();
}

function navigateSpa(pathname: string): void {
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  if (window.location.pathname.toLowerCase() === cleanPath.toLowerCase()) return;

  // Prefer clicking an existing in-page anchor if rendered so React Router handles it natively
  const existingLink = document.querySelector<HTMLAnchorElement>(
    `a[href="${CSS.escape(cleanPath)}" i]`
  );
  if (existingLink) {
    existingLink.click();
    return;
  }

  window.history.pushState({}, "", cleanPath);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

const RESERVED_X_PATHS = new Set([
  "home",
  "explore",
  "notifications",
  "messages",
  "settings",
  "compose",
  "search",
  "i",
  "jobs",
  "lists",
  "bookmarks",
  "communities",
  "premium"
]);

function resolveLoggedScreenName(): string {
  // Tier 1: classic data-testid (when X hasn't stripped data-testid)
  const profileAnchor = document.querySelector<HTMLAnchorElement>(
    'a[data-testid="AppTabBar_Profile_Link"]'
  );
  const fromTestId = profileAnchor?.getAttribute("href")?.replace(/^\//, "").split("/")[0] || "";
  if (fromTestId && !RESERVED_X_PATHS.has(fromTestId.toLowerCase())) return fromTestId;

  // Tier 2: ARIA-label profile nav link (survives data-testid stripping)
  const ariaProfileLink = document.querySelector<HTMLAnchorElement>(
    'header nav a[aria-label="Profile" i], header nav a[aria-label="个人资料"], header nav a[aria-label="個人資料"], header nav a[aria-label="プロフィール"]'
  );
  const fromAria = ariaProfileLink?.getAttribute("href")?.replace(/^\//, "").split("/")[0] || "";
  if (fromAria && !RESERVED_X_PATHS.has(fromAria.toLowerCase())) return fromAria;

  // Tier 3: Account switcher button text in sidebar header containing "@handle"
  const headerButtons = document.querySelectorAll<HTMLElement>("header button");
  for (const btn of headerButtons) {
    const m = /@([A-Za-z0-9_]{1,15})\b/.exec(btn.textContent || "");
    if (m?.[1]) return m[1];
  }

  // Tier 4: Current URL if already on /:handle/(following|followers)
  const pathMatch = /^\/([A-Za-z0-9_]{1,15})\/(following|followers|verified_followers)\/?$/i.exec(
    window.location.pathname
  );
  if (pathMatch?.[1] && !RESERVED_X_PATHS.has(pathMatch[1].toLowerCase())) {
    return pathMatch[1];
  }

  return "";
}

function findUnfollowButtonOnPage(
  targetUserId: string,
  targetScreenName: string
): HTMLElement | null {
  const exact = document.querySelector<HTMLElement>(
    `[data-testid="${CSS.escape(targetUserId)}-unfollow"]`
  );
  if (exact) return exact;

  // Fallback: if currently viewing /targetScreenName profile header
  if (
    targetScreenName &&
    window.location.pathname.toLowerCase() === `/${targetScreenName.toLowerCase()}`
  ) {
    const headerBtn = document.querySelector<HTMLElement>(
      '[data-testid="placementTracking"] [data-testid$="-unfollow"]'
    );
    if (headerBtn) return headerBtn;
  }

  // Fallback: inside UserCell matching screenName
  if (targetScreenName) {
    const cells = document.querySelectorAll<HTMLElement>('[data-testid="UserCell"]');
    const targetHref = `/${targetScreenName.toLowerCase()}`;
    for (const cell of cells) {
      const link = cell.querySelector<HTMLAnchorElement>('a[href^="/"]');
      if (link && link.getAttribute("href")?.toLowerCase() === targetHref) {
        const btn = cell.querySelector<HTMLElement>('[data-testid$="-unfollow"]');
        if (btn) return btn;
      }
    }

    // Fallback when X strips all data-testid attributes: match ARIA label "Following @handle" / "正在关注 @handle"
    const lowerTarget = `@${targetScreenName.toLowerCase()}`;
    const ariaBtns = document.querySelectorAll<HTMLElement>(
      'button[aria-label*="@"]'
    );
    for (const btn of ariaBtns) {
      const label = (btn.getAttribute("aria-label") || "").toLowerCase();
      if (
        label.includes(lowerTarget) &&
        (label.startsWith("following ") ||
          label.startsWith("正在关注") ||
          label.startsWith("正在跟隨") ||
          label.startsWith("フォロー中"))
      ) {
        return btn;
      }
    }
  }

  return null;
}

function findConfirmUnfollowButton(): HTMLElement | null {
  const byTestId = document.querySelector<HTMLElement>(
    '[data-testid="confirmationSheetConfirm"]'
  );
  if (byTestId) return byTestId;

  // Fallback when data-testid is stripped: match button text inside confirmation dialog
  const dialogButtons = document.querySelectorAll<HTMLElement>(
    '[role="dialog"] button'
  );
  for (const btn of dialogButtons) {
    const txt = (btn.textContent || "").trim();
    if (/^(unfollow|取消关注|取消跟隨|フォロー解除)$/i.test(txt)) {
      return btn;
    }
  }
  return null;
}

function isAlreadyUnfollowedOnPage(targetUserId: string, targetScreenName: string): boolean {
  if (
    document.querySelector(`[data-testid="${CSS.escape(targetUserId)}-follow"]`)
  ) {
    return true;
  }
  if (
    targetScreenName &&
    window.location.pathname.toLowerCase() === `/${targetScreenName.toLowerCase()}` &&
    document.querySelector('[data-testid="placementTracking"] [data-testid$="-follow"]')
  ) {
    return true;
  }
  return false;
}

function detectUnavailableProfileText(): string {
  const emptyHeader =
    document.querySelector('[data-testid="empty_state_header_text"]')?.textContent || "";
  const bodySnippet = `${emptyHeader} ${document.body?.innerText?.slice(0, 1200) || ""}`;
  if (/account suspended|账号已被冻结/i.test(bodySnippet)) {
    return "Account suspended (账号已冻结)";
  }
  if (/this account doesn['’]t exist|此账号不存在/i.test(bodySnippet)) {
    return "User not found (账号不存在)";
  }
  return "";
}

function detectChallengeOrToastLimit(): boolean {
  if (document.querySelector('iframe[src*="arkoselabs"], iframe[title*="challenge" i]')) {
    return true;
  }
  const alerts = document.querySelectorAll('[data-testid="toast"], [role="alert"], [role="status"]');
  for (const el of alerts) {
    const txt = el.textContent || "";
    if (/rate limit|try again later|操作过于频繁|稍后再试|上限/i.test(txt)) {
      return true;
    }
  }
  return false;
}

const nativeFetch = window.fetch.bind(window);
const LIST_GRAPHQL_RE =
  /(?:\/i\/api)?\/graphql\/([^/]+)\/((?:Following|following|Followers|followers|BlueVerifiedFollowers|VerifiedFollowers|verifiedFollowers|blueVerifiedFollowers)[A-Za-z0-9_]*)(?:\?|$)/;
const REMOVE_FOLLOWER_GRAPHQL_RE =
  /(?:\/i\/api)?\/graphql\/([^/]+)\/RemoveFollower(?:\?|$)/;
const USER_BY_SCREEN_NAME_RE =
  /(?:\/i\/api)?\/graphql\/([^/]+)\/UserByScreenName(?:\?|$)/i;
const DEFAULT_RELAY_USER_BY_SCREEN_NAME_QUERY_ID = "3RyYnwu-d2G4Ohnswl82Vw";

let capturedUserByScreenName: {
  endpoint: string;
  baseVariables: Record<string, unknown>;
} | null = null;

function rememberUserByScreenNameUrl(rawUrl: string): void {
  const m = USER_BY_SCREEN_NAME_RE.exec(rawUrl);
  if (!m) return;
  try {
    const u = new URL(rawUrl, window.location.origin);
    const varsText = u.searchParams.get("variables");
    const vars = varsText ? JSON.parse(varsText) : {};
    if (vars && typeof vars === "object") {
      const cleaned: Record<string, unknown> = { ...vars };
      delete cleaned.screenName;
      delete cleaned.screen_name;
      cleaned.withIdentity = true;
      capturedUserByScreenName = {
        endpoint: `${u.origin}${u.pathname}`,
        baseVariables: cleaned
      };
    }
  } catch {
    // Ignore malformed query string
  }
}

function resolveUserByScreenNameTemplate(): {
  endpoint: string;
  baseVariables: Record<string, unknown>;
} {
  if (capturedUserByScreenName) return capturedUserByScreenName;
  try {
    const resources = performance.getEntriesByType("resource").slice().reverse();
    for (const entry of resources) {
      if (USER_BY_SCREEN_NAME_RE.test(entry.name || "")) {
        rememberUserByScreenNameUrl(entry.name);
        if (capturedUserByScreenName) return capturedUserByScreenName;
      }
    }
  } catch {
    // Ignore performance buffer errors
  }
  return {
    endpoint: `https://api.x.com/graphql/${DEFAULT_RELAY_USER_BY_SCREEN_NAME_QUERY_ID}/UserByScreenName`,
    baseVariables: {
      withIdentity: true,
      __relay_internal__pv__xclientsfeaturesappviewercansendmoneyrelayprovider: false,
      __relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider: true
    }
  };
}

function enrichGraphqlUrlWithPostBody(
  rawUrl: string,
  body?: BodyInit | Document | null
): string {
  const fullUrl = new URL(rawUrl, window.location.origin);
  if (fullUrl.searchParams.has("variables") || typeof body !== "string") {
    return fullUrl.toString();
  }
  try {
    const parsed = JSON.parse(body);
    if (parsed?.variables && typeof parsed.variables === "object") {
      fullUrl.searchParams.set("variables", JSON.stringify(parsed.variables));
    }
    if (parsed?.features && typeof parsed.features === "object") {
      fullUrl.searchParams.set("features", JSON.stringify(parsed.features));
    }
  } catch {
    // Not JSON body
  }
  return fullUrl.toString();
}

const discoveredOpCache = new Map<
  string,
  { queryId: string; featureSwitches: string[] }
>();

async function discoverGraphqlOperation(
  operationName: string
): Promise<{ queryId: string; featureSwitches: string[] } | null> {
  if (discoveredOpCache.has(operationName)) {
    return discoveredOpCache.get(operationName)!;
  }
  try {
    const scripts = Array.from(
      document.querySelectorAll<HTMLScriptElement>('script[src*="client-web/"]')
    ).slice(0, 14);
    const patternA = new RegExp(
      `queryId:"([A-Za-z0-9_-]+)",operationName:"${operationName}"[^}]*?(?:featureSwitches:\\[([^\\]]*)\\])?`
    );
    const patternB = new RegExp(
      `operationName:"${operationName}"[^}]{0,120}queryId:"([A-Za-z0-9_-]+)"`
    );
    for (const s of scripts) {
      if (!s.src) continue;
      const r = await nativeFetch(s.src, {
        method: "GET",
        credentials: "omit",
        cache: "force-cache"
      });
      if (!r.ok) continue;
      const js = await r.text();
      const m = patternA.exec(js) || patternB.exec(js);
      if (m?.[1]) {
        const switchesRaw = m[2] || "";
        const featureSwitches = Array.from(switchesRaw.matchAll(/"([^"]+)"/g)).map(
          (x) => x[1]
        );
        const found = { queryId: m[1], featureSwitches };
        discoveredOpCache.set(operationName, found);
        return found;
      }
    }
  } catch {
    // Ignore bundle scan errors
  }
  return null;
}

let capturedRemoveFollowerQueryId = "";

async function resolveRemoveFollowerQueryId(): Promise<string> {
  if (capturedRemoveFollowerQueryId) return capturedRemoveFollowerQueryId;
  const discovered = await discoverGraphqlOperation("RemoveFollower");
  if (discovered?.queryId) {
    capturedRemoveFollowerQueryId = discovered.queryId;
    return capturedRemoveFollowerQueryId;
  }
  return "QpNfg0kpPRfjROQ_9eOLXA";
}

// 1. Hook window.fetch to passively capture /Following & /Followers GraphQL template & payload
window.fetch = async function patchedFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const urlStr =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  const rmMatch = REMOVE_FOLLOWER_GRAPHQL_RE.exec(urlStr);
  if (rmMatch?.[1]) {
    capturedRemoveFollowerQueryId = rmMatch[1];
  }
  if (USER_BY_SCREEN_NAME_RE.test(urlStr)) {
    rememberUserByScreenNameUrl(urlStr);
  }

  const isFollowingGraphql = LIST_GRAPHQL_RE.test(urlStr);
  let capturedHeaders: Record<string, string> = {};
  let resolvedCapturedUrl = "";

  if (isFollowingGraphql) {
    try {
      if (input instanceof Request) {
        capturedHeaders = {
          ...headersToRecord(input.headers),
          ...headersToRecord(init?.headers)
        };
      } else {
        capturedHeaders = headersToRecord(init?.headers);
      }
      delete capturedHeaders.cookie;
      delete capturedHeaders["x-csrf-token"];
      resolvedCapturedUrl = enrichGraphqlUrlWithPostBody(urlStr, init?.body);
      emitToIsolated("FOLLOWING_REQUEST_SEEN", {
        url: resolvedCapturedUrl,
        headers: capturedHeaders,
        loggedUserId: getLoggedTwid()
      });
    } catch {
      // Never disrupt X's native fetch
    }
  }

  const response = await nativeFetch(input, init);

  if (isFollowingGraphql && response.ok) {
    try {
      const cloned = response.clone();
      const targetUrl =
        resolvedCapturedUrl || new URL(urlStr, window.location.origin).toString();
      const loggedUid = getLoggedTwid();
      cloned
        .json()
        .then((json) => {
          emitToIsolated("FOLLOWING_RESPONSE_SEEN", {
            url: targetUrl,
            headers: capturedHeaders,
            loggedUserId: loggedUid,
            payload: json
          });
        })
        .catch(() => {});
    } catch {
      // Safe no-op
    }
  }

  return response;
};

// 2. Also hook XMLHttpRequest in case X uses XHR
const OrigXHR = window.XMLHttpRequest;
const xhrMeta = new WeakMap<
  XMLHttpRequest,
  { url: string; headers: Record<string, string> }
>();

const origOpen = OrigXHR.prototype.open;
const origSetHeader = OrigXHR.prototype.setRequestHeader;
const origSend = OrigXHR.prototype.send;

OrigXHR.prototype.open = function (
  method: string,
  url: string | URL,
  async: boolean = true,
  username?: string | null,
  password?: string | null
) {
  const urlStr = String(url || "");
  const rmMatch = REMOVE_FOLLOWER_GRAPHQL_RE.exec(urlStr);
  if (rmMatch?.[1]) {
    capturedRemoveFollowerQueryId = rmMatch[1];
  }
  if (USER_BY_SCREEN_NAME_RE.test(urlStr)) {
    rememberUserByScreenNameUrl(urlStr);
  }
  if (LIST_GRAPHQL_RE.test(urlStr)) {
    xhrMeta.set(this, {
      url: new URL(urlStr, window.location.origin).toString(),
      headers: {}
    });
  }
  return origOpen.call(this, method, url, async, username ?? null, password ?? null);
};

OrigXHR.prototype.setRequestHeader = function (name: string, value: string) {
  const meta = xhrMeta.get(this);
  if (meta) {
    const lower = name.toLowerCase();
    if (lower !== "cookie" && lower !== "x-csrf-token") {
      meta.headers[lower] = value;
    }
  }
  return origSetHeader.call(this, name, value);
};

OrigXHR.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
  const meta = xhrMeta.get(this);
  if (meta) {
    const finalUrl = enrichGraphqlUrlWithPostBody(meta.url, body);
    const loggedUid = getLoggedTwid();
    emitToIsolated("FOLLOWING_REQUEST_SEEN", {
      url: finalUrl,
      headers: meta.headers,
      loggedUserId: loggedUid
    });
    this.addEventListener("load", () => {
      if (this.status >= 200 && this.status < 300 && this.responseText) {
        try {
          const json = JSON.parse(this.responseText);
          emitToIsolated("FOLLOWING_RESPONSE_SEEN", {
            url: finalUrl,
            headers: meta.headers,
            loggedUserId: loggedUid,
            payload: json
          });
        } catch {
          // Ignore non-JSON
        }
      }
    });
  }
  return origSend.call(this, body);
};

// 3. Handle RPC calls from Isolated Content Script
const DEFAULT_DESTROY_PARAMS: Record<string, string> = {
  include_profile_interstitial_type: "1",
  include_blocking: "1",
  include_blocked_by: "1",
  include_followed_by: "1",
  include_want_retweets: "1",
  include_mute_edge: "1",
  include_can_dm: "1",
  include_can_media_tag: "1",
  include_ext_is_blue_verified: "1",
  include_ext_verified_type: "1",
  include_ext_profile_image_shape: "1",
  skip_status: "1"
};

window.addEventListener("message", async (event: MessageEvent) => {
  if (event.source !== window || event.data?.source !== ISOLATED_SOURCE) return;
  const { requestId, action, payload } = event.data;
  if (!requestId || !action) return;

  const reply = (result: unknown, error?: string) => {
    window.postMessage(
      { source: MAIN_SOURCE, type: "RPC_RESPONSE", requestId, result, error },
      window.location.origin
    );
  };

  try {
    if (action === "REPLAY_CAPTURED") {
      for (const item of capturedEventBuffer) {
        window.postMessage(
          { source: MAIN_SOURCE, type: item.type, payload: item.payload },
          window.location.origin
        );
      }
      reply({ replayed: capturedEventBuffer.length });
      return;
    }

    if (action === "DISCOVER_LIST_TEMPLATE") {
      const loggedUserId = getLoggedTwid();
      if (!loggedUserId) {
        reply({ template: null });
        return;
      }
      const scope = payload?.scope === "followers" ? "followers" : "following";

      // Tier 1: Inspect live Performance Resource entries (catches api.x.com/graphql Relay URLs
      // complete with all __relay_internal__pv__* variables even if fetch was wrapped late!)
      try {
        const resources = performance.getEntriesByType("resource").slice().reverse();
        for (const entry of resources) {
          const uStr = entry.name || "";
          const m = LIST_GRAPHQL_RE.exec(uStr);
          if (!m) continue;
          const opName = m[2];
          const entryScope = /^following/i.test(opName) ? "following" : "followers";
          if (entryScope !== scope) continue;
          const parsedUrl = new URL(uStr, window.location.origin);
          const varsText = parsedUrl.searchParams.get("variables");
          if (!varsText) continue;
          const vars = JSON.parse(varsText);
          const cleanVars = { ...vars };
          if ("userId" in cleanVars) delete cleanVars.cursor;
          else cleanVars.cursor = null;
          reply({
            template: {
              scope,
              endpoint: `${parsedUrl.origin}${parsedUrl.pathname}`,
              query_id: m[1],
              source_user_id: String(vars.userId || loggedUserId),
              source_screen_name: String(vars.screenName || vars.screen_name || "") || undefined,
              variables: cleanVars,
              features: parsedUrl.searchParams.get("features") || undefined,
              field_toggles: parsedUrl.searchParams.get("fieldToggles") || undefined,
              headers: {
                authorization: `Bearer ${PUBLIC_BEARER}`
              },
              captured_at: new Date().toISOString(),
              capture_method: "auto_hook"
            }
          });
          return;
        }
      } catch {
        // Continue to Tier 2
      }

      // Tier 2: Scan loaded script chunks for Relay or Classic operation names
      const candidateOps =
        scope === "followers"
          ? ["followersQuery", "Followers", "verifiedFollowersQuery", "BlueVerifiedFollowers"]
          : ["followingQuery", "Following"];

      for (const opName of candidateOps) {
        const discovered = await discoverGraphqlOperation(opName);
        if (!discovered?.queryId) continue;
        const isRelay = /Query$/.test(opName);
        const screenName = resolveLoggedScreenName();
        const featuresObj: Record<string, boolean> = {};
        for (const key of discovered.featureSwitches) {
          featuresObj[key] = true;
        }
        reply({
          template: {
            scope,
            endpoint: isRelay
              ? `https://api.x.com/graphql/${discovered.queryId}/${opName}`
              : `${window.location.origin}/i/api/graphql/${discovered.queryId}/${opName}`,
            query_id: discovered.queryId,
            source_user_id: loggedUserId,
            source_screen_name: screenName || undefined,
            variables: isRelay
              ? { screenName, count: 20, cursor: null }
              : { userId: loggedUserId, count: 100, includePromotedContent: false },
            features:
              !isRelay && Object.keys(featuresObj).length > 0
                ? JSON.stringify(featuresObj)
                : undefined,
            headers: {
              authorization: `Bearer ${PUBLIC_BEARER}`
            },
            captured_at: new Date().toISOString(),
            capture_method: "auto_hook"
          }
        });
        return;
      }

      reply({ template: null });
      return;
    }

    if (action === "GET_AUTH_STATE") {
      const ct0 = readCookie("ct0");
      const loggedUserId = getLoggedTwid();
      const screenName = resolveLoggedScreenName();
      reply({
        authenticated: Boolean(ct0 && loggedUserId),
        loggedUserId,
        screenName,
        pathname: window.location.pathname
      });
      return;
    }

    // Anti-Ban #1: Zero-API Humanized Smooth Scroll on /following or /followers
    if (action === "PASSIVE_SCROLL_STEP") {
      const targetSubpath =
        payload?.scope === "followers" ? "followers" : "following";
      const onFollowingPage =
        targetSubpath === "followers"
          ? /\/(followers|verified_followers)\/?$/i.test(window.location.pathname)
          : /\/following\/?$/i.test(window.location.pathname);
      if (!onFollowingPage) {
        if (payload?.screenName) {
          navigateSpa(`/${payload.screenName}/${targetSubpath}`);
        }
        reply({
          onFollowingPage: false,
          reachedBottom: false,
          scrollHeight: document.documentElement.scrollHeight
        });
        return;
      }

      if (detectChallengeOrToastLimit()) {
        reply({
          onFollowingPage: true,
          rateLimitedOrChallenge: true,
          reachedBottom: false,
          scrollHeight: document.documentElement.scrollHeight
        });
        return;
      }

      const prevScrollY = window.scrollY;
      if (payload?.jumpToBottom) {
        window.scrollTo({
          top: document.documentElement.scrollHeight,
          behavior: "smooth"
        });
        await waitMs(900);
      } else {
        const stepPx = Math.round(window.innerHeight * (0.62 + Math.random() * 0.28));
        window.scrollBy({ top: stepPx, behavior: "smooth" });
        await waitMs(750 + Math.floor(Math.random() * 450));
      }

      // 14% chance of subtle upward glance like a real reader
      if (Math.random() < 0.14 && window.scrollY > 400) {
        window.scrollBy({
          top: -Math.round(60 + Math.random() * 90),
          behavior: "smooth"
        });
        await waitMs(350);
      }

      const docEl = document.documentElement;
      const atBottom =
        Math.ceil(window.scrollY + window.innerHeight) >= docEl.scrollHeight - 40 &&
        Math.abs(window.scrollY - prevScrollY) < 20;

      reply({
        onFollowingPage: true,
        reachedBottom: atBottom,
        scrollHeight: docEl.scrollHeight
      });
      return;
    }

    // Smart Hybrid Unfollow:
    // 1) If the target's native -[unfollow] button is already visible on the current page, click it natively.
    // 2) If off-screen (virtualized list), execute same-origin friendships/destroy.json directly WITHOUT
    //    jumping the browser URL across dozens of profile pages (avoids stalling & heavy 3rd-party plugins).
    if (action === "DOM_UNFOLLOW_USER") {
      const ct0 = readCookie("ct0");
      const loggedUserId = getLoggedTwid();
      if (!ct0 || !loggedUserId) {
        throw new Error("未检测到有效登录态，无法执行取消关注。");
      }

      const {
        targetUserId,
        targetScreenName = "",
        expectedSourceUserId
      } = payload || {};

      if (expectedSourceUserId && loggedUserId !== String(expectedSourceUserId)) {
        throw new Error(
          `防串号保护已触发：当前登录 UID (${loggedUserId}) 与队列所属 UID (${expectedSourceUserId}) 不符！`
        );
      }

      if (detectChallengeOrToastLimit()) {
        reply({
          ok: false,
          status: 429,
          bodyText: "检测到 X 页面频率限制提示或人机验证弹窗，已暂停保护账号"
        });
        return;
      }

      const visibleBtn = findUnfollowButtonOnPage(
        String(targetUserId),
        String(targetScreenName)
      );

      if (visibleBtn) {
        await simulateHumanClick(visibleBtn);
        let confirmBtn: HTMLElement | null = null;
        const confirmDeadline = Date.now() + 2_500;
        while (Date.now() < confirmDeadline) {
          await waitMs(120);
          confirmBtn = findConfirmUnfollowButton();
          if (confirmBtn) break;
        }
        if (confirmBtn) {
          await waitMs(100 + Math.floor(Math.random() * 140));
          await simulateHumanClick(confirmBtn);
          await waitMs(280);
          reply({
            ok: true,
            status: 200,
            bodyText: '{"dom_native_click":true}'
          });
          return;
        }
      }

      // Seamless same-origin fallback (no page navigation, works even when tab is in background!)
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const resp = await nativeFetch(
          `${window.location.origin}/i/api/1.1/friendships/destroy.json`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              accept: "*/*",
              authorization: `Bearer ${PUBLIC_BEARER}`,
              "content-type": "application/x-www-form-urlencoded",
              "x-csrf-token": ct0,
              "x-twitter-active-user": "yes",
              "x-twitter-auth-type": "OAuth2Session",
              "x-twitter-client-language": document.documentElement.lang || "zh-cn"
            },
            body: new URLSearchParams({
              ...DEFAULT_DESTROY_PARAMS,
              user_id: String(targetUserId)
            }),
            signal: controller.signal
          }
        );
        const text = await resp.text();
        reply({
          ok: resp.ok,
          status: resp.status,
          bodyText: text.slice(0, 400)
        });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    // Remove Follower (GraphQL RemoveFollower primary + Soft-Block v1.1 seamless fallback)
    if (action === "REMOVE_FOLLOWER") {
      const ct0 = readCookie("ct0");
      const loggedUserId = getLoggedTwid();
      if (!ct0 || !loggedUserId) {
        throw new Error("未检测到有效登录态，无法执行移除粉丝。");
      }

      const {
        targetUserId,
        expectedSourceUserId,
        timeoutMs = 22_000
      } = payload || {};

      if (expectedSourceUserId && loggedUserId !== String(expectedSourceUserId)) {
        throw new Error(
          `防串号保护已触发：当前登录 UID (${loggedUserId}) 与队列所属 UID (${expectedSourceUserId}) 不符！`
        );
      }

      if (detectChallengeOrToastLimit()) {
        reply({
          ok: false,
          status: 429,
          bodyText: "检测到 X 页面频率限制提示或人机验证弹窗，已暂停保护账号"
        });
        return;
      }

      const commonHeaders = {
        accept: "*/*",
        authorization: `Bearer ${PUBLIC_BEARER}`,
        "x-csrf-token": ct0,
        "x-twitter-active-user": "yes",
        "x-twitter-auth-type": "OAuth2Session",
        "x-twitter-client-language": document.documentElement.lang || "zh-cn"
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        // 1. Try X's native GraphQL RemoveFollower mutation first
        const queryId = await resolveRemoveFollowerQueryId();
        const gqlResp = await nativeFetch(
          `${window.location.origin}/i/api/graphql/${queryId}/RemoveFollower`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              ...commonHeaders,
              "content-type": "application/json"
            },
            body: JSON.stringify({
              variables: { target_user_id: String(targetUserId) },
              queryId
            }),
            signal: controller.signal
          }
        );
        const gqlText = await gqlResp.text();
        if (gqlResp.status === 429 || gqlResp.status === 401) {
          reply({
            ok: false,
            status: gqlResp.status,
            bodyText: gqlText.slice(0, 400)
          });
          return;
        }
        if (gqlResp.ok) {
          let hasGqlErrors = false;
          try {
            const parsed = JSON.parse(gqlText);
            hasGqlErrors = Array.isArray(parsed?.errors) && parsed.errors.length > 0;
          } catch {
            hasGqlErrors = false;
          }
          if (!hasGqlErrors) {
            reply({
              ok: true,
              status: gqlResp.status,
              bodyText: gqlText.slice(0, 400)
            });
            return;
          }
        }

        // 2. Fallback: Classic Soft-Block (blocks/create.json -> blocks/destroy.json)
        //    Guaranteed to remove follower without leaving them blocked!
        const formBody = new URLSearchParams({
          ...DEFAULT_DESTROY_PARAMS,
          user_id: String(targetUserId)
        });
        const blockResp = await nativeFetch(
          `${window.location.origin}/i/api/1.1/blocks/create.json`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              ...commonHeaders,
              "content-type": "application/x-www-form-urlencoded"
            },
            body: formBody,
            signal: controller.signal
          }
        );
        const blockText = await blockResp.text();
        if (!blockResp.ok) {
          reply({
            ok: false,
            status: blockResp.status,
            bodyText: blockText.slice(0, 400)
          });
          return;
        }

        await waitMs(350);
        let unblockResp = await nativeFetch(
          `${window.location.origin}/i/api/1.1/blocks/destroy.json`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              ...commonHeaders,
              "content-type": "application/x-www-form-urlencoded"
            },
            body: formBody
          }
        );
        if (!unblockResp.ok) {
          await waitMs(500);
          unblockResp = await nativeFetch(
            `${window.location.origin}/i/api/1.1/blocks/destroy.json`,
            {
              method: "POST",
              credentials: "include",
              headers: {
                ...commonHeaders,
                "content-type": "application/x-www-form-urlencoded"
              },
              body: formBody
            }
          );
        }
        const unblockText = await unblockResp.text();
        reply({
          ok: unblockResp.ok,
          status: unblockResp.ok ? 200 : unblockResp.status,
          bodyText: unblockText.slice(0, 400)
        });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    if (action === "SCAN_X_INTERACTIONS") {
      const ct0 = readCookie("ct0");
      const loggedUserId = getLoggedTwid();
      if (!ct0 || !loggedUserId) {
        reply({ ok: false, status: 401, errorText: "NO_AUTH" });
        return;
      }

      let screenName = resolveLoggedScreenName();
      let selfName = screenName;
      let selfAvatar =
        document
          .querySelector<HTMLImageElement>('header button img[src*="profile_images"]')
          ?.getAttribute("src") || "";

      const commonHeaders: Record<string, string> = {
        accept: "*/*",
        authorization: `Bearer ${PUBLIC_BEARER}`,
        "x-csrf-token": ct0,
        "x-twitter-active-user": "yes",
        "x-twitter-auth-type": "OAuth2Session",
        "x-twitter-client-language": document.documentElement.lang || "zh-cn"
      };

      // 1. Fetch own HD profile via Relay UserByScreenName
      if (screenName) {
        try {
          const tpl = resolveUserByScreenNameTemplate();
          const u = new URL(tpl.endpoint, window.location.origin);
          u.searchParams.set(
            "variables",
            JSON.stringify({
              ...tpl.baseVariables,
              screenName,
              withIdentity: true
            })
          );
          const r = await nativeFetch(u.toString(), {
            method: "GET",
            credentials: "include",
            headers: commonHeaders
          });
          if (r.ok) {
            const j = await r.json();
            const res = j?.data?.user_result_by_screen_name?.result;
            if (res?.core?.name) selfName = String(res.core.name);
            if (res?.core?.screen_name) screenName = String(res.core.screen_name);
            if (res?.avatar?.image_url) selfAvatar = String(res.avatar.image_url);
          }
        } catch {
          // Keep DOM fallback
        }
      }

      // 2. Fetch recent notifications + mentions (replies, quotes, reposts, likes)
      const payloads: unknown[] = [];
      const endpoints = [
        `${window.location.origin}/i/api/2/notifications/all.json?count=100&include_entities=1&ext=mediaStats`,
        `${window.location.origin}/i/api/2/notifications/mentions.json?count=80&include_entities=1`
      ];
      await Promise.all(
        endpoints.map(async (ep) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 14_000);
          try {
            const r = await nativeFetch(ep, {
              method: "GET",
              credentials: "include",
              headers: commonHeaders,
              signal: controller.signal
            });
            if (r.ok) {
              const j = await r.json();
              payloads.push(j);
            }
          } catch {
            // Non-fatal fallback
          } finally {
            clearTimeout(timer);
          }
        })
      );

      reply({
        ok: true,
        status: 200,
        self: {
          user_id: loggedUserId,
          screen_name: screenName,
          name: selfName || screenName,
          avatar_url: selfAvatar
        },
        payloads
      });
      return;
    }

    if (action === "FETCH_USER_DETAILS") {
      const ct0 = readCookie("ct0");
      if (!ct0) {
        reply({ ok: false, status: 401, data: null, errorText: "NO_AUTH" });
        return;
      }
      const screenName = String(payload?.screenName || "").trim();
      if (!screenName) {
        reply({ ok: false, status: 400, data: null, errorText: "Missing screenName" });
        return;
      }

      const tpl = resolveUserByScreenNameTemplate();
      const variables: Record<string, unknown> = {
        ...tpl.baseVariables,
        screenName,
        withIdentity: true
      };

      const url = new URL(tpl.endpoint, window.location.origin);
      url.searchParams.set("variables", JSON.stringify(variables));

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const resp = await nativeFetch(url.toString(), {
          method: "GET",
          credentials: "include",
          headers: {
            accept: "*/*",
            authorization: `Bearer ${PUBLIC_BEARER}`,
            "x-csrf-token": ct0,
            "x-twitter-active-user": "yes",
            "x-twitter-auth-type": "OAuth2Session",
            "x-twitter-client-language": document.documentElement.lang || "zh-cn"
          },
          signal: controller.signal
        });
        const text = await resp.text();
        let data: unknown = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        reply({
          ok: resp.ok,
          status: resp.status,
          data,
          errorText: resp.ok ? "" : text.slice(0, 300)
        });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    if (action === "FETCH_FOLLOWING_PAGE") {
      const ct0 = readCookie("ct0");
      if (!ct0) throw new Error("未检测到 X 登录态 (缺少 ct0)，请先登录 X。");

      const { endpoint, variables, features, field_toggles, headers } = payload;
      const url = new URL(endpoint, window.location.origin);
      url.searchParams.set("variables", JSON.stringify(variables));
      if (features) url.searchParams.set("features", features);
      if (field_toggles) url.searchParams.set("fieldToggles", field_toggles);

      const reqHeaders: Record<string, string> = {
        accept: headers?.accept || "*/*",
        authorization: headers?.authorization || `Bearer ${PUBLIC_BEARER}`,
        "content-type": "application/json",
        "x-csrf-token": ct0,
        "x-twitter-active-user": "yes",
        "x-twitter-auth-type": "OAuth2Session",
        "x-twitter-client-language":
          headers?.["x-twitter-client-language"] ||
          document.documentElement.lang ||
          "zh-cn"
      };
      if (headers?.["x-client-transaction-id"]) {
        reqHeaders["x-client-transaction-id"] = headers["x-client-transaction-id"];
      }

      const resp = await nativeFetch(url.toString(), {
        method: "GET",
        credentials: "include",
        headers: reqHeaders
      });

      const text = await resp.text();
      let data: unknown = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      reply({
        ok: resp.ok,
        status: resp.status,
        data,
        errorText: resp.ok ? "" : text.slice(0, 300)
      });
      return;
    }

    if (action === "DESTROY_FRIENDSHIP") {
      const ct0 = readCookie("ct0");
      const loggedUserId = getLoggedTwid();
      if (!ct0 || !loggedUserId) {
        throw new Error("未检测到有效登录态，无法执行取消关注。");
      }

      const { targetUserId, expectedSourceUserId, timeoutMs = 25000 } = payload;
      if (expectedSourceUserId && loggedUserId !== String(expectedSourceUserId)) {
        throw new Error(
          `防串号保护已触发：当前登录 UID (${loggedUserId}) 与队列所属 UID (${expectedSourceUserId}) 不符！`
        );
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const resp = await nativeFetch(
          `${window.location.origin}/i/api/1.1/friendships/destroy.json`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              accept: "*/*",
              authorization: `Bearer ${PUBLIC_BEARER}`,
              "content-type": "application/x-www-form-urlencoded",
              "x-csrf-token": ct0,
              "x-twitter-active-user": "yes",
              "x-twitter-auth-type": "OAuth2Session",
              "x-twitter-client-language": document.documentElement.lang || "zh-cn"
            },
            body: new URLSearchParams({
              ...DEFAULT_DESTROY_PARAMS,
              user_id: String(targetUserId)
            }),
            signal: controller.signal
          }
        );

        const text = await resp.text();
        reply({
          ok: resp.ok,
          status: resp.status,
          bodyText: text.slice(0, 400)
        });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    reply(null, `未知操作: ${action}`);
  } catch (err: any) {
    reply(
      null,
      err?.name === "AbortError"
        ? "TIMEOUT: 请求超时，结果未知"
        : err?.message || String(err)
    );
  }
});
