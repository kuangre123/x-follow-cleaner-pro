# X Follow Cleaner Pro (中文 / English)

> **100% Local-First Chrome / Edge MV3 Extension** for X (Twitter) — Clean your **Following** list & analyze/remove **Followers** safely with zero manual cURL copy, 13 auto-categories (including **Adult / NSFW**), mutual whitelist protection, and bilingual **中文 / English** UI.
>
> **Author / 作者**: [@CrazyAIAgent](https://x.com/CrazyAIAgent) · [Latest Release (v1.9.0)](https://github.com/kuangre123/x-follow-cleaner-pro/releases/latest)

---

## English Guide

### Key Features
- **Bilingual UI (中文 / English)**: Auto-detects browser language and supports 1-click **`EN / 中文`** switching across the Dashboard, X Floating Wizard, and Popup.
- **Dual Mode — Following Cleaner & Follower Analytics**:
  - **Following Mode**: Checkpoint-resumable collection, 13 instant categories (`Web3 / Crypto`, `Coding / Dev`, `AI / Tech`, `Creators / Media`, `Investing / Trading`, `Finance / Macro`, `Gossip / Drama`, `Business / Startup`, `News / Politics`, `Gaming / Anime`, `Adult / NSFW`, `Promo / Giveaways`, `Lifestyle / Other`), smart presets, and 1-click auto-unfollow.
  - **Followers Mode**: Follower health score, mutual rate, suspected zombie/bot detection, top audience category breakdown, and silent follower removal (never notifies the user or leaves them blocked).
- **Permanent Shared Whitelist**: Protect mutual friends in 1 click — shared across both Following and Followers modes.
- **Zero-Config & Privacy-First**: Runs 100% in your browser (`chrome.storage.local`). Never uploads your cookies or account list to any server.

### Quick Install (No Build Needed)
1. Download `x-follow-cleaner-pro-v1.9.0.zip` from [**GitHub Releases**](https://github.com/kuangre123/x-follow-cleaner-pro/releases/latest) and unzip it.
2. Open `chrome://extensions/` (or `edge://extensions/`).
3. Enable **Developer mode** (top-right).
4. Click **Load unpacked** and select the unzipped folder.
5. Open `https://x.com/following` or `https://x.com/followers` and click the floating **X Cleaner** button at the bottom-right.

---

## 中文说明

### 核心亮点
1. **中 / 英双语支持 (`v1.9.0`)**：自动适配浏览器语言，工作台 / 悬浮向导 / 弹窗均支持一键切换 `中文 / EN`。
2. **13 大默认领域分类（新增「成人 / NSFW」）**：采集后本地规则秒级归类，支持 `Web3 / 加密`、`编程 / 开发`、`AI / 科技`、`创作者 / 自媒体`、`投资 / 交易`、`金融 / 宏观`、`吃瓜 / 八卦`、`商业 / 创业`、`新闻 / 时政`、`游戏 / 二次元`、`成人 / NSFW`、`福利 / 营销号`、`生活 / 其他`，也支持接入 OpenAI / Gemini API 深度打标。
3. **关注清理 + 粉丝分析与移除双模式**：
   - 关注与粉丝两套名单独立存储、独立断点续采，**永久白名单与分类标签共享**。
   - 粉丝模式自动生成**粉丝健康度评分、互关率、疑似僵尸粉占比、蓝标/万粉大V数、受众领域分布**，支持一键清理僵尸粉与营销粉。
   - 粉丝列表若遇 X 接口 404 校验，自动降级为「页面滚动采集」，断点不丢。
4. **极简三步引导 & 跳转即自动执行**：
   - 第一步：采集名单（断点续采，不重扫已采区间）
   - 第二步：全屏工作台按分类 / 规则一键挑选（「全部标记为取消关注 / 移除粉丝」）
   - 第三步：点击「前往 X 自动开始」即自动跳回 X、展开向导并立即开跑。
5. **100% 本地安全架构**：所有数据仅保存在当前浏览器本地，含防串号校验、24h 安全额度、永久白名单三道硬拦截。

### 普通用户安装步骤
1. 前往 [**GitHub Releases**](https://github.com/kuangre123/x-follow-cleaner-pro/releases/latest) 下载最新的 `x-follow-cleaner-pro-v1.9.0.zip` 并解压到本地文件夹。
2. 打开 Chrome 地址栏输入 `chrome://extensions/`（或 Edge 输入 `edge://extensions/`）。
3. 开启右上角 **「开发者模式 (Developer mode)」**。
4. 点击左上角 **「加载已解压的扩展程序 (Load unpacked)」**，选中解压后的文件夹即可。

---

## Developer Build / 开发者本地构建

```bash
git clone https://github.com/kuangre123/x-follow-cleaner-pro.git
cd x-follow-cleaner-pro
npm install
npm test
npm run build
```

Load the generated `dist/` folder as an unpacked extension, or run `npm run dev` to preview the dashboard locally with demo data.
