import type {
  AiProviderSettings,
  AiTagRecord,
  MergedAccount,
  ProgressUpdate
} from "./types";
import {
  acquireTaskLease,
  appendLog,
  DEFAULT_AI_CATEGORIES,
  heartbeatTaskLease,
  loadAiSettings,
  loadDataset,
  releaseTaskLease,
  saveAiTags
} from "./storage";
import { nowIso } from "./utils";
import type { TaskController } from "./engines";

interface HeuristicRule {
  category: string;
  keywords: RegExp;
  reasonLabel: string;
}

const HEURISTIC_RULES: HeuristicRule[] = [
  {
    category: "营销 / 抽奖号",
    keywords:
      /\b(giveaway|airdrop hunter|follow back|f4f|promo|dm for promo|betting|casino|18\+|nsfw)\b|抽奖|福利姬|互关互粉|商务合作私信|带单|返佣|代投|刷粉/i,
    reasonLabel: "简介命中抽奖/互粉/营销推广特征词"
  },
  {
    category: "AI / 科技",
    keywords:
      /\b(ai|llm|agi|gpt|openai|anthropic|deepmind|machine learning|deep learning|neural|robotics|agentic|genai|transformer)\b|人工智能|大模型|机器学习|具身智能|算法/i,
    reasonLabel: "简介包含 AI / 大模型 / 前沿科技关键词"
  },
  {
    category: "开发 / 开源",
    keywords:
      /\b(developer|software engineer|frontend|backend|fullstack|rust|golang|typescript|react|nextjs|open source|oss|github|linux|devops|indie hacker)\b|程序员|独立开发者|前端|后端|全栈|开源/i,
    reasonLabel: "简介包含软件工程 / 开源 / 独立开发关键词"
  },
  {
    category: "Web3 / 加密",
    keywords:
      /\b(web3|crypto|bitcoin|btc|eth|ethereum|solana|defi|nft|onchain|dao|degen|blockchain|zk|layer2)\b|区块链|加密|币圈|链上|空投/i,
    reasonLabel: "简介包含 Web3 / 加密资产 / 链上生态关键词"
  },
  {
    category: "设计 / 创作者",
    keywords:
      /\b(designer|ui\/ux|figma|illustrator|artist|3d|blender|photographer|youtuber|podcast|writer|creator)\b|设计师|插画|摄影|播客|博主|创作者|动画/i,
    reasonLabel: "简介包含设计 / 视觉艺术 / 内容创作关键词"
  },
  {
    category: "投资 / 商业",
    keywords:
      /\b(vc|venture capital|investor|angel investor|founder|ceo|macro|stocks|trading|quant|nasdaq|finance|saas)\b|投资人|创始人|美股|量化|宏观|创业|财经/i,
    reasonLabel: "简介包含创投 / 金融交易 / 商业管理关键词"
  },
  {
    category: "新闻 / 媒体",
    keywords:
      /\b(news|journalist|reporter|media|press|breaking|official|digest|magazine|daily)\b|新闻|媒体|资讯|日报|官方账号|记者/i,
    reasonLabel: "简介包含媒体资讯 / 官方播报特征"
  }
];

export function classifyAccountWithHeuristics(
  account: Pick<
    MergedAccount,
    | "name"
    | "screen_name"
    | "bio"
    | "followers_count"
    | "following_count"
    | "default_profile_image"
  >
): AiTagRecord {
  const combined = `${account.name || ""} @${account.screen_name || ""} ${account.bio || ""}`;

  // Ratio anomaly check for follow-for-follow / spam accounts
  const followers = account.followers_count ?? 0;
  const following = account.following_count ?? 0;
  if (following > 2000 && followers < 120 && (!account.bio || account.default_profile_image)) {
    return {
      category: "营销 / 抽奖号",
      confidence: 0.78,
      reason: `关注 ${following} 人但粉丝仅 ${followers} 人，疑似批量关注营销/小号`,
      source: "heuristic",
      tagged_at: nowIso()
    };
  }

  for (const rule of HEURISTIC_RULES) {
    if (rule.keywords.test(combined)) {
      return {
        category: rule.category,
        confidence: 0.82,
        reason: rule.reasonLabel,
        source: "heuristic",
        tagged_at: nowIso()
      };
    }
  }

  return {
    category: "日常 / 兴趣",
    confidence: 0.6,
    reason: account.bio ? "个人日常动态或综合兴趣账号" : "未填写简介，归为日常/未分类",
    source: "heuristic",
    tagged_at: nowIso()
  };
}

function extractJsonArrayFromText(raw: string): Array<{
  id: string;
  category: string;
  reason?: string;
}> {
  const stripped = String(raw || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(stripped);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.items)) return parsed.items;
    if (Array.isArray(parsed?.results)) return parsed.results;
  } catch {
    const start = stripped.indexOf("[");
    const end = stripped.lastIndexOf("]");
    if (start >= 0 && end > start) {
      const sub = JSON.parse(stripped.slice(start, end + 1));
      if (Array.isArray(sub)) return sub;
    }
  }
  throw new Error("AI 返回格式无法解析为 JSON 数组。");
}

export async function classifyBatchWithLlm(
  accounts: MergedAccount[],
  settings: AiProviderSettings
): Promise<Array<{ account_id: string } & AiTagRecord>> {
  const apiKey = String(settings.api_key || "").trim();
  if (!apiKey) {
    throw new Error("请先在 AI 设置中填写有效的 API Key，或使用「免 Key 本地快速分类」。");
  }

  const categories =
    settings.categories?.length > 0 ? settings.categories : DEFAULT_AI_CATEGORIES;

  const compactInput = accounts.map((a) => ({
    id: a.account_id,
    handle: a.screen_name,
    name: a.name,
    bio: (a.bio || "").slice(0, 220),
    followers: a.followers_count ?? 0,
    following: a.following_count ?? 0,
    verified: a.is_blue_verified
  }));

  const systemPrompt = [
    "你是一个专业的社交媒体账号分类助手。",
    `请将每个 X (Twitter) 账号归入以下唯一分类之一：${categories.join("、")}。`,
    "严格返回 JSON 对象：{\"items\": [{\"id\": \"账号id\", \"category\": \"上述分类之一\", \"reason\": \"15字以内简短中文理由\"}]}，不要输出多余解释。"
  ].join("\n");

  const userPrompt = JSON.stringify(compactInput);
  let rawContent = "";

  if (settings.provider === "gemini") {
    const model = settings.model || "gemini-2.5-flash";
    const base = (
      settings.base_url || "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [{ text: `${systemPrompt}\n\n账号列表：\n${userPrompt}` }]
          }
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      })
    });

    if (!resp.ok) {
      const errText = (await resp.text()).slice(0, 240);
      throw new Error(`Gemini API HTTP ${resp.status}: ${errText}`);
    }
    const json: any = await resp.json();
    rawContent = json?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  } else {
    const base = (settings.base_url || "https://api.openai.com/v1").replace(/\/+$/, "");
    const url = `${base}/chat/completions`;
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: settings.model || "gpt-4o-mini",
        temperature: 0.1,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ]
      })
    });

    if (!resp.ok) {
      const errText = (await resp.text()).slice(0, 240);
      throw new Error(`LLM API HTTP ${resp.status}: ${errText}`);
    }
    const json: any = await resp.json();
    rawContent = json?.choices?.[0]?.message?.content || "";
  }

  const parsedItems = extractJsonArrayFromText(rawContent);
  const byId = new Map(parsedItems.map((item) => [String(item.id), item]));
  const validCatSet = new Set(categories);

  return accounts.map((acc) => {
    const matched = byId.get(acc.account_id);
    if (matched && validCatSet.has(matched.category)) {
      return {
        account_id: acc.account_id,
        category: matched.category,
        confidence: 0.92,
        reason: String(matched.reason || "LLM 语义归类").slice(0, 60),
        source: "llm" as const,
        tagged_at: nowIso()
      };
    }
    const fallback = classifyAccountWithHeuristics(acc);
    return {
      account_id: acc.account_id,
      ...fallback
    };
  });
}

export async function runAiClassification(options: {
  sourceUserId?: string;
  mode: "heuristic" | "llm";
  overwriteExisting?: boolean;
  controller: TaskController;
  onProgress?: (u: ProgressUpdate) => void;
  jitterVerifyLease?: boolean;
}): Promise<number> {
  const dataset = await loadDataset(options.sourceUserId);
  const sourceUserId = dataset.source_user_id;
  if (!sourceUserId || dataset.accounts.length === 0) {
    throw new Error("请先载入或导出关注账号列表。");
  }

  const lease = await acquireTaskLease(
    sourceUserId,
    "ai-tag",
    90_000,
    options.jitterVerifyLease ?? true
  );

  try {
    const targets = options.overwriteExisting
      ? dataset.accounts
      : dataset.accounts.filter((a) => !a.ai_category);

    if (targets.length === 0) {
      onProgressSafe(options.onProgress, {
        phase: "complete",
        message: "所有账号均已完成分类（勾选「覆盖已有分类」可重新打标）",
        current: dataset.accounts.length,
        total: dataset.accounts.length
      });
      return 0;
    }

    if (options.mode === "heuristic") {
      const tags = targets.map((acc) => ({
        account_id: acc.account_id,
        ...classifyAccountWithHeuristics(acc)
      }));
      await saveAiTags(sourceUserId, tags);
      await appendLog(
        "info",
        "AIClassifier",
        `本地规则引擎已完成 ${tags.length} 个账号的秒级分类。`,
        sourceUserId
      );
      onProgressSafe(options.onProgress, {
        phase: "complete",
        message: `本地快速分类完成！共标记 ${tags.length} 个账号`,
        current: tags.length,
        total: targets.length
      });
      return tags.length;
    }

    const aiSettings = await loadAiSettings();
    const batchSize = Math.min(40, Math.max(5, Number(aiSettings.batch_size || 25)));
    let completed = 0;

    onProgressSafe(options.onProgress, {
      phase: "start",
      message: `正在调用 ${aiSettings.provider === "gemini" ? "Gemini" : aiSettings.model} 分批语义打标（共 ${targets.length} 人）…`,
      current: 0,
      total: targets.length
    });

    for (let offset = 0; offset < targets.length; offset += batchSize) {
      if (options.controller.stopRequested) break;
      await heartbeatTaskLease(lease);

      const chunk = targets.slice(offset, offset + batchSize);
      let chunkTags: Array<{ account_id: string } & AiTagRecord>;

      const hasChromeRuntime =
        typeof chrome !== "undefined" && Boolean(chrome?.runtime?.sendMessage);

      if (hasChromeRuntime) {
        const res: any = await chrome.runtime.sendMessage({
          type: "XFC_AI_CLASSIFY_BATCH",
          settings: aiSettings,
          accounts: chunk
        });
        if (!res?.ok) throw new Error(res?.error || "后台 AI 分类请求失败");
        chunkTags = res.tags;
      } else {
        chunkTags = await classifyBatchWithLlm(chunk, aiSettings);
      }

      await saveAiTags(sourceUserId, chunkTags);
      completed += chunkTags.length;

      onProgressSafe(options.onProgress, {
        phase: completed >= targets.length ? "complete" : "progress",
        message: `AI 分类进度 ${completed}/${targets.length}…`,
        current: completed,
        total: targets.length
      });
    }

    await appendLog(
      "info",
      "AIClassifier",
      `LLM 智能分类完成，本次打标 ${completed} 个账号。`,
      sourceUserId
    );
    return completed;
  } finally {
    await releaseTaskLease(lease);
  }
}

function onProgressSafe(
  cb: ((u: ProgressUpdate) => void) | undefined,
  u: ProgressUpdate
): void {
  cb?.(u);
}
