# Privacy Policy — X Follow Cleaner Pro

**Effective Date:** December 13, 2026  
**Developer:** CrazyAIAgent (`https://x.com/CrazyAIAgent`)  
**Repository & Support:** https://github.com/kuangre123/x-follow-cleaner-pro

---

## English

### 1. Local-First Architecture (No Developer Backend)
**X Follow Cleaner Pro** operates 100% locally inside your browser. The developer does **not** operate any remote server, analytics service, telemetry endpoint, or database, and **never** collects, stores, sells, or shares your personal data, X (Twitter) cookies, authentication tokens, following/follower lists, or API keys.

### 2. Data Stored Locally on Your Device
All extension data is stored exclusively in your browser's local storage (`chrome.storage.local`):
- Exported X following and follower profiles (handle, display name, bio, public counts, mutual status, optional last-post timestamp);
- Your manual review decisions (Keep / Unfollow / Remove / Done), permanent whitelist entries, local category tags, and safety pacing settings;
- Optional user-provided AI API configuration (provider, model, API key) if you choose to enable Mode 2 LLM bio tagging.

You can delete all locally cached data at any time using the "Clear Local Cache" button inside the Dashboard or by uninstalling the extension.

### 3. External Network Requests
The extension only communicates directly from your browser to:
1. **`x.com` / `api.x.com` / `twitter.com`**: Using your active browser session on X solely to read your Following/Followers list, enrich public account metrics (`UserByScreenName`), probe public last-post dates (cookie-free anonymous fetch), and execute user-approved unfollow or remove-follower actions. Session cookies (`auth_token`, `ct0`) are never persisted or transmitted outside X.
2. **`api.openai.com` / `generativelanguage.googleapis.com` (Optional, User-Initiated Only)**: Only if you explicitly enter your own API key and click "Run LLM Tagging". In that case, only public display names, handles, and bios of the selected accounts are sent directly to your configured LLM provider to generate category labels. Default Mode 1 heuristic categorization runs 100% offline with zero network calls.

### 4. Chrome Web Store Limited Use Compliance
The extension's use of data strictly adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements:
- We do **not** sell user data to third parties;
- We do **not** use user data for advertising, creditworthiness, or unrelated tracking;
- We do **not** execute remote code.

### 5. Contact
If you have any questions about this Privacy Policy, please open an issue at https://github.com/kuangre123/x-follow-cleaner-pro/issues or reach out at https://x.com/CrazyAIAgent.

---

## 简体中文

### 1. 纯本地架构（无开发者服务器）
**X Follow Cleaner Pro** 完全在你的浏览器本地运行。开发者**不运营任何远程服务器、统计埋点或云端数据库**，**绝不收集、上传、出售或共享**你的个人数据、X (Twitter) Cookie、登录凭证、关注/粉丝名单或 API Key。

### 2. 本地存储的数据
扩展产生的所有数据仅保存在当前浏览器的本地存储（`chrome.storage.local`）中：
- 你主动同步的 X 关注/粉丝公开信息（用户名、昵称、简介、粉丝数/发推数、互关状态及可选的最后发推时间）；
- 你的筛选标记（保留 / 待取关 / 已完成）、永久白名单、领域分类标签与防封间隔配置；
- 若你主动启用“模式二：大模型语义打标”，你自行填写的 API Key 与模型配置仅保存在本地。

你可随时在工作台底部点击「清空本地缓存」或卸载扩展来彻底清除全部本地数据。

### 3. 网络请求说明
扩展仅在以下两种场景下由你的浏览器直接发起请求：
1. **`x.com` / `api.x.com` / `twitter.com`**：用于读取你的关注/粉丝名单、补全公开账号的粉丝数与发推数、免 Cookie 探测公开主页最后发推时间，以及执行你明确勾选确认的取消关注/移除粉丝操作。你的登录凭证（`auth_token`、`ct0`）不会被持久化保存或发送给任何第三方。
2. **`api.openai.com` / `generativelanguage.googleapis.com`（可选，仅用户手动触发）**：仅当你主动填写自己的 API Key 并点击「启动 LLM 批量打标」时，扩展才会将待分类账号的公开昵称与简介直接发送给你配置的大模型服务商。默认的“模式一：本地规则分类”完全离线运行，不产生任何外部请求。

### 4. 联系方式
如对本隐私政策有任何疑问，欢迎在 GitHub 提交 Issue：https://github.com/kuangre123/x-follow-cleaner-pro/issues 或联系作者 https://x.com/CrazyAIAgent。
