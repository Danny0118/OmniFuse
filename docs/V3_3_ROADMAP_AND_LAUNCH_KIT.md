# OmniFuse 正式開源發布指南、v3.3 路線圖、簡報逐字稿與社群發表文案

本文件涵蓋四大營運與產品資產：（1）GitHub Branch Protection Rules 與 Release Tag 自動化發布機制；（2）OmniFuse v3.3 技術演進路線圖；（3）開源首月 4 週社群推廣策略；（4）9 頁社群簡報完整逐字稿與多平台發表文案。

---

## 一、GitHub Branch Protection Rules 與 Release Tag 自動化發布流程

### 1.1 `main` 分支保護規則（Branch Protection Rules）

在公開開源倉庫中，`main` 分支代表隨時可部署、零憑證外洩的黃金主線。建議（並於轉 Public 後透過 API 套用）下列強制規則：

| 保護項目 | 建議設定值 | 工程防護目的 |
| :--- | :--- | :--- |
| Required Status Checks | `Test, Benchmark & Security Scan (Node 20)`、`Test, Benchmark & Security Scan (Node 22)`、`Verify Container Image & Healthcheck` | 確保外部 PR 無法繞過 `--strict` 金鑰掃描、6 項端到端測試與 Docker 煙霧測試 |
| Strict Branch Up-to-Date | 啟用（`strict: true`） | 合併前要求分支同步最新 `main`，避免合併衝突破壞測試 |
| Pull Request Reviews | 至少 1 位維護者核准（`required_approving_review_count: 1`）＋新提交重置核准（`dismiss_stale_reviews: true`） | 阻擋未經人工安全審查的程式碼進入主線，特別針對 `src/tools/mcpToolRuntime.mjs` |
| Force Push 與刪除保護 | `allow_force_pushes: false`、`allow_deletions: false` | 防止公開提交歷史遭到竄改或破壞既有 Release Tag 參照 |
| Conversation Resolution | 啟用（`required_conversation_resolution: true`） | 確保所有 Review 意見解決後方可合併 |

若透過 GitHub CLI（`gh api`）一鍵套用，指令如下：

```bash
gh api --method PUT repos/Danny0118/OmniFuse/branches/main/protection \
  --input - <<'EOF'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Test, Benchmark & Security Scan (Node 20)",
      "Test, Benchmark & Security Scan (Node 22)",
      "Verify Container Image & Healthcheck"
    ]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "required_approving_review_count": 1
  },
  "restrictions": null,
  "required_conversation_resolution": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

### 1.2 Release Tag 自動化發布流程（`.github/workflows/release.yml`）

專案已內建 `.github/workflows/release.yml`，採用 **語意化標籤驅動（Tag-Driven Release）**，只需推送符合 `v*.*.*` 格式的附註標籤即可全自動完成驗證、封裝與發布：

1. 維護者於本機確認版本號並推送標籤：
   ```bash
   git tag -a v3.2.0 -m "OmniFuse v3.2.0: Public Open-Source Release"
   git push origin v3.2.0
   ```
2. GitHub Actions 自動觸發 `OmniFuse Automated Release`，依序執行：
   - 嚴格資安與個資閘門（`node scripts/security-audit.mjs . --strict`）
   - 端到端與 MCP 沙箱測試（`npm test`）＋雙基準測試回歸檢驗
   - Docker 映像建置驗證（`docker build -t omnifuse:v3.2.0 .`）
   - 產出乾淨原始碼封裝 `omnifuse-v3.2.0.tar.gz` 與對應 `omnifuse-v3.2.0.sha256` 校驗檔
   - 透過內建 `GITHUB_TOKEN` 自動建立 GitHub Release、附上 tarball 與 SHA-256，並自動生成 Release Notes。

---

## 二、OmniFuse v3.3 新功能 Roadmap（下一階段演進規劃）

v3.2 完成了雙模型帕累托融合、L0/L1/L2 前綴快取、雙軌陰影歷史與雲原生部署藍圖；**v3.3 的核心定位是「把架構藍圖全面合流為可一鍵上線的生產級分散式閘道（Production-Ready v1.0 體驗）」**，拆分為三個里程碑：

### Milestone 1（Weeks 1–3）：生產閘道模組正式合流至 `src/` 主程式
- **原生 DRR 排程器與 EWMA 熔斷器接線**：將目前獨立於基準腳本與架構文件中的加權 DRR 冷寫入佇列、EWMA 延遲劣化斷路器與 TTFT 6 秒看門狗，正式整合為 `src/gateway/drrScheduler.mjs` 與 `src/gateway/circuitBreaker.mjs` 並掛載至 `src/server.mjs`。
- **原生 Prometheus `/metrics` 端點與選配 Redis 狀態後端**：在維持「本機零相依預設記憶體模式」的前提下，支援透過環境變數 `OMNIFUSE_REDIS_URL` 切換至多 Pod 共享的 Redis 狀態層，讓 `deploy/k8s/` 清單與 Grafana 儀表板達到 100% 開箱即通。
- **多租戶配額與審計中介層**：加入租戶級 RPM／ITPM 限流設定、BYOK 請求頭透傳不落盤模式，以及 JSONL 結構化日誌輸出。

### Milestone 2（Weeks 4–6）：多供應商原生前綴快取與真實 API 公開基準
- **擴充供應商 Wire Formatter**：在 `prefixCacheManager.mjs` 中新增 Google Gemini Explicit Context Caching 與 AWS Bedrock Converse Prompt Caching 封裝格式，支援跨雲異構雙模型原生快取命中。
- **真實雲端 API 公開榜單（Live Benchmark Suite）**：新增可由開發者自行帶入 Key 重跑的 `benchmark/live_api_swe_bench.mjs`，公開「Claude + OpenAI／DeepSeek／本機 vLLM」於真實多輪 Repo 修復任務上的實際帳單、TTFT 與 SWE-bench Lite 子集通過率。

### Milestone 3（Weeks 7–9）：開發者體驗與企業生態
- **一鍵 CLI 與 Helm Chart**：發布 `npx omnifuse` 快速啟動體驗，並將 `deploy/k8s/` 封裝為標準 Helm Chart（含 KEDA ScaledObject 與 Prometheus Operator 整合選項）。
- **強化版容器化 MCP 沙箱**：支援選擇性將 `run_script` 委派至短命無網路 Docker 容器，為團隊共享部署提供作業系統層級隔離。
- **v3.3 L3 輕量級協作預覽**：引入可選的第三階段「輕量小模型語法／安全快檢器（L3 Verifier）」，在不增加大型推理模型成本下進一步過濾低級語法與憑證誤寫。

---

## 三、開源社群推廣策略（4 週發行節奏）

| 階段 | 目標渠道 | 核心執行動作 | 關鍵衡量指標（KPI） |
| :--- | :--- | :--- | :--- |
| 第 1 週：冷啟動引爆 | GitHub Public、Hacker News（Show HN）、Reddit（`r/LocalLLaMA`、`r/SelfHosted`） | 同步釋出 `v3.2.0` Release、實測數據表、Mermaid 架構圖與一行 Docker 啟動指令；主軸鎖定「為何多模型 Agent 會炸 KV-Cache，以及我們怎麼把成本壓低 69.6%」 | GitHub Stars、Clone 數、技術討論留言深度 |
| 第 2 週：深度技術內容 | Dev.to、Medium、知乎／掘金／iThome、X（Twitter）技術串文 | 拆解兩篇硬核技術文：《L0/L1/L2 不可變前綴與雙軌陰影歷史實作》與《600K ITPM 冷寫入風暴下的加權 DRR 排程》，附上可直接跑的壓測腳本 | 基準腳本重現回饋、外部開發者 PR／Issue 數 |
| 第 3 週：影音 Demo 與生態連動 | YouTube／Bilibili（3 分鐘實操短片）、MCP 社群、Ollama／vLLM 討論區 | 錄製「本機 Ollama 7B × 雲端旗艦模型平行辯論＋MCP 寫檔測試」實戰影片，投稿至 Awesome-MCP 與 Awesome-AI-Agents 清單 | 影片完播率、Docker 拉取量、清單收錄數 |
| 第 4 週：貢獻者留存 | GitHub Discussions、`good first issue` 標籤、雙週 Roadmap Sync | 將 v3.3 的 Gemini Wire Formatter、Helm Chart、新 MCP 工具拆成明確小任務，建立首波核心外部貢獻者名單 | 外部合併 PR 數、活躍回頭開發者數 |

---

## 四、9 頁社群推廣簡報完整逐字稿（Speaker Script）

以下逐字稿對應簡報《OmniFuse 開源雙模型融合 AI Agent 社群介紹簡報》（預計全程 7–8 分鐘，適用開源 Meetup、技術分享會或錄製 5 分鐘 YouTube 介紹影片）：

- **第 1 頁（封面：OmniFuse 開源雙模型融合 AI Agent）**
  大家好，今天要向開源社群正式介紹 OmniFuse——一個採用 Apache-2.0 授權、核心零外部 npm 相依的帕累托不退化雙模型融合 AI Agent。我們想解決的核心問題很直接：如何讓開發者同時享受兩個模型互相把關的高品質，卻不需要承擔多倍 API 帳單與延遲失控。

- **第 2 頁（痛點剖析：單模型盲點 vs. 多模型成本與快取雪崩）**
  目前主流 AI Agent 幾乎都只跑單一模型，原因並不是單模型沒有缺點，單模型在跨檔重構與邊界錯誤上很容易出現盲點，直接跑腳本甚至可能改壞工作區。但只要你嘗試粗暴並跑兩個模型，立刻會撞上兩道牆：第一是歷史前綴不斷改寫導致雲端 Prompt Cache 歸零，觸發 12.5 倍的冷寫入單價；第二是同步等待兩個上游放大了木桶效應與長尾抖動。

- **第 3 頁（核心引擎：帕累托不退化融合與四種自適應策略）**
  OmniFuse 在融合層設計了帕累托不退化機制。系統支援四種自適應策略：best_of_both 逐維度計分並整段吸收對方的優異程式碼區塊，debate_synthesize 進行平行求解與交叉審查，specialist_decompose 把架構推演與高速實作分工，consensus_judge 則為高風險操作做共識過濾。搭配 file::symbol 邊界隔離，我們在 10 輪測試中達成 0 次跨檔符號碰撞與 100% 帕累托不退化。

- **第 4 頁（關鍵突破：L0/L1/L2 不可變前綴與雙軌陰影歷史）**
  要讓雙模型真的跑得起，關鍵在快取架構。OmniFuse 把提示詞拆成三層不可變前綴：L0 鎖死系統與 MCP 工具契約，L1 用 SHA-256 穩定封裝萬字專案基底，L2 只以 Copy-on-Write 附加 1 到 3 KB 的增量 Diff。同時引入雙軌陰影歷史：日常高頻工具熱迴圈只跑單一主力 Anchor，只有在初始規劃、卡關修復與提交前審計三個關鍵里程碑才喚醒第二模型融合。

- **第 5 頁（基準實測：10 輪編碼任務狂降 69.6% 雲端成本）**
  這組數據來自倉庫內人人可重現的 10 輪複雜編碼基準腳本。對比傳統直傳雙模型，OmniFuse 將未快取 Prefill Tokens 從 147,500 壓低到 13,550，降幅達 90.8%；10 輪雲端費用從 1.3886 美元降到 0.4217 美元，整整省下 69.6%，其中 44.9 個百分點來自前綴快取、24.7 個百分點來自雙軌分流；平均 Prefill 延遲也縮短了 80.4%。

- **第 6 頁（高併發治理：加權 DRR 公平排程壓測實證）**
  放到多租戶生產環境，更大的隱患是冷寫入 429 爭搶。我們在 600,000 ITPM 上游配額池下模擬 450 筆吵雜鄰居風暴：傳統 FIFO 會讓無辜的企業租戶逾時降級率飆到 24.3%；換上 OmniFuse 加權 DRR 公平排程後，企業租戶降級率直接壓到 0.7%（降幅 97.1%）、P50 排隊延遲縮短 56%，而且 10 萬次排程微基準只花 5.72 毫秒，幾乎沒有 CPU 開銷。

- **第 7 頁（雲原生就緒：K8s 部署、自訂 HPA 與三層跨雲熔斷）**
  在部署層，我們直接提供完整 Kubernetes 清單與 10 面板 Grafana 儀表板。透過 Sticky Ingress 鎖定會話保住快取，Shadow GPU Pod 啟用 FP8 KV-Cache 與併發上限防 OOM；同時捨棄失真的純 CPU HPA，改由 DRR P95 延遲與 vLLM 顯存水位驅動快擴慢縮，並設計三層 EWMA 抖動熔斷與 10 分鐘 Sticky Drain 駐留鎖，防止跨雲閃斷引發雙邊快取雪崩。

- **第 8 頁（安全與工程品質：零相依、MCP 沙箱與全綠 CI）**
  最後談談工程信任。OmniFuse 核心零第三方 npm 套件，大幅縮減供應鏈風險；6 項 MCP 工具強制工作區路徑隔離、15 秒逾時與高危指令攔截；API Key 採本機 BYOK 不經過任何中繼伺服器。整個倉庫也配好非 root Alpine Dockerfile 與 GitHub Actions CI，每次推送自動跑完 Node 20 與 22 測試、壓測、嚴格金鑰掃描與 Docker 煙霧驗證。

- **第 9 頁（立即體驗並加入 OmniFuse 開源社群）**
  如果你對低成本雙模型 Agent 架構感興趣，現在只要兩行指令或一行 docker compose up 就能在本機跑起來，不填 API Key 也能先用離線回退模式完整試玩。專案已以 Apache-2.0 授權開源於 github.com/Danny0118/OmniFuse，歡迎來試跑基準腳本、提 Issue 或一起打造 v3.3！謝謝大家。

---

## 五、多平台社群發表文案（可直接複製張貼）

### 5.1 Hacker News（Show HN — 英文，優化版）

**Title（主推，73 字元，符合 HN 80 字元以內、無行銷口吻標準）：**
`Show HN: OmniFuse – Dual-model coding agent with immutable prefix caching`

**備選標題（A/B 測試用）：**
- `Show HN: OmniFuse – Zero-dependency dual-model AI agent (Node.js + MCP)`（71 字元，主打零相依極客切角）
- `Show HN: OmniFuse – Immutable prefix caching for dual-model coding agents`（73 字元，主打快取與系統工程切角）

**First Comment（貼出連結後立刻自回第一則留言：先講真實痛點、再講系統解法、附 10 秒重現指令、誠實揭露邊界並拋出架構討論問題）：**
> Hi HN, I just open-sourced **OmniFuse** (Apache-2.0, zero external npm dependencies, Node >= 20): https://github.com/Danny0118/OmniFuse
>
> I built this after hitting a recurring failure mode with coding agents: a single model often misses edge cases or mangles multi-file refactors, yet naively running two models in parallel backfires fast. Every turn mutates the shared prompt prefix, blowing up provider prompt caches (triggering 12.5x cold-write pricing on long repo context), compounding `max(T_A, T_B)` tail latency, and causing subtle symbol collisions when naively stitching two patches together.
>
> OmniFuse treats dual-model collaboration as a caching and scheduling problem rather than a prompt-engineering trick:
>
> 1. **L0/L1/L2 Immutable Prefix Compiler + Dual-Track Shadow History**: L0 freezes the system prompt and MCP tool schema, L1 pins a SHA-256-hashed repo snapshot, and L2 appends only 1–3 KB Copy-on-Write diffs. High-frequency tool loops run exclusively on a single Anchor model; the second model (cloud API or local Ollama/vLLM) wakes up only at three milestones (`INIT_PLAN`, `STUCK_RECOVERY`, `PRE_COMMIT_AUDIT`).
> 2. **Pareto Non-Degrading Fusion**: Instead of averaging outputs, `best_of_both` / `debate_synthesize` / `specialist_decompose` / `consensus_judge` score candidates across structure, code quality, and risk, absorb superior whole code blocks with `file::symbol` isolation (0/10 cross-file collisions in tests), and fall back to the stronger single model if fusion degrades quality.
> 3. **Zero-Dependency Local Runtime + Built-in MCP Sandbox**: Pure ESM Node.js with zero third-party npm packages, local BYOK storage (no telemetry), a built-in MCP JSON-RPC 2.0 runtime (`list/read/search/write/edit/run_script`) with workspace path guards and 15s timeouts, plus offline demo mode so you can inspect the UI without entering any API keys.
>
> You can reproduce the prefix-cache and multi-tenant cold-write scheduling benchmarks locally in ~10 seconds without API keys:
> ```bash
> git clone https://github.com/Danny0118/OmniFuse.git && cd OmniFuse
> npm test && npm run bench:prefix && npm run bench:drr
> ```
> In the 10-turn deterministic coding benchmark, uncached prefill tokens drop 90.8% (147.5k → 13.5k), simulated cloud API cost drops 69.6% ($1.3886 → $0.4217), and prefill latency drops 80.4%. In the 600K ITPM noisy-neighbor benchmark, Weighted DRR cuts enterprise shed rate from 24.3% (FIFO) to 0.7%.
>
> **Honest caveats before you dive in**: the benchmarks in v3.2.0 are deterministic simulations, and the Kubernetes/vLLM manifests + DRR/EWMA gateway designs in `deploy/` are reference blueprints being wired natively into `src/server.mjs` for v3.3 alongside live Claude + OpenAI/vLLM SWE-bench Lite runs.
>
> For anyone else building multi-model routers or coding agents: how are you handling KV-cache affinity across heterogeneous providers, and do you find a cheap L3 verifier beats running two frontier models on edits?

### 5.2 Reddit（`r/LocalLLaMA` / `r/SelfHosted` — 英文）

**Title:** `Open-sourced OmniFuse (Apache-2.0): Pair your local Ollama/vLLM model with a cloud frontier model without blowing up KV-Cache or API bills`

**Body:**
> Built **OmniFuse** to solve a problem I kept hitting with local+cloud coding agents: running a local 7B/32B model alongside a cloud reasoning model catches way more bugs, but naive dual-model loops destroy prompt caching and double latency.
>
> What's in the repo (`https://github.com/Danny0118/OmniFuse`):
> - **Zero external npm dependencies** (Node >= 20) + 1-command `docker compose up --build -d`
> - **Hybrid Local × Cloud Dual-Model Fusion** with 4 strategies + Pareto non-degrading code-block absorption
> - **L0/L1/L2 Immutable Prefix Caching & Dual-Track History** (hot loops stay on one Anchor; dual fusion triggers at planning, stuck-recovery, and pre-commit audit — cutting simulated 10-turn API cost by **69.6%**)
> - **Built-in MCP JSON-RPC 2.0 Sandbox** (`list/read/search/write/edit/run_script`) + local `.safetensors` TIES/SLERP/CKA-DTW weight merger
> - **Full K8s + vLLM FP8 Shadow Pod + Custom HPA + Grafana JSON** ready in `deploy/`
>
> Everything runs locally with BYOK keys (zero telemetry) and includes an offline fallback mode so you can test the UI and benchmarks immediately. Feedback and PRs for v3.3 (native Gemini caching + live API benchmarks) are super welcome!

### 5.3 X / Twitter 串文（優化版：首推不放外連防降權，中英雙版本分發）

> **演算法實務提醒**：X 演算法會對第 1 則帶外部連結的貼文降權。建議 **第 1 則只放強技術掛鉤＋架構圖**，把 GitHub 連結放在 **第 4 則（或立刻自回留言）**，可顯著提升開源開發者自然觸及。

#### A. 英文全球開源開發者版（4 則 Thread，主攻 AI Infra / OSS 圈）

- **1/4（Hook＋配圖：簡報第 4 頁 L0/L1/L2 架構圖）**
  Why do almost all AI coding agents still run a single model?

  Running 2 models naively breaks prompt caching on every turn (12.5x cold-write bill), doubles tail latency, and creates merge collisions.

  I just open-sourced OmniFuse (Apache-2.0, 0 npm deps) to solve the prefix-cache math. 🧵👇

- **2/4（核心機制＋配圖：簡報第 5 頁 69.6% 成本對比圖）**
  The fix is L0/L1/L2 immutable prefixes + Dual-Track Shadow History:

  • L0 freezes system/MCP contracts; L1 pins SHA-256 repo snapshots; L2 appends 1–3 KB CoW diffs
  • Hot tool loops stay on 1 Anchor model; the 2nd model (local Ollama/vLLM or cloud) wakes only at milestones

  10-turn benchmark: -90.8% uncached prefill, -69.6% simulated API cost.

- **3/4（不退化融合＋多租戶硬核數據＋配圖：簡報第 6 頁 DRR 圖）**
  Dual-model fusion also shouldn't degrade below your stronger model:

  • Pareto non-degrading merger with whole code-block absorption & `file::symbol` isolation (0/10 collisions)
  • Weighted DRR scheduler cuts enterprise 429 shed rate from 24.3% → 0.7% under a 600K ITPM storm
  • Ships with non-root Docker, K8s + vLLM FP8 manifests & 10-panel Grafana JSON

- **4/4（行動呼籲＋終端機 10 秒驗證指令＋GitHub 連結）**
  Zero third-party npm packages, local BYOK keys, built-in MCP JSON-RPC 2.0 sandbox, and offline demo mode out of the box.

  Run the benchmarks locally in 10s:
  `npm test && npm run bench:prefix && npm run bench:drr`

  Repo & v3.2.0 release (Apache-2.0):
  https://github.com/Danny0118/OmniFuse

#### B. 繁體中文開發者社群版（4 則 Thread）

- **1/4（Hook＋配圖：簡報第 4 頁架構圖）**
  為什麼幾乎所有 AI Coding Agent 都只敢跑單模型？

  因為粗暴並跑兩個模型會不斷改寫歷史前綴，把雲端 Prompt Cache 直接打穿（觸發 12.5 倍冷寫入費用），還會撞上長尾延遲翻倍與程式碼符號衝突。

  我把這套解法開源了：**OmniFuse**（Apache-2.0、核心零外部 npm 相依）。🧵👇

- **2/4（核心設計＋配圖：簡報第 5 頁成本對比圖）**
  關鍵不是堆 Prompt，而是把雙模型當成「快取與排程問題」來解：

  • L0/L1/L2 不可變前綴＋CoW 增量疊層，守住萬字專案基底快取
  • 雙軌陰影歷史：高頻工具熱迴圈只跑主力模型，僅在規劃、卡關修復、提交審計喚醒第二模型

  10 輪重現基準：未快取 Prefill -90.8%、模擬雲端成本 -69.6%、Prefill 延遲 -80.4%。

- **3/4（工程品質與雲原生＋配圖：簡報第 6 頁 DRR 圖）**
  除了本機可用「Ollama／vLLM × 雲端模型」混搭融合，倉庫也附齊生產級參考藍圖：

  • 帕累托不退化合併＋`file::symbol` 隔離（10 輪 0 衝突）
  • 加權 DRR 排程在 600K ITPM 風暴下將企業降級率由 24.3% 壓至 0.7%
  • 內建 MCP 沙箱、非 root Docker、K8s＋vLLM FP8 清單與 10 面板 Grafana JSON

- **4/4（一行體驗＋連結）**
  免裝第三方套件、BYOK 金鑰全程留在本機、沒填 Key 也能用離線模式跑 UI 與壓測：

  `docker compose up --build -d` 或 `npm start`

  GitHub（v3.2.0 已發布，歡迎 Star 與交流 v3.3 路線圖）：
  https://github.com/Danny0118/OmniFuse

### 5.4 繁體中文技術社群／LinkedIn 正式發布長文

**標題**：開源發布 OmniFuse：零相依帕累托不退化雙模型融合 AI Agent，用 L0/L1/L2 前綴快取省下 69.6% 雲端成本

**內文**：
> 今天正式將 **OmniFuse** 以 Apache-2.0 授權開源至 GitHub（https://github.com/Danny0118/OmniFuse）。
>
> 在開發程式型 AI Agent 時，我們一直面臨兩難：只跑單一模型，複雜重構與工具執行容易出現盲點；直接並跑兩個模型，又會因為上下文前綴反覆變動導致雲端 Prompt Cache 全面失效，成本與長尾延遲雙雙失控。
>
> OmniFuse 透過三個工程設計正面拆解這個瓶頸：
> 1. **帕累托不退化雙模型融合**：支援 `best_of_both`、`debate_synthesize`、`specialist_decompose` 與 `consensus_judge` 四種策略，整段吸收對方優異程式碼區塊並以 `file::symbol` 避免跨檔符號覆蓋。
> 2. **L0/L1/L2 不可變前綴＋雙軌陰影歷史**：把系統契約與萬字專案快照鎖死在不可變前綴層、只附加 1–3 KB CoW Diff，並將高頻工具熱迴圈留在單一主力模型，只在規劃、卡關修復與提交前審計才喚醒雙模型協作。10 輪複雜編碼基準實測將未快取 Prefill Tokens 降低 90.8%、雲端費用壓低 69.6%、Prefill 延遲縮短 80.4%。
> 3. **從本機 MCP 沙箱到雲原生生產藍圖**：核心零外部 npm 相依、內建 6 項具路徑隔離與逾時防護的 MCP JSON-RPC 2.0 工具、BYOK 本機金鑰儲存，並完整隨附非 root Dockerfile、GitHub Actions 全綠 CI 資安閘門、Kubernetes Router＋vLLM FP8 Shadow Pod 清單、加權 DRR 多租戶壓測與 10 面板 Grafana 儀表板。
>
> 無須任何套件安裝，只要 Node.js >= 20 或 Docker 即可一行啟動體驗。歡迎技術同好檢視程式碼、提出嚴格批評，或一起加入 v3.3 路線圖（原生 DRR／EWMA 閘道合流、Gemini Context Caching 與真實 API SWE-bench 公開榜單）！
