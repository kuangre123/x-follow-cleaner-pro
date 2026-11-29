import type {
  AiProviderSettings,
  AiTagRecord,
  ListScope,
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
import { classifyAccountWithHeuristics } from "./categories";
import { nowIso } from "./utils";
import type { TaskController } from "./engines";

export { classifyAccountWithHeuristics };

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
    throw new Error("请先在 AI 设置中填写有效的 API Key，或直接使用内置自动分类。");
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
    "你是一个专业的社交媒体账号领域分类助手。",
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
  scope?: ListScope;
  mode: "heuristic" | "llm";
  overwriteExisting?: boolean;
  controller: TaskController;
  onProgress?: (u: ProgressUpdate) => void;
  jitterVerifyLease?: boolean;
}): Promise<number> {
  const dataset = await loadDataset(options.sourceUserId, options.scope || "following");
  const sourceUserId = dataset.source_user_id;
  if (!sourceUserId || dataset.accounts.length === 0) {
    throw new Error("请先载入或导出当前模式的账号列表。");
  }

  const lease = await acquireTaskLease(
    sourceUserId,
    "ai-tag",
    90_000,
    options.jitterVerifyLease ?? true
  );

  try {
    const targets =
      options.mode === "llm" && !options.overwriteExisting
        ? dataset.accounts.filter((a) => a.ai_source !== "llm" && a.ai_source !== "manual")
        : options.overwriteExisting
          ? dataset.accounts
          : dataset.accounts.filter((a) => !a.ai_category || a.ai_source === "heuristic");

    if (targets.length === 0) {
      options.onProgress?.({
        phase: "complete",
        message: "所有账号均已由大模型或手动分类完成（勾选「覆盖已有分类」可重跑）",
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
        `本地规则引擎已完成 ${tags.length} 个账号的领域重分类。`,
        sourceUserId
      );
      options.onProgress?.({
        phase: "complete",
        message: `本地快速分类完成！已更新 ${tags.length} 个账号`,
        current: tags.length,
        total: targets.length
      });
      return tags.length;
    }

    const aiSettings = await loadAiSettings();
    const batchSize = Math.min(40, Math.max(5, Number(aiSettings.batch_size || 25)));
    let completed = 0;

    options.onProgress?.({
      phase: "start",
      message: `正在调用 ${aiSettings.provider === "gemini" ? "Gemini" : aiSettings.model} 深度语义打标（共 ${targets.length} 人）…`,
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

      options.onProgress?.({
        phase: completed >= targets.length ? "complete" : "progress",
        message: `AI 深度分类进度 ${completed}/${targets.length}…`,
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
