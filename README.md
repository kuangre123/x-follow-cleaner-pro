# X Follow Cleaner Pro — 智能 X/推特取关与关注管理助手 (Chrome / Edge MV3 扩展)

在 `mr-hanlu/x-follow-cleaner` 本地优先思想的基础上重构升级的 **Manifest V3 浏览器扩展**。彻底砍掉了手动按 F12 复制粘贴 cURL 和跨域名跳静态站的高门槛流程，并补齐了互关识别、永久白名单、智能规则包与 AI 简介领域分类。

## 核心亮点（对比原版的全面升级）

0. **🆕 v1.6.0 粉丝分析与一键移除粉丝**
   - 全屏工作台与 X 悬浮向导顶部新增「🎯 管理我关注的人 / 👥 分析与清理粉丝」双模式切换，两套数据独立存储、**永久白名单共享**。
   - 断点续采 X「粉丝 (Followers)」列表，自动生成 **粉丝健康度评分、互关率、疑似僵尸/空壳粉占比、蓝标与万粉大 V 数、受众领域分布**。
   - 内置 4 组粉丝智能规则：一键保护互关粉丝、疑似僵尸粉、福利抽奖/营销粉、无简介 0 推文「三无」粉、粉丝 <5 的极小号。
   - 通过 X 官方 `RemoveFollower` 接口移除粉丝（对方不会收到通知），接口变更时自动降级为「拉黑后立即解除」的软移除，不会让对方留在黑名单。

1. **零配置免抓包自动捕获 (`MAIN` World Hook)**
   - 在 `https://x.com/*` 页面上下文无感捕获原生 GraphQL `/Following` 请求模板（`queryId`、`variables`、`features`）并自动同步首批账号，**告别繁琐的 F12 Copy as cURL**（同时保留手动粘贴 cURL 兜底入口）。
2. **完整社交画像字段补全**
   - 原版丢弃的关键字段全部保留：**是否互关 (`followed_by`)**、高清头像、完整个人简介 (`bio`)、总发推数 (`statuses_count`)、注册时间与锁推状态。
   - **0 推文零请求直判**：导出阶段遇到 `statuses_count === 0` 自动标记为 `empty_timeline`，节省大量探测请求。
3. **更精准的免 Cookie 匿名活跃探测**
   - 由后台 Service Worker 通过 `fetch(url, { credentials: "omit" })` 免 Cookie 请求公开主页，手写平衡 `<article>` 扫描器剔除嵌套引用推文（Quoted Tweet），并优先采用本人原创/回复的 Snowflake 时间，避免“转推别人两年前老帖”造成的误判。
4. **永久白名单硬锁 + 5 组一键智能规则**
   - 支持**一键将所有互关好友加入永久白名单**；白名单账号在规则打标、批量操作与底层 `friendships/destroy.json` 请求前享有三道硬拦截保护，绝不误删。
   - 内置「单向关注 + 半年停更/0推文」「1 年以上死号」「已封禁/不存在异常号」「疑似抽奖/营销号」一键筛选标记与撤销（Undo）。
5. **双模式 AI 个人简介分类引擎**
   - **免 Key 本地规则秒级分类**：零成本毫秒级识别 `AI / 科技`、`开发 / 开源`、`Web3 / 加密`、`设计 / 创作者`、`投资 / 商业`、`新闻 / 媒体`、`营销 / 抽奖号`。
   - **大模型 API 深度语义打标**：支持自定义配置 OpenAI 兼容接口（OpenAI / DeepSeek / 硅基流动 / Ollama）或 Google Gemini API（Key 仅保存在本地 `chrome.storage.local`）。
6. **四大防封安全加固机制（Anti-Ban Hardening）**
   - **零请求滚动采集模式（默认）**：不主动发送任何合成翻页 API，你手滑或开启「拟人平滑滚动辅助」浏览关注列表时，完全由 X 官方前端发起原生请求并静默入库。
   - **真·原生 DOM 拟人点击取关（默认）**：不裸调 `friendships/destroy.json`，而是在页面模拟真实鼠标轨迹点击 X 原生的 `正在关注 → 取消关注` 按钮，由 X 官方前端动态生成一次性 `x-client-transaction-id` 签名与完整遥测上下文。
   - **三角分布拟人抖动 + 自动疲劳阅读停顿**：彻底消除固定秒数机器脉冲，每处理 5～7 人自动插入 `28～55 秒` 阅读停顿。
   - **24 小时滚动窗口硬性安全熔断阀**：按过去 24 小时滚动窗口严格统计取关人数（默认上限 `30 人/24h`），达标立即自动熔断（自动模式下顺延至旧名额过期释放），杜绝跨零点连刷漏洞。

---

## 目录结构

```text
public/manifest.json              # Chrome / Edge Manifest V3 配置
scripts/build.mjs                 # 多入口扩展打包构建脚本 (HTML + SW + Content Scripts)
scripts/generate-icons.mjs        # 纯 Node 生成扩展多尺寸 PNG 图标
src/
  shared/
    types.ts                      # 全链路数据结构与状态机类型定义
    utils.ts                      # Snowflake 时间解码、cURL 解析、CSV 双向兼容导入导出
    storage.ts                    # v4 多账号分层存储、永久白名单、乐观重读任务租约锁
    x-parser.ts                   # GraphQL 深度解包器 & 免 DOM 嵌套 <article> 活跃解析器
    engines.ts                    # 关注分页导出、并发匿名探测、Checkpoint 分批取关引擎
    ai-classifier.ts              # 免 Key 启发式分类器 + OpenAI/Gemini 批量语义分类器
    smart-rules.ts                # 5 组智能预设规则与多维过滤排序引擎
    demo-data.ts                  # 本地预览用高仿真演示数据集
  background/index.ts             # MV3 Service Worker（免 Cookie 探测、AI 请求代理、定时唤醒）
  content/
    main-world.ts                 # x.com MAIN World 自动捕获钩子与同源认证请求桥
    isolated-world.tsx            # x.com Shadow DOM 隔离悬浮控制面板
    panel-shadow.css              # Shadow DOM 独立样式表
  popup/main.tsx                  # 浏览器工具栏扩展弹窗
  dashboard/                      # React + Tailwind 全屏智能筛选工作台
tests/core-and-engines.test.ts    # 核心解析、存储隔离、白名单保护与取关状态机单元测试
```

---

## 快速安装与使用

### 方式一：普通用户免编译直接安装（推荐）

1. 前往 [**GitHub Releases**](https://github.com/kuangre123/x-follow-cleaner-pro/releases/latest) 下载最新的 `x-follow-cleaner-pro-v1.6.1.zip` 并解压到本地文件夹。
2. 打开 Chrome 地址栏输入 `chrome://extensions/`（或 Edge 输入 `edge://extensions/`）。
3. 开启右上角的 **「开发者模式 (Developer mode)」**。
4. 点击左上角 **「加载已解压的扩展程序 (Load unpacked)」**，选中刚才解压出来的文件夹即可。
5. 登录 `https://x.com` 并打开你的「正在关注 (`Following`)」列表页，点击右下角 **🛡 X 取关助手 Pro** 即可零请求采集关注列表、打开全屏智能工作台筛选，并按防封护航策略分批取关！

---

## 开发者本地构建指南

### 1. 安装依赖、测试与打包

```bash
git clone https://github.com/kuangre123/x-follow-cleaner-pro.git
cd x-follow-cleaner-pro
npm install
npm test
npm run build
```

构建完成后会生成完整的 `dist/` 扩展目录，在浏览器扩展管理页加载 `dist/` 即可。

### 2. 本地网页快速预览工作台（免装扩展）

```bash
npm run dev
```

打开浏览器页面后点击 **「立即载入演示数据体验」**，即可直接测试所有多维筛选、智能规则包、白名单保护、免 Key AI 分类与 CSV 导入导出。
