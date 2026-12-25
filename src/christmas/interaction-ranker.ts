import type { MergedAccount } from "../shared/types";
import type {
  ChristmasFriend,
  ChristmasSelfProfile,
  ChristmasTreeDataPayload
} from "./types";

export function cleanScreenName(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[^A-Za-z0-9_]/g, "")
    .slice(0, 20);
}

export function upgradeXAvatarUrl(url: string, handle = ""): string {
  const clean = String(url || "").trim();
  if (clean) {
    return clean
      .replace(/_normal(\.[a-zA-Z0-9]+)$/i, "_400x400$1")
      .replace(/_bigger(\.[a-zA-Z0-9]+)$/i, "_400x400$1")
      .replace(/_mini(\.[a-zA-Z0-9]+)$/i, "_400x400$1");
  }
  const h = cleanScreenName(handle);
  return h ? `https://unavatar.io/x/${encodeURIComponent(h)}` : "";
}

interface InteractionAccumulator {
  screen_name: string;
  name: string;
  avatar_url: string;
  score: number;
  interactions: number;
  reasons: Set<string>;
}

/**
 * Parses X's internal v2 notifications (all.json / mentions.json) and/or GraphQL
 * user/tweet objects to compute an interaction affinity leaderboard.
 */
export function parseInteractionsFromXPayloads(
  payloads: unknown[],
  selfScreenName = "",
  selfUserId = ""
): ChristmasFriend[] {
  const selfLower = cleanScreenName(selfScreenName).toLowerCase();
  const selfId = String(selfUserId || "").trim();
  const byHandle = new Map<string, InteractionAccumulator>();
  const userById = new Map<string, { screen_name: string; name: string; avatar_url: string }>();

  const registerUser = (
    id: string,
    screenName: string,
    name: string,
    avatarUrl: string
  ) => {
    const clean = cleanScreenName(screenName);
    if (!clean) return;
    if (clean.toLowerCase() === selfLower || (selfId && id && id === selfId)) return;
    const upgraded = upgradeXAvatarUrl(avatarUrl, clean);
    if (id) {
      userById.set(id, {
        screen_name: clean,
        name: name || clean,
        avatar_url: upgraded
      });
    }
    const key = clean.toLowerCase();
    const prev = byHandle.get(key);
    if (!prev) {
      byHandle.set(key, {
        screen_name: clean,
        name: name || clean,
        avatar_url: upgraded,
        score: 0,
        interactions: 0,
        reasons: new Set<string>()
      });
    } else {
      if (!prev.avatar_url && upgraded) prev.avatar_url = upgraded;
      if ((!prev.name || prev.name === prev.screen_name) && name) prev.name = name;
    }
  };

  const addScore = (
    handleOrId: string,
    points: number,
    reason: string,
    isUserId = false
  ) => {
    let entry: InteractionAccumulator | undefined;
    if (isUserId) {
      const u = userById.get(handleOrId);
      if (u) entry = byHandle.get(u.screen_name.toLowerCase());
    } else {
      const clean = cleanScreenName(handleOrId);
      if (!clean || clean.toLowerCase() === selfLower) return;
      const key = clean.toLowerCase();
      entry = byHandle.get(key);
      if (!entry) {
        entry = {
          screen_name: clean,
          name: clean,
          avatar_url: upgradeXAvatarUrl("", clean),
          score: 0,
          interactions: 0,
          reasons: new Set<string>()
        };
        byHandle.set(key, entry);
      }
    }
    if (!entry) return;
    entry.score += points;
    entry.interactions += 1;
    if (reason) entry.reasons.add(reason);
  };

  for (const payload of payloads) {
    if (!payload || typeof payload !== "object") continue;
    const obj = payload as any;

    // 1. Classic X v2 notifications/all.json & mentions.json shape (`globalObjects`)
    const gUsers = obj?.globalObjects?.users;
    if (gUsers && typeof gUsers === "object") {
      for (const [uid, u] of Object.entries<any>(gUsers)) {
        if (!u || typeof u !== "object") continue;
        registerUser(
          String(u.id_str || uid),
          String(u.screen_name || ""),
          String(u.name || ""),
          String(u.profile_image_url_https || "")
        );
      }
    }

    const gTweets = obj?.globalObjects?.tweets;
    if (gTweets && typeof gTweets === "object") {
      for (const tw of Object.values<any>(gTweets)) {
        if (!tw || typeof tw !== "object") continue;
        const authorId = String(tw.user_id_str || tw.user_id || "");
        const replyToHandle = cleanScreenName(tw.in_reply_to_screen_name || "");
        const isSelfAuthor = selfId && authorId === selfId;

        if (isSelfAuthor) {
          if (replyToHandle) addScore(replyToHandle, 4.5, "回复互动");
          const mentions = tw?.entities?.user_mentions;
          if (Array.isArray(mentions)) {
            for (const m of mentions) {
              if (m?.screen_name) addScore(m.screen_name, 3, "提及互动");
            }
          }
        } else if (authorId) {
          const isReply = Boolean(tw.in_reply_to_status_id_str || replyToHandle === selfLower);
          const isQuote = Boolean(tw.is_quote_status);
          addScore(
            authorId,
            isReply ? 4 : isQuote ? 3.5 : 2.5,
            isReply ? "频繁回复" : isQuote ? "引用转发" : "互动提及",
            true
          );
        }
      }
    }

    const gNotifs = obj?.globalObjects?.notifications;
    if (gNotifs && typeof gNotifs === "object") {
      for (const notif of Object.values<any>(gNotifs)) {
        if (!notif || typeof notif !== "object") continue;
        const msgText = String(notif?.message?.text || "").toLowerCase();
        const weight = /repli|回复|回覆|mention|提及/.test(msgText)
          ? 4
          : /repost|retweet|转推|轉發|quote|引用/.test(msgText)
            ? 3
            : /like|喜欢|喜歡/.test(msgText)
              ? 1.8
              : 1.5;
        const label =
          weight >= 4 ? "回复/提及" : weight >= 3 ? "转发支持" : weight >= 1.8 ? "经常点赞" : "活跃互动";

        const userRefs = notif?.template?.aggregateUserActionsV1?.fromUsers;
        if (Array.isArray(userRefs)) {
          for (const ref of userRefs) {
            const refUid = String(ref?.user?.id || "");
            if (refUid) addScore(refUid, weight, label, true);
          }
        }
      }
    }

    // 2. X API v2 / twitterapi.io / Relay GraphQL generic walk fallback
    const walk = (node: any, depth = 0) => {
      if (!node || typeof node !== "object" || depth > 10) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }

      // Detect GraphQL User object
      if (
        (node.rest_id || node.restId) &&
        (node.core?.screen_name || node.legacy?.screen_name || node.screen_name)
      ) {
        const uid = String(node.rest_id || node.restId);
        const sn = String(
          node.core?.screen_name || node.legacy?.screen_name || node.screen_name || ""
        );
        const nm = String(node.core?.name || node.legacy?.name || node.name || sn);
        const av = String(
          node.avatar?.image_url ||
            node.legacy?.profile_image_url_https ||
            node.profile_image_url_https ||
            ""
        );
        registerUser(uid, sn, nm, av);
        addScore(sn, 2, "近期互动");
      }

      // Detect Tweet mention / reply fields in Relay or v2 payloads
      if (typeof node.in_reply_to_screen_name === "string" && node.in_reply_to_screen_name) {
        addScore(node.in_reply_to_screen_name, 4, "回复互动");
      }
      if (Array.isArray(node.user_mentions)) {
        for (const m of node.user_mentions) {
          if (m?.screen_name) addScore(m.screen_name, 2.8, "提及互动");
        }
      }

      for (const val of Object.values(node)) {
        if (val && typeof val === "object") walk(val, depth + 1);
      }
    };

    if (!gUsers && !gTweets && !gNotifs) {
      walk(obj);
    }
  }

  return Array.from(byHandle.values())
    .map((acc) => ({
      screen_name: acc.screen_name,
      name: acc.name || acc.screen_name,
      avatar_url: acc.avatar_url || upgradeXAvatarUrl("", acc.screen_name),
      score: Math.round((acc.score || 1) * 10) / 10,
      interaction_count: Math.max(1, acc.interactions),
      reason: Array.from(acc.reasons).slice(0, 2).join(" · ") || "频繁互动"
    }))
    .sort((a, b) => b.score - a.score || (b.interaction_count || 0) - (a.interaction_count || 0));
}

/**
 * Combines live X interaction signals with locally synced X Follow Cleaner Pro accounts
 * (prioritizing live interactions first, boosting mutual & whitelisted friends, and backfilling up to `limit`).
 */
export function mergeFriendsForChristmasTree(options: {
  liveInteractions?: ChristmasFriend[];
  localAccounts?: Array<
    Pick<
      MergedAccount,
      | "screen_name"
      | "name"
      | "avatar_url"
      | "followed_by"
      | "following"
      | "whitelisted"
      | "is_blue_verified"
      | "followers_count"
      | "inactive_days"
    >
  >;
  selfScreenName?: string;
  limit?: number;
}): ChristmasFriend[] {
  const selfLower = cleanScreenName(options.selfScreenName || "").toLowerCase();
  const limit = Math.max(6, Math.min(24, Number(options.limit || 24)));
  const map = new Map<string, ChristmasFriend>();

  for (const item of options.liveInteractions || []) {
    const clean = cleanScreenName(item.screen_name);
    if (!clean || clean.toLowerCase() === selfLower) continue;
    const key = clean.toLowerCase();
    const prev = map.get(key);
    if (!prev) {
      map.set(key, {
        ...item,
        screen_name: clean,
        name: item.name || clean,
        avatar_url: upgradeXAvatarUrl(item.avatar_url, clean)
      });
    } else {
      prev.score = Math.round((prev.score + item.score) * 10) / 10;
      prev.interaction_count = (prev.interaction_count || 0) + (item.interaction_count || 1);
      if (!prev.avatar_url && item.avatar_url) {
        prev.avatar_url = upgradeXAvatarUrl(item.avatar_url, clean);
      }
    }
  }

  for (const acc of options.localAccounts || []) {
    const clean = cleanScreenName(acc.screen_name);
    if (!clean || clean.toLowerCase() === selfLower) continue;
    const key = clean.toLowerCase();
    const isMutual = Boolean(acc.followed_by);
    const isWhite = Boolean(acc.whitelisted);
    const activeBonus = acc.inactive_days != null && acc.inactive_days <= 30 ? 2 : 0;
    const localScore =
      (isWhite ? 6 : 0) +
      (isMutual ? 4.5 : 0.8) +
      (acc.is_blue_verified ? 0.6 : 0) +
      activeBonus;

    const existing = map.get(key);
    if (existing) {
      // Boost existing live-interacted friend if they're also a mutual/whitelisted friend!
      existing.score = Math.round((existing.score + (isWhite ? 5 : isMutual ? 3 : 0.5)) * 10) / 10;
      if (acc.avatar_url) existing.avatar_url = upgradeXAvatarUrl(acc.avatar_url, clean);
      if (acc.name) existing.name = acc.name;
      if (isWhite && existing.reason && !existing.reason.includes("白名单")) {
        existing.reason = `${existing.reason} · 挚友`;
      }
    } else {
      map.set(key, {
        screen_name: clean,
        name: acc.name || clean,
        avatar_url: upgradeXAvatarUrl(acc.avatar_url, clean),
        score: Math.round(localScore * 10) / 10,
        interaction_count: 0,
        reason: isWhite ? "白名单挚友" : isMutual ? "互关好友" : "关注列表"
      });
    }
  }

  return Array.from(map.values())
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.score - a.score;
    })
    .slice(0, limit);
}

/**
 * UTF-8 safe base64url encoding for passing tree data strictly inside URL hash (#xmas=...)
 * so zero user interaction data ever touches a server!
 */
export function encodeTreeShareHash(payload: ChristmasTreeDataPayload): string {
  const compact = {
    s: [
      cleanScreenName(payload.self.screen_name),
      String(payload.self.name || "").slice(0, 40),
      String(payload.self.avatar_url || "").slice(0, 260)
    ],
    f: payload.friends.slice(0, 24).map((fr) => [
      cleanScreenName(fr.screen_name),
      String(fr.name || "").slice(0, 32),
      String(fr.avatar_url || "").slice(0, 260),
      Math.round((fr.score || 1) * 10) / 10
    ])
  };
  const json = JSON.stringify(compact);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeTreeShareHash(rawHash: string): ChristmasTreeDataPayload | null {
  const match = /(?:^|[#?&])xmas=([A-Za-z0-9_-]+)/.exec(String(rawHash || ""));
  if (!match?.[1]) return null;
  try {
    const padded = match[1].replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const bin = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || !Array.isArray(parsed.s) || !Array.isArray(parsed.f)) return null;
    const selfHandle = cleanScreenName(parsed.s[0] || "me");
    const self: ChristmasSelfProfile = {
      screen_name: selfHandle || "me",
      name: String(parsed.s[1] || selfHandle || "Me"),
      avatar_url: upgradeXAvatarUrl(String(parsed.s[2] || ""), selfHandle)
    };
    const friends: ChristmasFriend[] = parsed.f
      .filter((row: unknown) => Array.isArray(row) && row[0])
      .slice(0, 24)
      .map((row: any[]) => {
        const sn = cleanScreenName(row[0]);
        return {
          screen_name: sn,
          name: String(row[1] || sn),
          avatar_url: upgradeXAvatarUrl(String(row[2] || ""), sn),
          score: Number(row[3]) || 1,
          reason: "频繁互动"
        };
      })
      .filter((f: ChristmasFriend) => Boolean(f.screen_name));

    return {
      self,
      friends,
      source: "bookmarklet",
      scannedAt: new Date().toISOString()
    };
  } catch {
    return null;
  }
}

/**
 * Generates a 1-click free Bookmarklet (runs directly in the user's logged-in x.com tab)
 * that reads their profile & recent X notifications/mentions with ZERO API cost and opens
 * the Christmas Tree Web App pre-populated with their Top 24 frequent friends!
 */
export function buildXChristmasBookmarklet(webAppUrl: string): string {
  const target = webAppUrl.replace(/\/+$/, "").replace(/#.*$/, "");
  const code = `(async()=>{if(!/(^|\\.)(x|twitter)\\.com$/i.test(location.hostname)){alert('请先在已登录的 x.com 页面点击此书签 🎄');return;}const ct0=(document.cookie.match(/ct0=([^;]+)/)||[])[1]||'';const uid=((document.cookie.match(/twid=([^;]+)/)||[])[1]||'').match(/(\\d{5,})/)?.[1]||'';if(!ct0){alert('请先登录你的 X 账号再点击此书签');return;}const h={authorization:'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA','x-csrf-token':ct0,'x-twitter-auth-type':'OAuth2Session','x-twitter-active-user':'yes'};let meHandle='';for(const b of document.querySelectorAll('header button')){const m=/@([A-Za-z0-9_]{1,15})\\b/.exec(b.textContent||'');if(m){meHandle=m[1];break;}}if(!meHandle){const a=document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');meHandle=(a?.getAttribute('href')||'').replace(/^\\//,'').split('/')[0]||'';}let meName=meHandle,meAvatar=(document.querySelector('header button img[src*="profile_images"]')?.getAttribute('src')||'').replace('_normal.','_400x400.');if(meHandle){try{const r=await fetch('https://api.x.com/graphql/3RyYnwu-d2G4Ohnswl82Vw/UserByScreenName?variables='+encodeURIComponent(JSON.stringify({screenName:meHandle,withIdentity:true,__relay_internal__pv__xclientsfeaturesappviewercansendmoneyrelayprovider:false,__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:true})),{credentials:'include',headers:h});if(r.ok){const j=await r.json();const u=j?.data?.user_result_by_screen_name?.result;if(u?.core?.name)meName=u.core.name;if(u?.avatar?.image_url)meAvatar=u.avatar.image_url.replace('_normal.','_400x400.');}}catch{}}const scores=new Map();const add=(sn,nm,av,pts)=>{const c=String(sn||'').replace(/^@/,'').trim();if(!c||c.toLowerCase()===meHandle.toLowerCase())return;const k=c.toLowerCase();const p=scores.get(k)||{sn:c,nm:nm||c,av:(av||'').replace('_normal.','_400x400.'),sc:0};p.sc+=pts;if(av&&!p.av)p.av=av.replace('_normal.','_400x400.');if(nm&&p.nm===p.sn)p.nm=nm;scores.set(k,p);};const eps=['https://x.com/i/api/2/notifications/all.json?count=100&include_entities=1','https://x.com/i/api/2/notifications/mentions.json?count=80&include_entities=1'];for(const ep of eps){try{const r=await fetch(ep,{credentials:'include',headers:h});if(!r.ok)continue;const j=await r.json();const us=j?.globalObjects?.users||{};const ts=j?.globalObjects?.tweets||{};const ns=j?.globalObjects?.notifications||{};for(const t of Object.values(ts)){const u=us[t.user_id_str];if(u&&String(u.id_str)!==uid)add(u.screen_name,u.name,u.profile_image_url_https,t.in_reply_to_status_id_str?4:3);}for(const n of Object.values(ns)){const refs=n?.template?.aggregateUserActionsV1?.fromUsers||[];for(const rf of refs){const u=us[rf?.user?.id];if(u&&String(u.id_str)!==uid)add(u.screen_name,u.name,u.profile_image_url_https,2);}}for(const u of Object.values(us)){if(String(u.id_str)!==uid)add(u.screen_name,u.name,u.profile_image_url_https,0.5);}}catch{}}if(scores.size<6){for(const a of document.querySelectorAll('article a[href^="/"]')){const m=/^\\/([A-Za-z0-9_]{1,15})$/.exec(a.getAttribute('href')||'');if(m&&!/^(home|explore|notifications|messages|search|i|settings|compose)$/i.test(m[1]))add(m[1],m[1],'',1);}}const top=[...scores.values()].sort((a,b)=>b.sc-a.sc).slice(0,24);const pack={s:[meHandle||'my_x',meName||meHandle||'Me',meAvatar],f:top.map(x=>[x.sn,x.nm,x.av,Math.round(x.sc*10)/10])};const bytes=new TextEncoder().encode(JSON.stringify(pack));let bin='';bytes.forEach(b=>bin+=String.fromCharCode(b));const hash=btoa(bin).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');window.open(${JSON.stringify(target)}+'/#xmas='+hash,'_blank');})();`;
  return `javascript:${encodeURIComponent(code)}`;
}

export function buildDemoChristmasData(): ChristmasTreeDataPayload {
  const demoHandles: Array<[string, string, number, string]> = [
    ["elonmusk", "Elon Musk", 48, "频繁互动"],
    ["sama", "Sam Altman", 42, "频繁回复"],
    ["karpathy", "Andrej Karpathy", 39, "AI 讨论"],
    ["ylecun", "Yann LeCun", 34, "观点交流"],
    ["demishassabis", "Demis Hassabis", 31, "引用转发"],
    ["gdb", "Greg Brockman", 29, "技术讨论"],
    ["OfficialLoganK", "Logan Kilpatrick", 27, "频繁点赞"],
    ["rauchg", "Guillermo Rauch", 25, "开发交流"],
    ["dan_abramov", "Dan Abramov", 23, "前端社区"],
    ["levelsio", "Pieter Levels", 22, "独立开发"],
    ["paulg", "Paul Graham", 20, "创业思考"],
    ["naval", "Naval", 19, "深度转发"],
    ["vitalikbuterin", "Vitalik.eth", 18, "Web3 讨论"],
    ["balajis", "Balaji", 16, "行业观察"],
    ["swyx", "swyx", 15, "AI Engineer"],
    ["emollick", "Ethan Mollick", 14, "论文分享"],
    ["simonw", "Simon Willison", 13, "开源交流"],
    ["steipete", "Peter Steinberger", 12, "Mac/AI 工具"],
    ["t3dotgg", "Theo", 11, "代码评审"],
    ["shadcn", "shadcn", 10, "UI 设计"],
    ["antfu7", "Anthony Fu", 9, "开源挚友"],
    ["youyuxi", "Evan You", 8, "互关好友"]
  ];

  return {
    self: {
      screen_name: "CrazyAIAgent",
      name: "狂热AI · CrazyAIAgent",
      avatar_url: upgradeXAvatarUrl("", "CrazyAIAgent")
    },
    friends: demoHandles.map(([sn, nm, sc, reason]) => ({
      screen_name: sn,
      name: nm,
      avatar_url: upgradeXAvatarUrl("", sn),
      score: sc,
      interaction_count: Math.max(2, Math.round(sc / 3)),
      reason
    })),
    source: "demo",
    scannedAt: new Date().toISOString()
  };
}
