import Parser from "rss-parser";
import { canonicalizeUrl, stripHtml } from "./normalize.mjs";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const RSS_READER_USER_AGENT = "2someone-content-ingestor/0.2 (+https://2some.ren)";

const DEFAULT_TIMEOUT_MS = 12_000;

function createRssParser() {
  return new Parser({
    customFields: {
      item: [
        ["content:encoded", "contentEncoded"],
        ["description", "rawDescription"],
      ],
    },
  });
}

async function fetchTextOnce(url, headers, fetchImpl = fetch) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      signal: ac.signal,
      headers,
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url, extraHeaders = {}, { fetchImpl = fetch } = {}) {
  const baseHeaders = {
    "user-agent": USER_AGENT,
    accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
    ...extraHeaders,
  };
  try {
    return await fetchTextOnce(url, baseHeaders, fetchImpl);
  } catch (error) {
    const hasCustomUa = Object.keys(extraHeaders).some((k) => k.toLowerCase() === "user-agent");
    if (error?.status === 403 && !hasCustomUa) {
      return await fetchTextOnce(
        url,
        {
          ...baseHeaders,
          "user-agent": RSS_READER_USER_AGENT,
        },
        fetchImpl,
      );
    }
    throw error;
  }
}

async function fetchJson(url, extraHeaders = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        ...extraHeaders,
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseDate(raw) {
  if (!raw) return null;
  if (typeof raw === "number") {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function matchesKeywords(item, includeKeywords) {
  if (!Array.isArray(includeKeywords) || includeKeywords.length === 0) return true;
  const hay = `${item.title} ${item.summary} ${item.extraTag || ""}`.toLowerCase();
  return includeKeywords.some((kw) => hay.includes(kw.toLowerCase()));
}

async function fetchRssSource(source, url, parser, extraHeaders = {}) {
  const xml = await fetchText(url, extraHeaders);
  const parsed = await parser.parseString(xml);
  const items = [];
  for (const entry of parsed.items ?? []) {
    const link = canonicalizeUrl(entry.link);
    const title = stripHtml(entry.title || "");
    if (!link || !title) continue;
    const rawBody = entry.contentSnippet || stripHtml(entry.contentEncoded || entry.content || entry.rawDescription || "");
    const item = {
      sourceId: source.id,
      sourceName: source.name,
      sourcePriority: source.priority ?? 5,
      language: source.language ?? "zh",
      title,
      link,
      summary: rawBody.slice(0, 600),
      publishedAt: parseDate(entry.isoDate || entry.pubDate || entry.updated),
    };
    if (matchesKeywords(item, source.includeKeywords)) {
      items.push(item);
    }
  }
  return items;
}

async function fetchBilibiliRanking(source) {
  const data = await fetchJson(source.url, { referer: "https://www.bilibili.com/" });
  if (data?.code !== 0) {
    throw new Error(`Bilibili API code=${data?.code} (${data?.message ?? "unknown"})`);
  }
  const list = (data?.data?.list ?? []).slice(0, source.limit ?? 15);
  const items = [];
  for (const video of list) {
    const bvid = video?.bvid;
    const title = stripHtml(video?.title || "");
    if (!bvid || !title) continue;
    const link = canonicalizeUrl(`https://www.bilibili.com/video/${bvid}`);
    const owner = video?.owner?.name ? `UP主：${video.owner.name}` : "";
    const viewCount = typeof video?.stat?.view === "number" ? `播放 ${Math.round(video.stat.view / 10000)}万` : "";
    const desc = stripHtml(video?.desc || video?.rcmd_reason?.content || "");
    const summary = [owner, viewCount, desc].filter(Boolean).join(" · ").slice(0, 500);
    const item = {
      sourceId: source.id,
      sourceName: source.name,
      sourcePriority: source.priority ?? 5,
      language: "zh",
      title,
      link,
      summary,
      extraTag: video?.tname || "",
      publishedAt: parseDate(video?.pubdate),
    };
    if (matchesKeywords(item, source.includeKeywords)) {
      items.push(item);
    }
  }
  return items;
}

async function fetchBilibiliPgcRank(source) {
  const data = await fetchJson(source.url, { referer: "https://www.bilibili.com/" });
  if (data?.code !== 0) {
    throw new Error(`Bilibili PGC API code=${data?.code} (${data?.message ?? "unknown"})`);
  }
  const list = (data?.result?.list ?? data?.data?.list ?? []).slice(0, source.limit ?? 10);
  const now = new Date();
  const items = [];
  for (const show of list) {
    const link = canonicalizeUrl(show?.url || (show?.season_id ? `https://www.bilibili.com/bangumi/play/ss${show.season_id}` : ""));
    const title = stripHtml(show?.title || "");
    if (!link || !title) continue;
    const indexShow = show?.new_ep?.index_show || "";
    const rank = show?.rank ? `B站番剧榜第${show.rank}名` : "";
    const stat = show?.stat?.view ? `总播放 ${Math.round(show.stat.view / 10000)}万` : "";
    const summary = [rank, indexShow, stat].filter(Boolean).join(" · ");
    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourcePriority: source.priority ?? 5,
      language: "zh",
      title: indexShow ? `${title}（${indexShow}）` : title,
      link,
      summary,
      // Ranking entries reflect current hot rank; stamp with fetch time so freshness gate treats current top chart as fresh
      publishedAt: now,
    });
  }
  return items;
}

async function fetchV2exHot(source) {
  const list = await fetchJson(source.url);
  if (!Array.isArray(list)) {
    throw new Error("V2EX API 未返回数组");
  }
  const items = [];
  for (const topic of list.slice(0, source.limit ?? 10)) {
    const link = canonicalizeUrl(topic?.url);
    const title = stripHtml(topic?.title || "");
    if (!link || !title) continue;
    const node = topic?.node?.title ? `节点：${topic.node.title}` : "";
    const replies = typeof topic?.replies === "number" ? `${topic.replies} 条讨论` : "";
    const snippet = stripHtml(topic?.content || "").slice(0, 360);
    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourcePriority: source.priority ?? 5,
      language: "zh",
      title,
      link,
      summary: [node, replies, snippet].filter(Boolean).join(" · "),
      publishedAt: parseDate(topic?.created),
    });
  }
  return items;
}

const MAX_CONCURRENT_SOURCES = 2;

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        results[idx] = { status: "fulfilled", value: await worker(items[idx], idx) };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()));
  return results;
}

export async function fetchChannelSources(
  channel,
  { rsshubBaseUrl = "", rsshubAccessToken = "", logger = console } = {},
) {
  const parser = createRssParser();
  const rsshubHeaders = rsshubAccessToken ? { "X-RSSHub-Token": rsshubAccessToken } : {};
  const activeSources = [];

  for (const source of channel.sources) {
    if (source.type === "rsshub") {
      if (!rsshubBaseUrl) {
        logger.log?.(`  · 跳过可选 RSSHub 源「${source.name}」（未配置 RSSHUB_BASE_URL）`);
        continue;
      }
      activeSources.push({ ...source, resolvedUrl: `${rsshubBaseUrl}${source.rsshubPath}` });
    } else {
      activeSources.push(source);
    }
  }

  const settled = await mapWithConcurrency(activeSources, MAX_CONCURRENT_SOURCES, async (source) => {
    switch (source.type) {
      case "rss":
        return fetchRssSource(source, source.url, parser);
      case "rsshub":
        return fetchRssSource(source, source.resolvedUrl, parser, rsshubHeaders);
      case "bilibili-ranking":
        return fetchBilibiliRanking(source);
      case "bilibili-pgc-rank":
        return fetchBilibiliPgcRank(source);
      case "v2ex-hot":
        return fetchV2exHot(source);
      default:
        throw new Error(`未知数据源类型: ${source.type}`);
    }
  });

  const items = [];
  let succeeded = 0;
  const failures = [];

  settled.forEach((result, idx) => {
    const src = activeSources[idx];
    if (result.status === "fulfilled") {
      succeeded++;
      items.push(...result.value);
    } else {
      const msg = result.reason?.message ?? String(result.reason);
      failures.push({ sourceId: src.id, sourceName: src.name, error: msg });
      logger.warn?.(`  ⚠ 源「${src.name}」拉取失败：${msg}`);
    }
  });

  if (activeSources.length > 0 && succeeded === 0) {
    throw new Error(`频道「${channel.name}」全部 ${activeSources.length} 个数据源均拉取失败`);
  }

  return { items, succeeded, totalActive: activeSources.length, failures };
}
