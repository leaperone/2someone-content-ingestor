import { randomUUID } from "node:crypto";
import { fetchChannelSources } from "./fetchers.mjs";
import { publishBatch, TwoSomeoneClient } from "./publisher.mjs";
import { selectCandidates } from "./select.mjs";
import { formatItemForBubble } from "./summarize.mjs";

export async function runSingleChannel(channel, runtime, env, { dryRun = runtime.dryRun, maxPostsOverride = runtime.maxPostsOverride, logger = console } = {}) {
  logger.log?.(`\n==================== 频道：${channel.name} (${channel.id}) ====================`);

  const enabledSources = (channel.sources ?? []).filter((s) => s.enabled !== false);
  const effectiveChannel = { ...channel, sources: enabledSources };

  if (enabledSources.length === 0) {
    logger.log?.("该频道无启用数据源，跳过。");
    return {
      channelId: channel.id,
      channelName: channel.name,
      sourcesOk: 0,
      sourcesTotal: 0,
      fetchedCount: 0,
      aiFilteredCount: 0,
      publishedIds: [],
      deduplicatedCount: 0,
      rejectedCount: 0,
      failures: [],
      ...(dryRun ? { dryRunPreviews: [] } : {}),
    };
  }

  let client = null;
  let seenUrls = new Set();

  if (!dryRun) {
    const botKey = (env[channel.botKeyEnv] || runtime.fallbackBotKey || "").trim();
    if (!botKey) {
      throw new Error(`频道「${channel.id}」缺少 bot runtime key（请设置 ${channel.botKeyEnv} 或 TWOSOMEONE_BOT_API_KEY）`);
    }
    client = new TwoSomeoneClient({ baseUrl: runtime.baseUrl, apiKey: botKey });
    const bot = await client.preflight();
    logger.log?.(`✓ 以 @${bot.username ?? bot.id} 身份连接 ${runtime.baseUrl}`);
    seenUrls = await client.fetchRecentBubbleLinks(bot.id, 50);
  } else {
    logger.log?.(
      `✓ DRY RUN 模式（AI 摘要：${runtime.enableAiSummary ? `开启 · ${runtime.summaryModel}` : "关闭 · 规则清洗"}）`,
    );
  }

  const fetched = await fetchChannelSources(effectiveChannel, {
    rsshubBaseUrl: runtime.rsshubBaseUrl,
    rsshubAccessToken: runtime.rsshubAccessToken,
    logger,
  });

  const maxPosts = maxPostsOverride ?? channel.maxPostsPerRun ?? 2;
  const freshWindowHours = runtime.freshWindowOverride ?? channel.freshWindowHours ?? 48;
  const poolSize = Math.max(maxPosts + 2, maxPosts * 2);

  const { selected, stats } = selectCandidates(fetched.items, {
    channelId: channel.id,
    maxPosts: poolSize,
    freshWindowHours,
    seenUrls,
  });

  logger.log?.(
    `拉取 ${stats.raw} 条（${fetched.succeeded}/${fetched.totalActive} 源成功）→ 质量/新鲜筛选 ${stats.afterQualityAndFresh} 条 → 跨源去重 ${stats.afterCrossSourceDedupe} 条 → 候选池 ${selected.length} 条`,
  );

  const readyPosts = [];
  let aiFilteredCount = 0;

  for (const item of selected) {
    if (readyPosts.length >= maxPosts) break;
    const formatted = await formatItemForBubble(item, channel, {
      enableAiSummary: runtime.enableAiSummary,
      leaperoneApiKey: runtime.leaperoneApiKey,
      leaperoneBaseUrl: runtime.leaperoneBaseUrl,
      summaryModel: runtime.summaryModel,
      logger,
    });
    if (formatted.skip) {
      aiFilteredCount++;
      logger.log?.(`  · AI 过滤低质/软广：${item.sourceName}《${item.title}》`);
      continue;
    }
    readyPosts.push(formatted);
  }

  if (readyPosts.length === 0) {
    logger.log?.("本次无符合条件的新条目可发布。");
    return {
      channelId: channel.id,
      channelName: channel.name,
      sourcesOk: fetched.succeeded,
      sourcesTotal: fetched.totalActive,
      fetchedCount: stats.raw,
      aiFilteredCount,
      publishedIds: [],
      deduplicatedCount: 0,
      rejectedCount: 0,
      failures: fetched.failures.map((f) => ({ sourceName: f.sourceName, error: f.error })),
      ...(dryRun ? { dryRunPreviews: [] } : {}),
    };
  }

  const results = await publishBatch(readyPosts, {
    client,
    dryRun,
    logger,
  });

  return {
    channelId: channel.id,
    channelName: channel.name,
    sourcesOk: fetched.succeeded,
    sourcesTotal: fetched.totalActive,
    fetchedCount: stats.raw,
    aiFilteredCount,
    publishedIds: results.filter((r) => r.status === "published" && r.id).map((r) => r.id),
    deduplicatedCount: results.filter((r) => r.status === "deduplicated").length,
    rejectedCount: results.filter((r) => r.status === "rejected").length,
    failures: fetched.failures.map((f) => ({ sourceName: f.sourceName, error: f.error })),
    ...(dryRun
      ? {
          dryRunPreviews: readyPosts.map((p) => ({
            sourceName: p.sourceName,
            content: p.content,
            usedAi: Boolean(p.usedAi),
          })),
        }
      : {}),
  };
}

export async function runChannelsBatch({
  channels,
  runtime,
  env = process.env,
  targetChannel = "all",
  dryRun = runtime.dryRun,
  maxPostsOverride = runtime.maxPostsOverride,
  mode = dryRun ? "dry_run" : "manual",
  triggerId = null,
  logger = console,
}) {
  const startedAt = new Date().toISOString();
  const runId = randomUUID();

  const targetChannels =
    targetChannel === "all"
      ? channels.filter((c) => c.enabled !== false)
      : channels.filter((c) => c.id === targetChannel);

  if (targetChannels.length === 0) {
    const valid = channels.map((c) => c.id).join(", ");
    throw new Error(`未找到可执行的频道 "${targetChannel}"，可选值：all, ${valid}`);
  }

  const channelReports = [];
  let failedChannels = 0;
  let lastError = null;

  for (const ch of targetChannels) {
    try {
      const report = await runSingleChannel(ch, runtime, env, { dryRun, maxPostsOverride, logger });
      channelReports.push(report);
    } catch (error) {
      failedChannels++;
      lastError = error?.message ?? String(error);
      logger.error?.(`✗ 频道「${ch.id}」运行失败：${lastError}`);
      channelReports.push({
        channelId: ch.id,
        channelName: ch.name,
        sourcesOk: 0,
        sourcesTotal: (ch.sources ?? []).filter((s) => s.enabled !== false).length,
        fetchedCount: 0,
        aiFilteredCount: 0,
        publishedIds: [],
        deduplicatedCount: 0,
        rejectedCount: 0,
        failures: [{ sourceName: ch.name, error: lastError.slice(0, 220) }],
        ...(dryRun ? { dryRunPreviews: [] } : {}),
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const status = failedChannels === 0 ? "ok" : failedChannels < targetChannels.length ? "partial" : "error";

  return {
    runId,
    triggerId,
    mode,
    status,
    startedAt,
    finishedAt,
    errorMessage: lastError ? lastError.slice(0, 280) : null,
    channels: channelReports,
    failedChannels,
  };
}
