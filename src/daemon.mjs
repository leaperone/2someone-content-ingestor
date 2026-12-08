#!/usr/bin/env node
import { loadChannelsConfig, resolveRuntimeOptions } from "./config.mjs";
import { checkRsshubHealth, reportToControlPlane, syncWithControlPlane } from "./control-plane.mjs";
import { runChannelsBatch } from "./runner.mjs";

const DEFAULT_HOURS = [10, 19];
const DEFAULT_MINUTE = 17;
const DEFAULT_TZ_OFFSET_HOURS = 8; // Asia/Shanghai (UTC+8)
const DEFAULT_POLL_INTERVAL_SEC = 300; // 5 minutes (low-frequency heartbeat & trigger check)
const WORKER_VERSION = "0.2.1";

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
 * Compute UTC epoch ms for the next scheduled wall-clock slot in UTC+tzOffsetHours.
 */
export function computeNextRunMs(
  nowMs,
  { hours = DEFAULT_HOURS, minute = DEFAULT_MINUTE, tzOffsetHours = DEFAULT_TZ_OFFSET_HOURS } = {},
) {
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

function buildEffectiveRuntime(baseRuntime, remoteConfig) {
  if (!remoteConfig) return baseRuntime;
  return {
    ...baseRuntime,
    enableAiSummary: Boolean(remoteConfig.aiEnabled) && Boolean(baseRuntime.leaperoneApiKey),
    summaryModel: remoteConfig.summaryModel || baseRuntime.summaryModel,
    maxPostsOverride: remoteConfig.maxPostsDefault ?? baseRuntime.maxPostsOverride,
  };
}

async function main() {
  const baseRuntime = resolveRuntimeOptions(process.env);
  const localChannels = await loadChannelsConfig();

  const defaultHours = parseScheduleHours(process.env.SCHEDULE_HOURS);
  const defaultMinute = Number.isInteger(Number(process.env.SCHEDULE_MINUTE))
    ? Math.max(0, Math.min(59, Number(process.env.SCHEDULE_MINUTE)))
    : DEFAULT_MINUTE;
  const tzOffsetHours = Number.isFinite(Number(process.env.SCHEDULE_TZ_OFFSET_HOURS))
    ? Number(process.env.SCHEDULE_TZ_OFFSET_HOURS)
    : DEFAULT_TZ_OFFSET_HOURS;
  const defaultChannel = (process.env.TARGET_CHANNEL || "all").trim();
  const syncToken = (process.env.INGESTOR_SYNC_TOKEN || "").trim();
  const pollIntervalSec = Math.max(
    60,
    Math.min(3600, Number.isInteger(Number(process.env.CONTROL_POLL_INTERVAL_SEC)) ? Number(process.env.CONTROL_POLL_INTERVAL_SEC) : DEFAULT_POLL_INTERVAL_SEC),
  );
  const pollIntervalMs = pollIntervalSec * 1000;
  const runOnStart = process.env.RUN_ON_START === "1" || process.env.RUN_ON_START === "true";

  let stopped = false;
  let running = false;
  let remoteConfig = null;
  let lastHandledTriggerId = null;
  let lastScheduleSlotMs = 0;

  const stop = (signal) => {
    console.log(`\n收到 ${signal}，正在退出调度器...`);
    stopped = true;
    process.exit(0);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  function getScheduleSpec() {
    const hours =
      Array.isArray(remoteConfig?.scheduleHours) && remoteConfig.scheduleHours.length > 0
        ? remoteConfig.scheduleHours
        : defaultHours;
    const minute =
      typeof remoteConfig?.scheduleMinute === "number" ? remoteConfig.scheduleMinute : defaultMinute;
    const enabled = remoteConfig ? Boolean(remoteConfig.enabled) : true;
    return { hours, minute, enabled };
  }

  let nextScheduledMs = computeNextRunMs(Date.now(), {
    hours: defaultHours,
    minute: defaultMinute,
    tzOffsetHours,
  });

  async function executeAndReport({ targetChannel, dryRun, maxPostsOverride, mode, triggerId }) {
    if (running) {
      console.warn("⚠ 上一轮采集仍在运行，跳过本次重入");
      return;
    }
    running = true;
    try {
      const channels =
        Array.isArray(remoteConfig?.channels) && remoteConfig.channels.length > 0
          ? remoteConfig.channels
          : localChannels;
      const runtime = buildEffectiveRuntime(baseRuntime, remoteConfig);
      const report = await runChannelsBatch({
        channels,
        runtime,
        env: process.env,
        targetChannel,
        dryRun,
        maxPostsOverride: maxPostsOverride ?? null,
        mode,
        triggerId,
      });

      const spec = getScheduleSpec();
      nextScheduledMs = computeNextRunMs(Date.now(), {
        hours: spec.hours,
        minute: spec.minute,
        tzOffsetHours,
      });

      if (syncToken) {
        const rsshubHealthy = await checkRsshubHealth(baseRuntime.rsshubBaseUrl);
        await reportToControlPlane({
          baseUrl: baseRuntime.baseUrl,
          syncToken,
          report: {
            runId: report.runId,
            triggerId: report.triggerId,
            mode: report.mode,
            status: report.status,
            startedAt: report.startedAt,
            finishedAt: report.finishedAt,
            nextScheduledAt: spec.enabled ? new Date(nextScheduledMs).toISOString() : null,
            workerVersion: WORKER_VERSION,
            rsshubHealthy,
            errorMessage: report.errorMessage,
            channels: report.channels,
          },
        }).catch((err) => console.warn(`⚠ 上报后台失败：${err?.message ?? err}`));
      }
    } catch (error) {
      console.error(`✗ 执行异常：${error?.message ?? error}`);
    } finally {
      running = false;
    }
  }

  async function pollControlPlane() {
    if (!syncToken) return;
    try {
      const spec = getScheduleSpec();
      const rsshubHealthy = await checkRsshubHealth(baseRuntime.rsshubBaseUrl);
      const synced = await syncWithControlPlane({
        baseUrl: baseRuntime.baseUrl,
        syncToken,
        workerVersion: WORKER_VERSION,
        nextScheduledAt: spec.enabled ? new Date(nextScheduledMs).toISOString() : null,
        rsshubHealthy,
      });

      if (synced.config) {
        const prevKey = JSON.stringify({
          h: remoteConfig?.scheduleHours,
          m: remoteConfig?.scheduleMinute,
        });
        remoteConfig = synced.config;
        const nextKey = JSON.stringify({
          h: remoteConfig?.scheduleHours,
          m: remoteConfig?.scheduleMinute,
        });
        if (prevKey !== nextKey) {
          const updatedSpec = getScheduleSpec();
          nextScheduledMs = computeNextRunMs(Date.now(), {
            hours: updatedSpec.hours,
            minute: updatedSpec.minute,
            tzOffsetHours,
          });
          const localIso = new Date(nextScheduledMs + tzOffsetHours * 3600_000)
            .toISOString()
            .replace("T", " ")
            .slice(0, 16);
          console.log(`✓ 已同步后台新调度配置，下次定时：${localIso} (UTC+${tzOffsetHours})`);
        }
      }

      const trig = synced.pendingTrigger;
      if (trig?.requestId && trig.requestId !== lastHandledTriggerId && !running) {
        lastHandledTriggerId = trig.requestId;
        console.log(
          `\n▶ 收到后台手动指令 requestId=${trig.requestId} channel=${trig.channel} dryRun=${Boolean(trig.dryRun)}`,
        );
        await executeAndReport({
          targetChannel: trig.channel || "all",
          dryRun: Boolean(trig.dryRun),
          maxPostsOverride: trig.maxPostsPerChannel ?? null,
          mode: trig.dryRun ? "dry_run" : "manual",
          triggerId: trig.requestId,
        });
      }
    } catch (error) {
      console.warn(`⚠ 控制面轮询失败（继续沿用本地/上次配置）：${error?.message ?? error}`);
    }
  }

  console.log(
    `✓ 2someone-content-ingestor v${WORKER_VERSION} 守护进程启动（低频模式：心跳每 ${pollIntervalSec}s，控制面同步：${syncToken ? "已启用" : "未配置"}，默认定时 UTC+${tzOffsetHours} ${defaultHours.map((h) => `${String(h).padStart(2, "0")}:${String(defaultMinute).padStart(2, "0")}`).join(" / ")}）`,
  );

  // Initial control-plane sync right at boot
  await pollControlPlane();

  if (runOnStart) {
    console.log("→ RUN_ON_START=1，立即执行首轮采集...");
    await executeAndReport({
      targetChannel: defaultChannel,
      dryRun: baseRuntime.dryRun,
      maxPostsOverride: baseRuntime.maxPostsOverride,
      mode: baseRuntime.dryRun ? "dry_run" : "manual",
      triggerId: null,
    });
  }

  const initialLocalIso = new Date(nextScheduledMs + tzOffsetHours * 3600_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 16);
  console.log(`⏱ 下次定时采集：${initialLocalIso} (UTC+${tzOffsetHours})`);

  while (!stopped) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    if (stopped) break;

    await pollControlPlane();

    const nowMs = Date.now();
    const spec = getScheduleSpec();
    if (!running && nowMs >= nextScheduledMs && lastScheduleSlotMs !== nextScheduledMs) {
      lastScheduleSlotMs = nextScheduledMs;
      if (spec.enabled) {
        console.log(`\n▶ 触发定时采集（${new Date(nowMs).toISOString()}）`);
        await executeAndReport({
          targetChannel: defaultChannel,
          dryRun: baseRuntime.dryRun,
          maxPostsOverride: null,
          mode: baseRuntime.dryRun ? "dry_run" : "schedule",
          triggerId: null,
        });
      } else {
        console.log("· 后台总开关处于暂停状态，跳过本轮定时槽位");
        nextScheduledMs = computeNextRunMs(nowMs, {
          hours: spec.hours,
          minute: spec.minute,
          tzOffsetHours,
        });
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`✗ 调度器异常: ${err?.message ?? err}`);
    process.exit(1);
  });
}
