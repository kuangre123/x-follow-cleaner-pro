import { parsePublicProfileHtml } from "../shared/x-parser";
import { classifyBatchWithLlm } from "../shared/ai-classifier";
import { requestAutoStartUnfollow } from "../shared/storage";
import type { AiProviderSettings, ListScope, MergedAccount } from "../shared/types";

const AUTO_ALARM_NAME = "xfc-pro-auto-unfollow-alarm";
const DASHBOARD_TAB_KEY = "xfc:dashboard_tab_id";
let cachedDashboardTabId: number | null = null;

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === cachedDashboardTabId) {
    cachedDashboardTabId = null;
    chrome.storage?.session?.remove(DASHBOARD_TAB_KEY).catch(() => {});
  }
});

async function openOrFocusDashboard(hash = ""): Promise<void> {
  const baseUrl = chrome.runtime.getURL("dashboard.html");
  const cleanHash = hash ? (hash.startsWith("#") ? hash : `#${hash}`) : "";
  const targetUrl = `${baseUrl}${cleanHash}`;

  // Tier 1: Chrome 116+ runtime.getContexts finds our own extension tab without requiring "tabs" permission
  try {
    const getContexts = (chrome.runtime as any).getContexts;
    if (typeof getContexts === "function") {
      const contexts = await getContexts({
        contextTypes: ["TAB"],
        documentUrls: [baseUrl, `${baseUrl}#christmas`]
      });
      const hit = Array.isArray(contexts)
        ? contexts.find((c: any) => typeof c?.tabId === "number" && c.tabId >= 0)
        : null;
      if (hit) {
        await chrome.tabs.update(
          hit.tabId,
          cleanHash ? { active: true, url: targetUrl } : { active: true }
        );
        if (typeof hit.windowId === "number" && hit.windowId >= 0) {
          await chrome.windows.update(hit.windowId, { focused: true });
        }
        cachedDashboardTabId = hit.tabId;
        return;
      }
    }
  } catch {
    // Fall through to cached tab ID check
  }

  // Tier 2: Check cached dashboard tab ID
  try {
    let tabId = cachedDashboardTabId;
    if (tabId == null && chrome.storage?.session) {
      const stored = await chrome.storage.session.get(DASHBOARD_TAB_KEY);
      if (typeof stored?.[DASHBOARD_TAB_KEY] === "number") {
        tabId = stored[DASHBOARD_TAB_KEY];
      }
    }
    if (tabId != null) {
      const existingTab = await chrome.tabs.get(tabId);
      if (existingTab?.id != null) {
        await chrome.tabs.update(
          existingTab.id,
          cleanHash ? { active: true, url: targetUrl } : { active: true }
        );
        if (existingTab.windowId != null) {
          await chrome.windows.update(existingTab.windowId, { focused: true });
        }
        return;
      }
    }
  } catch {
    cachedDashboardTabId = null;
  }

  const created = await chrome.tabs.create({ url: targetUrl });
  if (created?.id != null) {
    cachedDashboardTabId = created.id;
    chrome.storage?.session?.set({ [DASHBOARD_TAB_KEY]: created.id }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(AUTO_ALARM_NAME, { periodInMinutes: 5 });
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== AUTO_ALARM_NAME) return;
  try {
    const xTabs = await chrome.tabs.query({
      url: ["https://x.com/*", "https://twitter.com/*"]
    });
    for (const tab of xTabs) {
      if (tab.id != null) {
        chrome.tabs
          .sendMessage(tab.id, { type: "XFC_CHECK_AUTO_UNFOLLOW" })
          .catch(() => {});
        break;
      }
    }
  } catch {
    // Ignore background wake errors when no tabs open
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  if (message.type === "XFC_OPEN_DASHBOARD") {
    openOrFocusDashboard(String(message.hash || ""))
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "XFC_LAUNCH_AND_RUN_UNFOLLOW") {
    const sourceUserId = String(message.sourceUserId || "").trim();
    const scope: ListScope =
      message.scope === "followers" ? "followers" : "following";
    (async () => {
      await requestAutoStartUnfollow(sourceUserId, scope);
      const xTabs = await chrome.tabs.query({
        url: ["https://x.com/*", "https://twitter.com/*"]
      });
      if (xTabs.length > 0 && xTabs[0].id != null) {
        const targetTab = xTabs[0];
        await chrome.tabs.update(targetTab.id!, { active: true });
        if (targetTab.windowId != null) {
          await chrome.windows.update(targetTab.windowId, { focused: true });
        }
        chrome.tabs
          .sendMessage(targetTab.id!, {
            type: "XFC_AUTO_START_UNFOLLOW_NOW",
            sourceUserId,
            scope
          })
          .catch(() => {});
      } else {
        await chrome.tabs.create({
          url: scope === "followers" ? "https://x.com/followers" : "https://x.com/following",
          active: true
        });
      }
      sendResponse({ ok: true });
    })().catch((err) =>
      sendResponse({ ok: false, error: err?.message || String(err) })
    );
    return true;
  }

  if (message.type === "XFC_CHECK_LEASE_ALIVE") {
    const ownerId = String(message.ownerId || "").trim();
    if (!ownerId) {
      sendResponse({ alive: false });
      return false;
    }
    (async () => {
      const xTabs = await chrome.tabs.query({
        url: ["https://x.com/*", "https://twitter.com/*"]
      });
      if (xTabs.length === 0) {
        sendResponse({ alive: false });
        return;
      }
      const checks = xTabs.map(async (tab) => {
        if (tab.id == null) return false;
        try {
          const resp: any = await Promise.race([
            chrome.tabs.sendMessage(tab.id, {
              type: "XFC_PING_LEASE_OWNER",
              ownerId
            }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 600))
          ]);
          return Boolean(resp?.alive);
        } catch {
          return false;
        }
      });
      const results = await Promise.all(checks);
      sendResponse({ alive: results.some(Boolean) });
    })().catch(() => sendResponse({ alive: false }));
    return true;
  }

  if (message.type === "XFC_SCAN_X_INTERACTIONS") {
    (async () => {
      const xTabs = await chrome.tabs.query({
        url: ["https://x.com/*", "https://twitter.com/*"]
      });
      if (xTabs.length === 0) {
        sendResponse({ ok: false, status: 0, errorText: "NO_X_TAB" });
        return;
      }
      const sortedTabs = [...xTabs].sort(
        (a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active))
      );
      for (const tab of sortedTabs) {
        if (tab.id == null) continue;
        try {
          const resp = await chrome.tabs.sendMessage(tab.id, {
            type: "XFC_RELAY_SCAN_X_INTERACTIONS"
          });
          if (resp && typeof resp === "object") {
            sendResponse(resp);
            return;
          }
        } catch {
          // Tab might predate extension reload; try next X tab
        }
      }
      sendResponse({ ok: false, status: 0, errorText: "X_TAB_NEEDS_REFRESH" });
    })().catch((err) =>
      sendResponse({ ok: false, status: 0, errorText: err?.message || String(err) })
    );
    return true;
  }

  if (message.type === "XFC_FETCH_USER_DETAILS") {
    const screenName = String(message.screenName || "").trim();
    (async () => {
      const xTabs = await chrome.tabs.query({
        url: ["https://x.com/*", "https://twitter.com/*"]
      });
      if (xTabs.length === 0) {
        sendResponse({ ok: false, status: 0, errorText: "NO_X_TAB" });
        return;
      }
      // Prefer active X tabs first
      const sortedTabs = [...xTabs].sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));
      for (const tab of sortedTabs) {
        if (tab.id == null) continue;
        try {
          const resp = await chrome.tabs.sendMessage(tab.id, {
            type: "XFC_RELAY_FETCH_USER_DETAILS",
            screenName
          });
          if (resp && typeof resp === "object") {
            sendResponse(resp);
            return;
          }
        } catch {
          // Tab might predate extension reload; try next X tab
        }
      }
      sendResponse({ ok: false, status: 0, errorText: "X_TAB_NEEDS_REFRESH" });
    })().catch((err) =>
      sendResponse({ ok: false, status: 0, errorText: err?.message || String(err) })
    );
    return true;
  }

  if (message.type === "XFC_PROBE_PUBLIC_PROFILE") {
    const screenName = String(message.screenName || "").trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);

    fetch(`https://x.com/${encodeURIComponent(screenName)}`, {
      method: "GET",
      credentials: "omit", // Cookie-free anonymous request!
      cache: "no-store",
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9"
      },
      signal: controller.signal
    })
      .then(async (resp) => {
        if (resp.status !== 200) {
          sendResponse({ status: resp.status });
          return;
        }
        const html = await resp.text();
        const record = parsePublicProfileHtml(html, screenName);
        sendResponse({ status: 200, record });
      })
      .catch((err) => {
        sendResponse({
          status: 0,
          error: err?.message || String(err)
        });
      })
      .finally(() => clearTimeout(timer));

    return true;
  }

  if (message.type === "XFC_AI_CLASSIFY_BATCH") {
    const settings = message.settings as AiProviderSettings;
    const accounts = message.accounts as MergedAccount[];
    classifyBatchWithLlm(accounts, settings)
      .then((tags) => sendResponse({ ok: true, tags }))
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || String(err) })
      );
    return true;
  }

  return false;
});
