import { createHash } from "node:crypto";

const TRACKING_PARAM_PREFIXES = ["utm_", "spm", "vd_source", "share_", "fbclid", "gclid", "mc_"];
const TRACKING_PARAM_EXACT = new Set([
  "buvid",
  "is_story_h5",
  "unique_k",
  "bbid",
  "_location",
]);

const AD_OR_PROMO_PATTERNS = [
  /领券|立减\s*\d+|秒杀|到手价|折后|拼多多|淘宝|京东.*红包|天猫.*狂欢/i,
  /买一送一|限时特惠|福利购|大促攻略|优惠券|返现|薅羊毛/i,
  /^(广告|推广|赞助|商单|恰饭)[\s:：【\[]/i,
];

/**
 * Strip tracking params, hash fragments, and trailing slashes to produce a stable canonical URL.
 */
export function canonicalizeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();

    // Normalize bilibili video links to https://www.bilibili.com/video/<bvid>
    if (u.hostname === "b23.tv" || u.hostname === "bilibili.com" || u.hostname.endsWith(".bilibili.com")) {
      const bvMatch = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
      if (bvMatch) {
        return `https://www.bilibili.com/video/${bvMatch[1]}`;
      }
    }

    const keys = Array.from(u.searchParams.keys());
    for (const key of keys) {
      const lower = key.toLowerCase();
      if (TRACKING_PARAM_EXACT.has(lower) || TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
        u.searchParams.delete(key);
      }
    }
    u.searchParams.sort();
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.replace(/\/+$/, "");
    }

    return u.toString();
  } catch {
    return "";
  }
}

/**
 * Deterministic 1-128 ASCII idempotencyKey accepted by POST /api/v1/bubbles.
 */
export function buildIdempotencyKey(channelId, canonicalUrl) {
  const digest = createHash("sha256").update(canonicalUrl).digest("hex").slice(0, 32);
  const safeChannel = String(channelId || "feed")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 16);
  return `ingest:${safeChannel}:${digest}`;
}

export function stripHtml(html) {
  if (!html) return "";
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isInteger(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
    })
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitize text for 2SOMEone bubbles: neutralize @mentions to full-width ＠ and normalize whitespace.
 */
export function sanitizeBubbleText(text) {
  return String(text || "")
    .replaceAll("@", "＠")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function isPromoOrLowQuality(item) {
  const combined = `${item.title || ""} ${(item.summary || "").slice(0, 200)}`;
  if (!item.title || item.title.trim().length < 6) return true;
  return AD_OR_PROMO_PATTERNS.some((re) => re.test(combined));
}

function normalizeTitleForSimilarity(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/【[^】]*】|\[[^\]]*\]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function toBigrams(str) {
  const grams = new Set();
  if (str.length < 2) {
    if (str.length === 1) grams.add(str);
    return grams;
  }
  for (let i = 0; i < str.length - 1; i++) {
    grams.add(str.slice(i, i + 2));
  }
  return grams;
}

/**
 * Sørensen–Dice coefficient on character bigrams (works well for Chinese + English mixed titles).
 */
export function titleSimilarity(a, b) {
  const na = normalizeTitleForSimilarity(a);
  const nb = normalizeTitleForSimilarity(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ga = toBigrams(na);
  const gb = toBigrams(nb);
  let overlap = 0;
  for (const g of ga) {
    if (gb.has(g)) overlap++;
  }
  return (2 * overlap) / (ga.size + gb.size);
}
