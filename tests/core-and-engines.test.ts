import { beforeEach, describe, expect, it } from "vitest";
import {
  acquireTaskLease,
  consumeAutoStartUnfollow,
  createMemoryAdapter,
  DEFAULT_AI_CATEGORIES,
  forceReleaseTaskLease,
  getActiveLocalLeaseOwners,
  getLocale,
  getStorageAdapter,
  loadDataset,
  loadSchedulerSettings,
  loadUnfollowQueue,
  rebuildUnfollowQueue,
  releaseAllLocalLeases,
  releaseTaskLease,
  requestAutoStartUnfollow,
  restoreFullDatasetFromAccounts,
  saveReviewChanges,
  saveSchedulerSettings,
  setLeaseLivenessChecker,
  setLocale,
  setStorageAdapter,
  STORAGE_KEYS,
  updateWhitelist,
  upsertBaseAccounts
} from "../src/shared/storage";
import { localizeCategory } from "../src/shared/i18n";
import {
  extractBottomCursor,
  extractSingleUserFromPayload,
  extractUsersFromFollowingPayload,
  parseFollowingTemplateFromCurl,
  parseFollowingTemplateFromRequest,
  parsePublicProfileHtml
} from "../src/shared/x-parser";
import {
  normalizeCsvRowsToAccounts,
  parseCSV,
  snowflakeToDate,
  toCSV
} from "../src/shared/utils";
import { classifyAccountWithHeuristics } from "../src/shared/ai-classifier";
import {
  computeFollowersAnalytics,
  computeRetentionScore,
  filterAndSortAccounts,
  DEFAULT_FILTERS,
  FOLLOWER_SMART_PRESET_RULES,
  getSmartRulesForScope,
  isAccountChecked,
  isSuspectedBotFollower,
  MAX_PROBE_BATCH_SIZE,
  SMART_PRESET_RULES
} from "../src/shared/smart-rules";
import { buildDemoFollowers } from "../src/shared/demo-data";
import {
  runFollowingExport,
  runMetricsEnrichment,
  runPassiveScrollExport,
  runProfileProbe,
  runUnfollowBatch,
  TaskController,
  type PageRpcBridge
} from "../src/shared/engines";
import {
  encodeTreeShareHash,
  decodeTreeShareHash,
  mergeFriendsForChristmasTree,
  parseInteractionsFromXPayloads
} from "../src/christmas/interaction-ranker";
import {
  computeHumanizedDelayMs,
  computeRolling24hQuota,
  evaluateSafetyPosture
} from "../src/shared/anti-ban";

describe("X Follow Cleaner Pro — Core & Engines", () => {
  beforeEach(() => {
    setStorageAdapter(createMemoryAdapter());
    setLeaseLivenessChecker(null);
  });

  it("decodes Snowflake IDs and strips secrets when capturing Following templates", () => {
    // 1750000000000000000 => Jan 2024
    const dt = snowflakeToDate("1750000000000000000");
    expect(dt).not.toBeNull();
    expect(dt!.getUTCFullYear()).toBe(2024);

    const url =
      'https://x.com/i/api/graphql/AbCdEf123/Following?variables=%7B%22userId%22%3A%22998877%22%2C%22count%22%3A20%2C%22cursor%22%3A%22old_cur%22%7D&features=%7B%22rweb%22%3Atrue%7D';
    const tpl = parseFollowingTemplateFromRequest(url, {
      authorization: "Bearer test-token",
      cookie: "auth_token=SECRET; ct0=CSRF_SECRET",
      "x-csrf-token": "CSRF_SECRET",
      "x-client-transaction-id": "tx-123"
    });

    expect(tpl).not.toBeNull();
    expect(tpl!.query_id).toBe("AbCdEf123");
    expect(tpl!.source_user_id).toBe("998877");
    expect(tpl!.variables.cursor).toBeUndefined();
    expect(tpl!.headers.cookie).toBeUndefined();
    expect(tpl!.headers["x-csrf-token"]).toBeUndefined();
    expect(tpl!.headers["x-client-transaction-id"]).toBe("tx-123");

    const curlText = `curl '${url}' -H 'authorization: Bearer curl-token' -H 'cookie: secret=1'`;
    const fromCurl = parseFollowingTemplateFromCurl(curlText);
    expect(fromCurl.capture_method).toBe("manual_curl");
    expect(fromCurl.source_user_id).toBe("998877");
  });

  it("extracts rich Following fields (mutual followed_by, bio, avatar, statuses_count) and cursor", () => {
    const mockGraphql = {
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            user_results: {
                              result: {
                                __typename: "User",
                                rest_id: "1001",
                                is_blue_verified: true,
                                core: { screen_name: "alice_ai", name: "Alice AI" },
                                avatar: {
                                  image_url: "https://pbs.twimg.com/profile_images/1/pic_normal.jpg"
                                },
                                profile_bio: { description: "LLM & Robotics Researcher" },
                                relationship_perspectives: { followed_by: true },
                                relationship_counts: { followers: 12000, following: 300 },
                                tweet_counts: { tweets: 450 }
                              }
                            }
                          }
                        }
                      },
                      {
                        content: {
                          itemContent: {
                            user_results: {
                              result: {
                                __typename: "User",
                                rest_id: "1002",
                                legacy: {
                                  screen_name: "zero_lurker",
                                  name: "Silent User",
                                  description: "",
                                  followed_by: false,
                                  followers_count: 2,
                                  friends_count: 900,
                                  statuses_count: 0,
                                  default_profile_image: true
                                }
                              }
                            }
                          }
                        }
                      },
                      {
                        content: {
                          cursorType: "Bottom",
                          value: "1899999999|0"
                        }
                      }
                    ]
                  }
                ]
              }
            }
          }
        }
      }
    };

    const users = extractUsersFromFollowingPayload(mockGraphql);
    expect(users).toHaveLength(2);
    expect(users[0]).toMatchObject({
      account_id: "1001",
      screen_name: "alice_ai",
      followed_by: true,
      bio: "LLM & Robotics Researcher",
      followers_count: 12000,
      statuses_count: 450
    });
    expect(users[0].avatar_url).toContain("_bigger.jpg");
    expect(users[1]).toMatchObject({
      account_id: "1002",
      followed_by: false,
      statuses_count: 0,
      default_profile_image: true
    });
    expect(extractBottomCursor(mockGraphql)).toBe("1899999999|0");
  });

  it("parses public profile HTML while ignoring nested quoted tweets and preferring own posts over reposts", () => {
    const htmlWithQuoteAndRepost = `
      <html><body>
        <article>
          <a href="/other_viral_author/status/1950000000000000000">Reposted newer tweet</a>
        </article>
        <article>
          <a href="/target_dev/status/1800000000000000000">Own post</a>
          <div class="quote">
            <article>
              <a href="/target_dev/status/1990000000000000000">Nested quoted tweet should be ignored!</a>
            </article>
          </div>
        </article>
      </body></html>
    `;

    const parsed = parsePublicProfileHtml(htmlWithQuoteAndRepost, "target_dev");
    expect(parsed.data_status).toBe("ok");
    // Should pick 1800000000000000000 (own post), NOT 1990000000000000000 (nested quote) or repost!
    expect(parsed.last_post_id).toBe("1800000000000000000");
    expect(parsed.is_repost_only).toBe(false);

    const suspendedHtml = `<html><body><div>Account suspended</div></body></html>`;
    expect(parsePublicProfileHtml(suspendedHtml, "someone").data_status).toBe("suspended");
  });

  it("enforces multi-account isolation, auto-marks 0-tweet accounts, and guards whitelisted users", async () => {
    await upsertBaseAccounts("777", [
      {
        account_id: "1",
        screen_name: "friend_mutual",
        name: "Friend",
        profile_url: "https://x.com/friend_mutual",
        avatar_url: "",
        bio: "Open source TypeScript dev",
        followed_by: true,
        is_blue_verified: false,
        verified_type: "",
        followers_count: 500,
        following_count: 300,
        statuses_count: 120,
        account_created_at: "",
        protected: false,
        default_profile_image: false
      },
      {
        account_id: "2",
        screen_name: "ghost_zero",
        name: "Ghost",
        profile_url: "https://x.com/ghost_zero",
        avatar_url: "",
        bio: "Daily giveaway follow back",
        followed_by: false,
        is_blue_verified: false,
        verified_type: "",
        followers_count: 5,
        following_count: 3000,
        statuses_count: 0,
        account_created_at: "",
        protected: false,
        default_profile_image: true
      }
    ]);

    // Second isolated account
    await upsertBaseAccounts("888", [
      {
        account_id: "9",
        screen_name: "other_acc",
        name: "Other",
        profile_url: "https://x.com/other_acc",
        avatar_url: "",
        bio: "",
        followed_by: false,
        is_blue_verified: false,
        verified_type: "",
        followers_count: 10,
        following_count: 10,
        statuses_count: 5,
        account_created_at: "",
        protected: false,
        default_profile_image: false
      }
    ]);

    const ds777 = await loadDataset("777");
    expect(ds777.accounts).toHaveLength(2);
    // 0-tweet account auto-probed as empty_timeline!
    expect(ds777.accounts.find((a) => a.account_id === "2")?.data_status).toBe("empty_timeline");

    // Whitelist friend_mutual via Smart Rule #1
    const protectRule = SMART_PRESET_RULES.find((r) => r.id === "protect_mutuals")!;
    const mutualIds = ds777.accounts.filter(protectRule.match).map((a) => a.account_id);
    expect(mutualIds).toEqual(["1"]);
    await updateWhitelist("777", mutualIds, true);

    // Attempt to mark both as 'remove' -> whitelisted #1 MUST stay 'keep'!
    await saveReviewChanges("777", [
      { account_id: "1", review_status: "remove" },
      { account_id: "2", review_status: "remove" }
    ]);
    const queueRes = await rebuildUnfollowQueue("777");
    expect(queueRes.queued).toBe(1);
    expect(queueRes.queue[0].account_id).toBe("2");

    // CSV round-trip compatibility + legacy 20-column CSV import check
    const updated777 = await loadDataset("777");
    const csv = toCSV(updated777.accounts, "777");
    const parsedRows = parseCSV(csv);
    const normalized = normalizeCsvRowsToAccounts(parsedRows);
    expect(normalized.sourceUserId).toBe("777");
    expect(normalized.accounts.find((a) => a.account_id === "1")?.whitelisted).toBe(true);
    expect(normalized.accounts.find((a) => a.account_id === "1")?.followed_by).toBe(true);

    // Automatic out-of-the-box classification + 12-category heuristic checks
    expect(updated777.accounts[0].ai_category).toBe("编程 / 开发");
    expect(updated777.accounts[1].ai_category).toBe("福利 / 营销号");
    expect(
      classifyAccountWithHeuristics({
        name: "Solana Builder",
        screen_name: "sol_defi",
        bio: "Onchain DeFi & Web3 protocol",
        followers_count: 1000,
        following_count: 200,
        default_profile_image: false
      }).category
    ).toBe("Web3 / 加密");
    expect(
      classifyAccountWithHeuristics({
        name: "吃瓜君",
        screen_name: "melon_daily",
        bio: "每日全网热搜吃瓜八卦与沙雕段子",
        followers_count: 5000,
        following_count: 100,
        default_profile_image: false
      }).category
    ).toBe("吃瓜 / 八卦");
    expect(
      classifyAccountWithHeuristics({
        name: "美股量化",
        screen_name: "quant_us",
        bio: "专注美股期权与二级市场价值投资",
        followers_count: 3000,
        following_count: 150,
        default_profile_image: false
      }).category
    ).toBe("投资 / 交易");
    expect(
      classifyAccountWithHeuristics({
        name: "宏观笔记",
        screen_name: "macro_fx",
        bio: "美联储利率、外汇与宏观经济财报分析",
        followers_count: 8000,
        following_count: 200,
        default_profile_image: false
      }).category
    ).toBe("金融 / 宏观");

    const oneWayFiltered = filterAndSortAccounts(updated777.accounts, {
      ...DEFAULT_FILTERS,
      relationship: "one_way"
    });
    expect(oneWayFiltered.map((a) => a.account_id)).toEqual(["2"]);
  });

  it("executes batch unfollow safely, blocks account mismatch, locks completed items, and defers on 429", async () => {
    await restoreFullDatasetFromAccounts("555001", [
      {
        source_user_id: "555001",
        account_id: "201",
        screen_name: "dormant_1",
        name: "Dormant 1",
        profile_url: "https://x.com/dormant_1",
        avatar_url: "",
        bio: "",
        followed_by: false,
        whitelisted: false,
        ai_category: "",
        ai_reason: "",
        ai_source: "",
        is_blue_verified: false,
        verified_type: "",
        followers_count: 10,
        following_count: 10,
        statuses_count: 0,
        account_created_at: "",
        protected: false,
        default_profile_image: false,
        last_post_at: "",
        inactive_days: null,
        last_post_id: "",
        last_post_url: "",
        data_status: "empty_timeline",
        fetched_at: new Date().toISOString(),
        review_status: "remove",
        unfollow_status: "",
        unfollowed_at: "",
        unfollow_http_status: "",
        unfollow_error: "",
        unfollow_attempt_count: 0,
        unfollow_started_at: ""
      },
      {
        source_user_id: "555001",
        account_id: "202",
        screen_name: "dormant_2",
        name: "Dormant 2",
        profile_url: "https://x.com/dormant_2",
        avatar_url: "",
        bio: "",
        followed_by: false,
        whitelisted: false,
        ai_category: "",
        ai_reason: "",
        ai_source: "",
        is_blue_verified: false,
        verified_type: "",
        followers_count: 10,
        following_count: 10,
        statuses_count: 0,
        account_created_at: "",
        protected: false,
        default_profile_image: false,
        last_post_at: "",
        inactive_days: null,
        last_post_id: "",
        last_post_url: "",
        data_status: "empty_timeline",
        fetched_at: new Date().toISOString(),
        review_status: "remove",
        unfollow_status: "",
        unfollowed_at: "",
        unfollow_http_status: "",
        unfollow_error: "",
        unfollow_attempt_count: 0,
        unfollow_started_at: ""
      }
    ]);

    // 1. Account mismatch must be blocked!
    const wrongAccountRpc: PageRpcBridge = {
      async getAuthState() {
        return { authenticated: true, loggedUserId: "999999", screenName: "wrong_user" };
      },
      async fetchFollowingPage() {
        throw new Error("unused");
      },
      async destroyFriendship() {
        return { ok: true, status: 200, bodyText: "{}" };
      }
    };

    await expect(
      runUnfollowBatch({
        sourceUserId: "555001",
        rpc: wrongAccountRpc,
        controller: new TaskController(),
        jitterVerifyLease: false
      })
    ).rejects.toThrow(/防串号拦截/);

    // 2. Auto-mode 429 rate-limit deferral on second user after first succeeds
    await saveSchedulerSettings({ mode: "auto", auto_status: "running", batch_interval_hours: 4 }, "555001");
    let callCount = 0;
    const rateLimitedRpc: PageRpcBridge = {
      async getAuthState() {
        return { authenticated: true, loggedUserId: "555001", screenName: "owner" };
      },
      async fetchFollowingPage() {
        throw new Error("unused");
      },
      async destroyFriendship({ targetUserId }) {
        callCount += 1;
        if (targetUserId === "201") {
          return { ok: true, status: 200, bodyText: '{"id":201}' };
        }
        return {
          ok: false,
          status: 429,
          bodyText: '{"errors":[{"code":88,"message":"Rate limit exceeded"}]}'
        };
      }
    };

    await expect(
      runUnfollowBatch({
        sourceUserId: "555001",
        batchSize: 2,
        intervalMs: 1000,
        humanJitter: false,
        coffeeBreak: false,
        unfollowMethod: "rest_api",
        deferMs: 3600_000,
        mode: "auto",
        rpc: rateLimitedRpc,
        controller: new TaskController(),
        jitterVerifyLease: false
      })
    ).rejects.toThrow(/自动批次已安全延后/);

    expect(callCount).toBe(2);

    // Verify 201 is permanently marked 'done' and removed from queue, while 202 remains scheduled!
    const afterDs = await loadDataset("555001");
    expect(afterDs.accounts.find((a) => a.account_id === "201")?.review_status).toBe("done");
    const remainingQueue = await loadUnfollowQueue("555001");
    expect(remainingQueue.map((q) => q.account_id)).toEqual(["202"]);

    const sched = await loadSchedulerSettings("555001");
    expect(sched.auto_status).toBe("scheduled");
    expect(sched.next_run_at).not.toBe("");
  });

  it("enforces 24h rolling safety cap, native DOM-click mode, humanized jitter, and zero-API passive scroll", async () => {
    const now = Date.now();
    const quota = computeRolling24hQuota(
      [
        { unfollow_status: "success", unfollowed_at: new Date(now - 2 * 3600_000).toISOString() },
        { unfollow_status: "success", unfollowed_at: new Date(now - 5 * 3600_000).toISOString() },
        // Older than 24h -> must NOT count toward rolling 24h quota!
        { unfollow_status: "success", unfollowed_at: new Date(now - 26 * 3600_000).toISOString() }
      ],
      2,
      now
    );
    expect(quota.usedLast24h).toBe(2);
    expect(quota.exhausted).toBe(true);
    expect(quota.nextSlotFreeAt).not.toBe("");

    const jitterSample = computeHumanizedDelayMs(3, true, () => 0.5);
    expect(jitterSample).toBeGreaterThanOrEqual(2500);
    expect(jitterSample).toBeLessThanOrEqual(4000);
    // Heavy-tail regime (roll >= 0.88) produces visibly longer human pause
    const tailSample = computeHumanizedDelayMs(3.5, true, () => 0.92);
    expect(tailSample).toBeGreaterThan(8000);

    await requestAutoStartUnfollow("666001");
    const firstConsume = await consumeAutoStartUnfollow();
    expect(firstConsume?.source_user_id).toBe("666001");
    // Must be one-shot so refreshing later does not re-trigger unexpectedly
    expect(await consumeAutoStartUnfollow()).toBeNull();
    expect(
      evaluateSafetyPosture({
        unfollowMethod: "dom_click",
        intervalSeconds: 12,
        dailyCap: 30,
        humanJitter: true
      }).level
    ).toBe("low");

    // Verify DOM-click mode uses domUnfollowUser (0 raw destroyFriendship calls) & respects dailyCap = 1!
    await restoreFullDatasetFromAccounts("666001", [
      {
        source_user_id: "666001",
        account_id: "301",
        screen_name: "dom_target_1",
        name: "DOM Target 1",
        profile_url: "https://x.com/dom_target_1",
        avatar_url: "",
        bio: "",
        followed_by: false,
        whitelisted: false,
        ai_category: "",
        ai_reason: "",
        ai_source: "",
        is_blue_verified: false,
        verified_type: "",
        followers_count: 10,
        following_count: 10,
        statuses_count: 0,
        account_created_at: "",
        protected: false,
        default_profile_image: false,
        last_post_at: "",
        inactive_days: null,
        last_post_id: "",
        last_post_url: "",
        data_status: "empty_timeline",
        fetched_at: new Date().toISOString(),
        review_status: "remove",
        unfollow_status: "",
        unfollowed_at: "",
        unfollow_http_status: "",
        unfollow_error: "",
        unfollow_attempt_count: 0,
        unfollow_started_at: ""
      },
      {
        source_user_id: "666001",
        account_id: "302",
        screen_name: "dom_target_2",
        name: "DOM Target 2",
        profile_url: "https://x.com/dom_target_2",
        avatar_url: "",
        bio: "",
        followed_by: false,
        whitelisted: false,
        ai_category: "",
        ai_reason: "",
        ai_source: "",
        is_blue_verified: false,
        verified_type: "",
        followers_count: 10,
        following_count: 10,
        statuses_count: 0,
        account_created_at: "",
        protected: false,
        default_profile_image: false,
        last_post_at: "",
        inactive_days: null,
        last_post_id: "",
        last_post_url: "",
        data_status: "empty_timeline",
        fetched_at: new Date().toISOString(),
        review_status: "remove",
        unfollow_status: "",
        unfollowed_at: "",
        unfollow_http_status: "",
        unfollow_error: "",
        unfollow_attempt_count: 0,
        unfollow_started_at: ""
      }
    ]);

    let domClicks = 0;
    let rawApiCalls = 0;
    let scrollSteps = 0;

    const safeDomRpc: PageRpcBridge = {
      async getAuthState() {
        return { authenticated: true, loggedUserId: "666001", screenName: "safe_owner" };
      },
      async passiveScrollStep() {
        scrollSteps += 1;
        return {
          onFollowingPage: true,
          reachedBottom: true,
          scrollHeight: 2400
        };
      },
      async domUnfollowUser() {
        domClicks += 1;
        return { ok: true, status: 200, bodyText: '{"dom_native_click":true}' };
      },
      async fetchFollowingPage() {
        rawApiCalls += 1;
        throw new Error("Should not call raw fetchFollowingPage in passive scroll mode!");
      },
      async destroyFriendship() {
        rawApiCalls += 1;
        throw new Error("Should not call raw destroyFriendship in dom_click mode!");
      }
    };

    // With dailyCap=1, even if batchSize=5, only 1 user may be unfollowed!
    const batchSummary = await runUnfollowBatch({
      sourceUserId: "666001",
      batchSize: 5,
      dailyCap: 1,
      intervalMs: 1000,
      humanJitter: false,
      coffeeBreak: false,
      unfollowMethod: "dom_click",
      mode: "manual",
      rpc: safeDomRpc,
      controller: new TaskController(),
      jitterVerifyLease: false
    });

    expect(batchSummary.succeeded).toBe(1);
    expect(domClicks).toBe(1);
    expect(rawApiCalls).toBe(0);

    // Next attempt within 24h must immediately trip the 24h hard safety cap!
    await expect(
      runUnfollowBatch({
        sourceUserId: "666001",
        batchSize: 5,
        dailyCap: 1,
        unfollowMethod: "dom_click",
        mode: "manual",
        rpc: safeDomRpc,
        controller: new TaskController(),
        jitterVerifyLease: false
      })
    ).rejects.toThrow(/24 小时防封安全熔断/);

    // Verify zero-API passive scroll stops cleanly when bottom is reached (fast-forwarded via controller)
    const fastCtrl = new TaskController();
    setTimeout(() => fastCtrl.stop(), 50);
    await runPassiveScrollExport({
      rpc: safeDomRpc,
      controller: fastCtrl
    });
    expect(scrollSteps).toBeGreaterThanOrEqual(1);
    expect(rawApiCalls).toBe(0);
  });

  it("caps single probe batch at 200 accounts and permanently skips accounts with checked marker", async () => {
    expect(MAX_PROBE_BATCH_SIZE).toBe(200);

    // Seed 245 unchecked accounts
    const bulkAccounts = Array.from({ length: 245 }, (_, idx) => ({
      account_id: String(800000 + idx),
      screen_name: `user_${idx}`,
      name: `User ${idx}`,
      profile_url: `https://x.com/user_${idx}`,
      avatar_url: "",
      bio: "Software developer",
      followed_by: false,
      is_blue_verified: false,
      verified_type: "",
      followers_count: 100,
      following_count: 100,
      statuses_count: 25,
      account_created_at: "",
      protected: false,
      default_profile_image: false
    }));

    await upsertBaseAccounts("909001", bulkAccounts);

    const probedHandles: string[] = [];
    const fastFetcher = async (screenName: string) => {
      probedHandles.push(screenName);
      return {
        status: 200,
        record: {
          last_post_at: new Date().toISOString(),
          inactive_days: 0,
          last_post_id: "1890000000000000000",
          last_post_url: `https://x.com/${screenName}/status/1890000000000000000`,
          data_status: "ok" as const,
          fetched_at: new Date().toISOString()
        }
      };
    };

    // Run #1: even if caller passes limit=999, engine must cap at 200!
    const afterBatch1 = await runProfileProbe({
      sourceUserId: "909001",
      limit: 999,
      intervalMs: 1, // clamped to 500ms internally per worker, use concurrency 8
      concurrency: 8,
      fetcher: fastFetcher,
      controller: new TaskController(),
      jitterVerifyLease: false
    });

    expect(probedHandles).toHaveLength(200);
    expect(afterBatch1.accounts.filter((a) => isAccountChecked(a))).toHaveLength(200);

    // Run #2: must automatically skip all 200 checked accounts and only probe the remaining 45!
    const batch1Set = new Set(probedHandles);
    probedHandles.length = 0;

    const afterBatch2 = await runProfileProbe({
      sourceUserId: "909001",
      limit: 200,
      intervalMs: 1,
      concurrency: 8,
      fetcher: fastFetcher,
      controller: new TaskController(),
      jitterVerifyLease: false
    });

    expect(probedHandles).toHaveLength(45);
    // Zero overlap with batch 1!
    expect(probedHandles.some((h) => batch1Set.has(h))).toBe(false);
    expect(afterBatch2.accounts.filter((a) => isAccountChecked(a))).toHaveLength(245);
  }, 35_000);

  it("preserves deep following_cursor across Page-1 reloads and resumes directly at #251", async () => {
    // 1. User already collected 250 accounts with deep cursor "CURSOR_AT_250"
    const initial250 = Array.from({ length: 250 }, (_, idx) => ({
      account_id: String(500000 + idx),
      screen_name: `collected_${idx}`,
      name: `Collected ${idx}`,
      profile_url: `https://x.com/collected_${idx}`,
      avatar_url: "",
      bio: "Web3 builder",
      followed_by: false,
      is_blue_verified: false,
      verified_type: "",
      followers_count: 200,
      following_count: 100,
      statuses_count: 15,
      account_created_at: "",
      protected: false,
      default_profile_image: false
    }));

    await upsertBaseAccounts("303001", initial250, {
      following_cursor: "CURSOR_AT_250",
      following_page: 3,
      completed_following: false
    });

    // 2. Simulate reopening x.com/following -> Page 1 passive response arrives with "CURSOR_AT_20"
    await upsertBaseAccounts("303001", initial250.slice(0, 20), {
      following_cursor: "CURSOR_AT_20",
      preserveExistingCursor: true
    });

    const afterReload = await loadDataset("303001");
    // Deep cursor MUST still be locked at "CURSOR_AT_250"!
    expect(afterReload.following_cursor).toBe("CURSOR_AT_250");
    expect(afterReload.following_page).toBe(3);

    // 3. Clicking "Continue Export" must pass cursor="CURSOR_AT_250" on the VERY FIRST request!
    const seenCursors: Array<string | undefined> = [];
    const resumeRpc: PageRpcBridge = {
      async getAuthState() {
        return { authenticated: true, loggedUserId: "303001", screenName: "me" };
      },
      async fetchFollowingPage({ variables }) {
        seenCursors.push(variables.cursor as string | undefined);
        return {
          ok: true,
          status: 200,
          errorText: "",
          data: {
            entries: [
              {
                user_results: {
                  result: {
                    rest_id: "500250",
                    core: { screen_name: "collected_250", name: "Person 251" },
                    legacy: { statuses_count: 10 }
                  }
                }
              },
              {
                cursorType: "Bottom",
                value: "0|END"
              }
            ]
          }
        };
      },
      async destroyFriendship() {
        return { ok: true, status: 200, bodyText: "{}" };
      }
    };

    const resumedDs = await runFollowingExport({
      template: {
        endpoint: "https://x.com/i/api/graphql/xyz/Following",
        query_id: "xyz",
        source_user_id: "303001",
        variables: { userId: "303001" },
        headers: {},
        captured_at: new Date().toISOString(),
        capture_method: "auto_hook"
      },
      rpc: resumeRpc,
      controller: new TaskController(),
      jitterVerifyLease: false
    });

    expect(seenCursors).toEqual(["CURSOR_AT_250"]);
    expect(resumedDs.accounts).toHaveLength(251);
    expect(resumedDs.completed_following).toBe(true);
  });

  it("parses /Followers templates, isolates followers storage, and shares the whitelist across scopes", async () => {
    const url =
      "https://x.com/i/api/graphql/FoLLoW99/Followers?variables=%7B%22userId%22%3A%22404001%22%2C%22count%22%3A20%7D";
    const tpl = parseFollowingTemplateFromRequest(url, {});
    expect(tpl?.scope).toBe("followers");
    const blueTpl = parseFollowingTemplateFromRequest(
      url.replace("/Followers?", "/BlueVerifiedFollowers?"),
      {}
    );
    expect(blueTpl?.scope).toBe("followers");
    const followingTpl = parseFollowingTemplateFromRequest(
      url.replace("/Followers?", "/Following?"),
      {}
    );
    expect(followingTpl?.scope).toBe("following");

    const users = extractUsersFromFollowingPayload({
      entries: [
        {
          user_results: {
            result: {
              rest_id: "9001",
              core: { screen_name: "mutual_fan", name: "Mutual Fan" },
              relationship_perspectives: { following: true, followed_by: true }
            }
          }
        },
        {
          user_results: {
            result: {
              rest_id: "9002",
              core: { screen_name: "bot_fan", name: "Bot Fan" },
              legacy: {
                following: false,
                followed_by: true,
                statuses_count: 0,
                default_profile_image: true,
                followers_count: 0,
                friends_count: 2000
              }
            }
          }
        }
      ]
    });
    expect(users.find((u) => u.account_id === "9001")?.following).toBe(true);
    expect(users.find((u) => u.account_id === "9002")?.following).toBe(false);

    await upsertBaseAccounts("404001", users, { scope: "followers" });
    const followersDs = await loadDataset("404001", "followers");
    const followingDs = await loadDataset("404001", "following");
    expect(followersDs.accounts).toHaveLength(2);
    expect(followingDs.accounts).toHaveLength(0);

    // Mutual filter in followers scope uses `following`
    const mutualOnly = filterAndSortAccounts(
      followersDs.accounts,
      { ...DEFAULT_FILTERS, relationship: "mutual" },
      "followers"
    );
    expect(mutualOnly.map((a) => a.account_id)).toEqual(["9001"]);

    // Whitelist shared: whitelisting 9002 blocks remove in followers scope
    await updateWhitelist("404001", ["9002"], true);
    await saveReviewChanges(
      "404001",
      [{ account_id: "9002", review_status: "remove" }],
      { scope: "followers" }
    );
    const q = await rebuildUnfollowQueue("404001", "followers");
    expect(q.queued).toBe(0);
    const reloaded = await loadDataset("404001", "followers");
    expect(reloaded.accounts.find((a) => a.account_id === "9002")?.whitelisted).toBe(true);
  });

  it("computes follower analytics and detects zombie / spam followers", () => {
    const followers = buildDemoFollowers("88482026").map((a) => ({
      ...a,
      ai_category: classifyAccountWithHeuristics(a).category
    }));
    const analytics = computeFollowersAnalytics(followers);
    expect(analytics.total).toBe(followers.length);
    expect(analytics.mutualCount).toBe(3);
    expect(analytics.suspectedBotCount).toBeGreaterThanOrEqual(3);
    expect(analytics.healthyScore).toBeLessThan(100);
    expect(analytics.topCategories.length).toBeGreaterThan(0);

    const rules = getSmartRulesForScope("followers");
    expect(rules).toBe(FOLLOWER_SMART_PRESET_RULES);
    const zombieRule = rules.find((r) => r.id === "zombie_bot_followers")!;
    const zombieIds = followers.filter(zombieRule.match).map((a) => a.screen_name);
    expect(zombieIds).toContain("user_8392018492");
    expect(zombieIds).toContain("bot_shell_0042");
    expect(zombieIds).not.toContain("solana_builder_cn");

    const protectRule = rules.find((r) => r.id === "protect_follower_mutuals")!;
    expect(followers.filter(protectRule.match)).toHaveLength(3);
    expect(isSuspectedBotFollower(followers.find((a) => a.screen_name === "nextjs_hacker")!)).toBe(
      false
    );
  });

  it("removes followers via rpc.removeFollower in followers scope without touching following queue", async () => {
    const demo = buildDemoFollowers("606001").map((a) => ({
      ...a,
      review_status:
        a.screen_name === "bot_shell_0042" || a.screen_name === "free_usdt_drop888"
          ? ("remove" as const)
          : ("" as const)
    }));
    await restoreFullDatasetFromAccounts("606001", demo, "followers");

    const removed: string[] = [];
    let destroyCalls = 0;
    const rpc: PageRpcBridge = {
      async getAuthState() {
        return { authenticated: true, loggedUserId: "606001", screenName: "me" };
      },
      async fetchFollowingPage() {
        return { ok: true, status: 200, data: {}, errorText: "" };
      },
      async destroyFriendship() {
        destroyCalls += 1;
        return { ok: true, status: 200, bodyText: "{}" };
      },
      async removeFollower({ targetUserId, expectedSourceUserId }) {
        expect(expectedSourceUserId).toBe("606001");
        removed.push(targetUserId);
        return { ok: true, status: 200, bodyText: '{"data":{}}' };
      }
    };

    const result = await runUnfollowBatch({
      sourceUserId: "606001",
      scope: "followers",
      intervalMs: 1000,
      humanJitter: false,
      coffeeBreak: false,
      unfollowMethod: "dom_click",
      rpc,
      controller: (() => {
        const c = new TaskController();
        c.waitInterruptible = async () => true;
        return c;
      })(),
      jitterVerifyLease: false
    });

    expect(result.succeeded).toBe(2);
    expect(destroyCalls).toBe(0);
    expect(removed.sort()).toEqual(["200004", "200005"]);

    const after = await loadDataset("606001", "followers");
    expect(
      after.accounts.filter((a) => a.review_status === "done").map((a) => a.account_id).sort()
    ).toEqual(["200004", "200005"]);
    expect(await loadUnfollowQueue("606001", "following")).toHaveLength(0);
  });

  it("includes Adult / NSFW default category and supports ZH/EN locale persistence and translation", async () => {
    expect(DEFAULT_AI_CATEGORIES).toContain("成人 / NSFW");

    expect(
      classifyAccountWithHeuristics({
        name: "Luna 18+",
        screen_name: "luna_vip",
        bio: "NSFW model · Exclusive content on OnlyFans",
        followers_count: 15000,
        following_count: 100,
        default_profile_image: false
      }).category
    ).toBe("成人 / NSFW");

    expect(
      classifyAccountWithHeuristics({
        name: "小糖",
        screen_name: "sugar_pic",
        bio: "每日分享私房写真与福利姬涩图",
        followers_count: 8000,
        following_count: 50,
        default_profile_image: false
      }).category
    ).toBe("成人 / NSFW");

    await setLocale("en");
    expect(await getLocale()).toBe("en");
    expect(localizeCategory("成人 / NSFW", "en")).toBe("Adult / NSFW");
    expect(localizeCategory("Web3 / 加密", "en")).toBe("Web3 / Crypto");
    expect(localizeCategory("成人 / NSFW", "zh")).toBe("成人 / NSFW");

    await setLocale("zh");
    expect(await getLocale()).toBe("zh");
  });

  it("ranks low-post + low-follower ghost accounts ahead of low-post high-follower official accounts", () => {
    const base = {
      source_user_id: "1",
      profile_url: "https://x.com/test",
      avatar_url: "",
      bio: "",
      followed_by: false,
      whitelisted: false,
      ai_category: "",
      ai_reason: "",
      ai_source: "" as const,
      verified_type: "",
      following_count: 10,
      account_created_at: "",
      protected: false,
      default_profile_image: false,
      last_post_at: "",
      inactive_days: null,
      last_post_id: "",
      last_post_url: "",
      data_status: "" as const,
      fetched_at: "",
      review_status: "" as const,
      unfollow_status: "" as const,
      unfollowed_at: "",
      unfollow_http_status: "" as const,
      unfollow_error: "",
      unfollow_attempt_count: 0,
      unfollow_started_at: ""
    };

    const officialLowPost = {
      ...base,
      account_id: "10",
      screen_name: "dsh_official",
      name: "Official Big Brand",
      is_blue_verified: true,
      followers_count: 350_000,
      statuses_count: 4
    };
    const ghostSmall = {
      ...base,
      account_id: "11",
      screen_name: "ghost_small",
      name: "Ghost",
      is_blue_verified: false,
      followers_count: 5,
      statuses_count: 2
    };
    const suspendedDead = {
      ...base,
      account_id: "12",
      screen_name: "dead_suspended",
      name: "Dead",
      is_blue_verified: false,
      followers_count: 2000,
      statuses_count: 100,
      data_status: "suspended" as const
    };

    expect(computeRetentionScore(ghostSmall)).toBeLessThan(
      computeRetentionScore(officialLowPost)
    );
    const sorted = filterAndSortAccounts(
      [officialLowPost, ghostSmall, suspendedDead],
      { ...DEFAULT_FILTERS, sortBy: "cleanup_priority" }
    );
    expect(sorted.map((a) => a.screen_name)).toEqual([
      "dead_suspended",
      "ghost_small",
      "dsh_official"
    ]);
  });

  it("parses X new Relay api.x.com/graphql followersQuery/followingQuery URLs, camelCase users, pageInfo cursors, and excludes owner", async () => {
    const realRelayFollowersUrl =
      "https://api.x.com/graphql/IfZSm62KcgxeGkB-XkwtqA/followersQuery?variables=%7B%22screenName%22%3A%22CrazyAIAgent%22%2C%22count%22%3A20%2C%22cursor%22%3Anull%2C%22__relay_internal__pv__timelineuserbioautotranslationrelayprovider%22%3Atrue%7D";
    const whoToFollowUrl =
      "https://api.x.com/graphql/uvEjVUb7VaFA_rszYc_YDA/whoToFollowListQuery?variables=%7B%22profileUserId%22%3A%2242866784%22%7D";

    // Must ignore whoToFollowListQuery
    expect(parseFollowingTemplateFromRequest(whoToFollowUrl, {}, "auto_hook", "777001")).toBeNull();

    // Must parse Relay followersQuery with screenName + fallback loggedUserId
    const tpl = parseFollowingTemplateFromRequest(
      realRelayFollowersUrl,
      {},
      "auto_hook",
      "777001"
    );
    expect(tpl).not.toBeNull();
    expect(tpl!.scope).toBe("followers");
    expect(tpl!.source_user_id).toBe("777001");
    expect(tpl!.source_screen_name).toBe("CrazyAIAgent");
    expect(tpl!.endpoint).toBe(
      "https://api.x.com/graphql/IfZSm62KcgxeGkB-XkwtqA/followersQuery"
    );
    expect(tpl!.variables.screenName).toBe("CrazyAIAgent");

    const relayFollowingTpl = parseFollowingTemplateFromRequest(
      realRelayFollowersUrl.replace("/followersQuery?", "/followingQuery?"),
      {},
      "auto_hook",
      "777001"
    );
    expect(relayFollowingTpl?.scope).toBe("following");

    // Extract Relay camelCase user nodes + pageInfo.endCursor, excluding the owner (777001)
    const relayPayload = {
      data: {
        userByScreenName: {
          __typename: "User",
          restId: "777001",
          screenName: "CrazyAIAgent",
          followers: {
            edges: [
              {
                node: {
                  __typename: "User",
                  restId: "88001",
                  isBlueVerified: true,
                  core: { screenName: "relay_fan", name: "Relay Fan" },
                  profileBio: { description: "AI Agent Engineer" },
                  relationshipPerspectives: { following: true, followedBy: true },
                  relationshipCounts: { followers: 5200, following: 310 },
                  tweetCounts: { tweets: 880 }
                }
              }
            ],
            pageInfo: {
              endCursor: "RELAY_CUR_2",
              hasNextPage: true
            }
          }
        }
      }
    };

    const extracted = extractUsersFromFollowingPayload(relayPayload, "777001");
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      account_id: "88001",
      screen_name: "relay_fan",
      following: true,
      followed_by: true,
      is_blue_verified: true,
      followers_count: 5200,
      statuses_count: 880
    });
    expect(extractBottomCursor(relayPayload)).toBe("RELAY_CUR_2");

    // Verify runFollowingExport preserves Relay screenName + __relay_internal__ variables without injecting userId!
    const sentVars: Record<string, unknown>[] = [];
    const relayRpc: PageRpcBridge = {
      async getAuthState() {
        return { authenticated: true, loggedUserId: "777001", screenName: "CrazyAIAgent" };
      },
      async fetchFollowingPage({ variables }) {
        sentVars.push(variables);
        return {
          ok: true,
          status: 200,
          errorText: "",
          data: {
            data: {
              followers: {
                edges: relayPayload.data.userByScreenName.followers.edges,
                pageInfo: { endCursor: null, hasNextPage: false }
              }
            }
          }
        };
      },
      async destroyFriendship() {
        return { ok: true, status: 200, bodyText: "{}" };
      }
    };

    const ds = await runFollowingExport({
      scope: "followers",
      template: tpl!,
      rpc: relayRpc,
      controller: new TaskController(),
      jitterVerifyLease: false
    });
    expect(sentVars[0].screenName).toBe("CrazyAIAgent");
    expect(sentVars[0].userId).toBeUndefined();
    expect(sentVars[0].cursor).toBeNull();
    expect(ds.accounts).toHaveLength(1);
    expect(ds.completed_following).toBe(true);
  });

  it("parses verification.is_blue_verified, core.created_at_ms, and batch-enriches missing Relay counts without clobbering them", async () => {
    // 1. Real live Relay followersQuery user shape (omits relationship_counts & tweet_counts, nests is_blue_verified under verification)
    const liveRelayListPayload = {
      data: {
        user_result_by_screen_name: {
          result: {
            __typename: "User",
            followers_timeline: {
              timeline: {
                instructions: [
                  {
                    __typename: "TimelineAddEntries",
                    entries: [
                      {
                        entry_id: "user-2116538239410659328",
                        content: {
                          content: {
                            user_results: {
                              result: {
                                __typename: "User",
                                rest_id: "2116538239410659328",
                                avatar: { image_url: "https://pbs.twimg.com/a_normal.jpg" },
                                core: { name: "why tree", screen_name: "whytree2" },
                                is_followed_by: true,
                                is_following: true,
                                privacy: { protected: false },
                                profile_bio: { description: "AI learner" },
                                relationship_perspectives: { followed_by: true, following: true },
                                verification: { is_blue_verified: true }
                              }
                            }
                          }
                        }
                      },
                      {
                        entry_id: "user-1879651867288018944",
                        content: {
                          content: {
                            user_results: {
                              result: {
                                __typename: "User",
                                rest_id: "1879651867288018944",
                                core: { name: "First Lady Melania Trump", screen_name: "FLOTUS" },
                                is_followed_by: false,
                                is_following: true,
                                profile_bio: { description: "First Lady of the United States" },
                                relationship_perspectives: { followed_by: false, following: true },
                                verification: { is_blue_verified: true }
                              }
                            }
                          }
                        }
                      },
                      {
                        entry_id: "cursor-bottom-999",
                        content: { value: "NEXT_RELAY_CURSOR" }
                      }
                    ]
                  }
                ]
              }
            }
          }
        }
      }
    };

    const listUsers = extractUsersFromFollowingPayload(liveRelayListPayload);
    expect(listUsers).toHaveLength(2);
    expect(listUsers[0]).toMatchObject({
      account_id: "2116538239410659328",
      screen_name: "whytree2",
      is_blue_verified: true,
      followed_by: true,
      following: true,
      followers_count: null,
      statuses_count: null
    });
    expect(extractBottomCursor(liveRelayListPayload)).toBe("NEXT_RELAY_CURSOR");

    // Seed dataset with a saved deep cursor that enrichment MUST preserve!
    await upsertBaseAccounts("999001", listUsers, {
      scope: "following",
      following_cursor: "DEEP_CURSOR_77",
      following_page: 5
    });

    // 2. Real Relay UserByScreenName (withIdentity: true) response for FLOTUS + suspended account
    const ubsFlotus = {
      data: {
        user_result_by_screen_name: {
          result: {
            __typename: "User",
            rest_id: "1879651867288018944",
            core: {
              created_at_ms: 1736978910932,
              name: "First Lady Melania Trump",
              screen_name: "FLOTUS"
            },
            profile_bio: { description: "First Lady of the United States" },
            relationship_counts: { followers: 14867405, following: 45 },
            relationship_perspectives: { followed_by: false, following: true },
            tweet_counts: { media_tweets: 221, tweets: 807 },
            verification: { is_blue_verified: true, verified_type: "Government" }
          }
        }
      }
    };

    const singleParsed = extractSingleUserFromPayload(ubsFlotus);
    expect(singleParsed.user).toMatchObject({
      account_id: "1879651867288018944",
      followers_count: 14867405,
      following_count: 45,
      statuses_count: 807,
      is_blue_verified: true,
      verified_type: "Government"
    });
    expect(singleParsed.user?.account_created_at).toContain("2025-01-15");

    // Run metrics enrichment prioritizing FLOTUS first
    const fetchedHandles: string[] = [];
    const enrichCtrl = new TaskController();
    enrichCtrl.waitInterruptible = async () => true;

    const enrichRes = await runMetricsEnrichment({
      sourceUserId: "999001",
      scope: "following",
      limit: 100,
      priorityAccountIds: ["1879651867288018944"],
      controller: enrichCtrl,
      jitterVerifyLease: false,
      fetcher: async (screenName) => {
        fetchedHandles.push(screenName);
        if (screenName === "FLOTUS") {
          return { ok: true, status: 200, data: ubsFlotus };
        }
        return {
          ok: true,
          status: 200,
          data: {
            data: {
              user_result_by_screen_name: {
                result: { __typename: "UserUnavailable", reason: "Suspended" }
              }
            }
          }
        };
      }
    });

    expect(fetchedHandles[0]).toBe("FLOTUS");
    expect(enrichRes.enriched).toBe(1);
    expect(enrichRes.unavailable).toBe(1);
    expect(enrichRes.remainingMissing).toBe(0);
    // Deep cursor MUST stay untouched
    expect(enrichRes.dataset.following_cursor).toBe("DEEP_CURSOR_77");

    const flotusAfter = enrichRes.dataset.accounts.find((a) => a.screen_name === "FLOTUS")!;
    expect(flotusAfter.followers_count).toBe(14867405);
    expect(flotusAfter.statuses_count).toBe(807);
    expect(flotusAfter.verified_type).toBe("Government");

    const suspendedAfter = enrichRes.dataset.accounts.find((a) => a.screen_name === "whytree2")!;
    expect(suspendedAfter.data_status).toBe("suspended");

    // 3. Re-upserting lean Relay list item with null counts MUST NOT clobber enriched counts!
    await upsertBaseAccounts("999001", listUsers, {
      scope: "following",
      preserveExistingCursor: true
    });
    const afterLeanRefresh = await loadDataset("999001", "following");
    expect(afterLeanRefresh.accounts.find((a) => a.screen_name === "FLOTUS")?.followers_count).toBe(
      14867405
    );

    // 4. Composite retention sort places known accounts ahead of un-enriched null-count accounts
    const unknownNullAcc = {
      ...flotusAfter,
      account_id: "99999",
      screen_name: "not_enriched_yet",
      is_blue_verified: false,
      followers_count: null,
      following_count: null,
      statuses_count: null,
      inactive_days: null,
      data_status: "" as const
    };
    expect(computeRetentionScore(flotusAfter)).toBeLessThan(
      computeRetentionScore(unknownNullAcc)
    );
  });

  it("automatically reclaims stale ghost task leases from closed tabs while still blocking genuinely live tabs", async () => {
    const uid = "777888";
    const key = STORAGE_KEYS.taskLease(uid, "unfollow");

    // Simulate a stale lease left behind by a refreshed/closed tab (expires 60s in the future)
    await getStorageAdapter().set(key, {
      key,
      owner_id: "dead-tab-owner-123",
      task_type: "unfollow",
      source_user_id: uid,
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      expires_at: Date.now() + 60_000,
      ttl_ms: 60_000,
      last_heartbeat: Date.now()
    });

    // 1. When liveness checker confirms the old owner tab is genuinely alive -> must block!
    setLeaseLivenessChecker(async (ownerId) => ownerId === "dead-tab-owner-123");
    await expect(acquireTaskLease(uid, "unfollow", 35_000, false)).rejects.toThrow(
      /另一个标签页正在运行/
    );

    // 2. When liveness checker confirms NO open tab holds that owner_id -> automatically reclaim!
    setLeaseLivenessChecker(async () => false);
    const reclaimed = await acquireTaskLease(uid, "unfollow", 35_000, false);
    expect(reclaimed.owner_id).not.toBe("dead-tab-owner-123");
    expect(getActiveLocalLeaseOwners()).toContain(reclaimed.owner_id);

    // 3. Same-tab duplicate attempt must be blocked with a clear same-page error
    await expect(acquireTaskLease(uid, "unfollow", 35_000, false)).rejects.toThrow(
      /当前页面正在运行/
    );

    // 4. forceSteal=true or releaseAllLocalLeases cleanly unlocks
    await releaseAllLocalLeases();
    expect(getActiveLocalLeaseOwners()).not.toContain(reclaimed.owner_id);
    const afterRelease = await acquireTaskLease(uid, "unfollow", 35_000, false);
    await forceReleaseTaskLease(uid, "unfollow");
    await releaseTaskLease(afterRelease);
    const finalLease = await acquireTaskLease(uid, "unfollow", 35_000, false);
    expect(finalLease.owner_id).toBeTruthy();
    await releaseTaskLease(finalLease);
  });

  it("ranks frequent X interactions for the Christmas Tree card and round-trips URL hash payloads", () => {
    const mockNotifPayload = {
      globalObjects: {
        users: {
          "100": { id_str: "100", screen_name: "CrazyAIAgent", name: "狂热AI", profile_image_url_https: "https://pbs.twimg.com/me_normal.jpg" },
          "201": { id_str: "201", screen_name: "best_friend", name: "Best Friend", profile_image_url_https: "https://pbs.twimg.com/bf_normal.jpg" },
          "202": { id_str: "202", screen_name: "casual_liker", name: "Liker", profile_image_url_https: "https://pbs.twimg.com/lk_normal.jpg" }
        },
        tweets: {
          t1: { user_id_str: "201", in_reply_to_status_id_str: "999", in_reply_to_screen_name: "CrazyAIAgent" },
          t2: { user_id_str: "100", in_reply_to_screen_name: "best_friend", entities: { user_mentions: [{ screen_name: "best_friend" }] } }
        },
        notifications: {
          n1: {
            message: { text: "Liker liked your post" },
            template: { aggregateUserActionsV1: { fromUsers: [{ user: { id: "202" } }] } }
          }
        }
      }
    };

    const ranked = parseInteractionsFromXPayloads([mockNotifPayload], "CrazyAIAgent", "100");
    // Self excluded; frequent reply partner ranks above single liker
    expect(ranked.map((r) => r.screen_name)).toEqual(["best_friend", "casual_liker"]);
    expect(ranked[0].avatar_url).toContain("_400x400.jpg");

    const merged = mergeFriendsForChristmasTree({
      liveInteractions: ranked,
      localAccounts: [
        {
          screen_name: "mutual_vip",
          name: "Mutual VIP",
          avatar_url: "https://pbs.twimg.com/vip_normal.jpg",
          followed_by: true,
          following: true,
          whitelisted: true,
          is_blue_verified: true,
          followers_count: 5000,
          inactive_days: 3
        }
      ],
      selfScreenName: "CrazyAIAgent",
      limit: 24
    });
    expect(merged.map((m) => m.screen_name)).toContain("mutual_vip");

    const hash = encodeTreeShareHash({
      self: { screen_name: "CrazyAIAgent", name: "狂热AI", avatar_url: "https://pbs.twimg.com/me_400x400.jpg" },
      friends: merged
    });
    const decoded = decodeTreeShareHash(`#xmas=${hash}`);
    expect(decoded).not.toBeNull();
    expect(decoded?.self.name).toBe("狂热AI");
    expect(decoded?.friends.length).toBe(3);
  });
});
