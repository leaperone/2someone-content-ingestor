const DEFAULT_POST_INTERVAL_MS = 4_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRY_429 = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class TwoSomeoneApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = "TwoSomeoneApiError";
    this.status = status;
    this.body = body;
  }
}

export class TwoSomeoneClient {
  constructor({ baseUrl = "https://2some.ren", apiKey, fetchImpl = fetch, sleepImpl = sleep } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
  }

  async request(path, { method = "GET", json, headers = {} } = {}, attempt = 0) {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "x-api-key": this.apiKey,
        ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });

    if (res.status === 429 && attempt < MAX_RETRY_429) {
      const retryAfter = Number(res.headers?.get?.("retry-after"));
      const waitSec = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter, 120)
        : 15 * 2 ** attempt;
      await this.sleepImpl(waitSec * 1000);
      return this.request(path, { method, json, headers }, attempt + 1);
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.success === false) {
      throw new TwoSomeoneApiError(
        `${method} ${path} 失败 (${res.status}): ${body?.error ?? body?.message ?? "unknown"}`,
        { status: res.status, body },
      );
    }
    return body;
  }

  async preflight() {
    const data = await this.request("/api/v1/bots/me");
    const user = data?.user;
    if (!user?.id || user.accountType !== "bot") {
      throw new Error("提供的 key 不是有效的 bot runtime key（accountType != bot）");
    }
    return user;
  }

  async fetchRecentBubbleLinks(botUserId, limit = 50) {
    const data = await this.request(`/api/v1/bubbles?authorId=${encodeURIComponent(botUserId)}&limit=${limit}`);
    const urls = new Set();
    for (const item of data?.items ?? []) {
      const content = item?.content ?? "";
      const matches = content.match(/https?:\/\/[^\s]+/g) ?? [];
      for (const m of matches) urls.add(m);
    }
    return urls;
  }

  async publishBubble({ content, idempotencyKey }) {
    const data = await this.request("/api/v1/bubbles", {
      method: "POST",
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
      json: {
        content,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    });
    return {
      id: data?.id ?? null,
      deduplicated: Boolean(data?.deduplicated),
    };
  }
}

export async function publishBatch(posts, { client, dryRun = false, postIntervalMs = DEFAULT_POST_INTERVAL_MS, logger = console } = {}) {
  const results = [];
  for (let i = 0; i < posts.length; i++) {
    const post = posts[i];
    if (dryRun) {
      logger.log?.(`\n  [DRY RUN ${i + 1}/${posts.length}] (${post.usedAi ? "AI摘要" : "规则清洗"}) key=${post.idempotencyKey} len=${post.content.length}`);
      logger.log?.(post.content.split("\n").map((line) => `    ${line}`).join("\n"));
      results.push({ status: "dry_run", idempotencyKey: post.idempotencyKey, length: post.content.length, usedAi: post.usedAi });
      continue;
    }

    try {
      const res = await client.publishBubble({
        content: post.content,
        idempotencyKey: post.idempotencyKey,
      });
      logger.log?.(
        res.deduplicated
          ? `  · 服务端幂等跳过（已存在 bubbleId=${res.id}）`
          : `  ✓ 已发布 bubbleId=${res.id} (${post.usedAi ? "AI摘要" : "规则清洗"})`,
      );
      results.push({ status: res.deduplicated ? "deduplicated" : "published", id: res.id, idempotencyKey: post.idempotencyKey });
    } catch (error) {
      if (error instanceof TwoSomeoneApiError && (error.status === 400 || error.status === 422)) {
        logger.warn?.(`  ⚠ 单条内容被服务端拒绝，跳过继续：${error.message}`);
        results.push({ status: "rejected", idempotencyKey: post.idempotencyKey, error: error.message });
      } else {
        throw error;
      }
    }

    if (i < posts.length - 1 && postIntervalMs > 0) {
      await sleep(postIntervalMs);
    }
  }
  return results;
}
