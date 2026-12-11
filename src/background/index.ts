import { parsePublicProfileHtml } from "../shared/x-parser";
import { classifyBatchWithLlm } from "../shared/ai-classifier";
import { requestAutoStartUnfollow } from "../shared/storage";
import type { AiProviderSettings, ListScope, MergedAccount } from "../shared/types";

const AUTO_ALARM_NAME = "xfc-pro-auto-unfollow-alarm";

async function openOrFocusDashboard(): Promise<void> {
  const dashboardUrl = chrome.runtime.getURL("dashboard.html");
  const tabs = await chrome.tabs.query({ url: `${dashboardUrl}*` });
  if (tabs.length > 0 && tabs[0].id != null) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    if (tabs[0].windowId != null) {
      await chrome.windows.update(tabs[0].windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: dashboardUrl });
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
    openOrFocusDashboard()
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
