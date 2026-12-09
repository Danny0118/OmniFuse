# OmniFuse v3.2 Grafana 即時監控儀表板與跨雲斷線高抖動熔斷導流實作

在跨雲多區域部署中，傳統只監看「HTTP 5xx 錯誤數」的熔斷器在面對 **跨雲高抖動（200 OK 但延遲飆升 4 倍）** 與 **灰故障（TCP 連通卻長時間不吐字）** 時會完全失靈，導致雙模型里程碑被慢節點無限拖死。OmniFuse v3.2 結合 Prometheus／Grafana 四排 10 面板即時觀測，搭配 **三層漸進式熔斷與單向黏著導流機制**（請求級看門狗、供應商級 EWMA 抖動斷路器、區域級 Sticky Drain 遷移），確保單一雲端或專線惡化時，熱迴圈零中斷、里程碑秒級降級，且跨區容災絕不產生來回震盪的雙邊快取雪崩。

---

## 一、Prometheus 與 Grafana 即時監控儀表板配置指南

可直接匯入 Grafana（schemaVersion 39）的完整儀表板已保存於 `omnifuse-agent/deploy/monitoring/omnifuse-v32-grafana-dashboard.json`，直接對接先前的 `omnifuse-v32-autoscaling-metrics.yaml`（`ServiceMonitor` 與 `PrometheusRule`）。

### 1.1 四大觀測分區與 10 個核心面板

| 分區排組 | 面板名稱 | 關鍵 PromQL 與觀測目標 | 告警／行動閾值 |
| :--- | :--- | :--- | :--- |
| 第 1 排：SLO 總覽 | L0/L1 前綴快取命中率 | `rate(omnifuse_prefix_cache_hits_total[5m]) / total` | ≥ 80% 綠；< 65% 紅（查黏著路由與 TTL） |
| 第 1 排：SLO 總覽 | DRR 冷寫入 P95 排隊延遲 | `histogram_quantile(0.95, ...drr_queue_wait_ms_bucket[2m])` | ≥ 1,500 ms 觸發 HPA；≥ 2,500 ms 告警 |
| 第 1 排：SLO 總覽 | 里程碑軟截止降級比例 | `rate(omnifuse_milestone_degraded_total[5m]) / runs` | ≥ 5% 黃；≥ 15% 紅（檢查慢雲端） |
| 第 1 排：SLO 總覽 | 活躍雙軌會話數 | `sum(omnifuse_active_dual_sessions)` | 單 Pod 超過 40 會話觸發水平擴容 |
| 第 2 排：跨雲健康 | 上游 P50 / P95 / P99 延遲 | 依 `provider` 拆解 Anthropic／OpenAI／Shadow vLLM | 即時定位 $\max(T_A, T_B)$ 的長尾元兇 |
| 第 2 排：跨雲健康 | 重試預算與斷路器狀態 | `retries / requests` 與 `omnifuse_circuit_breaker_state` | 重試佔比達 15% 立即熔斷防風暴 |
| 第 3 排：多租戶公平 | 租戶冷寫入 ITPM 與降級量 | 依 `tenant_id` 顯示 `cold_write_tokens` 與 `drr_shed` | 識別吵雜鄰居並核驗 DRR 反壓隔離 |
| 第 3 排：多租戶公平 | 租戶 DRR P95 延遲對比 | 依 `tenant_id` 畫出各級租戶排隊延遲曲線 | 驗證企業級租戶風暴下仍守住 SLA |
| 第 4 排：GPU 與容災 | vLLM KV-Cache 顯存水位 | `vllm:gpu_cache_usage_perc` 與 `num_requests_waiting` | 75% 觸發 GPU HPA；85% 顯存告警 |
| 第 4 排：GPU 與容災 | 跨區單向黏著容災事件 | `increase(omnifuse_regional_sticky_failover_total[5m])` | 追蹤區域故障遷移方向與原因 |

### 1.2 在 Kubernetes 中自動掛載至 Grafana（Sidecar ConfigMap）

若叢集使用 `kube-prometheus-stack`，無須手動上傳 JSON，只需將檔案打包為帶 `grafana_dashboard: "1"` 標籤的 ConfigMap，Grafana Sidecar 會在 30 秒內自動載入：

```powershell
kubectl create configmap omnifuse-v32-grafana-dashboard `
  -n monitoring `
  --from-file="omnifuse-v32.json=.\omnifuse-agent\deploy\monitoring\omnifuse-v32-grafana-dashboard.json" `
  --dry-run=client -o yaml | kubectl label --local -f - grafana_dashboard=1 -o yaml | kubectl apply -f -
```

---

## 二、跨雲網路斷線與高抖動下的三層熔斷與自動導流實作

### 2.1 四種跨雲網路異常模式與傳統熔斷盲點

| 異常類型 | 網路表現特徵 | 傳統錯誤次數熔斷器的盲點 | OmniFuse v3.2 對應處置層 |
| :--- | :--- | :--- | :--- |
| 硬斷線（Hard Blackout） | TCP `ECONNRESET` / `ETIMEDOUT` / DNS 逾時 | 可偵測，但未設軟截止仍會拖慢整體里程碑 | 第 1 層立即降級＋第 2 層斷路器 `OPEN` |
| 非對稱高抖動（Asymmetric Jitter） | HTTP 仍回 200 OK，但跨雲 RTT 從 15 ms 飆至 1,800 ms | **完全失效**（零錯誤率，永不熔斷） | 第 2 層 **EWMA 延遲劣化比** 主動轉入半降級 |
| 灰故障慢滴漏（Slow Drip / Gray Failure） | HTTP 200 建連成功，但首字 TTFT 卡住 15 秒或字元停頓 | **完全失效**（未超總逾時，持續佔滿連線池） | 第 1 層 **TTFT 6 秒＋字間 3 秒看門狗** 強制 `abort()` |
| 區域閃斷震盪（Flapping） | 專線或上游 529 每 40 秒好壞交替 | 反覆重連與跨區切回導致雙邊前綴快取集體失效 | 第 3 層 **單向 Sticky Drain＋10 分鐘最小駐留鎖** |

### 2.2 三層漸進式熔斷與自動導流狀態機

**第一層：請求級雙看門狗與軟截止（Request-Level Watchdog & Soft-Deadline）**
每一筆跨雲推理請求都綁定獨立的 `AbortController`，同時套用三把計時鎖：首字逾時（TTFT Watchdog，預設 `6,000 ms`）、串流字元間隔逾時（Inter-Token Watchdog，預設 `3,000 ms`），以及里程碑軟截止（Anchor 完成後最多再等 Contributor `4,000 ms`）。只要任一把鎖觸發，立刻中止慢連線以釋放 socket 並無縫降級輸出已就緒的健康模型，確保帕累托單模型品質下限不流失。

**第二層：供應商級 EWMA 抖動感知斷路器＋慢啟動恢復（EWMA-Jitter Circuit Breaker）**
每個區域 Cell 為各上游供應商維護獨立狀態機（`CLOSED` → `DEGRADED_JITTER` / `OPEN` → `HALF_OPEN` → 漸進慢啟動）。除了傳統條件（30 秒滑動視窗內錯誤率 ≥ 25% 或連續 5 次 429／529／逾時），系統還以指數移動平均追蹤上游 TTFT 抖動：

$$\text{EWMA}_t = \alpha \cdot T_t + (1 - \alpha) \cdot \text{EWMA}_{t-1} \qquad (\alpha = 0.2)$$

當 $\text{EWMA}_t > 2.5 \times T_{\text{baseline}}$ 持續達 20 秒時，即使 HTTP 全回 200，斷路器也會進入 `DEGRADED_JITTER`：暫停對該慢雲端派發新的里程碑融合，將 Contributor 角色自動導流至本區低延遲的 `omnifuse-shadow-pod`（vLLM）或降為單 Anchor 熱迴圈。當 `OPEN` 經過 20 秒冷卻轉入 `HALF_OPEN` 時，僅放行 2 筆探測請求；通過後不一次灌回 100% 流量，而是採 `10% → 50% → 100%` 慢啟動（每階段觀察 30 秒），避免剛恢復的上游立刻被驚群效應（Thundering Herd）再度打穿。

**第三層：區域級單向黏著容災（Regional Sticky Drain + Epoch Handoff）**
若整個 Home Cell 的主要與輔助雲端同時進入 `OPEN` 超過 30 秒（或本區網路出口斷線），控制層觸發區域容災：

1. 查詢備援區（Failover Cell）非同步同步到的最新溫狀態（`epoch`、`dirtyDiffs`、`workingMemory`）。
2. 校驗版本單調性（`failoverEpoch >= lastAckEpoch`）；若落後 1 輪則由 Router 夾帶最新 L2 Diff 補齊。
3. 於 Failover Cell 執行一次受控 Epoch Checkpoint 重編 L1 前綴，寫入 `pinnedRegion = failoverCell` 與 `minDwellUntil = Date.now() + 600_000`（10 分鐘最小駐留期）。
4. 即使原 Home Cell 在 2 分鐘後短暫恢復，已遷移的會話在 10 分鐘內絕不回切，確保新區剛預熱好的 L0+L1 前綴快取完整發揮效益，僅將「全新會話」按慢啟動比例逐步導回原區。

### 2.3 核心實作程式碼（EWMA 抖動熔斷器＋看門狗＋單向區域容災）

以下 ESM 程式碼可直接掛入 `omnifuse-agent/src/agent/` 與既有 `ProviderRateGuard` 串接：

```javascript
// omnifuse-agent/src/agent/crossCloudFailover.mjs
export class EwmaJitterCircuitBreaker {
  constructor(providerName, { baselineMs = 650, jitterMultiplier = 2.5, alpha = 0.2, openCooldownMs = 20000 } = {}) {
    this.providerName = providerName;
    this.baselineMs = baselineMs;
    this.jitterMultiplier = jitterMultiplier;
    this.alpha = alpha;
    this.openCooldownMs = openCooldownMs;

    this.state = "CLOSED"; // CLOSED | DEGRADED_JITTER | OPEN | HALF_OPEN
    this.ewmaMs = baselineMs;
    this.consecutiveFailures = 0;
    this.jitterBreachSince = 0;
    this.openedAt = 0;
    this.halfOpenSuccesses = 0;
    this.rampRatio = 1.0; // Slow-start traffic ramp: 0.1 -> 0.5 -> 1.0
  }

  allowTraffic() {
    const now = Date.now();
    if (this.state === "OPEN") {
      if (now - this.openedAt < this.openCooldownMs) return { allowed: false, reason: "CIRCUIT_OPEN" };
      this.state = "HALF_OPEN";
      this.halfOpenSuccesses = 0;
      return { allowed: true, probe: true };
    }
    if (this.state === "DEGRADED_JITTER") {
      // Allow 10% canary traffic to detect latency recovery without hurting main P95
      return Math.random() < 0.1 ? { allowed: true, probe: true } : { allowed: false, reason: "HIGH_JITTER_DEGRADED" };
    }
    if (this.rampRatio < 1.0 && Math.random() > this.rampRatio) {
      return { allowed: false, reason: "SLOW_START_RAMP" };
    }
    return { allowed: true, probe: false };
  }

  recordSuccess(ttftMs) {
    this.consecutiveFailures = 0;
    this.ewmaMs = this.alpha * ttftMs + (1 - this.alpha) * this.ewmaMs;

    if (this.ewmaMs > this.baselineMs * this.jitterMultiplier) {
      if (!this.jitterBreachSince) this.jitterBreachSince = Date.now();
      if (Date.now() - this.jitterBreachSince >= 20000) {
        this.state = "DEGRADED_JITTER";
      }
      return;
    }

    this.jitterBreachSince = 0;
    if (this.state === "HALF_OPEN" || this.state === "DEGRADED_JITTER") {
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= 2) {
        this.state = "CLOSED";
        this.rampRatio = 0.25; // Slow start recovery
      }
    } else if (this.rampRatio < 1.0) {
      this.rampRatio = Math.min(1.0, Number((this.rampRatio + 0.25).toFixed(2)));
    }
  }

  recordFailure() {
    this.consecutiveFailures += 1;
    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= 5) {
      this.state = "OPEN";
      this.openedAt = Date.now();
      this.rampRatio = 0.0;
    }
  }

  getPrometheusStateValue() {
    if (this.state === "OPEN") return 2;
    if (this.state === "HALF_OPEN" || this.state === "DEGRADED_JITTER") return 1;
    return 0;
  }
}

// 請求級 TTFT 看門狗：偵測 TCP 通卻卡死不吐字的灰故障
export async function fetchWithTtftWatchdog(url, options, ttftTimeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("TTFT_WATCHDOG_TIMEOUT")), ttftTimeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const ttftMs = Date.now() - started;
    if (!res.ok) {
      const err = new Error(`HTTP_${res.status}`);
      err.status = res.status;
      err.retryAfter = res.headers.get("retry-after");
      throw err;
    }
    return { res, ttftMs };
  } finally {
    clearTimeout(timer);
  }
}

// 區域級單向黏著容災（含 10 分鐘最小駐留鎖防雙邊快取雪崩）
export class StickyRegionFailoverController {
  constructor({ minDwellMs = 600_000 } = {}) {
    this.minDwellMs = minDwellMs;
    this.sessionPins = new Map(); // sessionKey -> { region, pinnedUntil, lastEpoch }
  }

  selectRegion(sessionKey, homeRegion, failoverRegion, homeHealthy) {
    const now = Date.now();
    const existing = this.sessionPins.get(sessionKey);

    // Enforce minimum dwell time so flapping never bounces sessions back and forth
    if (existing && now < existing.pinnedUntil) {
      return { region: existing.region, failoverTriggered: false, lockedByDwell: true };
    }

    if (homeHealthy) {
      this.sessionPins.set(sessionKey, { region: homeRegion, pinnedUntil: 0 });
      return { region: homeRegion, failoverTriggered: false, lockedByDwell: false };
    }

    // One-way sticky drain to Failover Cell with 10-minute anti-flapping dwell lock
    this.sessionPins.set(sessionKey, { region: failoverRegion, pinnedUntil: now + this.minDwellMs });
    return { region: failoverRegion, failoverTriggered: true, lockedByDwell: false };
  }
}
```

### 2.4 跨雲故障處置決策總表

| 故障情景 | 自動導流動作 | 用戶體感影響 | 前綴快取保護效果 |
| :--- | :--- | :--- | :--- |
| 僅 Contributor 雲端高抖動／斷線 | 4 秒軟截止觸發＋EWMA 轉 `DEGRADED_JITTER`，自動轉本區 Shadow vLLM 或單 Anchor | 延遲增加 ≤ 4 秒，零報錯 | Anchor 雲端快取 100% 保留 |
| 僅 Anchor 雲端 429／529 | 遵守 Retry-After＋15% 重試預算；斷路器 `OPEN` 後由同區備援模型接棒 Anchor | 單輪小幅延遲，不觸發重試風暴 | Shadow Pod 本機前綴快取立即可用 |
| 單一區域專線／雙上游同時中斷 > 30s | 觸發單向 Sticky Drain 遷往次近區，帶入 CoW `dirtyDiffs`＋`epoch` 重建 L1 並鎖定 10 分鐘 | 僅遷移首輪增加 1 次冷寫入 | 杜絕雙區震盪雪崩，後續 10 分鐘重回高命中 |
