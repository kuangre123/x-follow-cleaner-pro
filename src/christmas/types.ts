export type TreeThemeId = "emerald_gold" | "nordic_frost" | "crimson_cozy";
export type CardAspect = "portrait" | "square";

export interface ChristmasSelfProfile {
  screen_name: string;
  name: string;
  avatar_url: string;
}

export interface ChristmasFriend {
  screen_name: string;
  name: string;
  avatar_url: string;
  score: number;
  interaction_count?: number;
  reason?: string;
  pinned?: boolean;
}

export interface ChristmasCardConfig {
  theme: TreeThemeId;
  aspect: CardAspect;
  title: string;
  subtitle: string;
  showHandles: boolean;
  showWatermark: boolean;
  showSparkles: boolean;
  friendCount: number;
  shuffleSeed: number;
}

export interface ChristmasTreeDataPayload {
  self: ChristmasSelfProfile;
  friends: ChristmasFriend[];
  source?: "live_x" | "extension_mutuals" | "api" | "bookmarklet" | "manual" | "demo";
  scannedAt?: string;
}

export const DEFAULT_CHRISTMAS_CONFIG: ChristmasCardConfig = {
  theme: "emerald_gold",
  aspect: "portrait",
  title: "Merry Christmas 2026",
  subtitle: "2026 圣诞快乐 · 感谢这一年常互动的 X 好朋友们 🎄",
  showHandles: true,
  showWatermark: true,
  showSparkles: true,
  friendCount: 20,
  shuffleSeed: 0
};
