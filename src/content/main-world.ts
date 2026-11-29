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
  window.postMessage({ source: MAIN_SOURCE, type, payload }, window.location.origin);
}

/**
 * Dispatches realistic pointer + mouse + click sequence with subtle coordinate jitter.
 */
async function simulateHumanClick(element: HTMLElement): Promise<void> {
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  await waitMs(280 + Math.floor(Math.random() * 280));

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
  await waitMs(40 + Math.floor(Math.random() * 70));
  element.dispatchEvent(new PointerEvent("pointerdown", { ...eventInit, buttons: 1 }));
  element.dispatchEvent(new MouseEvent("mousedown", { ...eventInit, buttons: 1 }));
  await waitMs(55 + Math.floor(Math.random() * 95));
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
  const toast = document.querySelector('[data-testid="toast"]')?.textContent || "";
  return /rate limit|try again later|操作过于频繁|稍后再试|上限/i.test(toast);
}

const nativeFetch = window.fetch.bind(window);

// 1. Hook window.fetch to passively capture /Following GraphQL template & payload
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

  const isFollowingGraphql = /\/i\/api\/graphql\/[^/]+\/Following(?:\?|$)/.test(urlStr);
  let capturedHeaders: Record<string, string> = {};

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
      emitToIsolated("FOLLOWING_REQUEST_SEEN", {
        url: new URL(urlStr, window.location.origin).toString(),
        headers: capturedHeaders
      });
    } catch {
      // Never disrupt X's native fetch
    }
  }

  const response = await nativeFetch(input, init);

  if (isFollowingGraphql && response.ok) {
    try {
      const cloned = response.clone();
      cloned
        .json()
        .then((json) => {
          emitToIsolated("FOLLOWING_RESPONSE_SEEN", {
            url: new URL(urlStr, window.location.origin).toString(),
            headers: capturedHeaders,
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
  if (/\/i\/api\/graphql\/[^/]+\/Following(?:\?|$)/.test(urlStr)) {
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
    emitToIsolated("FOLLOWING_REQUEST_SEEN", {
      url: meta.url,
      headers: meta.headers
    });
    this.addEventListener("load", () => {
      if (this.status >= 200 && this.status < 300 && this.responseText) {
        try {
          const json = JSON.parse(this.responseText);
          emitToIsolated("FOLLOWING_RESPONSE_SEEN", {
            url: meta.url,
            headers: meta.headers,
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
    if (action === "GET_AUTH_STATE") {
      const ct0 = readCookie("ct0");
      const loggedUserId = getLoggedTwid();
      const profileAnchor = document.querySelector<HTMLAnchorElement>(
        'a[data-testid="AppTabBar_Profile_Link"]'
      );
      const screenName = profileAnchor?.getAttribute("href")?.replace(/^\//, "") || "";
      reply({
        authenticated: Boolean(ct0 && loggedUserId),
        loggedUserId,
        screenName,
        pathname: window.location.pathname
      });
      return;
    }

    // Anti-Ban #1: Zero-API Humanized Smooth Scroll on /following
    if (action === "PASSIVE_SCROLL_STEP") {
      const onFollowingPage = /\/following\/?$/i.test(window.location.pathname);
      if (!onFollowingPage) {
        if (payload?.screenName) {
          navigateSpa(`/${payload.screenName}/following`);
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
      const stepPx = Math.round(window.innerHeight * (0.62 + Math.random() * 0.28));
      window.scrollBy({ top: stepPx, behavior: "smooth" });
      await waitMs(750 + Math.floor(Math.random() * 450));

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

    // Anti-Ban #2: Real Native DOM Click Unfollow (0 synthetic API calls)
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

      let unfollowBtn = findUnfollowButtonOnPage(
        String(targetUserId),
        String(targetScreenName)
      );

      // If not currently in the viewport (e.g., virtualized off-screen), SPA-navigate to profile
      if (!unfollowBtn && targetScreenName) {
        navigateSpa(`/${targetScreenName}`);
        const deadline = Date.now() + 9_500;
        while (Date.now() < deadline) {
          await waitMs(280);
          if (detectChallengeOrToastLimit()) {
            reply({
              ok: false,
              status: 429,
              bodyText: "检测到页面频率限制或验证提示"
            });
            return;
          }
          unfollowBtn = findUnfollowButtonOnPage(
            String(targetUserId),
            String(targetScreenName)
          );
          if (unfollowBtn) break;

          if (isAlreadyUnfollowedOnPage(String(targetUserId), String(targetScreenName))) {
            reply({
              ok: false,
              status: 404,
              bodyText: "not following (该账号当前已处于未关注状态)"
            });
            return;
          }

          const unavailableReason = detectUnavailableProfileText();
          if (unavailableReason) {
            reply({
              ok: false,
              status: 404,
              bodyText: unavailableReason
            });
            return;
          }
        }
      }

      if (!unfollowBtn) {
        if (isAlreadyUnfollowedOnPage(String(targetUserId), String(targetScreenName))) {
          reply({
            ok: false,
            status: 404,
            bodyText: "not following"
          });
          return;
        }
        reply({
          ok: false,
          status: 400,
          bodyText: "未能在页面定位到原生「正在关注」按钮（请保持当前 X 标签页在前台可见）"
        });
        return;
      }

      // 1. Click native "Following" button
      await simulateHumanClick(unfollowBtn);

      // 2. Wait for X's native confirmation sheet and click "Unfollow"
      let confirmBtn: HTMLElement | null = null;
      const confirmDeadline = Date.now() + 4_500;
      while (Date.now() < confirmDeadline) {
        await waitMs(220);
        confirmBtn = document.querySelector<HTMLElement>(
          '[data-testid="confirmationSheetConfirm"]'
        );
        if (confirmBtn) break;
      }

      if (!confirmBtn) {
        reply({
          ok: false,
          status: 400,
          bodyText: "点击后未弹出确认框，已跳过避免误操作"
        });
        return;
      }

      await waitMs(220 + Math.floor(Math.random() * 380));
      await simulateHumanClick(confirmBtn);

      // 3. Verify button state flipped to Follow (or disappeared) & check toast
      const verifyDeadline = Date.now() + 5_000;
      while (Date.now() < verifyDeadline) {
        await waitMs(250);
        if (detectChallengeOrToastLimit()) {
          reply({
            ok: false,
            status: 429,
            bodyText: "点击后触发 X 频率限制提示，已立即停止并退避"
          });
          return;
        }
        const stillFollowing = findUnfollowButtonOnPage(
          String(targetUserId),
          String(targetScreenName)
        );
        if (
          !stillFollowing ||
          isAlreadyUnfollowedOnPage(String(targetUserId), String(targetScreenName))
        ) {
          reply({
            ok: true,
            status: 200,
            bodyText: '{"dom_native_click":true}'
          });
          return;
        }
      }

      reply({
        ok: false,
        status: 500,
        bodyText: "点击确认后按钮状态未变更，可能网络较慢或请求受阻"
      });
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
