import React, { useEffect, useState } from "react";
import { Bot, Sparkles, X, Zap } from "lucide-react";
import type { AiProviderSettings, ProgressUpdate } from "../../shared/types";
import { DEFAULT_AI_CATEGORIES, loadAiSettings, saveAiSettings } from "../../shared/storage";
import { t, type Locale } from "../../shared/i18n";

interface AiSettingsModalProps {
  open: boolean;
  locale?: Locale;
  onClose: () => void;
  running: boolean;
  progress: ProgressUpdate | null;
  onRunHeuristic: (overwrite: boolean) => void;
  onRunLlm: (overwrite: boolean) => void;
  onStop: () => void;
}

export function AiSettingsModal({
  open,
  locale = "zh",
  onClose,
  running,
  progress,
  onRunHeuristic,
  onRunLlm,
  onStop
}: AiSettingsModalProps) {
  const [settings, setSettings] = useState<AiProviderSettings>({
    provider: "openai",
    base_url: "https://api.openai.com/v1",
    api_key: "",
    model: "gpt-4o-mini",
    batch_size: 25,
    categories: [...DEFAULT_AI_CATEGORIES]
  });
  const [categoriesText, setCategoriesText] = useState(DEFAULT_AI_CATEGORIES.join("，"));
  const [overwrite, setOverwrite] = useState(false);
  const [savedHint, setSavedHint] = useState("");

  useEffect(() => {
    if (!open) return;
    void loadAiSettings().then((s) => {
      setSettings(s);
      setCategoriesText(s.categories.join(locale === "en" ? ", " : "，"));
    });
  }, [open, locale]);

  if (!open) return null;

  const persist = async () => {
    const parsedCats = categoriesText
      .split(/[,，\n]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const next = await saveAiSettings({
      ...settings,
      categories: parsedCats.length > 0 ? parsedCats : [...DEFAULT_AI_CATEGORIES]
    });
    setSettings(next);
    setSavedHint(t(locale, "已保存到浏览器本地存储", "Saved to local browser storage"));
    setTimeout(() => setSavedHint(""), 2200);
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-xl rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 bg-slate-900 text-white">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-5 h-5 text-violet-400" />
            <h2 className="text-base font-bold">
              {t(locale, "AI 个人简介智能分类引擎", "AI Bio Categorization Engine")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Option 1: Instant Zero-Key Heuristic */}
          <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-1.5 font-bold text-sm text-violet-950">
                <Zap className="w-4 h-4 text-violet-600" />
                <span>
                  {t(
                    locale,
                    "模式一：免 Key 本地规则秒级预分类（零成本）",
                    "Mode 1: Zero-Key Instant Local Classification (Free)"
                  )}
                </span>
              </div>
              <p className="text-xs text-violet-800/80 mt-1">
                {t(
                  locale,
                  "基于中英文行业特征词库 + 关注/粉丝异常比例，瞬间识别 Web3、编程、AI、成人/NSFW、抽奖营销号等 13 大领域。",
                  "Uses bilingual keyword rules + ratio heuristics to instantly tag Web3, Coding, AI, Adult/NSFW, Promo/Giveaways, and more."
                )}
              </p>
            </div>
            <button
              type="button"
              disabled={running}
              onClick={() => onRunHeuristic(overwrite)}
              className="shrink-0 px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
            >
              {t(locale, "立即秒级分类", "Classify Now")}
            </button>
          </div>

          {/* Option 2: LLM API Configuration */}
          <div className="space-y-3.5 border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 font-bold text-sm text-slate-900">
                <Bot className="w-4 h-4 text-sky-600" />
                <span>
                  {t(
                    locale,
                    "模式二：接入大模型 API 深度语义归类（Key 仅存本地）",
                    "Mode 2: LLM API Semantic Tagging (Key stored locally)"
                  )}
                </span>
              </div>
              {savedHint ? (
                <span className="text-xs text-emerald-600 font-medium">{savedHint}</span>
              ) : null}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-600 font-medium">
                  {t(locale, "接口协议", "API Provider")}
                </span>
                <select
                  value={settings.provider}
                  onChange={(e) => {
                    const provider = e.target.value as "openai" | "gemini";
                    setSettings((prev) => ({
                      ...prev,
                      provider,
                      base_url:
                        provider === "gemini"
                          ? "https://generativelanguage.googleapis.com/v1beta"
                          : "https://api.openai.com/v1",
                      model: provider === "gemini" ? "gemini-2.5-flash" : "gpt-4o-mini"
                    }));
                  }}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 bg-white text-slate-900"
                >
                  <option value="openai">
                    {t(
                      locale,
                      "OpenAI 兼容 (OpenAI / DeepSeek / 硅基流动 / Ollama)",
                      "OpenAI Compatible (OpenAI / DeepSeek / Ollama)"
                    )}
                  </option>
                  <option value="gemini">Google Gemini API</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-slate-600 font-medium">
                  {t(locale, "模型名称 (Model)", "Model Name")}
                </span>
                <input
                  type="text"
                  value={settings.model}
                  onChange={(e) => setSettings((p) => ({ ...p, model: e.target.value }))}
                  placeholder="gpt-4o-mini / deepseek-chat / gemini-2.5-flash"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-slate-900"
                />
              </label>

              <label className="space-y-1 sm:col-span-2">
                <span className="text-slate-600 font-medium">API Base URL</span>
                <input
                  type="text"
                  value={settings.base_url}
                  onChange={(e) => setSettings((p) => ({ ...p, base_url: e.target.value }))}
                  placeholder="https://api.openai.com/v1"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-slate-900 font-mono"
                />
              </label>

              <label className="space-y-1 sm:col-span-2">
                <span className="text-slate-600 font-medium">
                  {t(
                    locale,
                    "API Key（仅保存在当前浏览器本地存储）",
                    "API Key (stored locally in your browser only)"
                  )}
                </span>
                <input
                  type="password"
                  value={settings.api_key}
                  onChange={(e) => setSettings((p) => ({ ...p, api_key: e.target.value }))}
                  placeholder="sk-... / AIza..."
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-slate-900 font-mono"
                />
              </label>

              <label className="space-y-1 sm:col-span-2">
                <span className="text-slate-600 font-medium">
                  {t(
                    locale,
                    "自定义分类标签（逗号分隔）",
                    "Custom Categories (comma-separated)"
                  )}
                </span>
                <input
                  type="text"
                  value={categoriesText}
                  onChange={(e) => setCategoriesText(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-slate-900"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overwrite}
                  onChange={(e) => setOverwrite(e.target.checked)}
                />
                <span>{t(locale, "覆盖已有分类标签", "Overwrite existing tags")}</span>
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={persist}
                  className="px-3.5 py-2 rounded-xl border border-slate-300 hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  {t(locale, "保存配置", "Save")}
                </button>
                {running ? (
                  <button
                    type="button"
                    onClick={onStop}
                    className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer"
                  >
                    {t(locale, "停止分类", "Stop")}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={async () => {
                      await persist();
                      onRunLlm(overwrite);
                    }}
                    className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
                  >
                    {t(locale, "启动 LLM 批量打标", "Run LLM Tagging")}
                  </button>
                )}
              </div>
            </div>
          </div>

          {progress ? (
            <div className="rounded-xl bg-slate-100 p-3 text-xs text-slate-700 space-y-1.5">
              <div className="h-2 rounded-full bg-slate-200 overflow-hidden">
                <div
                  className="h-full bg-violet-600 transition-all"
                  style={{
                    width:
                      progress.total && progress.current != null
                        ? `${Math.min(100, Math.round((progress.current / progress.total) * 100))}%`
                        : "100%"
                  }}
                />
              </div>
              <div>{progress.message}</div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
