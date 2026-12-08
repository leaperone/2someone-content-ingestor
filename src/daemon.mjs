#!/usr/bin/env node
import { spawn } from "node:child_process";

const DEFAULT_HOURS = [9, 13, 17, 21];
const DEFAULT_MINUTE = 17;
const DEFAULT_TZ_OFFSET_HOURS = 8; // Asia/Shanghai (UTC+8)

export function parseScheduleHours(raw) {
  if (!raw || !String(raw).trim()) return DEFAULT_HOURS;
  const hours = String(raw)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 23);
  if (hours.length === 0) {
    throw new Error(`SCHEDULE_HOURS 无效: ${raw}`);
  }
  return Array.from(new Set(hours)).sort((a, b) => a - b);
}

/**
 * Compute milliseconds from nowMs until the next scheduled wall-clock slot in UTC+tzOffsetHours.
 */
export function computeNextRunMs(nowMs, { hours = DEFAULT_HOURS, minute = DEFAULT_MINUTE, tzOffsetHours = DEFAULT_TZ_OFFSET_HOURS } = {}) {
  const offsetMs = tzOffsetHours * 3600_000;
  const localNow = new Date(nowMs + offsetMs);
  const year = localNow.getUTCFullYear();
  const month = localNow.getUTCMonth();
  const day = localNow.getUTCDate();

  for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
    for (const h of hours) {
      const candidateUtcMs = Date.UTC(year, month, day + dayOffset, h, minute, 0, 0) - offsetMs;
      if (candidateUtcMs > nowMs + 1000) {
        return candidateUtcMs;
      }
    }
  }
  return nowMs + 6 * 3600_000;
}

function runOnce(channel) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["src/cli.mjs", "--channel", channel], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      console.error(`✗ 启动采集子进程失败: ${err.message}`);
      resolve(1);
    });
  });
}

async function main() {
  const hours = parseScheduleHours(process.env.SCHEDULE_HOURS);
  const minute = Number.isInteger(Number(process.env.SCHEDULE_MINUTE))
    ? Math.max(0, Math.min(59, Number(process.env.SCHEDULE_MINUTE)))
    : DEFAULT_MINUTE;
  const tzOffsetHours = Number.isFinite(Number(process.env.SCHEDULE_TZ_OFFSET_HOURS))
    ? Number(process.env.SCHEDULE_TZ_OFFSET_HOURS)
    : DEFAULT_TZ_OFFSET_HOURS;
  const channel = (process.env.TARGET_CHANNEL || "all").trim();
  const runOnStart = process.env.RUN_ON_START === "1" || process.env.RUN_ON_START === "true";

  let stopped = false;
  let timer = null;

  const stop = (signal) => {
    console.log(`\n收到 ${signal}，正在退出调度器...`);
    stopped = true;
    if (timer) clearTimeout(timer);
    process.exit(0);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  console.log(
    `✓ 2someone-content-ingestor 定时调度启动（UTC+${tzOffsetHours} 每日 ${hours.map((h) => `${String(h).padStart(2, "0")}:${String(minute).padStart(2, "0")}`).join(" / ")}，频道=${channel}）`,
  );

  if (runOnStart) {
    console.log("→ RUN_ON_START=1，立即执行首轮采集...");
    const code = await runOnce(channel);
    console.log(`→ 首轮采集结束（exit=${code}）`);
  }

  while (!stopped) {
    const nowMs = Date.now();
    const nextMs = computeNextRunMs(nowMs, { hours, minute, tzOffsetHours });
    const waitMs = Math.max(1000, nextMs - nowMs);
    const localIso = new Date(nextMs + tzOffsetHours * 3600_000).toISOString().replace("T", " ").slice(0, 16);
    console.log(`⏱ 下次执行时间：${localIso} (UTC+${tzOffsetHours})`);

    await new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });
    if (stopped) break;

    console.log(`\n▶ 触发定时采集（${new Date().toISOString()}）`);
    const code = await runOnce(channel);
    console.log(`◀ 定时采集结束（exit=${code}）`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`✗ 调度器异常: ${err?.message ?? err}`);
    process.exit(1);
  });
}
