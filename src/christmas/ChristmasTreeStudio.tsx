import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
  Pin,
  Plus,
  RefreshCw,
  Share2,
  Shuffle,
  Sparkles,
  Trash2,
  Trees,
  Users,
  Wand2
} from "lucide-react";
import { t, type Locale } from "../shared/i18n";
import {
  DEFAULT_CHRISTMAS_CONFIG,
  type CardAspect,
  type ChristmasCardConfig,
  type ChristmasFriend,
  type ChristmasSelfProfile,
  type ChristmasTreeDataPayload,
  type TreeThemeId
} from "./types";
import {
  buildDemoChristmasData,
  buildXChristmasBookmarklet,
  cleanScreenName,
  decodeTreeShareHash,
  encodeTreeShareHash,
  upgradeXAvatarUrl
} from "./interaction-ranker";
import {
  getCanvasDimensions,
  renderChristmasTreeCard,
  TREE_THEMES,
  type OrnamentHitBox
} from "./tree-canvas";

export interface ChristmasTreeStudioProps {
  locale?: Locale;
  mode: "extension" | "web";
  initialData?: ChristmasTreeDataPayload | null;
  avatarProxyBase?: string;
  apiFriendsEndpoint?: string;
  webShareBaseUrl?: string;
  onScanLiveX?: () => Promise<ChristmasTreeDataPayload>;
  onClose?: () => void;
}

const GREETING_PRESETS = [
  {
    zhTitle: "Merry Christmas 2026",
    zhSub: "2026 圣诞快乐 · 感谢这一年常互动的 X 好朋友们 🎄",
    enTitle: "Merry Christmas 2026",
    enSub: "Grateful for my favorite X friends this year 🎄"
  },
  {
    zhTitle: "2026 圣诞快乐 ✨",
    zhSub: "把我最爱的 X 网友们全都挂上我的圣诞树！",
    enTitle: "My 2026 X Christmas Tree ✨",
    enSub: "Everyone who made my timeline brighter this year!"
  },
  {
    zhTitle: "冬日温暖 · 岁末同行",
    zhSub: "祝圣诞树上的每一位好友 2027 暴富暴开心 🎁",
    enTitle: "Happy Holidays 2026 🎁",
    enSub: "Wishing my closest X circle an unforgettable 2027!"
  }
];

export function ChristmasTreeStudio({
  locale = "zh",
  mode,
  initialData,
  avatarProxyBase,
  apiFriendsEndpoint,
  webShareBaseUrl,
  onScanLiveX,
  onClose
}: ChristmasTreeStudioProps) {
  const initial = useMemo(() => {
    if (typeof window !== "undefined") {
      const fromHash = decodeTreeShareHash(window.location.hash || window.location.search);
      if (fromHash && fromHash.friends.length > 0) return fromHash;
    }
    if (initialData && initialData.friends.length > 0) return initialData;
    return buildDemoChristmasData();
  }, [initialData]);

  const [selfProfile, setSelfProfile] = useState<ChristmasSelfProfile>(initial.self);
  const [friends, setFriends] = useState<ChristmasFriend[]>(initial.friends);
  const [dataSource, setDataSource] = useState<string>(initial.source || "demo");

  const [config, setConfig] = useState<ChristmasCardConfig>(() => ({
    ...DEFAULT_CHRISTMAS_CONFIG,
    subtitle:
      locale === "en"
        ? "Grateful for my favorite X friends this year 🎄"
        : DEFAULT_CHRISTMAS_CONFIG.subtitle,
    friendCount: Math.min(20, Math.max(8, initial.friends.length || 20))
  }));

  const [activeTab, setActiveTab] = useState<"friends" | "style">("friends");
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [rendering, setRendering] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [lookupHandle, setLookupHandle] = useState(initial.self.screen_name || "");
  const [bulkInput, setBulkInput] = useState("");
  const [statusMsg, setStatusMsg] = useState("");
  const [copiedFlag, setCopiedFlag] = useState<"img" | "script" | "link" | "">("");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hitBoxesRef = useRef<OrnamentHitBox[]>([]);
  const selfAvatarFileRef = useRef<HTMLInputElement | null>(null);
  const renderTokenRef = useRef(0);

  // Sync if parent updates initialData (e.g. extension loaded real accounts asynchronously)
  useEffect(() => {
    if (!initialData || dataSource !== "demo") return;
    if (initialData.friends.length > 0) {
      setSelfProfile(initialData.self);
      setFriends(initialData.friends);
      setDataSource(initialData.source || "extension_mutuals");
      setLookupHandle(initialData.self.screen_name);
      setConfig((prev) => ({
        ...prev,
        friendCount: Math.min(24, Math.max(8, initialData.friends.length))
      }));
    }
  }, [initialData, dataSource]);

  const notify = useCallback((msg: string) => {
    setStatusMsg(msg);
  }, []);

  // Re-render high-DPI Christmas Tree Card whenever state changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const token = ++renderTokenRef.current;
    setRendering(true);
    void renderChristmasTreeCard(canvas, selfProfile, friends, config, {
      avatarProxyBase,
      selectedIndex: selectedIdx
    })
      .then((boxes) => {
        if (token === renderTokenRef.current) {
          hitBoxesRef.current = boxes;
        }
      })
      .finally(() => {
        if (token === renderTokenRef.current) {
          setRendering(false);
        }
      });
  }, [selfProfile, friends, config, avatarProxyBase, selectedIdx]);

  const bookmarkletHref = useMemo(() => {
    const origin =
      webShareBaseUrl ||
      (typeof window !== "undefined" && /^https?:/i.test(window.location.origin)
        ? `${window.location.origin}${window.location.pathname}`
        : "https://x-christmas-tree.vercel.app");
    return buildXChristmasBookmarklet(origin);
  }, [webShareBaseUrl]);

  const consoleSnippet = useMemo(() => {
    return decodeURIComponent(bookmarkletHref.replace(/^javascript:/, ""));
  }, [bookmarkletHref]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const { width, height } = getCanvasDimensions(config.aspect);
    const x = ((e.clientX - rect.left) / rect.width) * width;
    const y = ((e.clientY - rect.top) / rect.height) * height;

    for (const box of hitBoxesRef.current) {
      const dist = Math.hypot(x - box.x, y - box.y);
      if (dist <= box.r) {
        if (box.index >= 0) {
          setSelectedIdx((prev) => (prev === box.index ? null : box.index));
          setActiveTab("friends");
        } else {
          setSelectedIdx(null);
        }
        return;
      }
    }
    setSelectedIdx(null);
  };

  const handleLiveExtensionScan = async () => {
    if (!onScanLiveX || scanning) return;
    setScanning(true);
    notify(
      t(
        locale,
        "正在读取你的 X 账号与近期高频互动通知（回复/转发/提及/点赞）…",
        "Scanning your X profile & recent interactions (replies, reposts, mentions)..."
      )
    );
    try {
      const result = await onScanLiveX();
      setSelfProfile(result.self);
      setFriends(result.friends);
      setDataSource(result.source || "live_x");
      setLookupHandle(result.self.screen_name);
      setSelectedIdx(null);
      setConfig((prev) => ({
        ...prev,
        friendCount: Math.min(24, Math.max(8, result.friends.length))
      }));
      notify(
        t(
          locale,
          `🎄 已成功生成 @${result.self.screen_name} 的专属圣诞树！共挂上 ${Math.min(24, result.friends.length)} 位高频互动好友。`,
          `🎄 Generated @${result.self.screen_name}'s Christmas Tree with ${Math.min(24, result.friends.length)} frequent friends!`
        )
      );
    } catch (err: any) {
      notify(
        t(
          locale,
          `扫描提示：${err?.message || String(err)}`,
          `Scan notice: ${err?.message || String(err)}`
        )
      );
    } finally {
      setScanning(false);
    }
  };

  const handleWebHandleFetch = async () => {
    const clean = cleanScreenName(lookupHandle);
    if (!clean) {
      notify(t(locale, "请输入有效的 X 用户名（例如 CrazyAIAgent）", "Enter a valid X handle"));
      return;
    }
    setScanning(true);
    try {
      if (apiFriendsEndpoint) {
        const resp = await fetch(
          `${apiFriendsEndpoint}?handle=${encodeURIComponent(clean)}`
        );
        const json = await resp.json().catch(() => null);
        if (resp.ok && json?.ok && json?.self) {
          setSelfProfile(json.self);
          if (Array.isArray(json.friends) && json.friends.length > 0) {
            setFriends(json.friends);
            setDataSource("api");
            setConfig((prev) => ({
              ...prev,
              friendCount: Math.min(24, Math.max(8, json.friends.length))
            }));
            notify(
              t(
                locale,
                `🎄 已通过 API 自动拉取 @${clean} 与 ${json.friends.length} 位近期互动好友！`,
                `🎄 Loaded @${clean} and ${json.friends.length} recent friends via API!`
              )
            );
            return;
          }
        }
        // Graceful fallback: update self avatar immediately and explain free 1-click bookmarklet
        setSelfProfile({
          screen_name: clean,
          name: json?.self?.name || clean,
          avatar_url: json?.self?.avatar_url || upgradeXAvatarUrl("", clean)
        });
        notify(
          json?.hint ||
            t(
              locale,
              `已换上 @${clean} 的头像！因本站未配置付费 X API Key，点下方「免费一键书签」即可 1 秒自动导入你真实的高频互动好友，或直接手动添加好友 @ID。`,
              `Updated center avatar to @${clean}! Use the free 1-click bookmarklet below to import your real X interactions with zero API cost.`
            )
        );
      } else {
        setSelfProfile({
          screen_name: clean,
          name: clean,
          avatar_url: upgradeXAvatarUrl("", clean)
        });
        notify(
          t(
            locale,
            `已更新中心主角为 @${clean}，你可以在下方继续添加或微调树上的好友！`,
            `Updated center profile to @${clean}!`
          )
        );
      }
    } catch {
      setSelfProfile({
        screen_name: clean,
        name: clean,
        avatar_url: upgradeXAvatarUrl("", clean)
      });
      notify(
        t(
          locale,
          `已更新中心主角为 @${clean}（头像加载中）。可用下方免费书签一键导入真实互动好友！`,
          `Updated center profile to @${clean}.`
        )
      );
    } finally {
      setScanning(false);
    }
  };

  const handleBulkAddFriends = () => {
    const tokens = bulkInput
      .split(/[\s,，、;\n]+/)
      .map(cleanScreenName)
      .filter(Boolean);
    if (tokens.length === 0) return;

    const existing = new Set(friends.map((f) => f.screen_name.toLowerCase()));
    const selfLower = selfProfile.screen_name.toLowerCase();
    const additions: ChristmasFriend[] = [];
    for (const handle of tokens) {
      const lower = handle.toLowerCase();
      if (lower === selfLower || existing.has(lower)) continue;
      existing.add(lower);
      additions.push({
        screen_name: handle,
        name: handle,
        avatar_url: upgradeXAvatarUrl("", handle),
        score: 20,
        reason: t(locale, "手动添加", "Added")
      });
    }
    if (additions.length === 0) {
      notify(t(locale, "这些好友已经在圣诞树上啦！", "Those handles are already on the tree."));
      return;
    }
    const next = [...additions, ...friends].slice(0, 24);
    setFriends(next);
    setDataSource("manual");
    setBulkInput("");
    setConfig((prev) => ({
      ...prev,
      friendCount: Math.min(24, Math.max(prev.friendCount, next.length))
    }));
    notify(
      t(
        locale,
        `已把 ${additions.length} 位新好友挂到圣诞树最靠前的位置！`,
        `Added ${additions.length} friends to the top of your tree!`
      )
    );
  };

  const moveFriend = (idx: number, delta: number) => {
    const target = idx + delta;
    if (target < 0 || target >= friends.length) return;
    const copy = [...friends];
    [copy[idx], copy[target]] = [copy[target], copy[idx]];
    setFriends(copy);
    if (selectedIdx === idx) setSelectedIdx(target);
  };

  const pinToTop = (idx: number) => {
    if (idx <= 0 || idx >= friends.length) return;
    const copy = [...friends];
    const [picked] = copy.splice(idx, 1);
    picked.pinned = true;
    copy.unshift(picked);
    setFriends(copy);
    setSelectedIdx(0);
  };

  const removeFriend = (idx: number) => {
    const copy = friends.filter((_, i) => i !== idx);
    setFriends(copy);
    setSelectedIdx(null);
  };

  const handleUploadSelfAvatar = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setSelfProfile((prev) => ({ ...prev, avatar_url: reader.result as string }));
      }
    };
    reader.readAsDataURL(file);
  };

  const exportCleanCanvasDataUrl = async (): Promise<HTMLCanvasElement | null> => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    // Render clean version without selection blue ring
    await renderChristmasTreeCard(canvas, selfProfile, friends, config, {
      avatarProxyBase,
      selectedIndex: null
    });
    return canvas;
  };

  const handleDownloadPng = async () => {
    try {
      const canvas = await exportCleanCanvasDataUrl();
      if (!canvas) return;
      const url = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `x-christmas-tree-2026-${selfProfile.screen_name || "card"}.png`;
      a.click();
      notify(t(locale, "✅ 高清圣诞贺卡 PNG 已开始下载！", "✅ HD Christmas Tree PNG downloaded!"));
    } catch {
      notify(
        t(
          locale,
          "导出受跨域限制：请刷新或换用内置代理后重试。",
          "Export blocked by cross-origin image policy."
        )
      );
    }
  };

  const handleCopyImage = async () => {
    try {
      const canvas = await exportCleanCanvasDataUrl();
      if (!canvas) return;
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/png")
      );
      if (!blob) throw new Error("Blob failed");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setCopiedFlag("img");
      setTimeout(() => setCopiedFlag(""), 2500);
      notify(
        t(
          locale,
          "✅ 贺卡图片已复制到剪贴板！去 X 发推框直接按 Cmd+V / Ctrl+V 粘贴发图！",
          "✅ Card image copied! Paste directly into your X post composer."
        )
      );
    } catch {
      notify(
        t(
          locale,
          "当前浏览器不支持一键复制图片，请直接点「下载高清贺卡 PNG」后上传到 X。",
          "Clipboard image copy unsupported here — use Download HD PNG instead."
        )
      );
    }
  };

  const handleShareOnX = () => {
    const topMentions = friends
      .slice(0, 5)
      .map((f) => `@${f.screen_name}`)
      .join(" ");
    const text =
      locale === "en"
        ? `🎄 My 2026 X Christmas Tree! Shoutout to ${topMentions} and everyone who made my timeline awesome this year ✨ #Christmas2026`
        : `🎄 我的 2026 X 好友圣诞树生成啦！感谢今年最常互动的 ${topMentions} 等好朋友们，圣诞快乐 ✨（配图见下）`;
    const intent = `https://x.com/intent/tweet?text=${encodeURIComponent(text)}`;
    window.open(intent, "_blank", "noopener,noreferrer");
  };

  const handleOpenInWebWithData = () => {
    if (!webShareBaseUrl) return;
    const hash = encodeTreeShareHash({
      self: selfProfile,
      friends,
      source: "extension_mutuals"
    });
    window.open(`${webShareBaseUrl.replace(/\/+$/, "")}/#xmas=${hash}`, "_blank", "noopener,noreferrer");
  };

  const handleCopyShareLink = async () => {
    const base =
      webShareBaseUrl ||
      (typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : "");
    const hash = encodeTreeShareHash({ self: selfProfile, friends });
    const url = `${base.replace(/\/+$/, "")}/#xmas=${hash}`;
    await navigator.clipboard.writeText(url).catch(() => {});
    setCopiedFlag("link");
    setTimeout(() => setCopiedFlag(""), 2200);
    notify(t(locale, "已复制带当前圣诞树数据的分享链接！", "Copied shareable tree link!"));
  };

  return (
    <div className="rounded-3xl bg-gradient-to-br from-slate-950 via-emerald-950/90 to-slate-950 text-slate-100 border border-emerald-500/25 shadow-2xl overflow-hidden">
      {/* Studio Top Bar */}
      <div className="px-5 py-4 border-b border-white/10 flex flex-wrap items-center justify-between gap-3 bg-black/25">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-emerald-500 to-amber-400 flex items-center justify-center text-slate-950 shadow-lg">
            <Trees className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base sm:text-lg font-extrabold tracking-tight text-amber-100">
                {t(locale, "X 好友圣诞树贺卡生成器", "X Friends Christmas Tree Card")}
              </h2>
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-300 border border-amber-400/30">
                2026 🎄
              </span>
            </div>
            <p className="text-xs text-emerald-100/70">
              {t(
                locale,
                "你在圣诞树正中央，把今年最常互动的 X 好朋友们全都挂上树 · 一键导出高清贺卡发推",
                "You at the center, surrounded by your closest X friends as ornaments on a festive tree"
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {mode === "extension" && webShareBaseUrl ? (
            <button
              type="button"
              onClick={handleOpenInWebWithData}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-amber-100 cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>{t(locale, "打开网页版", "Open Web App")}</span>
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-white cursor-pointer"
            >
              {t(locale, "返回工作台", "Back")}
            </button>
          ) : null}
        </div>
      </div>

      {/* Main 2-Column Studio Body */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 p-5 sm:p-6">
        {/* LEFT: Live HD Card Preview & Primary Export Actions */}
        <div className="lg:col-span-7 flex flex-col items-center gap-4">
          <div className="relative w-full max-w-[520px] rounded-2xl overflow-hidden shadow-2xl border border-amber-300/25 bg-slate-950">
            <canvas
              ref={canvasRef}
              onClick={handleCanvasClick}
              title={t(locale, "点击树上任意好友头像可选中并调整位置", "Click any friend ornament to select or pin")}
              className="w-full h-auto block cursor-pointer"
            />
            {rendering ? (
              <div className="absolute top-3 right-3 px-2.5 py-1 rounded-full bg-black/70 text-[11px] text-amber-200 flex items-center gap-1.5">
                <RefreshCw className="w-3 h-3 animate-spin" />
                <span>{t(locale, "渲染高清贺卡…", "Rendering...")}</span>
              </div>
            ) : null}
          </div>

          <div className="w-full max-w-[520px] text-center text-[11px] text-emerald-200/75 -mt-2">
            {t(locale, "💡 点击圣诞树上任意好友头像，可高亮选中并在右侧置顶到树尖或微调位置", "💡 Click any friend ornament on the tree to select, pin to the crown, or reorder")}
          </div>

          {/* Primary Export Bar */}
          <div className="w-full max-w-[520px] grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => void handleDownloadPng()}
              className="col-span-2 sm:col-span-2 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-amber-400 to-yellow-300 hover:from-amber-300 hover:to-yellow-200 text-slate-950 text-xs sm:text-sm font-extrabold cursor-pointer shadow-lg"
            >
              <Download className="w-4 h-4" />
              <span>{t(locale, "下载高清贺卡 PNG", "Download HD PNG")}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleCopyImage()}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer"
            >
              {copiedFlag === "img" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedFlag === "img" ? t(locale, "已复制", "Copied") : t(locale, "复制图片", "Copy PNG")}</span>
            </button>

            <button
              type="button"
              onClick={handleShareOnX}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-white/12 hover:bg-white/20 text-white text-xs font-bold cursor-pointer border border-white/15"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>{t(locale, "发推晒图", "Post to X")}</span>
            </button>
          </div>

          <div className="w-full max-w-[520px] flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
            <button
              type="button"
              onClick={() =>
                setConfig((prev) => ({ ...prev, shuffleSeed: prev.shuffleSeed + 1 }))
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/8 hover:bg-white/14 text-slate-200 cursor-pointer"
            >
              <Shuffle className="w-3.5 h-3.5 text-amber-300" />
              <span>{t(locale, "换个挂件排布", "Shuffle Ornaments")}</span>
            </button>

            {mode === "web" ? (
              <button
                type="button"
                onClick={() => void handleCopyShareLink()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/8 hover:bg-white/14 text-slate-200 cursor-pointer"
              >
                {copiedFlag === "link" ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-sky-300" />}
                <span>{copiedFlag === "link" ? t(locale, "链接已复制", "Copied Link") : t(locale, "复制贺卡分享链接", "Copy Share Link")}</span>
              </button>
            ) : null}

            <span className="text-[11px] text-emerald-200/70">
              {config.aspect === "portrait" ? "1080 × 1350 HD" : "1200 × 1200 HD"}
            </span>
          </div>

          {statusMsg ? (
            <div className="w-full max-w-[520px] rounded-xl bg-emerald-900/50 border border-emerald-400/30 px-3.5 py-2.5 text-xs text-emerald-100">
              {statusMsg}
            </div>
          ) : null}
        </div>

        {/* RIGHT: Controls — Data Source / Friends Editor / Visual Theme */}
        <div className="lg:col-span-5 flex flex-col gap-4">
          {/* Control Tabs */}
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-black/35 border border-white/10">
            <button
              type="button"
              onClick={() => setActiveTab("friends")}
              className={`py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                activeTab === "friends"
                  ? "bg-amber-400 text-slate-950 shadow-xs"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>
                {t(locale, `账号与互动好友 (${friends.length})`, `Account & Friends (${friends.length})`)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("style")}
              className={`py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                activeTab === "style"
                  ? "bg-amber-400 text-slate-950 shadow-xs"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              <Wand2 className="w-3.5 h-3.5" />
              <span>{t(locale, "圣诞树风格与祝福语", "Theme & Greeting")}</span>
            </button>
          </div>

          {activeTab === "friends" ? (
            <div className="space-y-4">
              {/* EXTENSION MODE: 1-Click Real X Scan */}
              {mode === "extension" && onScanLiveX ? (
                <div className="rounded-2xl bg-gradient-to-br from-emerald-900/70 to-teal-950/80 border border-emerald-400/35 p-4 space-y-2.5">
                  <div className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4" />
                    <span>
                      {t(
                        locale,
                        "方式一：一键自动读取你的 X 频繁互动好友（100% 免费）",
                        "Auto-Scan Your Real X Interactions (100% Free)"
                      )}
                    </span>
                  </div>
                  <p className="text-[11px] text-emerald-100/80 leading-relaxed">
                    {t(
                      locale,
                      "直接通过你已登录的 x.com 页面读取你的头像与近期回复/转发/提及/点赞通知，并智能结合你的互关挚友排出 Top 24 亲密好友。",
                      "Reads your profile & recent X replies/mentions/reposts directly from your logged-in x.com tab and blends with your mutuals."
                    )}
                  </p>
                  <button
                    type="button"
                    disabled={scanning}
                    onClick={() => void handleLiveExtensionScan()}
                    className="w-full py-2.5 px-4 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    <RefreshCw className={`w-4 h-4 ${scanning ? "animate-spin" : ""}`} />
                    <span>
                      {scanning
                        ? t(locale, "正在扫描你的 X 互动好友…", "Scanning X interactions...")
                        : t(locale, "🎄 一键获取我的 X 账号与高频好友", "🎄 Scan My X Profile & Close Friends")}
                    </span>
                  </button>
                </div>
              ) : null}

              {/* WEB MODE: Handle Fetch + Free 1-Click Bookmarklet */}
              {mode === "web" ? (
                <div className="space-y-3">
                  {/* Option A: Enter @handle */}
                  <div className="rounded-2xl bg-white/6 border border-white/12 p-3.5 space-y-2">
                    <div className="text-xs font-bold text-amber-200">
                      {t(locale, "⚡ 输入你的 X 用户名生成", "⚡ Enter Your X Handle")}
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={lookupHandle}
                        onChange={(e) => setLookupHandle(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && void handleWebHandleFetch()}
                        placeholder="@CrazyAIAgent"
                        className="flex-1 rounded-xl bg-black/40 border border-white/15 px-3 py-2 text-xs text-white placeholder:text-slate-400"
                      />
                      <button
                        type="button"
                        disabled={scanning}
                        onClick={() => void handleWebHandleFetch()}
                        className="px-3.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold cursor-pointer shrink-0 disabled:opacity-50"
                      >
                        {scanning ? "…" : t(locale, "获取", "Load")}
                      </button>
                    </div>
                  </div>

                  {/* Option B: 100% Free Bookmarklet / Console */}
                  <div className="rounded-2xl bg-emerald-950/60 border border-emerald-400/30 p-3.5 space-y-2">
                    <div className="text-xs font-bold text-emerald-200 flex items-center gap-1.5">
                      <Bookmark className="w-3.5 h-3.5" />
                      <span>
                        {t(
                          locale,
                          "🔖 免费一键抓取真实频繁互动好友（零 API 费）",
                          "🔖 Free 1-Click Real Interactions Import (Zero API Cost)"
                        )}
                      </span>
                    </div>
                    <p className="text-[11px] text-emerald-100/75 leading-relaxed">
                      {t(
                        locale,
                        "把下面金色按钮拖到浏览器书签栏 → 打开已登录的 x.com 点一下书签，即可 1 秒自动把你和 Top 24 常互动好友带回这里长上圣诞树！",
                        "Drag the gold button to your bookmarks bar, then click it while on x.com to import your Top 24 real frequent friends automatically."
                      )}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <a
                        href={bookmarkletHref}
                        onClick={(e) => {
                          e.preventDefault();
                          notify(
                            t(
                              locale,
                              "请把这个按钮【拖拽】到浏览器顶部的书签栏，再去 x.com 点击它！或者点右边「复制脚本」在 x.com 控制台运行。",
                              "Drag this button to your bookmarks bar, then click it on x.com!"
                            )
                          );
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-400 text-slate-950 text-xs font-extrabold cursor-grab shadow-xs"
                      >
                        <span>🎄 拖到书签栏：生成 X 圣诞树</span>
                      </a>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(consoleSnippet).catch(() => {});
                          setCopiedFlag("script");
                          setTimeout(() => setCopiedFlag(""), 2200);
                          notify(
                            t(
                              locale,
                              "已复制免书签脚本！打开 x.com 按 F12 → Console 粘贴回车即可自动跳转生成。",
                              "Copied script! Paste it in DevTools Console on x.com."
                            )
                          );
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-[11px] font-semibold text-emerald-100 cursor-pointer"
                      >
                        {copiedFlag === "script" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedFlag === "script" ? t(locale, "已复制", "Copied") : t(locale, "复制控制台脚本", "Copy Console Script")}</span>
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Center Self Profile Quick Edit */}
              <div className="rounded-2xl bg-white/6 border border-white/12 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-amber-200">
                    {t(locale, "⭐ 树心主角（你）", "⭐ Center Hero (You)")}
                  </span>
                  <button
                    type="button"
                    onClick={() => selfAvatarFileRef.current?.click()}
                    className="inline-flex items-center gap-1 text-[11px] text-sky-300 hover:text-sky-200 cursor-pointer"
                  >
                    <ImagePlus className="w-3.5 h-3.5" />
                    <span>{t(locale, "上传自定义头像", "Custom Avatar")}</span>
                  </button>
                  <input
                    ref={selfAvatarFileRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={handleUploadSelfAvatar}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={selfProfile.screen_name}
                    onChange={(e) => {
                      const clean = cleanScreenName(e.target.value);
                      setSelfProfile((prev) => ({
                        ...prev,
                        screen_name: clean,
                        avatar_url: prev.avatar_url.startsWith("data:")
                          ? prev.avatar_url
                          : upgradeXAvatarUrl("", clean)
                      }));
                    }}
                    placeholder="screen_name"
                    className="rounded-xl bg-black/40 border border-white/15 px-3 py-1.5 text-xs text-white"
                  />
                  <input
                    type="text"
                    value={selfProfile.name}
                    onChange={(e) =>
                      setSelfProfile((prev) => ({ ...prev, name: e.target.value }))
                    }
                    placeholder={t(locale, "显示昵称", "Display Name")}
                    className="rounded-xl bg-black/40 border border-white/15 px-3 py-1.5 text-xs text-white"
                  />
                </div>
              </div>

              {/* Bulk Add Friend Handles */}
              <div className="rounded-2xl bg-white/6 border border-white/12 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-200">
                    {t(locale, "➕ 手动添加 / 替换树上好友", "➕ Add Friends by @Handle")}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const demo = buildDemoChristmasData();
                      setSelfProfile(demo.self);
                      setFriends(demo.friends);
                      setDataSource("demo");
                      notify(t(locale, "已恢复演示示例数据。", "Restored demo friends."));
                    }}
                    className="text-[11px] text-slate-400 hover:text-amber-200 cursor-pointer"
                  >
                    {t(locale, "载入演示样本", "Load Demo")}
                  </button>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={bulkInput}
                    onChange={(e) => setBulkInput(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && handleBulkAddFriends()}
                    placeholder={t(locale, "输入多个 @用户名，逗号或空格分隔", "Enter @handles separated by comma/space")}
                    className="flex-1 rounded-xl bg-black/40 border border-white/15 px-3 py-1.5 text-xs text-white placeholder:text-slate-400"
                  />
                  <button
                    type="button"
                    onClick={handleBulkAddFriends}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t(locale, "挂上树", "Add")}</span>
                  </button>
                </div>

                {/* Scrollable Friends Ornament List */}
                <div className="max-h-[240px] overflow-y-auto pr-1 space-y-1.5 pt-1">
                  {friends.map((fr, idx) => {
                    const isVisible = idx < config.friendCount;
                    const isSel = selectedIdx === idx;
                    return (
                      <div
                        key={`${fr.screen_name}-${idx}`}
                        onClick={() => setSelectedIdx(isSel ? null : idx)}
                        className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border text-xs transition cursor-pointer ${
                          isSel
                            ? "bg-sky-500/20 border-sky-400/60"
                            : isVisible
                              ? "bg-black/30 border-white/10 hover:border-white/20"
                              : "bg-black/15 border-white/5 opacity-45"
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="w-5 text-[10px] font-bold text-amber-300/80 text-center shrink-0">
                            #{idx + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="font-semibold text-white truncate">
                              @{fr.screen_name}
                              {idx < 5 ? " ⭐" : ""}
                            </div>
                            {fr.reason ? (
                              <div className="text-[10px] text-slate-400 truncate">{fr.reason}</div>
                            ) : null}
                          </div>
                        </div>

                        <div
                          className="flex items-center gap-1 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            title={t(locale, "置顶到树尖", "Pin to Top")}
                            onClick={() => pinToTop(idx)}
                            className="p-1 rounded-lg hover:bg-white/10 text-amber-300 cursor-pointer"
                          >
                            <Pin className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            title={t(locale, "上移", "Move Up")}
                            onClick={() => moveFriend(idx, -1)}
                            className="p-1 rounded-lg hover:bg-white/10 text-slate-300 cursor-pointer"
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            title={t(locale, "下移", "Move Down")}
                            onClick={() => moveFriend(idx, 1)}
                            className="p-1 rounded-lg hover:bg-white/10 text-slate-300 cursor-pointer"
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            title={t(locale, "移出圣诞树", "Remove")}
                            onClick={() => removeFriend(idx)}
                            className="p-1 rounded-lg hover:bg-rose-500/20 text-rose-300 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            /* STYLE & COPY TAB */
            <div className="space-y-4">
              {/* Theme Picker */}
              <div className="rounded-2xl bg-white/6 border border-white/12 p-4 space-y-2.5">
                <div className="text-xs font-bold text-amber-200">
                  {t(locale, "🎨 贺卡主题氛围", "🎨 Holiday Theme")}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(Object.keys(TREE_THEMES) as TreeThemeId[]).map((tid) => {
                    const th = TREE_THEMES[tid];
                    const active = config.theme === tid;
                    return (
                      <button
                        key={tid}
                        type="button"
                        onClick={() => setConfig((prev) => ({ ...prev, theme: tid }))}
                        className={`rounded-xl p-2 border text-center cursor-pointer transition ${
                          active
                            ? "border-amber-300 bg-amber-400/15"
                            : "border-white/10 bg-black/25 hover:border-white/25"
                        }`}
                      >
                        <div
                          className="h-9 rounded-lg mb-1.5 border border-white/15"
                          style={{ background: th.preview }}
                        />
                        <div className="text-[11px] font-bold text-white">
                          {locale === "en" ? th.labelEn : th.labelZh}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Aspect Ratio & Friend Count */}
              <div className="rounded-2xl bg-white/6 border border-white/12 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-200">
                    {t(locale, "📐 贺卡尺寸比例", "📐 Card Ratio")}
                  </span>
                  <div className="flex gap-1.5">
                    {(["portrait", "square"] as CardAspect[]).map((asp) => (
                      <button
                        key={asp}
                        type="button"
                        onClick={() => setConfig((prev) => ({ ...prev, aspect: asp }))}
                        className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer ${
                          config.aspect === asp
                            ? "bg-amber-400 text-slate-950"
                            : "bg-black/35 text-slate-300"
                        }`}
                      >
                        {asp === "portrait"
                          ? t(locale, "4:5 竖版海报", "4:5 Portrait")
                          : t(locale, "1:1 方形图", "1:1 Square")}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="block space-y-1.5">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-300 font-medium">
                      {t(locale, "🎄 树上好友人数", "🎄 Friends on Tree")}
                    </span>
                    <span className="font-bold text-amber-300">
                      {Math.min(config.friendCount, friends.length)} / 24
                    </span>
                  </div>
                  <input
                    type="range"
                    min={6}
                    max={24}
                    value={config.friendCount}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, friendCount: Number(e.target.value) }))
                    }
                    className="w-full accent-amber-400"
                  />
                </label>

                <div className="flex flex-wrap gap-3 pt-1 text-xs text-slate-200">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.showHandles}
                      onChange={(e) =>
                        setConfig((prev) => ({ ...prev, showHandles: e.target.checked }))
                      }
                    />
                    <span>{t(locale, "显示好友 @ID", "Show @handles")}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.showSparkles}
                      onChange={(e) =>
                        setConfig((prev) => ({ ...prev, showSparkles: e.target.checked }))
                      }
                    />
                    <span>{t(locale, "飘雪与星光", "Snow & Stars")}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.showWatermark}
                      onChange={(e) =>
                        setConfig((prev) => ({ ...prev, showWatermark: e.target.checked }))
                      }
                    />
                    <span>{t(locale, "底部署名条", "Footer Stamp")}</span>
                  </label>
                </div>
              </div>

              {/* Greeting Text & Presets */}
              <div className="rounded-2xl bg-white/6 border border-white/12 p-4 space-y-2.5">
                <div className="text-xs font-bold text-amber-200">
                  {t(locale, "✍️ 贺卡标题与圣诞祝福语", "✍️ Card Headline & Blessing")}
                </div>
                <input
                  type="text"
                  value={config.title}
                  onChange={(e) => setConfig((prev) => ({ ...prev, title: e.target.value }))}
                  className="w-full rounded-xl bg-black/40 border border-white/15 px-3 py-2 text-xs text-white"
                  placeholder="Merry Christmas 2026"
                />
                <input
                  type="text"
                  value={config.subtitle}
                  onChange={(e) => setConfig((prev) => ({ ...prev, subtitle: e.target.value }))}
                  className="w-full rounded-xl bg-black/40 border border-white/15 px-3 py-2 text-xs text-white"
                  placeholder={t(locale, "写一句圣诞祝福…", "Write a holiday message...")}
                />
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {GREETING_PRESETS.map((preset, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() =>
                        setConfig((prev) => ({
                          ...prev,
                          title: locale === "en" ? preset.enTitle : preset.zhTitle,
                          subtitle: locale === "en" ? preset.enSub : preset.zhSub
                        }))
                      }
                      className="px-2.5 py-1 rounded-lg bg-white/8 hover:bg-white/16 text-[11px] text-amber-100 cursor-pointer"
                    >
                      {locale === "en" ? preset.enTitle : preset.zhTitle}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
