# OmniFuse v3.2 跨雲多區域延遲與資料同步最佳化暨自訂指標 HPA 配置指南

跨雲多區域（Multi-Region）部署 OmniFuse v3.2 時，最大的架構陷阱是直接套用傳統 Web 服務的「無狀態跨區主動-主動（Global Active-Active）輪詢」。因為主流雲端模型的 Prompt Cache 嚴格綁定在單一區域叢集，任意跨區導流會讓 11,130 tokens 以上的 L1 前綴快取瞬間歸零（輸入單價跳漲 12.5 倍），而跨洲同步 Redis 寫入更會為每輪熱迴圈平添 150 至 300 ms 延遲。正確的做法是採用 **蜂巢式主區域親和（Cell-Based Home-Region Affinity）** 搭配 **冷／溫／熱三級狀態分層同步**，並在叢集擴展層淘汰純 CPU HPA，改以 **DRR P95 排隊延遲** 與 **vLLM KV-Cache 顯存水位** 驅動非對稱水平自動擴展。

---

## 一、跨雲多區域部署的網路延遲與資料同步最佳化

### 1.1 跨區部署的四項核心設計原則

**第一，以蜂巢式主區域鎖定（Cell-Based Home-Region Affinity）取代跨區無狀態輪詢。** 系統在多個地理區域（例如 `us-east-1`、`ap-northeast-1`、`eu-central-1`）部署獨立完整的 OmniFuse Cell，每個 Cell 內自足包含 `omnifuse-router`、區域 Redis 與本機 vLLM Shadow Pod。新會話建立時，全球導流層（GeoDNS / Anycast Edge）依用戶地理距離與租戶資料駐留規範（Region Pinning）將 `sessionKey` 永久綁定至單一 Home Cell。整個會話生命週期內的 10 至 30 輪互動皆鎖定在該 Cell 內執行，確保雲端 Prompt Cache 與本機 GPU 前綴快取維持 85%–100% 命中。

**第二，跨雲雙模型的都會區地理共置（Cross-Cloud Metro Colocation）。** OmniFuse 里程碑階段常混合不同雲端供應商（例如 Model A 走 AWS Bedrock／Anthropic，Model B 走 Azure OpenAI 或 GCP Vertex）。若 Model A 位於美東而 Model B 位於歐洲，單程跨大西洋 RTT（70–90 ms）會直接墊高 $\max(T_A, T_B)$ 的長尾基線。生產架構應將兩個上游模型強制鎖定於同一都會區（如 AWS `us-east-1` 對應 Azure `eastus` 與 GCP `us-east4`，或東京區互配），並透過雲端專線／Equinix Fabric 互連，將跨雲 RTT 壓縮至 3 至 6 ms。

**第三，三級資料狀態分層同步（熱留本區、溫非同步 Diff、冷強一致）。** 把所有會話資料一股腦做跨洲同步會造成寫入阻塞與龐大頻寬費用。OmniFuse v3.2 將狀態依延遲敏感度拆為三層：

| 狀態分級 | 包含資料項目 | 同步機制與目標 RPO | 設計理由 |
| :--- | :--- | :--- | :--- |
| 熱路徑狀態（Local-Only） | `anchorTrack`、`shadowTrack`、`lastCacheKeys`、DRR 瞬時赤字計數器 | 僅駐留本區 Redis，不跨區同步（本區讀取 < 1 ms） | 熱迴圈高頻讀寫，跨區複製會拖慢 TTFT；且前綴快取本就綁定單區，搬移無意義 |
| 溫路徑狀態（Async CRDT / Delta） | `epoch` 帳本、`dirtyDiffs`（1–3 KB CoW 增量）、`workingMemory`（≤ 600t JSON） | Redis Active-Active CRDT 或 Kafka MirrorMaker 2 非同步複寫（RPO < 2 秒） | 只傳極小增量與結構化記憶，不傳整份 L1 快照（內容定址檔案改由物件儲存非同步複製） |
| 冷路徑與控制面（Strong Global） | 租戶配額、BYOK KMS 金鑰參照、DRR 權重表、合規審計日誌 | 全域強一致資料庫（CockroachDB／Spanner）＋區域本地快取 | 變更頻率低但涉及安全與計費，須確保跨區一致且不可篡改 |

**第四，單向黏著容災（Sticky Drain Failover）防止跨區震盪雪崩。** 當 Home Cell 的雲端供應商爆發區域性 529 故障或整區不可用時，全球健康檢查器不採逐請求隨機導流，而是觸發 **會話級單向遷移**：把受影響會話連同已非同步複製到次近區域（Failover Cell）的 `epoch`、`dirtyDiffs` 與 `workingMemory` 接手，於新區執行一次受控的 Epoch Checkpoint 重編 L1 快照，並把該會話鎖定至新區直到結束（至少維持 10 分鐘不切回）。這可徹底避免兩區之間來回跳動引發的「雙邊冷寫入雪崩」。

### 1.2 傳統跨區主動-主動 vs. OmniFuse 蜂巢分層同步效益對比

| 關鍵指標 | 傳統無狀態跨區主動-主動 | OmniFuse v3.2 蜂巢親和＋三級分層同步 | 改善效果 |
| :--- | :---: | :---: | :--- |
| 熱迴圈狀態讀寫附加延遲 | 150–300 ms（跨洲同步寫） | < 1 ms（本區 Redis） | 消除跨洲同步阻塞 |
| 跨雲雙模型網路偏移 RTT | 80–220 ms（異洲錯配） | 3–6 ms（同都會區跨雲共置） | 壓低 $\max(T_A, T_B)$ 基線 |
| 多輪 L0+L1 前綴快取命中率 | 15%–35%（跨區打散失效） | 85%–100%（鎖定 Home Cell） | 避免 12.5 倍冷寫入費率跳漲 |
| 跨區資料同步頻寬消耗 | 高（每輪全量同步 L1＋歷史） | 極低（僅同步 1–3 KB CoW Diff＋JSON） | 跨區流量降逾 90% |
| 區域斷線恢復策略 | 逐請求震盪重試引發雙邊 429 | 會話級單向 Sticky Drain＋單次重編 | 杜絕雙邊快取雪崩 |

---

## 二、OmniFuse v3.2 自訂監控指標與非對稱 HPA 設計

完整可直接套用的 Kubernetes 清單已寫入 `omnifuse-agent/deploy/k8s/omnifuse-v32-autoscaling-metrics.yaml`，內含 `ServiceMonitor`、`PrometheusRule`、`prometheus-adapter` 轉換規則與兩組專屬 HPA。

### 2.1 為何純 CPU HPA 會在 OmniFuse v3.2 中失效？

在標準微服務中，CPU 70% 是常見擴展訊號；但在 OmniFuse v3.2 的兩個核心工作負載上，CPU 指標都會嚴重失真：

1. **`omnifuse-router` 是 I/O 與佇列密集型**：當 200 個併發會話同時在等待上游 Anthropic／vLLM 回應或排在 DRR 冷寫入佇列裡時，Node.js 事件迴圈的 CPU 使用率往往只有 15%–25%，但 DRR P95 排隊延遲已經逼近 3,000 ms 降級線。若只看 CPU，HPA 根本不會擴容。
2. **`omnifuse-shadow-pod`（vLLM GPU）是顯存 KV-Cache 與插槽密集型**：32B 模型在 4 條 32K 會話併發時，GPU KV-Cache 水位已達 88%、後續請求全數卡在 `num_requests_waiting` 佇列中，但主機 CPU 使用率可能不到 30%。GPU Pod 必須直接依據 vLLM 暴露的 `vllm:gpu_cache_usage_perc` 與 `vllm:num_requests_waiting` 觸發擴展。

### 2.2 五項核心自訂指標與擴容觸發閾值

| 目標工作負載 | Prometheus 原始指標 | K8s Custom Metric 名稱 | HPA 目標值 | 告警紅線 | 工程意義 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `omnifuse-router` | `omnifuse_drr_queue_wait_ms_bucket` | `omnifuse_drr_wait_p95_ms` | `1500` ms | > 2,500 ms | 在碰觸 3,000–4,000 ms 降級線前提前擴容 |
| `omnifuse-router` | `omnifuse_active_dual_sessions` | `omnifuse_active_dual_sessions` | `40` sessions/Pod | — | 控制單一 Router 連線池與記憶體負載上限 |
| `omnifuse-router` | `omnifuse_prefix_cache_hits_total` | 錄製指標 `omnifuse:prefix_cache_hit_ratio` | 監控／告警用 | < 65%（5 分鐘） | 立即偵測黏著路由漂移或 TTL 集體過期 |
| `omnifuse-shadow-pod` | `vllm:gpu_cache_usage_perc` | `vllm_gpu_cache_usage_ratio` | `750m`（75%） | > 85%（2 分鐘） | 預留 25% 顯存緩衝，防止觸發搶佔或 CPU Offload |
| `omnifuse-shadow-pod` | `vllm:num_requests_waiting` | `vllm_requests_waiting` | `2` reqs/Pod | — | 偵測 32K GPU 插槽排隊並提早喚醒新節點 |

### 2.3 非對稱擴縮容策略（Asymmetric Scaling Behavior）

有狀態黏著路由對「縮容震盪」極度敏感。每減少一個 `omnifuse-router` 副本，Nginx 一致性雜湊環（Consistent Hash Ring）都會重新映射部分 `sessionKey`，短暫影響本機連線快取；而每減少一個 `omnifuse-shadow-pod`，GPU 顯存裡剛預熱好的 L0+L1 前綴區塊會直接蒸發，下次再擴容還得承受 45–90 秒的模型權重載入時間。

因此兩組 HPA 皆配置了 **快擴慢縮（Fast Scale-Up, Slow Scale-Down）** 的非對稱行為：

1. **Router HPA（`3 → 16` 副本）**：擴容冷卻視窗僅 `30s`，每 60 秒允許翻倍（`+100%`）或加開 3 個副本，迅速吸收冷寫入尖峰；縮容冷卻視窗拉長至 `300s`（5 分鐘），每 120 秒最多縮減 `15%` 或 1 個副本（取較小值 `selectPolicy: Min`），把一致性雜湊環的重新映射衝擊降至最低。
2. **Shadow GPU Pod HPA（`2 → 8` 副本）**：擴容冷卻 `45s`、每次最多加開 2 張 GPU 卡；縮容冷卻拉長至 `600s`（10 分鐘），每 5 分鐘最多收回 1 張卡，避免流量短暫回落就把熱騰騰的 GPU 前綴快取殺掉，過幾分鐘又被迫重新冷載 32B 模型。

### 2.4 在 `omnifuse-agent` 中暴露 Prometheus `/metrics` 端點範例

在 `src/server.mjs` 新增零外部相依的 Prometheus 文字格式端點，即可直接對接上述 `ServiceMonitor` 與 `prometheus-adapter`：

```javascript
// src/server.mjs（新增 GET /metrics 路由摘錄）
if (pathname === "/metrics" && method === "GET") {
  const stats = agent.getPrometheusMetricsSnapshot(); // 彙總 DualTrackSessionManager 與 DRR 統計
  const lines = [
    "# TYPE omnifuse_active_dual_sessions gauge",
    `omnifuse_active_dual_sessions ${stats.activeSessions}`,
    "# TYPE omnifuse_prefix_cache_hits_total counter",
    `omnifuse_prefix_cache_hits_total ${stats.cacheHits}`,
    "# TYPE omnifuse_prefix_cache_misses_total counter",
    `omnifuse_prefix_cache_misses_total ${stats.cacheMisses}`,
    "# TYPE omnifuse_milestone_runs_total counter",
    `omnifuse_milestone_runs_total ${stats.milestoneRuns}`,
    "# TYPE omnifuse_milestone_degraded_total counter",
    `omnifuse_milestone_degraded_total ${stats.milestoneDegraded}`,
    ...stats.drrWaitBuckets.map(
      ({ le, count }) => `omnifuse_drr_queue_wait_ms_bucket{le="${le}"} ${count}`
    ),
  ];
  res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
  return res.end(`${lines.join("\n")}\n`);
}
```

### 2.5 套用自訂指標與 HPA 清單指令

```powershell
# 套用 ServiceMonitor、PrometheusRule、Prometheus Adapter 規則與雙組非對稱 HPA
kubectl apply -f ".\omnifuse-agent\deploy\k8s\omnifuse-v32-autoscaling-metrics.yaml"

# 驗證 Kubernetes Custom Metrics API 已成功匯入自訂指標
kubectl get --raw "/apis/custom.metrics.k8s.io/v1beta1/namespaces/omnifuse-prod/pods/*/omnifuse_drr_wait_p95_ms"
kubectl get hpa -n omnifuse-prod
```
