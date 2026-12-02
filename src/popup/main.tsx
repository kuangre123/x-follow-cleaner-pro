import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../styles/global.css";
import {
  BarChart3,
  ExternalLink,
  Globe,
  LayoutDashboard,
  ShieldCheck,
  Users
} from "lucide-react";
import {
  createEmptyDataset,
  getActiveScope,
  getLocale,
  loadDataset,
  loadUnfollowQueue,
  setActiveScope,
  setLocale as persistLocale
} from "../shared/storage";
import { detectDefaultLocale, t, type Locale } from "../shared/i18n";
import type { DatasetSnapshot, ListScope } from "../shared/types";

function PopupApp() {
  const [locale, setLocaleState] = useState<Locale>(() => detectDefaultLocale());
  const [followingDs, setFollowingDs] = useState<DatasetSnapshot>(() =>
    createEmptyDataset()
  );
  const [followersDs, setFollowersDs] = useState<DatasetSnapshot>(() =>
    createEmptyDataset()
  );
  const [followingQueue, setFollowingQueue] = useState(0);
  const [followersQueue, setFollowersQueue] = useState(0);

  useEffect(() => {
    void (async () => {
      const [savedLocale, dsFollowing, dsFollowers] = await Promise.all([
        getLocale(),
        loadDataset("", "following"),
        loadDataset("", "followers")
      ]);
      setLocaleState(savedLocale);
      setFollowingDs(dsFollowing);
      setFollowersDs(dsFollowers);

      const uid = dsFollowing.source_user_id || dsFollowers.source_user_id;
      if (uid) {
        const [q1, q2] = await Promise.all([
          loadUnfollowQueue(uid, "following"),
          loadUnfollowQueue(uid, "followers")
        ]);
        const countRunnable = (q: typeof q1) =>
          q.filter(
            (item) =>
              !["success", "skipped_unknown", "skipped_unavailable"].includes(item.status)
          ).length;
        setFollowingQueue(countRunnable(q1));
        setFollowersQueue(countRunnable(q2));
      }
    })();
  }, []);

  const handleToggleLocale = async () => {
    const next: Locale = locale === "zh" ? "en" : "zh";
    setLocaleState(next);
    await persistLocale(next);
  };

  const openDashboardWithScope = async (scope?: ListScope) => {
    if (scope) await setActiveScope(scope);
    else await getActiveScope();
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({ type: "XFC_OPEN_DASHBOARD" });
      window.close();
    } else {
      window.open("./dashboard.html", "_blank");
    }
  };

  const openXListPage = async (scope: ListScope) => {
    await setActiveScope(scope);
    const screenName =
      followingDs.source_screen_name || followersDs.source_screen_name || "";
    const subpath = scope === "followers" ? "followers" : "following";
    const url = screenName
      ? `https://x.com/${screenName}/${subpath}`
      : `https://x.com/${subpath}`;
    if (typeof chrome !== "undefined" && chrome.tabs?.create) {
      void chrome.tabs.create({ url });
      window.close();
    } else {
      window.open(url, "_blank");
    }
  };

  const followingTotal = followingDs.accounts.length;
  const followersTotal = followersDs.accounts.length;
  const whitelisted = Math.max(
    followingDs.accounts.filter((a) => a.whitelisted).length,
    followersDs.accounts.filter((a) => a.whitelisted).length
  );

  return (
    <div className="p-4 bg-slate-950 text-slate-100 space-y-3.5">
      <div className="flex items-center justify-between border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center text-sky-400 font-bold">
            X
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-tight">X Follow Cleaner Pro</h1>
            <p className="text-[11px] text-slate-400">
              {t(locale, "关注清理 · 粉丝画像与移除向导", "Following Cleaner & Follower Analytics")}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleToggleLocale()}
          className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded-full font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
        >
          <Globe className="w-3 h-3 text-sky-400" />
          <span>{locale === "zh" ? "EN" : "中文"}</span>
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2.5 text-xs">
        <button
          type="button"
          onClick={() => void openDashboardWithScope("following")}
          className="text-left rounded-xl bg-slate-900/90 hover:bg-slate-900 border border-slate-800 hover:border-sky-500/40 p-2.5 transition cursor-pointer"
        >
          <div className="text-slate-400 flex items-center gap-1">
            <Users className="w-3.5 h-3.5 text-sky-400" />
            <span>{t(locale, "我关注的人", "Following")}</span>
          </div>
          <div className="text-lg font-bold mt-1">
            {followingTotal.toLocaleString(locale === "en" ? "en-US" : "zh-CN")}
          </div>
          <div className="text-[11px] text-slate-400">
            {t(locale, "待取关 ", "Queued ")}
            <strong className="text-rose-400">{followingQueue}</strong>
            {t(locale, " 人", "")}
          </div>
        </button>

        <button
          type="button"
          onClick={() => void openDashboardWithScope("followers")}
          className="text-left rounded-xl bg-slate-900/90 hover:bg-slate-900 border border-slate-800 hover:border-indigo-500/40 p-2.5 transition cursor-pointer"
        >
          <div className="text-slate-400 flex items-center gap-1">
            <BarChart3 className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t(locale, "我的粉丝分析", "Followers")}</span>
          </div>
          <div className="text-lg font-bold mt-1">
            {followersTotal.toLocaleString(locale === "en" ? "en-US" : "zh-CN")}
          </div>
          <div className="text-[11px] text-slate-400">
            {t(locale, "待移除 ", "Queued ")}
            <strong className="text-rose-400">{followersQueue}</strong>
            {t(locale, " 人", "")}
          </div>
        </button>
      </div>

      <div className="flex items-center justify-between text-[11px] text-slate-400 px-1">
        <span className="inline-flex items-center gap-1 text-emerald-300">
          <ShieldCheck className="w-3.5 h-3.5" />
          <span>{t(locale, `永久白名单保护 ${whitelisted} 人`, `${whitelisted} whitelisted`)}</span>
        </span>
        <a
          href="https://x.com/CrazyAIAgent"
          target="_blank"
          rel="noreferrer"
          className="text-slate-400 hover:text-sky-400"
        >
          @CrazyAIAgent
        </a>
      </div>

      <div className="space-y-2 pt-0.5">
        <button
          type="button"
          onClick={() => void openDashboardWithScope()}
          className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-xs transition cursor-pointer"
        >
          <LayoutDashboard className="w-4 h-4" />
          <span>{t(locale, "打开全屏向导工作台", "Open Full-Screen Dashboard")}</span>
        </button>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => void openXListPage("following")}
            className="flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-[11px] transition cursor-pointer"
          >
            <ExternalLink className="w-3 h-3" />
            <span>{t(locale, "去 X 关注页", "X Following")}</span>
          </button>
          <button
            type="button"
            onClick={() => void openXListPage("followers")}
            className="flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-[11px] transition cursor-pointer"
          >
            <ExternalLink className="w-3 h-3" />
            <span>{t(locale, "去 X 粉丝页", "X Followers")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PopupApp />);
