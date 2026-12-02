import type { AiTagRecord, BaseAccountRecord } from "./types";
import { nowIso } from "./utils";

export const DEFAULT_AI_CATEGORIES = [
  "Web3 / 加密",
  "编程 / 开发",
  "AI / 科技",
  "创作者 / 自媒体",
  "投资 / 交易",
  "金融 / 宏观",
  "吃瓜 / 八卦",
  "商业 / 创业",
  "新闻 / 时政",
  "游戏 / 二次元",
  "成人 / NSFW",
  "福利 / 营销号",
  "生活 / 其他"
] as const;

export const ADULT_CATEGORY_NAME = "成人 / NSFW";
export const SPAM_CATEGORY_NAME = "福利 / 营销号";

interface HeuristicRule {
  category: string;
  keywords: RegExp;
  reasonLabel: string;
}

const HEURISTIC_RULES: HeuristicRule[] = [
  {
    category: ADULT_CATEGORY_NAME,
    keywords:
      /\b(18\+|nsfw|onlyfans|fansly|porn|xxx|hentai|lewd|erotic|escort|sugar baby|findom|bdsm|fetish|jav|r18|r-18|adult content|camgirl|sex work)\b|成人|福利姬|涩图|色图|色情|约炮|约拍私房|私房写真|丝袜美腿|丝袜控|调教|里番|本子|黄推|开车群|擦边|情色|av女优|无码|黑丝|白丝/i,
    reasonLabel: "简介命中成人 / NSFW / 18+ 特征词"
  },
  {
    category: SPAM_CATEGORY_NAME,
    keywords:
      /\b(giveaway|airdrop hunter|follow back|f4f|dm for promo|shilling|betting|casino)\b|抽奖|互关互粉|互粉|有偿推广|商务合作私信|带单|返佣|代投|刷粉|私信领/i,
    reasonLabel: "简介命中抽奖/互粉/营销推广特征词"
  },
  {
    category: "Web3 / 加密",
    keywords:
      /\b(web3|crypto|bitcoin|btc|eth|ethereum|solana|sol|defi|nft|onchain|on-chain|dao|degen|blockchain|zk|layer2|airdrop|binance|okx|coinbase|metamask|tokenomics|memecoin)\b|币圈|区块链|加密|链上|空投|铭文|撸毛|去中心化|交易所/i,
    reasonLabel: "简介包含 Web3 / 区块链 / 加密资产关键词"
  },
  {
    category: "编程 / 开发",
    keywords:
      /\b(developer|software engineer|programmer|frontend|front-end|backend|back-end|fullstack|full-stack|rust|golang|typescript|javascript|python|react|vuejs|nextjs|svelte|swiftui|ios dev|android dev|open source|oss|github|linux|devops|kubernetes|docker|compiler|coding)\b|程序员|编程|软件工程|前端|后端|全栈|独立开发|开源|代码|架构师|码农/i,
    reasonLabel: "简介包含编程开发 / 开源工程关键词"
  },
  {
    category: "AI / 科技",
    keywords:
      /\b(ai|llm|agi|gpt|openai|anthropic|claude|deepmind|gemini|machine learning|deep learning|neural|robotics|embodied|agentic|genai|transformer|diffusion|midjourney|huggingface|nvidia)\b|人工智能|大模型|机器学习|深度学习|具身智能|智能体|算力|芯片|科技数码|极客/i,
    reasonLabel: "简介包含 AI / 大模型 / 前沿科技关键词"
  },
  {
    category: "投资 / 交易",
    keywords:
      /\b(vc|venture capital|angel investor|investor|portfolio|stocks|equities|nasdaq|nyse|options trading|day trader|quant|hedge fund|value investing|alpha|trader)\b|投资人|风险投资|创投|美股|港股|a股|炒股|量化|二级市场|价值投资|基金|期权|期货|交易员|实盘|持仓/i,
    reasonLabel: "简介包含股票交易 / 创投 / 二级市场投资关键词"
  },
  {
    category: "金融 / 宏观",
    keywords:
      /\b(macroeconomics|macro|federal reserve|fed|interest rate|inflation|treasury|bonds|forex|banking|cfa|economist|wall street|bloomberg|financial|fintech)\b|宏观|金融|经济学|美联储|利率|通胀|外汇|债券|银行|财报|华尔街|财经|投行|券商/i,
    reasonLabel: "简介包含金融财经 / 宏观经济关键词"
  },
  {
    category: "吃瓜 / 八卦",
    keywords:
      /\b(gossip|drama|meme|memes|shitpost|shitposting|parody|satire|funny|humor|celebrity|pop culture)\b|吃瓜|八卦|吐槽|沙雕|段子|搞笑|娱乐|网红|热搜|整活|抽象|梗图|树洞|神评/i,
    reasonLabel: "简介包含娱乐八卦 / 吃瓜段子 / 梗图特征"
  },
  {
    category: "创作者 / 自媒体",
    keywords:
      /\b(creator|youtuber|blogger|vlogger|podcaster|podcast|designer|ui\/ux|figma|illustrator|artist|3d|blender|photographer|photography|filmmaker|writer|author|newsletter|substack|kol|influencer)\b|创作者|自媒体|博主|up主|播客|设计师|插画|画师|摄影|导演|剪辑|写作者|专栏/i,
    reasonLabel: "简介包含内容创作 / 设计艺术 / 自媒体特征"
  },
  {
    category: "商业 / 创业",
    keywords:
      /\b(founder|co-founder|ceo|cto|coo|startup|entrepreneur|indie hacker|saas|b2b|e-commerce|shopify|marketing|growth|product manager)\b|创始人|联合创始人|创业|出海|跨境电商|产品经理|商业化|增长|品牌|主理人/i,
    reasonLabel: "简介包含创业管理 / 出海商业 / 产品增长关键词"
  },
  {
    category: "新闻 / 时政",
    keywords:
      /\b(breaking news|news|journalist|reporter|correspondent|press|media outlet|current affairs|geopolitics|politics|diplomacy|official|digest|daily)\b|日报|新闻|媒体|记者|时政|国际局势|快讯|资讯|社论|通讯社|官方账号/i,
    reasonLabel: "简介包含新闻媒体 / 时政资讯特征"
  },
  {
    category: "游戏 / 二次元",
    keywords:
      /\b(gamer|gaming|gamedev|indie game|steam|playstation|xbox|nintendo|esports|anime|manga|otaku|vtuber|cosplay|coser|genshin|acg)\b|游戏|主机|手游|独立游戏|电竞|二次元|动漫|番剧|漫画|原神|星穹铁道|同人|虚拟主播/i,
    reasonLabel: "简介包含游戏电竞 / 动漫二次元特征"
  }
];

export function classifyAccountWithHeuristics(
  account: Pick<
    BaseAccountRecord,
    | "name"
    | "screen_name"
    | "bio"
    | "followers_count"
    | "following_count"
    | "default_profile_image"
  >
): AiTagRecord {
  const combined = `${account.name || ""} @${account.screen_name || ""} ${account.bio || ""}`;

  const followers = account.followers_count ?? 0;
  const following = account.following_count ?? 0;
  if (
    following > 2000 &&
    followers < 120 &&
    (!account.bio || account.default_profile_image)
  ) {
    return {
      category: SPAM_CATEGORY_NAME,
      confidence: 0.78,
      reason: `关注 ${following} 人但粉丝仅 ${followers} 人，疑似批量营销/互粉小号`,
      source: "heuristic",
      tagged_at: nowIso()
    };
  }

  for (const rule of HEURISTIC_RULES) {
    if (rule.keywords.test(combined)) {
      return {
        category: rule.category,
        confidence: 0.84,
        reason: rule.reasonLabel,
        source: "heuristic",
        tagged_at: nowIso()
      };
    }
  }

  return {
    category: "生活 / 其他",
    confidence: 0.6,
    reason: account.bio ? "个人日常动态或综合兴趣账号" : "未填写简介，归入生活/其他",
    source: "heuristic",
    tagged_at: nowIso()
  };
}
