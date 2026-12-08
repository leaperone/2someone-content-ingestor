import { buildIdempotencyKey, isPromoOrLowQuality, titleSimilarity } from "./normalize.mjs";

const CROSS_SOURCE_SIMILARITY_THRESHOLD = 0.58;

/**
 * Filter, deduplicate across sources, and select a balanced batch using round-robin per source.
 */
export function selectCandidates(
  rawItems,
  {
    channelId,
    maxPosts = 2,
    freshWindowHours = 48,
    nowMs = Date.now(),
    seenUrls = new Set(),
    similarityThreshold = CROSS_SOURCE_SIMILARITY_THRESHOLD,
  } = {},
) {
  const cutoffMs = nowMs - freshWindowHours * 3600_000;

  // 1. Freshness + quality gate + URL exact dedupe
  const byUrl = new Map();
  for (const item of rawItems) {
    if (!item.link || !item.title) continue;
    if (!item.publishedAt) continue;
    const publishedMs = item.publishedAt.getTime();
    if (Number.isNaN(publishedMs) || publishedMs < cutoffMs) continue;
    if (seenUrls.has(item.link)) continue;
    if (isPromoOrLowQuality(item)) continue;

    const existing = byUrl.get(item.link);
    if (!existing || (item.sourcePriority ?? 5) > (existing.sourcePriority ?? 5)) {
      byUrl.set(item.link, item);
    }
  }

  // 2. Sort by priority desc, then recency desc, and run cross-source title clustering
  const ranked = Array.from(byUrl.values()).sort((a, b) => {
    const prioDiff = (b.sourcePriority ?? 5) - (a.sourcePriority ?? 5);
    if (prioDiff !== 0) return prioDiff;
    return b.publishedAt.getTime() - a.publishedAt.getTime();
  });

  const clustered = [];
  for (const candidate of ranked) {
    const isNearDuplicate = clustered.some(
      (kept) => titleSimilarity(kept.title, candidate.title) >= similarityThreshold,
    );
    if (!isNearDuplicate) {
      clustered.push({
        ...candidate,
        idempotencyKey: buildIdempotencyKey(channelId, candidate.link),
      });
    }
  }

  // 3. Fair round-robin across sources ordered by highest source priority so high-frequency feeds never starve curated feeds
  const buckets = new Map();
  for (const item of clustered) {
    const list = buckets.get(item.sourceId) ?? [];
    list.push(item);
    buckets.set(item.sourceId, list);
  }
  const sourceOrder = Array.from(buckets.entries())
    .sort(([, listA], [, listB]) => {
      const pDiff = (listB[0].sourcePriority ?? 5) - (listA[0].sourcePriority ?? 5);
      if (pDiff !== 0) return pDiff;
      return listB[0].publishedAt.getTime() - listA[0].publishedAt.getTime();
    })
    .map(([sourceId]) => sourceId);

  const selected = [];
  let round = 0;
  while (selected.length < maxPosts) {
    let pickedInRound = false;
    for (const sourceId of sourceOrder) {
      if (selected.length >= maxPosts) break;
      const list = buckets.get(sourceId);
      if (list && round < list.length) {
        selected.push(list[round]);
        pickedInRound = true;
      }
    }
    if (!pickedInRound) break;
    round++;
  }

  return {
    selected,
    stats: {
      raw: rawItems.length,
      afterQualityAndFresh: byUrl.size,
      afterCrossSourceDedupe: clustered.length,
    },
  };
}
