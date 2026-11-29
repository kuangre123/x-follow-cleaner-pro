import React, { memo, useState } from "react";
import {
  BadgeCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  Lock,
  Shield,
  ShieldCheck,
  Tag
} from "lucide-react";
import type { MergedAccount, ReviewStatus } from "../../shared/types";
import { formatCompactNumber, formatShortDate } from "../../shared/utils";
import { getProbeKind, getProbeStatusLabel, isAccountChecked } from "../../shared/smart-rules";

interface AccountCardProps {
  account: MergedAccount;
  availableCategories: string[];
  onReviewChange: (accountId: string, nextStatus: ReviewStatus) => void;
  onToggleWhitelist: (accountId: string, nextWhitelisted: boolean) => void;
  onCategoryChange: (accountId: string, nextCategory: string) => void;
}

export const AccountCard = memo(function AccountCard({
  account,
  availableCategories,
  onReviewChange,
  onToggleWhitelist,
  onCategoryChange
}: AccountCardProps) {
  const [imgError, setImgError] = useState(false);
  const checked = isAccountChecked(account);
  const probeKind = getProbeKind(account);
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

  const probeBadgeTone =
    probeKind === "ok"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : probeKind === "empty"
        ? "bg-amber-50 text-amber-700 border-amber-200"
        : probeKind === "pending"
          ? "bg-slate-100 text-slate-600 border-slate-200"
          : "bg-rose-50 text-rose-700 border-rose-200";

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
              {account.followed_by ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                  互相关注
                </span>
              ) : (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600">
                  单向关注
                </span>
              )}

              {/* Interactive Category Selector Pill */}
              <label
                title={account.ai_reason ? `${account.ai_reason}（点击可手动修改分类）` : "点击可修改领域分类"}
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

              {/* Explicit Checked / Unchecked Marker + Probe Result */}
              {checked ? (
                <span
                  title={`已于 ${formatShortDate(account.fetched_at)} 完成检测，后续批次自动跳过不重复请求`}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${probeBadgeTone}`}
                >
                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                  <span>已检测 · {getProbeStatusLabel(account)}</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
                  <Clock className="w-3 h-3 shrink-0" />
                  <span>未检测</span>
                </span>
              )}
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

        {/* Middle: Metrics + Latest Activity */}
        <div className="flex items-center gap-5 text-xs shrink-0 border-t lg:border-t-0 pt-2.5 lg:pt-0 border-slate-100">
          <div className="min-w-[105px]">
            <div className="text-[11px] text-slate-400">最近可见动态</div>
            <div className="font-bold text-slate-900 mt-0.5">
              {account.inactive_days != null
                ? account.inactive_days === 0
                  ? "今天活跃"
                  : `${account.inactive_days.toLocaleString("zh-CN")} 天前`
                : account.data_status === "empty_timeline" || account.statuses_count === 0
                  ? "从未发推 (0 帖)"
                  : "未知"}
            </div>
            <div className="text-[11px] text-slate-500">
              {account.last_post_url ? (
                <a
                  href={account.last_post_url}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-sky-600 inline-flex items-center gap-0.5"
                >
                  <span>{formatShortDate(account.last_post_at)}</span>
                  <ExternalLink className="w-2.5 h-2.5" />
                </a>
              ) : (
                formatShortDate(account.last_post_at)
              )}
            </div>
          </div>

          <div className="min-w-[90px]">
            <div className="text-[11px] text-slate-400">粉丝 / 推文</div>
            <div className="font-bold text-slate-900 mt-0.5">
              {formatCompactNumber(account.followers_count)}
            </div>
            <div className="text-[11px] text-slate-500">
              {account.statuses_count != null
                ? `${formatCompactNumber(account.statuses_count)} 推文`
                : `关注 ${formatCompactNumber(account.following_count)}`}
            </div>
          </div>
        </div>

        {/* Right: Whitelist Shield + Review Decisions */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isProcessed}
            onClick={() => onToggleWhitelist(account.account_id, !account.whitelisted)}
            title={
              account.whitelisted
                ? "已在永久白名单中（点击移出白名单）"
                : "加入永久白名单（防止任何规则或批量操作误取关）"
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
                ["remove", "待取消"],
                ["done", "已处理"]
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
                      ? "永久白名单账号不可标记为待取消"
                      : isProcessed
                        ? "已执行取关的历史记录不可修改"
                        : undefined
                  }
                  onClick={() =>
                    onReviewChange(account.account_id, active ? "" : val)
                  }
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    active
                      ? activeClass
                      : "text-slate-600 hover:text-slate-900"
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
