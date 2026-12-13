import { describe, expect, it, vi } from "vitest";
import { loadChannelsConfig, resolveRuntimeOptions } from "../src/config.mjs";
import { reportToControlPlane, syncWithControlPlane } from "../src/control-plane.mjs";
import { computeNextRunMs, parseScheduleHours } from "../src/daemon.mjs";
import { fetchText } from "../src/fetchers.mjs";
import {
  buildIdempotencyKey,
  canonicalizeUrl,
  isPromoOrLowQuality,
  sanitizeBubbleText,
  stripHtml,
  titleSimilarity,
} from "../src/normalize.mjs";
import { publishBatch, TwoSomeoneApiError, TwoSomeoneClient } from "../src/publisher.mjs";
import { selectCandidates } from "../src/select.mjs";
import { composeBubbleContent, formatItemForBubble, MAX_BUBBLE_LEN } from "../src/summarize.mjs";

describe("normalize", () => {
  it("strips tracking query params while preserving meaningful article query params", () => {
    expect(
      canonicalizeUrl("https://www.gcores.com/articles/12345/?utm_source=rss&spm=1.2&id=9#top"),
    ).toBe("https://www.gcores.com/articles/12345?id=9");

    // WordPress / forum article IDs (?p=123, ?s=foo) must NOT be stripped
    expect(canonicalizeUrl("https://blog.example.com/?p=123&utm_medium=social")).toBe(
      "https://blog.example.com/?p=123",
    );

    expect(
      canonicalizeUrl("https://www.bilibili.com/video/BV1xx411c7mD/?vd_source=abc&spm_id_from=333.1007"),
    ).toBe("https://www.bilibili.com/video/BV1xx411c7mD");

    expect(stripHtml("Tom &amp; Jerry &#8217;s &lt;b&gt;show&lt;/b&gt;")).toBe("Tom & Jerry ’s <b>show</b>");
  });

  it("produces deterministic ASCII idempotencyKey within 1-128 chars", () => {
    const k1 = buildIdempotencyKey("game", "https://www.gcores.com/articles/12345");
    const k2 = buildIdempotencyKey("game", "https://www.gcores.com/articles/12345");
    const k3 = buildIdempotencyKey("tech", "https://www.gcores.com/articles/12345");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(/^[\x21-\x7e]{1,128}$/.test(k1)).toBe(true);
  });

  it("filters promo/ad items and detects cross-source similar titles", () => {
    expect(isPromoOrLowQuality({ title: "限时特惠领券立减50元到手价99元", summary: "" })).toBe(true);
    expect(isPromoOrLowQuality({ title: "《丝之歌》发售日公开，Steam商店页更新", summary: "" })).toBe(false);

    expect(
      titleSimilarity(
        "《怪物猎人：荒野》全新大型免费更新将于下周上线",
        "【快讯】《怪物猎人：荒野》全新大型免费更新下周正式上线",
      ),
    ).toBeGreaterThan(0.65);

    expect(
      titleSimilarity("OBS Studio 32.0 正式发布，新增多项编码优化", "任天堂直面会公布马力欧新作"),
    ).toBeLessThan(0.2);
  });

  it("neutralizes @mentions to full-width ＠", () => {
    expect(sanitizeBubbleText("感谢 @someone 分享")).toBe("感谢 ＠someone 分享");
  });
});

describe("selectCandidates", () => {
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const recent = new Date(nowMs - 2 * 3600_000);
  const stale = new Date(nowMs - 96 * 3600_000);

  it("deduplicates cross-source near-duplicates and round-robins across sources fairly", () => {
    const raw = [
      // High-frequency source flooding 3 entries
      { sourceId: "ithome", sourceName: "IT之家", sourcePriority: 7, title: "微软发布全新 VS Code 1.110 更新支持多代理协作", link: "https://ithome.com/1", summary: "详情", publishedAt: recent },
      { sourceId: "ithome", sourceName: "IT之家", sourcePriority: 7, title: "苹果推送 iOS 20.2 开发者测试版修复续航问题", link: "https://ithome.com/2", summary: "详情", publishedAt: recent },
      { sourceId: "ithome", sourceName: "IT之家", sourcePriority: 7, title: "限时领券立减200元京东耳机秒杀", link: "https://ithome.com/ad", summary: "详情", publishedAt: recent },
      // Curated source with higher priority covering the same VS Code topic + another unique one
      { sourceId: "sspai", sourceName: "少数派", sourcePriority: 10, title: "微软发布全新 VS Code 1.110 更新，原生支持多代理协作", link: "https://sspai.com/1", summary: "深度解读", publishedAt: recent },
      { sourceId: "sspai", sourceName: "少数派", sourcePriority: 10, title: "2026 年效率工具年终盘点与工作流模板", link: "https://sspai.com/2", summary: "合集", publishedAt: recent },
      // Stale item should be dropped
      { sourceId: "solidot", sourceName: "Solidot", sourcePriority: 9, title: "四天前的旧闻不应入选", link: "https://solidot.org/old", summary: "", publishedAt: stale },
    ];

    const { selected } = selectCandidates(raw, {
      channelId: "tech",
      maxPosts: 2,
      freshWindowHours: 48,
      nowMs,
    });

    expect(selected).toHaveLength(2);
    // Round-robin picks 1 from sspai (priority 10) and 1 from ithome (priority 7), NOT 2 from sspai!
    expect(selected.map((x) => x.sourceId)).toEqual(["sspai", "ithome"]);
    // The duplicate VS Code story from ithome was clustered away, so ithome's iOS story was picked instead
    expect(selected[0].link).toBe("https://sspai.com/1");
    expect(selected[1].link).toBe("https://ithome.com/2");
    expect(selected[0].idempotencyKey).toMatch(/^ingest:tech:[0-9a-f]{32}$/);
  });
});

describe("summarize & compose", () => {
  it("preserves full canonical URL and stays within MAX_BUBBLE_LEN", () => {
    const url = "https://www.gcores.com/articles/19999999";
    const text = composeBubbleContent({
      sourceName: "机核",
      headline: "超长标题".repeat(30),
      body: "超长摘要内容".repeat(80),
      hashtag: "游戏速报",
      link: url,
    });
    expect(text.length).toBeLessThanOrEqual(MAX_BUBBLE_LEN);
    expect(text.endsWith(url)).toBe(true);
    expect(text).toContain("#游戏速报");
  });

  it("falls back cleanly to rule-based cleaning when AI request fails", async () => {
    const failingFetch = vi.fn().mockRejectedValue(new Error("network down"));
    const item = {
      sourceName: "IT之家",
      title: "Steam 冬季特卖开启，多款大作迎来新史低",
      summary: "IT之家 12 月 8 日消息，Steam 冬季特卖现已正式开启，数百款热门游戏开启折扣。点击查看原文",
      link: "https://www.ithome.com/0/800/100.htm",
      idempotencyKey: "ingest:game:abc123",
    };

    const result = await formatItemForBubble(
      item,
      { id: "game", name: "游戏速报", hashtag: "游戏速报" },
      {
        enableAiSummary: true,
        leaperoneApiKey: "fake-key",
        fetchImpl: failingFetch,
        logger: { warn: vi.fn() },
      },
    );

    expect(result.skip).toBe(false);
    expect(result.usedAi).toBe(false);
    expect(result.content).toContain("【IT之家】");
    expect(result.content).not.toContain("IT之家 12 月 8 日消息");
    expect(result.content).not.toContain("点击查看原文");
    expect(result.content.endsWith(item.link)).toBe(true);
  });

  it("uses AI JSON output and honors skip=true for ads", async () => {
    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                skip: false,
                headline: "《丝之歌》实机情报公开",
                summary: "团队展示了新区域战斗机制并确认支持高帧率模式。你打算首发入坑吗？",
              }),
            },
          },
        ],
      }),
    });

    const result = await formatItemForBubble(
      {
        sourceName: "机核",
        title: "Hollow Knight Silksong New Trailer",
        summary: "raw",
        link: "https://www.gcores.com/articles/1",
        idempotencyKey: "ingest:game:def456",
      },
      { id: "game", name: "游戏速报", hashtag: "游戏速报" },
      {
        enableAiSummary: true,
        leaperoneApiKey: "fake-key",
        fetchImpl: okFetch,
      },
    );

    expect(result.skip).toBe(false);
    expect(result.usedAi).toBe(true);
    expect(result.content).toContain("【机核】《丝之歌》实机情报公开");
    expect(result.content).toContain("#游戏速报");
  });
});

describe("TwoSomeoneClient", () => {
  it("sends idempotencyKey in both header and JSON body and retries on 429", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        status: 429,
        ok: false,
        headers: new Headers({ "retry-after": "1" }),
        json: async () => ({ success: false, error: "rate limited" }),
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({ success: true, id: "bbl_123", deduplicated: true }),
      });

    const sleepMock = vi.fn().mockResolvedValue(undefined);
    const client = new TwoSomeoneClient({
      baseUrl: "https://2some.ren",
      apiKey: "sk_test",
      fetchImpl: fetchMock,
      sleepImpl: sleepMock,
    });

    const res = await client.publishBubble({
      content: "测试快讯 https://example.com/1",
      idempotencyKey: "ingest:game:112233",
    });

    expect(sleepMock).toHaveBeenCalledWith(1000);
    expect(res).toEqual({ id: "bbl_123", deduplicated: true });
    const [, init] = fetchMock.mock.calls[1];
    expect(init.headers["Idempotency-Key"]).toBe("ingest:game:112233");
    expect(JSON.parse(init.body)).toEqual({
      content: "测试快讯 https://example.com/1",
      idempotencyKey: "ingest:game:112233",
    });
  });

  it("validates bounded numeric overrides and isolates single-post 400 rejections in publishBatch", async () => {
    expect(() => resolveRuntimeOptions({ MAX_POSTS_PER_CHANNEL: "abc" })).toThrow(/1-5/);
    expect(() => resolveRuntimeOptions({ MAX_POSTS_PER_CHANNEL: "99" })).toThrow(/1-5/);
    expect(resolveRuntimeOptions({ MAX_POSTS_PER_CHANNEL: "3" }).maxPostsOverride).toBe(3);

    const publishBubble = vi
      .fn()
      .mockRejectedValueOnce(new TwoSomeoneApiError("内容触发审核", { status: 400 }))
      .mockResolvedValueOnce({ id: "bbl_ok", deduplicated: false });

    const res = await publishBatch(
      [
        { content: "item1", idempotencyKey: "ingest:game:1", usedAi: true },
        { content: "item2", idempotencyKey: "ingest:game:2", usedAi: true },
      ],
      { client: { publishBubble }, postIntervalMs: 0, logger: { log: vi.fn(), warn: vi.fn() } },
    );

    expect(res).toEqual([
      { status: "rejected", idempotencyKey: "ingest:game:1", error: "内容触发审核" },
      { status: "published", id: "bbl_ok", idempotencyKey: "ingest:game:2" },
    ]);
  });
});

describe("daemon scheduler", () => {
  it("computes the next UTC+8 wall-clock slot within same day or next day", () => {
    expect(parseScheduleHours("21, 9, 13, 17")).toEqual([9, 13, 17, 21]);
    expect(() => parseScheduleHours("invalid")).toThrow();

    // 2026-12-08 10:00 CST (02:00 UTC) -> next slot is 13:17 CST (05:17 UTC)
    const morningUtc = Date.UTC(2026, 11, 8, 2, 0, 0);
    expect(computeNextRunMs(morningUtc, { hours: [9, 13, 17, 21], minute: 17, tzOffsetHours: 8 })).toBe(
      Date.UTC(2026, 11, 8, 5, 17, 0),
    );

    // 2026-12-08 22:00 CST (14:00 UTC) -> next slot is next day 09:17 CST (01:17 UTC)
    const nightUtc = Date.UTC(2026, 11, 8, 14, 0, 0);
    expect(computeNextRunMs(nightUtc, { hours: [9, 13, 17, 21], minute: 17, tzOffsetHours: 8 })).toBe(
      Date.UTC(2026, 11, 9, 1, 17, 0),
    );
  });

  it("syncs config and reports run results with Bearer token to control plane", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, config: { enabled: true }, pendingTrigger: { requestId: "req-1" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      });

    const synced = await syncWithControlPlane({
      baseUrl: "https://2some.ren",
      syncToken: "ing_secret",
      rsshubHealthy: true,
      fetchImpl: fetchMock,
    });
    expect(synced.pendingTrigger?.requestId).toBe("req-1");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer ing_secret");

    await reportToControlPlane({
      baseUrl: "https://2some.ren",
      syncToken: "ing_secret",
      report: { runId: "r-1", mode: "dry_run", status: "ok", startedAt: "2026-12-08T00:00:00Z", finishedAt: "2026-12-08T00:00:10Z", channels: [] },
      fetchImpl: fetchMock,
    });
    expect(fetchMock.mock.calls[1][0]).toBe("https://2some.ren/api/internal/content-ingestor/report");
  });
});

describe("channels config & fetcher resilience", () => {
  it("loads channels.json including the dedicated esports channel with valid sources", async () => {
    const channels = await loadChannelsConfig();
    expect(channels.map((c) => c.id)).toContain("esports");
    expect(channels).toHaveLength(5);

    const esports = channels.find((c) => c.id === "esports");
    expect(esports).toMatchObject({
      id: "esports",
      name: "电竞赛事",
      hashtag: "电竞赛事",
      botKeyEnv: "BOT_KEY_ESPORTS",
      botUsername: "esports_news_bot",
      enabled: true,
      maxPostsPerRun: 1,
      freshWindowHours: 48,
    });
    expect(esports.sources.length).toBeGreaterThanOrEqual(8);

    const rsshubPathRe = /^\/(?!\/)[\w\-./%~]+$/;
    const seenIds = new Set();
    for (const src of esports.sources) {
      expect(seenIds.has(src.id)).toBe(false);
      seenIds.add(src.id);
      if (src.type === "rsshub") {
        expect(rsshubPathRe.test(src.rsshubPath)).toBe(true);
      } else {
        expect(src.url).toMatch(/^https?:\/\//);
      }
    }
  });

  it("retries fetchText with honest RSS reader User-Agent on HTTP 403", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 403, text: async () => "Forbidden" })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "<rss/>" });

    const body = await fetchText("https://www.hltv.org/rss/news", {}, { fetchImpl: fetchMock });
    expect(body).toBe("<rss/>");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers["user-agent"]).toContain("Mozilla/5.0");
    expect(fetchMock.mock.calls[1][1].headers["user-agent"]).toContain("2someone-content-ingestor");

    const notFoundMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 404, text: async () => "Not Found" });
    await expect(fetchText("https://example.com/404", {}, { fetchImpl: notFoundMock })).rejects.toThrow("HTTP 404");
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });
});
