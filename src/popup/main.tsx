import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../styles/global.css";
import { ExternalLink, LayoutDashboard, ShieldCheck, Sparkles, Users } from "lucide-react";
import { createEmptyDataset, loadDataset, loadUnfollowQueue } from "../shared/storage";
import type { DatasetSnapshot } from "../shared/types";

function PopupApp() {
  const [dataset, setDataset] = useState<DatasetSnapshot>(() => createEmptyDataset());
  const [queueCount, setQueueCount] = useState(0);

  useEffect(() => {
    void (async () => {
      const ds = await loadDataset();
      setDataset(ds);
      if (ds.source_user_id) {
        const q = await loadUnfollowQueue(ds.source_user_id);
        setQueueCount(
          q.filter((item) => !["success", "skipped_unknown", "skipped_unavailable"].includes(item.status))
            .length
        );
      }
    })();
  }, []);

  const openDashboard = () => {
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({ type: "XFC_OPEN_DASHBOARD" });
      window.close();
    } else {
      window.open("./dashboard.html", "_blank");
    }
  };

  const openXFollowing = () => {
    const url = dataset.source_screen_name
      ? `https://x.com/${dataset.source_screen_name}/following`
      : "https://x.com/following";
    if (typeof chrome !== "undefined" && chrome.tabs?.create) {
      void chrome.tabs.create({ url });
      window.close();
    } else {
      window.open(url, "_blank");
    }
  };

  const total = dataset.accounts.length;
  const mutuals = dataset.accounts.filter((a) => a.followed_by).length;
  const whitelisted = dataset.accounts.filter((a) => a.whitelisted).length;
  const aiTagged = dataset.accounts.filter((a) => Boolean(a.ai_category)).length;

  return (
    <div className="p-4 bg-slate-950 text-slate-100 space-y-4">
      <div className="flex items-center justify-between border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center text-sky-400 font-bold">
            X
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-tight">X Follow Cleaner Pro</h1>
            <p className="text-[11px] text-slate-400">本地优先 · 免抓包 · 智能防误删</p>
          </div>
        </div>
        <span
          className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
            dataset.captured_template
              ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
              : "bg-amber-500/15 text-amber-300 border border-amber-500/30"
          }`}
        >
          {dataset.captured_template ? "接口已就绪" : "待捕获"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2.5 text-xs">
        <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-2.5">
          <div className="text-slate-400 flex items-center gap-1">
            <Users className="w-3.5 h-3.5 text-sky-400" />
            <span>已导出关注</span>
          </div>
          <div className="text-lg font-bold mt-1">{total.toLocaleString("zh-CN")}</div>
          <div className="text-[11px] text-slate-400">互关好友 {mutuals} 人</div>
        </div>

        <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-2.5">
          <div className="text-slate-400 flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            <span>白名单 / 待取关</span>
          </div>
          <div className="text-lg font-bold mt-1">
            {whitelisted} <span className="text-slate-500 text-xs font-normal">/</span>{" "}
            <span className="text-rose-400">{queueCount}</span>
          </div>
          <div className="text-[11px] text-slate-400 flex items-center gap-1">
            <Sparkles className="w-3 h-3 text-purple-400" />
            <span>AI 已分类 {aiTagged} 人</span>
          </div>
        </div>
      </div>

      <div className="space-y-2 pt-1">
        <button
          type="button"
          onClick={openDashboard}
          className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-xs transition cursor-pointer"
        >
          <LayoutDashboard className="w-4 h-4" />
          <span>打开全屏智能筛选工作台</span>
        </button>

        <button
          type="button"
          onClick={openXFollowing}
          className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-xs transition cursor-pointer"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>打开 X 关注页（导出 / 执行取关）</span>
        </button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PopupApp />);
