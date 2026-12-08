#!/usr/bin/env node
import { loadChannelsConfig, resolveRuntimeOptions } from "./config.mjs";
import { fetchChannelSources } from "./fetchers.mjs";
import { publishBatch, TwoSomeoneClient } from "./publisher.mjs";
import { selectCandidates } from "./select.mjs";
import { formatItemForBubble } from "./summarize.mjs";

function parseArgs(argv) {
  let channel = "all";
  let dryRunFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRunFlag = true;
    } else if (arg === "--channel" && argv[i + 1]) {
      channel = argv[++i];
    } else if (arg.startsWith("--channel=")) {
      channel = arg.slice("--channel=".length);
    }
  }
  return { channel, dryRunFlag };
}

async function runChannel(channel, runtime, env) {
  console.log(`\n==================== 频道：${channel.name} (${channel.id}) ====================`);

  let client = null;
  let seenUrls = new Set();

  if (!runtime.dryRun) {
    const botKey = (env[channel.botKeyEnv] || runtime.fallbackBotKey || "").trim();
    if (!botKey) {
      throw new Error(`频道「${channel.id}」缺少 bot runtime key（请设置 ${channel.botKeyEnv} 或 TWOSOMEONE_BOT_API_KEY）`);
    }
    client = new TwoSomeoneClient({ baseUrl: runtime.baseUrl, apiKey: botKey });
    const bot = await client.preflight();
    console.log(`✓ 以 @${bot.username ?? bot.id} 身份连接 ${runtime.baseUrl}`);
    seenUrls = await client.fetchRecentBubbleLinks(bot.id, 50);
  } else {
    console.log(
      `✓ DRY RUN 模式（AI 摘要：${runtime.enableAiSummary ? `开启 · ${runtime.summaryModel}` : "关闭 · 规则清洗"}）`,
    );
  }

  const fetched = await fetchChannelSources(channel, {
    rsshubBaseUrl: runtime.rsshubBaseUrl,
    rsshubAccessToken: runtime.rsshubAccessToken,
    logger: console,
  });

  const maxPosts = runtime.maxPostsOverride ?? channel.maxPostsPerRun ?? 2;
  const freshWindowHours = runtime.freshWindowOverride ?? channel.freshWindowHours ?? 48;

  // Request slightly more candidates than maxPosts so AI ad-filter skips can be backfilled smoothly
  const poolSize = Math.max(maxPosts + 2, maxPosts * 2);
  const { selected, stats } = selectCandidates(fetched.items, {
    channelId: channel.id,
    maxPosts: poolSize,
    freshWindowHours,
    seenUrls,
  });

  console.log(
    `拉取 ${stats.raw} 条（${fetched.succeeded}/${fetched.totalActive} 源成功）→ 质量/新鲜筛选 ${stats.afterQualityAndFresh} 条 → 跨源去重 ${stats.afterCrossSourceDedupe} 条 → 候选池 ${selected.length} 条`,
  );

  const readyPosts = [];
  for (const item of selected) {
    if (readyPosts.length >= maxPosts) break;
    const formatted = await formatItemForBubble(item, channel, {
      enableAiSummary: runtime.enableAiSummary,
      leaperoneApiKey: runtime.leaperoneApiKey,
      leaperoneBaseUrl: runtime.leaperoneBaseUrl,
      summaryModel: runtime.summaryModel,
      logger: console,
    });
    if (formatted.skip) {
      console.log(`  · AI 过滤低质/软广：${item.sourceName}《${item.title}》`);
      continue;
    }
    readyPosts.push(formatted);
  }

  if (readyPosts.length === 0) {
    console.log("本次无符合条件的新条目可发布。");
    return { channelId: channel.id, published: 0, results: [] };
  }

  const results = await publishBatch(readyPosts, {
    client,
    dryRun: runtime.dryRun,
    logger: console,
  });

  return { channelId: channel.id, published: results.length, results };
}

async function main() {
  const { channel: targetChannel, dryRunFlag } = parseArgs(process.argv.slice(2));
  const runtime = resolveRuntimeOptions(process.env);
  if (dryRunFlag) runtime.dryRun = true;

  const allChannels = await loadChannelsConfig();
  const targetChannels =
    targetChannel === "all"
      ? allChannels
      : allChannels.filter((c) => c.id === targetChannel);

  if (targetChannels.length === 0) {
    const valid = allChannels.map((c) => c.id).join(", ");
    throw new Error(`未知频道 "${targetChannel}"，可选值：all, ${valid}`);
  }

  let failedChannels = 0;
  for (const ch of targetChannels) {
    try {
      await runChannel(ch, runtime, process.env);
    } catch (error) {
      failedChannels++;
      console.error(`✗ 频道「${ch.id}」运行失败：${error?.message ?? error}`);
    }
  }

  if (failedChannels > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`✗ 运行失败：${error?.message ?? error}`);
  process.exit(1);
});
