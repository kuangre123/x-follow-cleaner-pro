import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../styles/global.css";
import {
  BarChart3,
  ExternalLink,
  LayoutDashboard,
  ShieldCheck,
  Users
} from "lucide-react";
import {
  createEmptyDataset,
  getActiveScope,
  loadDataset,
  loadUnfollowQueue,
  setActiveScope
} from "../shared/storage";
import type { DatasetSnapshot, ListScope } from "../shared/types";

function PopupApp() {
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
      const [dsFollowing, dsFollowers] = await Promise.all([
        loadDataset("", "following"),
        loadDataset("", "followers")
      ]);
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
            <p className="text-[11px] text-slate-400">关注清理 · 粉丝画像与移除向导</p>
          </div>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1">
          <ShieldCheck className="w-3 h-3" />
          <span>白名单 {whitelisted}</span>
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2.5 text-xs">
        <button
          type="button"
          onClick={() => void openDashboardWithScope("following")}
          className="text-left rounded-xl bg-slate-900/90 hover:bg-slate-900 border border-slate-800 hover:border-sky-500/40 p-2.5 transition cursor-pointer"
        >
          <div className="text-slate-400 flex items-center gap-1">
            <Users className="w-3.5 h-3.5 text-sky-400" />
            <span>我关注的人</span>
          </div>
          <div className="text-lg font-bold mt-1">
            {followingTotal.toLocaleString("zh-CN")}
          </div>
          <div className="text-[11px] text-slate-400">
            待取关 <strong className="text-rose-400">{followingQueue}</strong> 人
          </div>
        </button>

        <button
          type="button"
          onClick={() => void openDashboardWithScope("followers")}
          className="text-left rounded-xl bg-slate-900/90 hover:bg-slate-900 border border-slate-800 hover:border-indigo-500/40 p-2.5 transition cursor-pointer"
        >
          <div className="text-slate-400 flex items-center gap-1">
            <BarChart3 className="w-3.5 h-3.5 text-indigo-400" />
            <span>我的粉丝分析</span>
          </div>
          <div className="text-lg font-bold mt-1">
            {followersTotal.toLocaleString("zh-CN")}
          </div>
          <div className="text-[11px] text-slate-400">
            待移除 <strong className="text-rose-400">{followersQueue}</strong> 人
          </div>
        </button>
      </div>

      <div className="space-y-2 pt-0.5">
        <button
          type="button"
          onClick={() => void openDashboardWithScope()}
          className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-xs transition cursor-pointer"
        >
          <LayoutDashboard className="w-4 h-4" />
          <span>打开全屏向导工作台</span>
        </button>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => void openXListPage("following")}
            className="flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-[11px] transition cursor-pointer"
          >
            <ExternalLink className="w-3 h-3" />
            <span>去 X 关注页</span>
          </button>
          <button
            type="button"
            onClick={() => void openXListPage("followers")}
            className="flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-[11px] transition cursor-pointer"
          >
            <ExternalLink className="w-3 h-3" />
            <span>去 X 粉丝页</span>
          </button>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PopupApp />);
