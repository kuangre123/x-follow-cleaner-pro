import React, { memo, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  Lock,
  Shield,
  ShieldCheck,
  Tag
} from "lucide-react";
import type { ListScope, MergedAccount, ReviewStatus } from "../../shared/types";
import { isMutualForScope, isSuspectedBotFollower } from "../../shared/smart-rules";
import { formatCompactNumber } from "../../shared/utils";

interface AccountCardProps {
  account: MergedAccount;
  scope?: ListScope;
  availableCategories: string[];
  onReviewChange: (accountId: string, nextStatus: ReviewStatus) => void;
  onToggleWhitelist: (accountId: string, nextWhitelisted: boolean) => void;
  onCategoryChange: (accountId: string, nextCategory: string) => void;
}

export const AccountCard = memo(function AccountCard({
  account,
  scope = "following",
  availableCategories,
  onReviewChange,
  onToggleWhitelist,
  onCategoryChange
}: AccountCardProps) {
  const [imgError, setImgError] = useState(false);
  const isFollowers = scope === "followers";
  const isMutual = isMutualForScope(account, scope);
  const suspectedBot = isFollowers && isSuspectedBotFollower(account);
  const isProcessed =
    account.unfollow_status === "success" || Boolean(account.unfollowed_at);

  const borderTone = account.whitelisted
    ? "border-emerald-300 bg-emerald-50/30"
    : account.review_status === "remove"
      ? "border-rose-300 bg-rose-50/35"
      : account.review_status === "keep"
        ? "border-sky-200 bg-sky-50/25"
        : account.review_status === "done"
          ? "border-slate-200 bg-slate-100/60 opacity-75"
          : "border-slate-200 bg-white";

  const initial = (account.name || account.screen_name || "?").slice(0, 1).toUpperCase();

  const categoryOptions =
    account.ai_category && !availableCategories.includes(account.ai_category)
      ? [account.ai_category, ...availableCategories]
      : availableCategories;

  return (
    <article
      className={`cv-auto rounded-2xl border p-4 transition-shadow hover:shadow-sm ${borderTone}`}
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        {/* Left: Avatar + Identity + Bio */}
        <div className="flex items-start gap-3.5 min-w-0 flex-1">
          {account.avatar_url && !imgError ? (
            <img
              src={account.avatar_url}
              alt={account.name}
              loading="lazy"
              onError={() => setImgError(true)}
              className="w-12 h-12 rounded-full object-cover border border-slate-200 shrink-0 bg-slate-100"
            />
          ) : (
            <div className="w-12 h-12 rounded-full bg-gradient-to-br from-slate-800 to-slate-600 text-white font-bold flex items-center justify-center text-base shrink-0">
              {initial}
            </div>
          )}

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <a
                href={account.profile_url}
                target="_blank"
                rel="noreferrer"
                className="font-bold text-slate-900 hover:text-sky-600 truncate max-w-[220px]"
              >
                {account.name || account.screen_name}
              </a>
              {account.is_blue_verified ? (
                <BadgeCheck className="w-4 h-4 text-sky-500 shrink-0" aria-label="已认证" />
              ) : null}
              {account.protected ? (
                <Lock className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-label="锁推保护" />
              ) : null}
              <span className="text-xs text-slate-500 truncate">@{account.screen_name}</span>

              {/* Mutual vs One-way pill */}
              {isMutual ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                  互相关注
                </span>
              ) : (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600">
                  {isFollowers ? "纯粉丝·未回关" : "单向关注"}
                </span>
              )}

              {suspectedBot ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-orange-100 text-orange-800 border border-orange-200">
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  <span>疑似僵尸粉</span>
                </span>
              ) : null}

              {/* Interactive Category Selector Pill */}
              <label
                title={
                  account.ai_reason
                    ? `${account.ai_reason}（点击可手动修改分类）`
                    : "点击可修改领域分类"
                }
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-violet-100 hover:bg-violet-200/80 text-violet-900 border border-violet-200 cursor-pointer transition"
              >
                <Tag className="w-3 h-3 text-violet-600 shrink-0" />
                <select
                  value={account.ai_category || ""}
                  onChange={(e) => onCategoryChange(account.account_id, e.target.value)}
                  aria-label="修改账号领域分类"
                  className="bg-transparent border-0 outline-none cursor-pointer text-[11px] font-semibold text-violet-900 pr-0.5"
                >
                  {!account.ai_category ? <option value="">未分类</option> : null}
                  {categoryOptions.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </label>

              {account.statuses_count === 0 ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
                  0 推文空号
                </span>
              ) : null}
            </div>

            {account.bio ? (
              <p className="text-xs text-slate-600 line-clamp-2 leading-relaxed">
                {account.bio}
              </p>
            ) : (
              <p className="text-xs text-slate-400 italic">暂无个人简介</p>
            )}

            {account.unfollow_error ? (
              <p className="text-[11px] text-rose-600 font-medium">
                上次执行记录：{account.unfollow_error}
              </p>
            ) : null}
          </div>
        </div>

        {/* Middle: Followers / Following / Tweet Count */}
        <div className="flex items-center gap-5 text-xs shrink-0 border-t lg:border-t-0 pt-2.5 lg:pt-0 border-slate-100">
          <div className="min-w-[88px]">
            <div className="text-[11px] text-slate-400">粉丝 / 关注</div>
            <div className="font-bold text-slate-900 mt-0.5">
              {formatCompactNumber(account.followers_count)}
            </div>
            <div className="text-[11px] text-slate-500">
              关注 {formatCompactNumber(account.following_count)}
            </div>
          </div>

          <div className="min-w-[76px]">
            <div className="text-[11px] text-slate-400">总发推数</div>
            <div className="font-bold text-slate-900 mt-0.5">
              {account.statuses_count != null
                ? `${formatCompactNumber(account.statuses_count)} 条`
                : "—"}
            </div>
          </div>
        </div>

        {/* Right: Whitelist Shield + Clear Review Decisions */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isProcessed}
            onClick={() => onToggleWhitelist(account.account_id, !account.whitelisted)}
            title={
              account.whitelisted
                ? "已在永久白名单中（点击移出白名单）"
                : "加入永久白名单（永不误删）"
            }
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
              account.whitelisted
                ? "bg-emerald-600 text-white border-emerald-600 shadow-xs"
                : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
            } disabled:opacity-40`}
          >
            {account.whitelisted ? (
              <>
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>白名单保护中</span>
              </>
            ) : (
              <>
                <Shield className="w-3.5 h-3.5" />
                <span>白名单</span>
              </>
            )}
          </button>

          <div className="inline-flex rounded-xl border border-slate-200 bg-slate-50 p-0.5">
            {(
              [
                ["keep", "保留"],
                ["remove", isFollowers ? "移除粉丝" : "取消关注"],
                ["done", isFollowers ? "已移除" : "已取关"]
              ] as const
            ).map(([val, label]) => {
              const active = account.review_status === val;
              const blockedByWhitelist = account.whitelisted && val === "remove";
              const activeClass =
                val === "keep"
                  ? "bg-sky-600 text-white shadow-xs"
                  : val === "remove"
                    ? "bg-rose-600 text-white shadow-xs"
                    : "bg-slate-700 text-white shadow-xs";

              return (
                <button
                  key={val}
                  type="button"
                  disabled={isProcessed || blockedByWhitelist}
                  title={
                    blockedByWhitelist
                      ? `永久白名单账号不可标记为${isFollowers ? "移除粉丝" : "取消关注"}`
                      : isProcessed
                        ? "已完成处理的历史记录不可修改"
                        : undefined
                  }
                  onClick={() =>
                    onReviewChange(account.account_id, active ? "" : val)
                  }
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    active ? activeClass : "text-slate-600 hover:text-slate-900"
                  } disabled:opacity-35 disabled:cursor-not-allowed`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </article>
  );
});
