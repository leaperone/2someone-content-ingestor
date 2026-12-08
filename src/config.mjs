import { readFile } from "node:fs/promises";

export async function loadChannelsConfig(configUrl = new URL("../config/channels.json", import.meta.url)) {
  const raw = await readFile(configUrl, "utf-8");
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.channels) || parsed.channels.length === 0) {
    throw new Error("config/channels.json 必须包含非空 channels 数组");
  }
  for (const ch of parsed.channels) {
    if (!ch.id || !ch.name || !Array.isArray(ch.sources) || ch.sources.length === 0) {
      throw new Error(`频道配置无效：${JSON.stringify(ch)}`);
    }
  }
  return parsed.channels;
}

function parseBoundedInt(raw, { name, min, max }) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} 必须为 ${min}-${max} 之间的整数，当前值: ${raw}`);
  }
  return n;
}

export function resolveRuntimeOptions(env = process.env) {
  return {
    baseUrl: (env.TWOSOMEONE_BASE_URL || "https://2some.ren").replace(/\/+$/, ""),
    rsshubBaseUrl: (env.RSSHUB_BASE_URL || "").trim().replace(/\/+$/, ""),
    rsshubAccessToken: (env.RSSHUB_ACCESS_TOKEN || "").trim(),
    dryRun: env.DRY_RUN === "1" || env.DRY_RUN === "true",
    maxPostsOverride: parseBoundedInt(env.MAX_POSTS_PER_CHANNEL, {
      name: "MAX_POSTS_PER_CHANNEL",
      min: 1,
      max: 5,
    }),
    freshWindowOverride: parseBoundedInt(env.FRESH_WINDOW_HOURS, {
      name: "FRESH_WINDOW_HOURS",
      min: 1,
      max: 720,
    }),
    leaperoneApiKey: (env.LEAPERONE_API_KEY || "").trim(),
    leaperoneBaseUrl: (env.LEAPERONE_API_BASE_URL || "https://api.leaper.one/v1").trim().replace(/\/+$/, ""),
    summaryModel: (env.LEAPERONE_SUMMARY_MODEL || "deepseek-v4-flash").trim(),
    enableAiSummary: env.DISABLE_AI_SUMMARY !== "1" && Boolean((env.LEAPERONE_API_KEY || "").trim()),
    fallbackBotKey: (env.TWOSOMEONE_BOT_API_KEY || "").trim(),
  };
}
