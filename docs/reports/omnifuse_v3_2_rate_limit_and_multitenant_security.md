# OmniFuse v3.2 冷寫入 429 流控重試配置與多租戶安全配額治理方案

OmniFuse v3.2 在高併發生產環境中最大的外部穩定性風險，是多個新會話同時進入第 1 輪 `INIT_PLAN` 時觸發上游雲端供應商的 **Cache Write ITPM（每分鐘冷寫入輸入 Token 上限）429 爭搶**；而在多團隊共用同一套叢集時，核心安全風險則是 **跨租戶前綴快取側信道探測、MCP 腳本逃逸與吵雜鄰居（Noisy Neighbor）配額擠兌**。本文件第一部分提供可直接落地的雙維度流控與重試設定檔及 Node.js 中介層實作；第二部分提出多租戶五層安全隔離與分層配額治理架構。

---

## 一、冷寫入 429 爭搶的流量控制與重試策略配置

### 1.1 為什麼第 1 輪冷寫入特別容易打穿 429？

主流雲端供應商（尤其是 Anthropic）對 Prompt Caching 的冷寫入設有獨立於一般快取讀取的 `cache_creation_input_tokens` 速率限制（ITPM）。以 OmniFuse v3.2 的 11,130 tokens L1 快照為例，單一新會話在第 1 輪 `INIT_PLAN` 會同時對 Model A 與 Model B 各送出一次冷寫入並觸發兩次交叉審核（瞬間 4× RPM 與 22,408 tokens 冷寫入）。只要 15 位工程師在同一分鐘內啟動新任務，冷寫入量就會瞬間超過 336,000 ITPM，若閘道層缺乏入場削峰與重試預算上限，429 錯誤會引發指數級重試風暴，連帶拖垮正在跑熱迴圈的既有會話。

### 1.2 生產級流控與重試策略設定檔（`config/rateLimitPolicy.json`）

以下設定檔將每家供應商的「冷寫入通道」與「熱迴圈通道」拆開配額管控，並明確區分可重試與不可重試錯誤碼：

```json
{
  "version": "3.2.0",
  "providers": {
    "anthropic": {
      "regionAffinity": "us-east-1",
      "rpmLimit": 1000,
      "coldWriteItpmLimit": 80000,
      "coldWriteSafetyWatermark": 0.80,
      "maxConcurrentColdWrites": 6,
      "hotLoopReservedRpmPct": 0.35,
      "softDeadlineAfterAnchorMs": 4000,
      "requestTimeoutMs": 45000,
      "retryPolicy": {
        "maxAttempts": 3,
        "baseDelayMs": 800,
        "maxDelayMs": 12000,
        "jitterStrategy": "full_jitter",
        "respectRetryAfterHeader": true,
        "retryBudgetMaxRatio": 0.15,
        "retryBudgetWindowSec": 60,
        "retryableStatusCodes": [408, 429, 500, 502, 503, 504, 529],
        "nonRetryableStatusCodes": [400, 401, 403, 404, 413, 422]
      },
      "circuitBreaker": {
        "failureThreshold": 5,
        "windowSec": 30,
        "openCooldownMs": 20000,
        "halfOpenProbeCount": 2
      }
    },
    "openai_compatible": {
      "regionAffinity": "us-east",
      "rpmLimit": 1500,
      "coldWriteItpmLimit": 150000,
      "coldWriteSafetyWatermark": 0.85,
      "maxConcurrentColdWrites": 10,
      "hotLoopReservedRpmPct": 0.30,
      "softDeadlineAfterAnchorMs": 4000,
      "requestTimeoutMs": 45000,
      "retryPolicy": {
        "maxAttempts": 3,
        "baseDelayMs": 600,
        "maxDelayMs": 10000,
        "jitterStrategy": "full_jitter",
        "respectRetryAfterHeader": true,
        "retryBudgetMaxRatio": 0.15,
        "retryBudgetWindowSec": 60,
        "retryableStatusCodes": [408, 429, 500, 502, 503, 504],
        "nonRetryableStatusCodes": [400, 401, 403, 404, 413, 422]
      },
      "circuitBreaker": {
        "failureThreshold": 6,
        "windowSec": 30,
        "openCooldownMs": 15000,
        "halfOpenProbeCount": 2
      }
    }
  },
  "milestoneLoadShedding": {
    "itpmUtilizationDegradeAt": 0.85,
    "actions": {
      "PRE_COMMIT_AUDIT": "skip_critique_keep_dual_solve",
      "INIT_PLAN": "queue_up_to_3000ms_then_anchor_only",
      "STUCK_RECOVERY": "highest_priority_preserve_dual_fusion",
      "ANCHOR_HOT_LOOP": "protected_reserved_lane"
    }
  }
}
```

### 1.3 可執行 Node.js 雙維度令牌桶、重試預算與軟截止降級實作

下方程式碼可直接嵌入 `omnifuse-agent/src/agent/fusionAgent.mjs` 的 `callSingleModel()` 外層，落實四項關鍵機制：冷寫入併發訊號量（Semaphore）、ITPM 令牌桶削峰、防重試風暴的 Retry Budget（重試比例超過 15% 自動熔斷），以及 Anchor 優先的 4 秒軟截止降級。

```javascript
// omnifuse-agent/src/agent/coldWriteRateLimiter.mjs
export class ProviderRateGuard {
  constructor(policy) {
    this.policy = policy;
    this.itpmTokens = policy.coldWriteItpmLimit * policy.coldWriteSafetyWatermark;
    this.lastRefillAt = Date.now();
    this.activeColdWrites = 0;
    this.coldWriteQueue = [];
    this.windowStats = { total: 0, retries: 0, failures: 0, resetAt: Date.now() + 60000 };
    this.circuit = { state: "CLOSED", openedAt: 0 };
  }

  _refillTokens() {
    const now = Date.now();
    const elapsedMin = (now - this.lastRefillAt) / 60000;
    const cap = this.policy.coldWriteItpmLimit * this.policy.coldWriteSafetyWatermark;
    this.itpmTokens = Math.min(cap, this.itpmTokens + elapsedMin * cap);
    this.lastRefillAt = now;
    if (now > this.windowStats.resetAt) {
      this.windowStats = { total: 0, retries: 0, failures: 0, resetAt: now + 60000 };
    }
  }

  getUtilization() {
    this._refillTokens();
    const cap = this.policy.coldWriteItpmLimit * this.policy.coldWriteSafetyWatermark;
    return Number((1 - this.itpmTokens / cap).toFixed(3));
  }

  async acquireColdWriteSlot(estimatedL1Tokens, maxWaitMs = 3000) {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      this._refillTokens();
      if (
        this.activeColdWrites < this.policy.maxConcurrentColdWrites &&
        this.itpmTokens >= estimatedL1Tokens
      ) {
        this.activeColdWrites += 1;
        this.itpmTokens -= estimatedL1Tokens;
        return () => {
          this.activeColdWrites = Math.max(0, this.activeColdWrites - 1);
        };
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error("COLD_WRITE_QUEUE_TIMEOUT"), { code: "LOAD_SHED" });
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  _canRetry() {
    const { total, retries } = this.windowStats;
    if (total < 10) return true;
    return retries / total < this.policy.retryPolicy.retryBudgetMaxRatio;
  }

  _computeBackoffMs(attempt, retryAfterHeader) {
    const rp = this.policy.retryPolicy;
    if (rp.respectRetryAfterHeader && retryAfterHeader) {
      const sec = Number(retryAfterHeader);
      if (Number.isFinite(sec) && sec > 0) return Math.min(rp.maxDelayMs, sec * 1000);
    }
    const exp = Math.min(rp.maxDelayMs, rp.baseDelayMs * 2 ** (attempt - 1));
    // Full Jitter 避免多條併發連線在同一毫秒集體甦醒
    return Math.floor(Math.random() * exp);
  }

  async executeWithRetry(fn, { isColdWrite = false, estimatedL1Tokens = 0 } = {}) {
    if (this.circuit.state === "OPEN") {
      if (Date.now() - this.circuit.openedAt < this.policy.circuitBreaker.openCooldownMs) {
        throw Object.assign(new Error("PROVIDER_CIRCUIT_OPEN"), { code: "CIRCUIT_OPEN" });
      }
      this.circuit.state = "HALF_OPEN";
    }

    const release = isColdWrite ? await this.acquireColdWriteSlot(estimatedL1Tokens) : () => {};
    try {
      const maxAttempts = this.policy.retryPolicy.maxAttempts;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        this.windowStats.total += 1;
        try {
          const result = await fn();
          this.circuit.state = "CLOSED";
          this.windowStats.failures = 0;
          return result;
        } catch (err) {
          const status = err.status || 0;
          const retryable = this.policy.retryPolicy.retryableStatusCodes.includes(status);
          this.windowStats.failures += 1;
          if (this.windowStats.failures >= this.policy.circuitBreaker.failureThreshold) {
            this.circuit = { state: "OPEN", openedAt: Date.now() };
          }
          if (!retryable || attempt >= maxAttempts || !this._canRetry()) {
            throw err;
          }
          this.windowStats.retries += 1;
          const delayMs = this._computeBackoffMs(attempt, err.retryAfter);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    } finally {
      release();
    }
  }
}

// 軟截止降級：Anchor 完成後最多只等 Contributor 4 秒，避免 429 或長尾拖垮整體請求
export async function runDualWithSoftDeadline(anchorPromise, contribPromise, softGraceMs = 4000) {
  const anchorOut = await anchorPromise;
  const contribRace = await Promise.race([
    contribPromise.then((val) => ({ ok: true, val })).catch((err) => ({ ok: false, err })),
    new Promise((resolve) =>
      setTimeout(() => resolve({ ok: false, err: new Error("CONTRIB_SOFT_DEADLINE") }), softGraceMs)
    ),
  ]);
  return {
    anchorOut,
    contribOut: contribRace.ok ? contribRace.val : null,
    degradedToSingleAnchor: !contribRace.ok,
    degradeReason: contribRace.ok ? null : contribRace.err.message,
  };
}
```

### 1.4 狀態碼處置與降級決策表

| 上游回應情境 | 是否重試 | 退避方式 | 超過重試上限或預算後的降級動作 |
| :--- | :---: | :--- | :--- |
| `HTTP 429`（含 `Retry-After`） | 是（最多 3 次） | 優先依 `Retry-After`，無標頭時用 Full Jitter（800ms–12s） | 若為 Contributor 直接軟截止降級輸出 Anchor；若為 Anchor 則暫緩冷寫入並回傳明確排隊訊號 |
| `HTTP 529`（Overloaded） | 是（最多 2 次） | Full Jitter（1.5s–12s）並觸發計數熔斷 | 斷路器轉為 `OPEN` 20 秒，該供應商降為待機，改由另一健康供應商獨立承接熱迴圈 |
| `HTTP 408 / 502 / 503 / 504` | 是（最多 3 次） | Full Jitter（600ms–10s） | 同上，且不重送已完成之冷寫入 |
| `HTTP 400 / 401 / 403 / 413 / 422` | 否 | 不退避，立即失敗 | 立即上報配置或上下文超長錯誤，絕不消耗重試預算 |

---

## 二、OmniFuse v3.2 多租戶隔離環境下的安全性與資源配額管理

目前的本機單人版 `omnifuse-agent` 以單一 `agent_workspace` 目錄、單一本地 JSON 檔儲存模型金鑰，並以單一記憶體 `Map` 存放會話狀態。一旦部署為多團隊或多企業共用的多租戶 SaaS／內部平台，必須在五個邊界建立硬隔離，避免資料外洩與資源搶奪。

### 2.1 五層多租戶安全隔離架構

| 隔離邊界 | 單人版現況風險 | 多租戶生產級隔離機制 | 防禦的具體威脅 |
| :--- | :--- | :--- | :--- |
| 第 1 層：前綴快取與會話命名空間 | `cacheKey` 僅含 `l0Hash:l1Hash`，未綁定租戶身分 | 所有 `cacheKey` 與 Redis 鍵強制冠上 `tenantId`（`t:{tenantId}:l0:l1`）；L0 系統前綴注入不可見的租戶專用隨機鹽值（Tenant Salt） | 防止 **跨租戶快取時序側信道攻擊**（惡意租戶送出猜測原始碼，透過 TTFT 變快反推別家公司是否快取過相同專有碼） |
| 第 2 層：MCP 工具與工作區沙箱 | 依賴 Node.js `path.resolve` 檢查目錄前綴，腳本於宿主機子程序執行 | 每租戶配置獨立加密磁碟卷；`run_script` 與檔案工具改於 **Firecracker microVM / gVisor / Rootless 容器** 執行（`--network=none`、`--read-only`、seccomp、cgroup 限 CPU/RAM/PID） | 防止 `run_script` 透過環境變數、`/proc`、本機回環埠或符號連結逃逸讀取他租戶檔案與雲端金鑰 |
| 第 3 層：憑證與 BYOK 金鑰保護 | 明文存於本機 `models.json` | 採用 **信封加密（Envelope Encryption）**：每租戶獨立 DEK 加密 API Key，DEK 由雲端 KMS（AWS KMS / Vault）主金鑰包裹；金鑰僅於請求記憶體中短暫解密，嚴禁落入日誌、Trace 或模型提示詞 | 防止資料庫外洩或單一租戶被攻破時波及全平台供應商憑證 |
| 第 4 層：跨模型工具共識防注入 | 任一模型輸出 `omnifuse-tools` 即納入執行計畫 | 針對多租戶高風險動作（`write_file`、`edit_file`、`run_script`）啟用 **雙模型工具安全共識＋確定性策略引擎（OPA / JSON Schema）**：外部檔案或第三方 MCP 回傳內容標記為不可信資料，高風險寫入須經雙方模型獨立同意且通過白名單 | 防止藏匿於 L1 程式碼註解或外部 MCP 回應中的 **間接提示詞注入（Indirect Prompt Injection）** 誘導單一模型外洩機密 |
| 第 5 層：審計追蹤與合規留痕 | 單一本地審計列表 | 每租戶獨立不可篡改審計流（Append-Only Audit Log），記錄 `tenantId`、`userId`、`runId`、`l1Hash`、呼叫模型、快取讀寫量、費用與 MCP 執行摘要；提供租戶級資料駐留（Region Pinning）與一鍵徹底刪除 | 滿足企業 SOC 2 / ISO 27001 稽核、資料駐留要求與事件溯源 |

### 2.2 三層資源配額治理與公平排程機制

多租戶環境下除了安全隔離，更必須防止單一高負載租戶把共享的雲端配額池或本機 GPU 顯卡吃光。OmniFuse v3.2 多租戶控制層採用 **「組織（Org）→ 租戶／團隊（Tenant）→ 用戶／會話（Session）」三層配額架構**：

1. **三段式費用水位閥（Budget Watermark）**：為每個租戶設定每日與每月美元上限。用量達 **80%** 時發送 Webhook／郵件預警；達 **90%** 時自動強制鎖定 `dualTrackMode = "milestone_hybrid"` 並關閉非必要 `debate_synthesize`（立刻省下 45%–69.6% 支出）；達 **100%** 時僅允許唯讀查詢或硬性攔截，直到管理員加額或隔日重置。
2. **冷寫入公平排程（Weighted Fair Queuing / DRR）**：共享雲端 API 金鑰池時，若租戶 A 瞬間開 50 個新會話搶奪冷寫入 ITPM，傳統 FIFO 佇列會把租戶 B 的所有請求卡死。閘道層改採 **赤字輪詢（Deficit Round-Robin, DRR）** 依租戶權重分配冷寫入令牌，確保每個租戶都保有獨立的最低保障配額（Guaranteed Floor），超額突發流量僅在全局尚有餘量時借用（Burst Borrowing）。
3. **本機 GPU 顯存插槽配額（Local VRAM Slot Quota）**：共享自託管 vLLM／SGLang 叢集時，依租戶等級限制最大同時活躍長上下文插槽數（例如標準租戶最多 4 條 32K 並發槽、企業獨享池最多 16 條），並限定單一租戶可佔用的前綴快取顯存上限（Max Prefix Cache Share ≤ 30%），避免某個租戶灌入大量垃圾檔把其他租戶的高價值 L1 前綴全數驅逐出 GPU 顯存。

### 2.3 多租戶安全與配額設定範例（`config/tenantQuotaPolicy.json`）

```json
{
  "tenantId": "tenant_fintech_core",
  "tier": "enterprise",
  "isolation": {
    "prefixCacheSaltRef": "kms://vault/tenants/fintech_core/prefix-salt",
    "redisKeyPrefix": "omnifuse:t:tenant_fintech_core:",
    "regionPinning": "ap-northeast-1",
    "mcpSandboxRuntime": "firecracker-microvm",
    "sandboxLimits": {
      "vcpu": 2,
      "memoryMb": 1024,
      "diskMb": 2048,
      "networkEnabled": false,
      "scriptTimeoutSec": 20
    },
    "requireDualModelToolConsensusFor": ["write_file", "edit_file", "run_script"]
  },
  "quotas": {
    "monthlyUsdCap": 2500,
    "alertAtPct": 80,
    "autoDegradeToHybridAtPct": 90,
    "hardStopAtPct": 100,
    "guaranteedColdWriteItpm": 30000,
    "burstColdWriteItpm": 60000,
    "maxConcurrentSessions": 24,
    "localGpuQuota": {
      "maxActive32kSlots": 4,
      "maxPrefixCacheVramSharePct": 25
    }
  }
}
```

透過這套「流控削峰＋軟截止降級＋五層租戶隔離＋三層公平配額」架構，OmniFuse v3.2 能在共享基礎設施上同時承載多組研發團隊：單一租戶既不會窺探他人的 L1 程式碼前綴，也不會因冷寫入暴衝拖垮同叢集其他團隊的熱迴圈延遲。
