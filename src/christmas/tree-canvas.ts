import type {
  CardAspect,
  ChristmasCardConfig,
  ChristmasFriend,
  ChristmasSelfProfile,
  TreeThemeId
} from "./types";

export interface OrnamentHitBox {
  index: number; // -1 for self, 0..N-1 for friend
  x: number;
  y: number;
  r: number;
  screen_name: string;
}

interface ThemePalette {
  bgTop: string;
  bgMid: string;
  bgBottom: string;
  aura: string;
  pineDark: string;
  pineMid: string;
  pineLight: string;
  pineFrost: string;
  goldLight: string;
  goldMid: string;
  goldDark: string;
  accentRings: string[];
  garlandColor: string;
  bulbColors: string[];
  snowTint: string;
  titleColor: string;
  subtitleColor: string;
  ribbonBg: string;
  ribbonBorder: string;
  ribbonText: string;
}

export const TREE_THEMES: Record<
  TreeThemeId,
  { id: TreeThemeId; labelZh: string; labelEn: string; preview: string; palette: ThemePalette }
> = {
  emerald_gold: {
    id: "emerald_gold",
    labelZh: "暖金松夜",
    labelEn: "Pine & Gold",
    preview: "linear-gradient(135deg,#071a14,#134e3a,#d4af37)",
    palette: {
      bgTop: "#05110e",
      bgMid: "#0c251d",
      bgBottom: "#040b09",
      aura: "rgba(251, 211, 122, 0.22)",
      pineDark: "#0b2e21",
      pineMid: "#134733",
      pineLight: "#1e6347",
      pineFrost: "rgba(220, 247, 236, 0.16)",
      goldLight: "#fff3c4",
      goldMid: "#f3c969",
      goldDark: "#b37b1d",
      accentRings: ["#f5cb69", "#ef5350", "#38bdf8", "#f472b6", "#34d399", "#fbbf24"],
      garlandColor: "rgba(252, 218, 127, 0.52)",
      bulbColors: ["#fff5cc", "#ffd166", "#ff6b6b", "#7dd3fc", "#fef08a"],
      snowTint: "rgba(255, 255, 255, 0.9)",
      titleColor: "#fff4d2",
      subtitleColor: "rgba(235, 245, 240, 0.86)",
      ribbonBg: "#8f1d24",
      ribbonBorder: "#f5cb69",
      ribbonText: "#fff9e6"
    }
  },
  nordic_frost: {
    id: "nordic_frost",
    labelZh: "北欧雪夜",
    labelEn: "Nordic Frost",
    preview: "linear-gradient(135deg,#071429,#153c6b,#93c5fd)",
    palette: {
      bgTop: "#050d1e",
      bgMid: "#0f2747",
      bgBottom: "#061124",
      aura: "rgba(147, 197, 253, 0.25)",
      pineDark: "#0f2e3b",
      pineMid: "#18485a",
      pineLight: "#276a80",
      pineFrost: "rgba(224, 242, 254, 0.34)",
      goldLight: "#f0f9ff",
      goldMid: "#bae6fd",
      goldDark: "#38bdf8",
      accentRings: ["#bae6fd", "#fde68a", "#c4b5fd", "#67e8f9", "#f9a8d4", "#e2e8f0"],
      garlandColor: "rgba(186, 230, 253, 0.56)",
      bulbColors: ["#ffffff", "#bae6fd", "#fde68a", "#c4b5fd", "#7dd3fc"],
      snowTint: "rgba(240, 249, 255, 0.95)",
      titleColor: "#f0f9ff",
      subtitleColor: "rgba(224, 242, 254, 0.88)",
      ribbonBg: "#1d4ed8",
      ribbonBorder: "#bae6fd",
      ribbonText: "#f8fafc"
    }
  },
  crimson_cozy: {
    id: "crimson_cozy",
    labelZh: "圣诞暖炉",
    labelEn: "Crimson Cozy",
    preview: "linear-gradient(135deg,#2a0810,#5c1121,#f5cb69)",
    palette: {
      bgTop: "#1c050a",
      bgMid: "#3b0c17",
      bgBottom: "#140307",
      aura: "rgba(253, 186, 116, 0.25)",
      pineDark: "#0e2b1d",
      pineMid: "#16432d",
      pineLight: "#215c3f",
      pineFrost: "rgba(255, 241, 220, 0.16)",
      goldLight: "#fff4cc",
      goldMid: "#f6c453",
      goldDark: "#b46914",
      accentRings: ["#f6c453", "#fb7185", "#fde68a", "#34d399", "#fca5a5", "#fbbf24"],
      garlandColor: "rgba(253, 211, 116, 0.58)",
      bulbColors: ["#fff7d6", "#fbbf24", "#fb7185", "#fde047", "#fed7aa"],
      snowTint: "rgba(255, 247, 237, 0.9)",
      titleColor: "#fff3d6",
      subtitleColor: "rgba(255, 232, 224, 0.88)",
      ribbonBg: "#991b1b",
      ribbonBorder: "#fde047",
      ribbonText: "#fffbeb"
    }
  }
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface TreeSlot {
  nx: number; // offset from 0.5 * W
  ny: number; // 0..1 of H
  rScale: number;
  tier: 1 | 2 | 3;
}

// 24 non-overlapping ornament slots arranged organically across the pine boughs around YOU at center!
const ALL_TREE_SLOTS: TreeSlot[] = [
  // Row 1 — Crown flanking star (Top 1-2 closest)
  { nx: -0.072, ny: 0.268, rScale: 1.06, tier: 1 },
  { nx: 0.072, ny: 0.268, rScale: 1.06, tier: 1 },
  // Row 2 — Upper boughs arching right over YOU (Ranks 3-5)
  { nx: 0.0, ny: 0.348, rScale: 1.08, tier: 1 },
  { nx: -0.148, ny: 0.362, rScale: 1.04, tier: 1 },
  { nx: 0.148, ny: 0.362, rScale: 1.04, tier: 1 },
  // Row 3 — Hugging YOU directly on left & right (Ranks 6-9)
  { nx: -0.212, ny: 0.456, rScale: 1.03, tier: 1 },
  { nx: 0.212, ny: 0.456, rScale: 1.03, tier: 2 },
  { nx: -0.248, ny: 0.556, rScale: 1.0, tier: 2 },
  { nx: 0.248, ny: 0.556, rScale: 1.0, tier: 2 },
  // Row 4 — Graceful arc right beneath your nameplate ribbon (Ranks 10-14)
  { nx: 0.0, ny: 0.665, rScale: 0.96, tier: 2 },
  { nx: -0.148, ny: 0.658, rScale: 0.96, tier: 2 },
  { nx: 0.148, ny: 0.658, rScale: 0.96, tier: 2 },
  { nx: -0.296, ny: 0.648, rScale: 0.94, tier: 2 },
  { nx: 0.296, ny: 0.648, rScale: 0.94, tier: 2 },
  // Row 5 — Wide lush lower skirt (Ranks 15-20)
  { nx: -0.070, ny: 0.755, rScale: 0.88, tier: 3 },
  { nx: 0.070, ny: 0.755, rScale: 0.88, tier: 3 },
  { nx: -0.208, ny: 0.748, rScale: 0.88, tier: 3 },
  { nx: 0.208, ny: 0.748, rScale: 0.88, tier: 3 },
  { nx: -0.344, ny: 0.738, rScale: 0.85, tier: 3 },
  { nx: 0.344, ny: 0.738, rScale: 0.85, tier: 3 },
  // Row 6 — Base boughs above gifts (Ranks 21-24)
  { nx: -0.105, ny: 0.832, rScale: 0.82, tier: 3 },
  { nx: 0.105, ny: 0.832, rScale: 0.82, tier: 3 },
  { nx: -0.268, ny: 0.824, rScale: 0.82, tier: 3 },
  { nx: 0.268, ny: 0.824, rScale: 0.82, tier: 3 }
];

const avatarImageCache = new Map<string, Promise<HTMLImageElement | null>>();

function loadSingleImage(url: string, timeoutMs = 6000): Promise<HTMLImageElement | null> {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    let settled = false;
    const done = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => done(null), timeoutMs);
    img.onload = () => done(img.naturalWidth > 0 ? img : null);
    img.onerror = () => done(null);
    img.src = url;
  });
}

export function loadAvatarWithFallback(
  primaryUrl: string,
  screenName: string,
  avatarProxyBase?: string
): Promise<HTMLImageElement | null> {
  const cleanUrl = String(primaryUrl || "").trim();
  const handle = String(screenName || "").replace(/^@/, "").trim();
  const cacheKey = `${cleanUrl}|${handle}|${avatarProxyBase || ""}`;
  const cached = avatarImageCache.get(cacheKey);
  if (cached) return cached;

  const promise = (async () => {
    const candidates: string[] = [];
    if (cleanUrl.startsWith("data:")) {
      candidates.push(cleanUrl);
    } else {
      if (avatarProxyBase && cleanUrl) {
        candidates.push(`${avatarProxyBase}?url=${encodeURIComponent(cleanUrl)}&handle=${encodeURIComponent(handle)}`);
      }
      if (cleanUrl) candidates.push(cleanUrl);
      if (avatarProxyBase && handle) {
        candidates.push(`${avatarProxyBase}?handle=${encodeURIComponent(handle)}`);
      }
      if (handle) {
        candidates.push(`https://unavatar.io/x/${encodeURIComponent(handle)}`);
      }
    }

    for (const candidate of candidates) {
      const img = await loadSingleImage(candidate, 5500);
      if (img) return img;
    }
    return null;
  })();

  avatarImageCache.set(cacheKey, promise);
  return promise;
}

function hashColor(str: string): [string, string] {
  const palettes: Array<[string, string]> = [
    ["#0ea5e9", "#1d4ed8"],
    ["#10b981", "#047857"],
    ["#f59e0b", "#b45309"],
    ["#ec4899", "#be185d"],
    ["#8b5cf6", "#5b21b6"],
    ["#ef4444", "#991b1b"],
    ["#14b8a6", "#0f766e"],
    ["#6366f1", "#3730a3"]
  ];
  let h = 0;
  for (let i = 0; i < str.length; i += 1) {
    h = (h * 31 + str.charCodeAt(i)) >>> 0;
  }
  return palettes[h % palettes.length];
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function drawEightPointStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number
) {
  ctx.beginPath();
  for (let i = 0; i < 16; i += 1) {
    const angle = (i * Math.PI) / 8 - Math.PI / 2;
    const rad = i % 2 === 0 ? outerR : i % 4 === 1 || i % 4 === 3 ? innerR : outerR * 0.68;
    const px = cx + Math.cos(angle) * rad;
    const py = cy + Math.sin(angle) * rad;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function drawPineTier(
  ctx: CanvasRenderingContext2D,
  cx: number,
  topY: number,
  bottomY: number,
  topHalfW: number,
  bottomHalfW: number,
  scallops: number,
  p: ThemePalette
) {
  // Subtle underside shadow
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cx - topHalfW, topY);
  ctx.quadraticCurveTo(cx - (topHalfW + bottomHalfW) * 0.45, (topY + bottomY) * 0.56, cx - bottomHalfW, bottomY);
  const segW = (bottomHalfW * 2) / scallops;
  for (let i = 0; i < scallops; i += 1) {
    const x1 = cx - bottomHalfW + i * segW;
    const xMid = x1 + segW * 0.5;
    const x2 = x1 + segW;
    const sag = Math.sin(((i + 0.5) / scallops) * Math.PI) * 18 + 8;
    ctx.quadraticCurveTo(xMid, bottomY + sag, x2, bottomY);
  }
  ctx.quadraticCurveTo(cx + (topHalfW + bottomHalfW) * 0.45, (topY + bottomY) * 0.56, cx + topHalfW, topY);
  ctx.closePath();

  const grad = ctx.createLinearGradient(cx, topY, cx, bottomY + 18);
  grad.addColorStop(0, p.pineLight);
  grad.addColorStop(0.55, p.pineMid);
  grad.addColorStop(1, p.pineDark);
  ctx.fillStyle = grad;
  ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
  ctx.shadowBlur = 22;
  ctx.shadowOffsetY = 10;
  ctx.fill();

  // Frost rim highlight on lower scallop edge
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = p.pineFrost;
  ctx.stroke();
  ctx.restore();
}

function drawGiftBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  boxColor: string,
  ribbonColor: string
) {
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.4)";
  ctx.shadowBlur = 12;
  ctx.shadowOffsetY = 6;

  // Box body
  drawRoundedRect(ctx, x, y, w, h, 7);
  ctx.fillStyle = boxColor;
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  // Lid
  drawRoundedRect(ctx, x - 3, y - 6, w + 6, 13, 4);
  ctx.fillStyle = boxColor;
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.12)";
  ctx.fill();

  // Vertical + horizontal ribbons
  ctx.fillStyle = ribbonColor;
  ctx.fillRect(x + w / 2 - 5, y - 6, 10, h + 6);
  ctx.fillRect(x, y + h * 0.45, w, 8);

  // Cute bow loops
  ctx.strokeStyle = ribbonColor;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.ellipse(x + w / 2 - 9, y - 10, 9, 5, -0.35, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(x + w / 2 + 9, y - 10, 9, 5, 0.35, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawAvatarOrMonogram(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement | null,
  cx: number,
  cy: number,
  r: number,
  displayName: string,
  screenName: string
) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();

  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    // Center-crop square cover
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = (img.naturalWidth - side) / 2;
    const sy = (img.naturalHeight - side) / 2;
    ctx.drawImage(img, sx, sy, side, side, cx - r, cy - r, r * 2, r * 2);
  } else {
    const [c1, c2] = hashColor(screenName || displayName || "x");
    const g = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
    g.addColorStop(0, c1);
    g.addColorStop(1, c2);
    ctx.fillStyle = g;
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

    const initial = (displayName || screenName || "X").trim().charAt(0).toUpperCase();
    ctx.fillStyle = "#ffffff";
    ctx.font = `800 ${Math.round(r * 0.92)}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initial, cx, cy + r * 0.04);
  }

  // Glossy glass-ornament specular highlight arc
  const gloss = ctx.createRadialGradient(
    cx - r * 0.36,
    cy - r * 0.38,
    r * 0.05,
    cx - r * 0.25,
    cy - r * 0.25,
    r * 0.95
  );
  gloss.addColorStop(0, "rgba(255, 255, 255, 0.36)");
  gloss.addColorStop(0.38, "rgba(255, 255, 255, 0.06)");
  gloss.addColorStop(1, "rgba(0, 0, 0, 0.14)");
  ctx.fillStyle = gloss;
  ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

  ctx.restore();
}

export function getCanvasDimensions(aspect: CardAspect): { width: number; height: number } {
  return aspect === "square"
    ? { width: 1200, height: 1200 }
    : { width: 1080, height: 1350 };
}

function selectSlotsForCount(count: number, shuffleSeed: number): TreeSlot[] {
  const safeCount = Math.max(0, Math.min(ALL_TREE_SLOTS.length, count));
  const picked = ALL_TREE_SLOTS.slice(0, safeCount);
  if (shuffleSeed <= 0 || picked.length <= 5) return picked;

  // Keep Top 3 closest friends in the upper crown, shuffle outer positions deterministically
  const head = picked.slice(0, 3);
  const rest = picked.slice(3);
  const rng = mulberry32(shuffleSeed * 9973 + 17);
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...head, ...rest];
}

export async function renderChristmasTreeCard(
  canvas: HTMLCanvasElement,
  self: ChristmasSelfProfile,
  friends: ChristmasFriend[],
  config: ChristmasCardConfig,
  options: { avatarProxyBase?: string; selectedIndex?: number | null } = {}
): Promise<OrnamentHitBox[]> {
  const { width: W, height: H } = getCanvasDimensions(config.aspect);
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return [];

  const theme = TREE_THEMES[config.theme] || TREE_THEMES.emerald_gold;
  const p = theme.palette;
  const visibleFriends = friends.slice(0, Math.min(24, Math.max(1, config.friendCount)));
  const slots = selectSlotsForCount(visibleFriends.length, config.shuffleSeed);

  // Preload all avatars in parallel
  const [selfImg, ...friendImgs] = await Promise.all([
    loadAvatarWithFallback(self.avatar_url, self.screen_name, options.avatarProxyBase),
    ...visibleFriends.map((f) =>
      loadAvatarWithFallback(f.avatar_url, f.screen_name, options.avatarProxyBase)
    )
  ]);

  const rng = mulberry32(20261225);
  const cx = W * 0.5;
  const hitBoxes: OrnamentHitBox[] = [];

  // 1. Rich Night Sky Gradient Background
  const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
  bgGrad.addColorStop(0, p.bgTop);
  bgGrad.addColorStop(0.52, p.bgMid);
  bgGrad.addColorStop(1, p.bgBottom);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Warm radiant halo behind the Christmas Tree
  const treeGlow = ctx.createRadialGradient(cx, H * 0.50, 40, cx, H * 0.52, W * 0.56);
  treeGlow.addColorStop(0, p.aura);
  treeGlow.addColorStop(0.6, "rgba(255,255,255,0.03)");
  treeGlow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = treeGlow;
  ctx.fillRect(0, 0, W, H);

  // Background stars & soft bokeh orbs
  if (config.showSparkles) {
    for (let i = 0; i < 65; i += 1) {
      const sx = rng() * W;
      const sy = rng() * H * 0.85;
      const sr = 0.8 + rng() * 2.1;
      ctx.beginPath();
      ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, 248, 220, ${(0.22 + rng() * 0.55).toFixed(2)})`;
      ctx.fill();
    }
    for (let i = 0; i < 16; i += 1) {
      const bx = rng() * W;
      const by = rng() * H * 0.82;
      const br = 24 + rng() * 54;
      const bg = ctx.createRadialGradient(bx, by, 2, bx, by, br);
      bg.addColorStop(0, "rgba(253, 224, 130, 0.09)");
      bg.addColorStop(1, "rgba(253, 224, 130, 0)");
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Subtle decorative fine gold card frame border
  ctx.save();
  drawRoundedRect(ctx, 22, 22, W - 44, H - 44, 28);
  ctx.strokeStyle = "rgba(245, 203, 105, 0.24)";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  // 2. Snowy Ground Drifts at Base
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(0, H * 0.885);
  ctx.quadraticCurveTo(W * 0.26, H * 0.842, W * 0.52, H * 0.875);
  ctx.quadraticCurveTo(W * 0.78, H * 0.905, W, H * 0.858);
  ctx.lineTo(W, H);
  ctx.lineTo(0, H);
  ctx.closePath();
  const snowGrad = ctx.createLinearGradient(0, H * 0.84, 0, H);
  snowGrad.addColorStop(0, "rgba(241, 245, 249, 0.16)");
  snowGrad.addColorStop(1, "rgba(241, 245, 249, 0.04)");
  ctx.fillStyle = snowGrad;
  ctx.fill();
  ctx.restore();

  // 3. Wooden Tree Trunk
  const trunkW = W * 0.072;
  const trunkH = H * 0.088;
  const trunkY = H * 0.832;
  const trunkGrad = ctx.createLinearGradient(cx - trunkW / 2, trunkY, cx + trunkW / 2, trunkY);
  trunkGrad.addColorStop(0, "#3b1d0c");
  trunkGrad.addColorStop(0.5, "#613318");
  trunkGrad.addColorStop(1, "#2b1408");
  drawRoundedRect(ctx, cx - trunkW / 2, trunkY, trunkW, trunkH, 8);
  ctx.fillStyle = trunkGrad;
  ctx.fill();

  // 4. Layered Lush Evergreen Pine Tree Silhouette (bottom to top so upper tiers overlap naturally!)
  const tiers: Array<[number, number, number, number, number]> = [
    [H * 0.69, H * 0.862, W * 0.17, W * 0.435, 9],
    [H * 0.57, H * 0.768, W * 0.14, W * 0.395, 8],
    [H * 0.45, H * 0.652, W * 0.10, W * 0.335, 7],
    [H * 0.34, H * 0.530, W * 0.065, W * 0.265, 6],
    [H * 0.24, H * 0.408, W * 0.032, W * 0.195, 5],
    [H * 0.168, H * 0.296, 0, W * 0.125, 4]
  ];
  for (const [topY, botY, topHW, botHW, scallops] of tiers) {
    drawPineTier(ctx, cx, topY, botY, topHW, botHW, scallops, p);
  }

  // 5. Sweeping Golden Fairy Light Garlands & Mini Accent Baubles across Tree Tiers
  const garlandRows = [
    { y: H * 0.29, hw: W * 0.12, sag: 24, bulbs: 7 },
    { y: H * 0.40, hw: W * 0.19, sag: 34, bulbs: 10 },
    { y: H * 0.52, hw: W * 0.26, sag: 40, bulbs: 12 },
    { y: H * 0.64, hw: W * 0.325, sag: 46, bulbs: 15 },
    { y: H * 0.75, hw: W * 0.385, sag: 52, bulbs: 18 },
    { y: H * 0.84, hw: W * 0.415, sag: 34, bulbs: 16 }
  ];

  for (let gi = 0; gi < garlandRows.length; gi += 1) {
    const g = garlandRows[gi];
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx - g.hw, g.y - 6);
    ctx.quadraticCurveTo(cx, g.y + g.sag, cx + g.hw, g.y - 6);
    ctx.strokeStyle = p.garlandColor;
    ctx.lineWidth = 2.6;
    ctx.stroke();

    for (let bi = 0; bi <= g.bulbs; bi += 1) {
      const t = bi / g.bulbs;
      const bx = (1 - t) * (1 - t) * (cx - g.hw) + 2 * (1 - t) * t * cx + t * t * (cx + g.hw);
      const by =
        (1 - t) * (1 - t) * (g.y - 6) +
        2 * (1 - t) * t * (g.y + g.sag) +
        t * t * (g.y - 6);
      const color = p.bulbColors[(bi + gi * 2) % p.bulbColors.length];
      ctx.beginPath();
      ctx.arc(bx, by, 4.4, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = 16;
      ctx.fill();
    }
    ctx.restore();
  }

  // Cute decorative mini solid ornaments nestled among the pine needles
  for (let mi = 0; mi < 26; mi += 1) {
    const ny = 0.24 + rng() * 0.59;
    const progress = (ny - 0.17) / 0.69;
    const maxHW = (0.07 + progress * 0.33) * W;
    const ox = cx + (rng() * 2 - 1) * maxHW * 0.86;
    const oy = ny * H;
    const or = 5.5 + rng() * 4.5;
    const color = p.accentRings[mi % p.accentRings.length];
    ctx.save();
    ctx.beginPath();
    ctx.arc(ox, oy, or, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.72;
    ctx.shadowColor = color;
    ctx.shadowBlur = 8;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(ox - or * 0.3, oy - or * 0.3, or * 0.28, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255,255,255,0.7)";
    ctx.fill();
    ctx.restore();
  }

  // 6. Wrapped Holiday Gift Boxes at the Base of the Tree
  const baseGiftY = H * 0.875;
  drawGiftBox(ctx, cx - W * 0.23, baseGiftY - 22, 68, 52, "#b91c1c", "#fbbf24");
  drawGiftBox(ctx, cx - W * 0.145, baseGiftY - 8, 52, 42, "#0f766e", "#fde68a");
  drawGiftBox(ctx, cx + W * 0.095, baseGiftY - 12, 58, 46, "#1d4ed8", "#f5cb69");
  drawGiftBox(ctx, cx + W * 0.168, baseGiftY - 26, 72, 56, "#991b1b", "#fff3c4");

  // 7. Radiant Golden Star Topper
  const starY = H * 0.158;
  ctx.save();
  const starHalo = ctx.createRadialGradient(cx, starY, 6, cx, starY, 76);
  starHalo.addColorStop(0, "rgba(255, 245, 196, 0.88)");
  starHalo.addColorStop(0.45, "rgba(243, 201, 105, 0.32)");
  starHalo.addColorStop(1, "rgba(243, 201, 105, 0)");
  ctx.fillStyle = starHalo;
  ctx.beginPath();
  ctx.arc(cx, starY, 76, 0, Math.PI * 2);
  ctx.fill();

  drawEightPointStar(ctx, cx, starY, 40, 15);
  const starGrad = ctx.createRadialGradient(cx, starY, 4, cx, starY, 40);
  starGrad.addColorStop(0, "#ffffff");
  starGrad.addColorStop(0.45, p.goldLight);
  starGrad.addColorStop(1, p.goldMid);
  ctx.fillStyle = starGrad;
  ctx.shadowColor = p.goldMid;
  ctx.shadowBlur = 24;
  ctx.fill();
  ctx.restore();

  // 8. Friend Avatar Ornaments ("长在圣诞树上")
  const baseOrnamentR = config.aspect === "square" ? 39 : 41;
  for (let i = 0; i < visibleFriends.length; i += 1) {
    const friend = visibleFriends[i];
    const slot = slots[i];
    if (!slot) continue;
    const fx = cx + slot.nx * W;
    const fy = slot.ny * H;
    const fr = Math.round(baseOrnamentR * slot.rScale);
    const ringColor = slot.tier === 1 ? p.goldMid : p.accentRings[i % p.accentRings.length];
    const isSelected = options.selectedIndex === i;

    ctx.save();
    // Little gold ornament hanger wire + fluted cap attaching ornament to pine branch
    ctx.strokeStyle = p.goldLight;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(fx, fy - fr - 9, 5.5, Math.PI * 0.9, Math.PI * 2.1);
    ctx.stroke();

    drawRoundedRect(ctx, fx - 8, fy - fr - 6, 16, 9, 3);
    ctx.fillStyle = p.goldMid;
    ctx.fill();
    ctx.strokeStyle = p.goldDark;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Soft glow behind top-tier or selected ornaments
    ctx.beginPath();
    ctx.arc(fx, fy, fr + (isSelected ? 7 : 4.5), 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? "#ffffff" : ringColor;
    ctx.shadowColor = isSelected ? "#38bdf8" : slot.tier === 1 ? p.goldMid : "rgba(0,0,0,0.55)";
    ctx.shadowBlur = isSelected ? 24 : slot.tier === 1 ? 18 : 12;
    ctx.fill();
    ctx.restore();

    // Inner dark backing & avatar
    ctx.beginPath();
    ctx.arc(fx, fy, fr, 0, Math.PI * 2);
    ctx.fillStyle = "#0f172a";
    ctx.fill();

    drawAvatarOrMonogram(ctx, friendImgs[i] || null, fx, fy, fr - 1, friend.name, friend.screen_name);

    // Metallic rim highlight stroke
    ctx.beginPath();
    ctx.arc(fx, fy, fr + 2, 0, Math.PI * 2);
    ctx.strokeStyle = isSelected ? "#38bdf8" : ringColor;
    ctx.lineWidth = slot.tier === 1 ? 3.5 : 2.8;
    ctx.stroke();

    // Optional frosted @handle micro-pill
    if (config.showHandles) {
      const label = `@${friend.screen_name.slice(0, 12)}`;
      ctx.save();
      ctx.font = `700 ${slot.tier === 3 ? 13 : 14}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      const tw = ctx.measureText(label).width;
      const pw = Math.min(fr * 2.55, tw + 14);
      const ph = 20;
      const px = fx - pw / 2;
      const py = fy + fr - 7;
      drawRoundedRect(ctx, px, py, pw, ph, 10);
      ctx.fillStyle = "rgba(7, 17, 15, 0.84)";
      ctx.fill();
      ctx.strokeStyle = "rgba(245, 203, 105, 0.48)";
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = "#f8fafc";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, fx, py + ph / 2 + 0.5, pw - 8);
      ctx.restore();
    }

    hitBoxes.push({
      index: i,
      x: fx,
      y: fy,
      r: fr + 4,
      screen_name: friend.screen_name
    });
  }

  // 9. CENTERPIECE HERO MEDALLION — YOU RIGHT IN THE HEART OF THE CHRISTMAS TREE!
  const selfY = H * 0.506;
  const selfR = config.aspect === "square" ? 75 : 79;

  ctx.save();
  // Radiant golden spotlight behind YOU
  const selfAura = ctx.createRadialGradient(cx, selfY, selfR * 0.7, cx, selfY, selfR * 1.9);
  selfAura.addColorStop(0, "rgba(255, 236, 165, 0.65)");
  selfAura.addColorStop(0.55, "rgba(243, 201, 105, 0.18)");
  selfAura.addColorStop(1, "rgba(243, 201, 105, 0)");
  ctx.fillStyle = selfAura;
  ctx.beginPath();
  ctx.arc(cx, selfY, selfR * 1.9, 0, Math.PI * 2);
  ctx.fill();

  // Ornament hanger crown + festive holly leaves & berries atop your medallion
  drawRoundedRect(ctx, cx - 14, selfY - selfR - 14, 28, 15, 5);
  ctx.fillStyle = p.goldMid;
  ctx.fill();
  // Holly leaves
  ctx.fillStyle = "#16a34a";
  ctx.beginPath();
  ctx.ellipse(cx - 22, selfY - selfR - 6, 17, 8, -0.45, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(cx + 22, selfY - selfR - 6, 17, 8, 0.45, 0, Math.PI * 2);
  ctx.fill();
  // Red holly berries
  for (const [bx, by] of [
    [cx - 6, selfY - selfR - 3],
    [cx + 6, selfY - selfR - 3],
    [cx, selfY - selfR - 10]
  ]) {
    ctx.beginPath();
    ctx.arc(bx, by, 5, 0, Math.PI * 2);
    ctx.fillStyle = "#dc2626";
    ctx.fill();
  }

  // Double metallic champagne-gold ring around YOU
  ctx.beginPath();
  ctx.arc(cx, selfY, selfR + 9, 0, Math.PI * 2);
  const goldRim = ctx.createLinearGradient(cx - selfR, selfY - selfR, cx + selfR, selfY + selfR);
  goldRim.addColorStop(0, p.goldLight);
  goldRim.addColorStop(0.5, p.goldMid);
  goldRim.addColorStop(1, p.goldDark);
  ctx.fillStyle = goldRim;
  ctx.shadowColor = p.goldMid;
  ctx.shadowBlur = 28;
  ctx.fill();
  ctx.restore();

  ctx.beginPath();
  ctx.arc(cx, selfY, selfR + 2, 0, Math.PI * 2);
  ctx.fillStyle = "#091411";
  ctx.fill();

  drawAvatarOrMonogram(ctx, selfImg, cx, selfY, selfR, self.name, self.screen_name);

  // Festive Nameplate Ribbon right under YOU
  ctx.save();
  const displaySelf = self.name && self.name !== self.screen_name ? self.name : `@${self.screen_name}`;
  const subSelf = `@${self.screen_name}`;
  ctx.font = `800 22px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
  const mainW = ctx.measureText(displaySelf.slice(0, 22)).width;
  const ribbonW = Math.max(196, Math.min(340, mainW + 58));
  const ribbonH = 50;
  const rx = cx - ribbonW / 2;
  const ry = selfY + selfR - 14;

  // Ribbon swallowtail ends
  ctx.fillStyle = p.ribbonBg;
  ctx.beginPath();
  ctx.moveTo(rx - 18, ry + 8);
  ctx.lineTo(rx + 6, ry + 8);
  ctx.lineTo(rx + 6, ry + ribbonH - 4);
  ctx.lineTo(rx - 18, ry + ribbonH - 4);
  ctx.lineTo(rx - 8, ry + ribbonH / 2 + 2);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(rx + ribbonW + 18, ry + 8);
  ctx.lineTo(rx + ribbonW - 6, ry + 8);
  ctx.lineTo(rx + ribbonW - 6, ry + ribbonH - 4);
  ctx.lineTo(rx + ribbonW + 18, ry + ribbonH - 4);
  ctx.lineTo(rx + ribbonW + 8, ry + ribbonH / 2 + 2);
  ctx.closePath();
  ctx.fill();

  // Center ribbon pill
  drawRoundedRect(ctx, rx, ry, ribbonW, ribbonH, 16);
  ctx.fillStyle = p.ribbonBg;
  ctx.shadowColor = "rgba(0,0,0,0.45)";
  ctx.shadowBlur = 16;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = p.ribbonBorder;
  ctx.lineWidth = 2.4;
  ctx.stroke();

  ctx.fillStyle = p.ribbonText;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `800 20px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
  ctx.fillText(displaySelf.slice(0, 20), cx, ry + 18, ribbonW - 24);
  ctx.fillStyle = "rgba(255, 245, 214, 0.86)";
  ctx.font = `600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.fillText(subSelf, cx, ry + 37, ribbonW - 24);
  ctx.restore();

  hitBoxes.push({
    index: -1,
    x: cx,
    y: selfY,
    r: selfR + 8,
    screen_name: self.screen_name
  });

  // 10. Foreground Gentle Falling Snowflakes
  if (config.showSparkles) {
    for (let si = 0; si < 42; si += 1) {
      const sx = rng() * W;
      const sy = rng() * H;
      const sr = 1.5 + rng() * 3.4;
      ctx.beginPath();
      ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      ctx.fillStyle = p.snowTint;
      ctx.globalAlpha = 0.25 + rng() * 0.55;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // 11. Editorial Holiday Header Typography
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = p.titleColor;
  ctx.shadowColor = "rgba(0,0,0,0.5)";
  ctx.shadowBlur = 14;
  ctx.font = `800 ${config.aspect === "square" ? 42 : 46}px Georgia, "Times New Roman", "Songti SC", "PingFang SC", serif`;
  ctx.fillText(config.title || "Merry Christmas 2026", cx, H * 0.058, W - 100);

  ctx.shadowBlur = 8;
  ctx.fillStyle = p.subtitleColor;
  ctx.font = `500 ${config.aspect === "square" ? 20 : 21}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
  ctx.fillText(config.subtitle || "", cx, H * 0.098, W - 110);
  ctx.restore();

  // 12. Clean Footer Stamp
  if (config.showWatermark) {
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(241, 245, 249, 0.72)";
    ctx.font = `600 16px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
    ctx.fillText(
      `🎄 @${self.screen_name} 的 2026 X 好友圣诞树 · ${visibleFriends.length} 位常互动好友 · X Follow Cleaner Pro`,
      cx,
      H * 0.955,
      W - 88
    );
    ctx.restore();
  }

  return hitBoxes;
}
