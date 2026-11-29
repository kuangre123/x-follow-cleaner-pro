import type { MergedAccount } from "./types";

export const ROLLING_24H_MS = 24 * 60 * 60 * 1000;

export interface RollingQuotaSnapshot {
  usedLast24h: number;
  dailyCap: number;
  remaining: number;
  exhausted: boolean;
  nextSlotFreeAt: string; // ISO string when the oldest unfollow in the 24h window ages out
}

/**
 * Computes rolling 24-hour unfollow usage from account history.
 * Rolling window prevents the "23:55 + 00:05 double burst" loophole of midnight counters.
 */
export function computeRolling24hQuota(
  accounts: Pick<MergedAccount, "unfollow_status" | "unfollowed_at">[],
  dailyCap: number,
  nowMs = Date.now()
): RollingQuotaSnapshot {
  const safeCap = Math.max(1, Math.min(150, Math.floor(dailyCap || 30)));
  const cutoff = nowMs - ROLLING_24H_MS;

  const recentTimestamps: number[] = [];
  for (const acc of accounts) {
    if (acc.unfollow_status !== "success" && !acc.unfollowed_at) continue;
    const ts = Date.parse(acc.unfollowed_at || "");
    if (Number.isFinite(ts) && ts > cutoff && ts <= nowMs + 60_000) {
      recentTimestamps.push(ts);
    }
  }

  recentTimestamps.sort((a, b) => a - b);
  const usedLast24h = recentTimestamps.length;
  const remaining = Math.max(0, safeCap - usedLast24h);
  const exhausted = remaining <= 0;

  let nextSlotFreeAt = "";
  if (exhausted && recentTimestamps.length > 0) {
    // When enough old entries expire to free at least 1 slot
    const idxToExpire = usedLast24h - safeCap;
    const expireBase = recentTimestamps[Math.max(0, idxToExpire)] ?? recentTimestamps[0];
    nextSlotFreeAt = new Date(expireBase + ROLLING_24H_MS + 30_000).toISOString();
  }

  return {
    usedLast24h,
    dailyCap: safeCap,
    remaining,
    exhausted,
    nextSlotFreeAt
  };
}

/**
 * Generates an asymmetric, non-periodic human-like interval around baseSeconds.
 * Uses sum of two uniform random variables (triangular/pseudo-Gaussian distribution)
 * plus occasional longer tail so consecutive delays never look like a fixed timer.
 */
export function computeHumanizedDelayMs(
  baseSeconds: number,
  enableJitter = true,
  rng: () => number = Math.random
): number {
  const baseMs = Math.max(2000, baseSeconds * 1000);
  if (!enableJitter) return baseMs;

  // Triangular factor in [0.82, 1.88], centered around ~1.35x baseMs
  const tri = (rng() + rng()) / 2; // [0, 1] peaked at 0.5
  const factor = 0.82 + tri * 1.06;
  // Occasional 15% chance of an extra 3-8s micro-distraction
  const extraPause = rng() < 0.15 ? (3000 + rng() * 5000) : 0;
  const msNoise = Math.floor(rng() * 437);

  return Math.round(baseMs * factor + extraPause + msNoise);
}

/**
 * Determines the next randomized item count (5..7) before taking a longer "reading break",
 * and computes a 28..55s pause duration.
 */
export function nextCoffeeBreakThreshold(rng: () => number = Math.random): number {
  return 5 + Math.floor(rng() * 3); // 5, 6, or 7 items
}

export function computeCoffeeBreakMs(rng: () => number = Math.random): number {
  return Math.round(28_000 + rng() * 27_000); // 28s - 55s
}

export type RiskLevel = "low" | "medium" | "high";

export function evaluateSafetyPosture(params: {
  unfollowMethod: "dom_click" | "rest_api";
  intervalSeconds: number;
  dailyCap: number;
  humanJitter: boolean;
}): { level: RiskLevel; label: string; tip: string } {
  if (
    params.dailyCap > 60 ||
    params.intervalSeconds < 5 ||
    (params.unfollowMethod === "rest_api" && !params.humanJitter)
  ) {
    return {
      level: "high",
      label: "激进（易弹验证）",
      tip: "当前单日上限过高或间隔过短，建议切回「拟人 DOM 点击」并将单日上限控制在 35 人以内。"
    };
  }
  if (
    params.unfollowMethod === "dom_click" &&
    params.humanJitter &&
    params.intervalSeconds >= 10 &&
    params.dailyCap <= 40
  ) {
    return {
      level: "low",
      label: "防封护航已开启（极低风险）",
      tip: "已启用原生按钮点击 + 拟人随机停顿 + 24h 熔断阀，请求特征与真人手点一致。"
    };
  }
  return {
    level: "medium",
    label: "均衡稳健",
    tip: "建议开启「拟人 DOM 点击」与「随机抖动休息」以获得最佳防风控效果。"
  };
}
