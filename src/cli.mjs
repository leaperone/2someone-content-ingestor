#!/usr/bin/env node
import { loadChannelsConfig, resolveRuntimeOptions } from "./config.mjs";
import { runChannelsBatch } from "./runner.mjs";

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

async function main() {
  const { channel: targetChannel, dryRunFlag } = parseArgs(process.argv.slice(2));
  const runtime = resolveRuntimeOptions(process.env);
  if (dryRunFlag) runtime.dryRun = true;

  const channels = await loadChannelsConfig();
  const report = await runChannelsBatch({
    channels,
    runtime,
    env: process.env,
    targetChannel,
    dryRun: runtime.dryRun,
    mode: runtime.dryRun ? "dry_run" : "manual",
  });

  if (report.failedChannels > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`✗ 运行失败：${error?.message ?? error}`);
  process.exit(1);
});
