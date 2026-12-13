import { sanitizeBubbleText } from "./normalize.mjs";

export const MAX_BUBBLE_LEN = 420;
const AI_TIMEOUT_MS = 25_000;

function truncate(text, max) {
  if (max <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return max > 1 ? `${chars.slice(0, max - 1).join("")}…` : chars.slice(0, max).join("");
}

/**
 * Strip common media boilerplate / ad intros before rule-based fallback or AI input.
 */
export function cleanRuleSummary(rawSummary) {
  let text = sanitizeBubbleText(rawSummary);
  text = text
    .replace(/^(IT之家|游研社|机核|触乐|少数派|Solidot)\s*\d*\s*月?\s*\d*\s*日?\s*消息[，,：:\s]*/i, "")
    .replace(/(点击查看原文|阅读全文|查看全文|查看更多|扫码关注|公众号[：:]\S+).*$/i, "")
    .trim();
  return text;
}

/**
 * Assemble the final bubble string while guaranteeing total length <= MAX_BUBBLE_LEN
 * and preserving the full canonical URL (so 2SOMEone server unfurls linkCards cleanly).
 */
export function composeBubbleContent({ sourceName, headline, body, hashtag, link, maxLen = MAX_BUBBLE_LEN }) {
  const safeLink = String(link || "").trim();
  const safeTag = hashtag ? `#${String(hashtag).replace(/^#/, "").trim()}` : "";
  const footer = [safeTag, safeLink].filter(Boolean).join("\n");

  const prefix = `【${sanitizeBubbleText(sourceName)}】`;
  const cleanHeadline = sanitizeBubbleText(headline);
  const cleanBody = sanitizeBubbleText(body);

  // Reserve space for footer and separator newlines without ever slicing the canonical URL
  const footerBlock = footer ? `\n\n${footer}` : "";
  const availableForText = Math.max(0, maxLen - Array.from(footerBlock).length);

  if (availableForText < 12) {
    return footer || truncate(`${prefix}${cleanHeadline}`, maxLen);
  }

  let header = truncate(`${prefix}${cleanHeadline}`, availableForText);
  const remainingForBody = availableForText - Array.from(header).length - 2; // "\n" + buffer

  let finalText = header;
  if (cleanBody && remainingForBody >= 20) {
    const trimmedBody = truncate(cleanBody, remainingForBody);
    finalText = `${header}\n${trimmedBody}`;
  }

  return `${finalText}${footerBlock}`;
}

/**
 * Call LEAPERone OpenAI-compatible chat endpoint to strip ads, translate foreign news to Chinese,
 * distill 1-2 crisp takeaway sentences, and add a light community discussion hook.
 */
async function callLeaperoneSummarizer(item, channel, { apiKey, baseUrl, model, fetchImpl = fetch }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), AI_TIMEOUT_MS);

  const systemPrompt = [
    "你是 2SOMEone 社区广场的垂类内容编辑，面向喜欢游戏、电竞赛事、二次元新番、直播/V圈与科技产品的年轻用户。",
    "任务：把输入的新闻/热榜条目整理成一条干净、无广告水话的中文广场快讯。",
    "严格要求：",
    "1. 只返回 JSON，字段为 {\"skip\": boolean, \"headline\": string, \"summary\": string}。",
    "2. 如果条目明显是软广、带货优惠券、纯水文或无实质信息，返回 {\"skip\": true, \"headline\": \"\", \"summary\": \"\"}。",
    "3. headline：28字以内中文短标题（保留作品/项目原名，如果原文是英文或日文则自然译成中文，不要加【来源】前缀）。",
    "4. summary：60-110字中文要点提炼（2句话说清核心变化或看点，结尾可附一句简短自然的互动提问；禁用营销腔、禁用 @ 符号、禁用 URL 和 #标签）。",
  ].join("\n");

  const userPrompt = [
    `频道：${channel.name}`,
    `来源：${item.sourceName}（语言：${item.language ?? "zh"}）`,
    `原标题：${item.title}`,
    `原摘要：${(item.summary || "无").slice(0, 500)}`,
  ].join("\n");

  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: ac.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 1600,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`LEAPERone API HTTP ${res.status}`);
    }
    const json = await res.json();
    const rawContent = json?.choices?.[0]?.message?.content?.trim();
    if (!rawContent) {
      throw new Error("LEAPERone API 返回空内容");
    }

    const cleanedJson = rawContent.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleanedJson);
    if (parsed.skip === true) {
      return { skip: true, usedAi: true };
    }
    if (typeof parsed.headline !== "string" || !parsed.headline.trim()) {
      throw new Error("AI 返回缺少 headline");
    }
    return {
      skip: false,
      usedAi: true,
      headline: parsed.headline.trim(),
      body: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function formatItemForBubble(item, channel, options = {}) {
  const {
    enableAiSummary = false,
    leaperoneApiKey = "",
    leaperoneBaseUrl = "https://api.leaper.one/v1",
    summaryModel = "deepseek-v4-flash",
    fetchImpl = fetch,
    logger = console,
  } = options;

  let headline = item.title;
  let body = cleanRuleSummary(item.summary);
  let usedAi = false;

  if (enableAiSummary && leaperoneApiKey) {
    try {
      const ai = await callLeaperoneSummarizer(item, channel, {
        apiKey: leaperoneApiKey,
        baseUrl: leaperoneBaseUrl,
        model: summaryModel,
        fetchImpl,
      });
      if (ai.skip) {
        return { skip: true, usedAi: true, reason: "ai_filtered_ad_or_low_value" };
      }
      headline = ai.headline;
      body = ai.body;
      usedAi = true;
    } catch (error) {
      logger.warn?.(`  ⚠ AI 摘要降级为规则清洗（${item.sourceName}）：${error?.message ?? error}`);
    }
  }

  const content = composeBubbleContent({
    sourceName: item.sourceName,
    headline,
    body,
    hashtag: channel.hashtag,
    link: item.link,
  });

  return {
    skip: false,
    usedAi,
    content,
    idempotencyKey: item.idempotencyKey,
    link: item.link,
    sourceName: item.sourceName,
  };
}
