# 2someone-content-ingestor

2SOMEone 多源垂类资讯采集、清洗与 AI 摘要上传引擎。基于公开 `/api/v1/bubbles`（支持 `idempotencyKey` 服务端原子去重）与 Bot Runtime Key 运行，与第三方社区机器人完全同构。

## 5 个内置垂类频道（`config/channels.json`）

| 频道 ID | 名称 | 标签 | 默认多源类型 | 可选 RSSHub 路由 |
|---|---|---|---|---|
| `game` | 游戏速报 | `#游戏速报` | 机核 / 游研社 / 触乐 / Steam 官方 / B站游戏热门 | `/xiaoheihe/discount/pc`、`/xiaoheihe/news` |
| `acg` | 二次元新番 | `#二次元新番` | B站动画热门 / B站番剧排行 / Anime Corner / MyAnimeList | `/bangumi.tv/calendar/today` |
| `live` | 直播与V圈 | `#直播V圈` | Hololive 官方 / OBS Studio / blivechat / Streamlink / B站热门直播向 | `/bilibili/popular/all`（关键词过滤） |
| `tech` | 精选科技 | `#精选科技` | 少数派 / Solidot / Hacker News / V2EX 热门 / IT之家 | — |
| `esports` | 电竞赛事 | `#电竞赛事` | HLTV / VLR.gg / Hotspawn / Esports Insider / Esports.net / Esports News UK / CS2官方 / DOTA2官方 / B站热门电竞向 | `/bilibili/popular/all`（关键词过滤） |

## 流水线设计

1. **多源适配器（`src/fetchers.mjs`）**：支持 RSS/Atom（读取 `content:encoded`）、B站热门/番剧榜、V2EX 热榜与可插拔 RSSHub（配置 `RSSHUB_BASE_URL` 自动启用）；单源故障自动隔离。
2. **规范化与跨源去重（`src/normalize.mjs` + `src/select.mjs`）**：
   - 清理 `utm_*` / `spm` / `vd_source` 等追踪参数并生成确定性 `idempotencyKey`（`ingest:<channel>:<sha256前32位>`）。
   - 拦截软广/领券/低质标题，并通过字符 bigram Dice 相似度合并不同媒体对同一事件的重复报道。
   - 按来源优先级执行 **公平轮转（round-robin）**，防止高频快讯源挤占低频深度媒体配额。
3. **轻量 AI 去广告与中文提炼（`src/summarize.mjs`）**：
   - 经 LEAPERone OpenAI 兼容接口（默认 `deepseek-v4-flash`）完成外文翻译、去广告导语、提炼 2 句看点与互动提问；无密钥或接口异常时自动降级为规则清洗。
   - 严格控制总长度 ≤ 420 字（平台上限 500 字）并完整保留规范 URL，由 2SOMEone 服务端自动生成富媒体 `linkCards`。
4. **服务端原子幂等发布（`src/publisher.mjs`）**：调用 `POST /api/v1/bubbles` 同时在请求头 `Idempotency-Key` 与 JSON body 传入 `idempotencyKey`，遇 429 自动指数退避重试。

## PVE / 自托管 Docker 一体化部署（推荐，零公网暴露）

`docker-compose.yml` 同时编排 `rsshub` + `rsshub-redis` + `ingestor` 定时调度器，RSSHub 仅在内部 Docker 网络 `http://rsshub:1200` 通信，不向宿主机或公网开放任何端口：

```bash
git clone https://github.com/leaperone/2someone-content-ingestor.git
cd 2someone-content-ingestor
cp .env.example .env   # 填入 BOT_KEY_*、LEAPERONE_API_KEY（以及可选 HTTPS_PROXY）
docker compose up -d --build

# 手动演练（不发帖，验证国内/海外源与 RSSHub 全链路）
docker compose run --rm -e DRY_RUN=1 ingestor node src/cli.mjs --channel all
```

## 本地演练（`DRY_RUN=1`）

```bash
npm install
npm test
DRY_RUN=1 node src/cli.mjs --channel all
```

## 常用环境变量

- `DRY_RUN=1`：只拉取、去重并打印最终文案，不真实发帖。
- `TWOSOMEONE_BASE_URL`：默认 `https://2some.ren`。
- `BOT_KEY_GAME` / `BOT_KEY_ACG` / `BOT_KEY_LIVE` / `BOT_KEY_TECH` / `BOT_KEY_ESPORTS`：分频道 bot runtime key（缺省回退 `TWOSOMEONE_BOT_API_KEY`）。
- `LEAPERONE_API_KEY` / `LEAPERONE_API_BASE_URL` / `LEAPERONE_SUMMARY_MODEL`：轻量 AI 摘要配置（不设 `LEAPERONE_API_KEY` 时自动走规则清洗）。
- `RSSHUB_BASE_URL`：自建 RSSHub 地址（例如 `https://de.leaper.one/rsshub`），配置后自动激活 `config/channels.json` 中的 `type: "rsshub"` 路由。
- `RSSHUB_ACCESS_TOKEN`：可选，传给自建 RSSHub 反代的 `X-RSSHub-Token` 鉴权头，防止被公网扫描器滥用。
- `MAX_POSTS_PER_CHANNEL`：覆写每次运行每频道发布上限（默认 2）。
