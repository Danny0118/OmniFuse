# OmniFuse v3.2 Kubernetes 生產部署清單與多租戶 DRR 公平排程數學模型及壓測分析

在企業級多租戶高併發場景中，OmniFuse v3.2 的穩定性取決於兩項基礎建設：第一是在 Kubernetes 層將「有狀態黏著路由閘道（Router）」、「共享雙軌狀態層（Redis）」與「本機前綴快取推論節點（Shadow GPU Pod）」做硬隔離部署；第二是在閘道冷寫入通道導入 **加權赤字輪詢（Weighted Deficit Round-Robin, DRR）** 演算法。實測結果顯示，在吵雜鄰居（Noisy Neighbor）以 450 筆請求灌爆 600,000 ITPM 冷寫入配額池的風暴下，加權 DRR 將企業級無辜租戶的降級率由 FIFO 的 24.3% 壓低至 0.7%（降幅 97.1%）、P50 排隊延遲縮短 56.0%（2,281 ms 降至 1,004 ms），且 100,000 次排程僅耗時 5.72 ms（單次 0.057 微秒）。

---

## 一、OmniFuse v3.2 Kubernetes 生產部署架構與資源清單

完整可直接套用的 Manifest 已保存於 `omnifuse-agent/deploy/k8s/omnifuse-v32-manifests.yaml`，包含六組互相配合的 Kubernetes 物件，對應先前分析的六項高併發強化需求。

### 1.1 叢集拓撲與六大元件職責

| Kubernetes 資源 | 元件名稱 | 核心配置與解決的生產瓶頸 |
| :--- | :--- | :--- |
| `Deployment` + `HPA` + `PDB` | `omnifuse-router` | 3 至 12 副本水平擴展、`minAvailable: 2`、`topologySpreadConstraints` 跨節點打散、`readOnlyRootFilesystem: true` 與非 root 權限執行 |
| `Ingress`（Nginx） | `omnifuse-router-sticky-ingress` | 透過 `upstream-hash-by: "$http_x_omnifuse_session"` 實作一致性雜湊黏著路由，防止多副本擴展打散 L0/L1/L2 前綴快取 |
| `Deployment`（GPU） | `omnifuse-shadow-pod` | 掛載 `nvidia.com/gpu: 1`（L40S / A100）執行 vLLM，開啟 `--enable-prefix-caching`、`--enable-chunked-prefill`、`--kv-cache-dtype fp8` 與 `--max-num-seqs 4` |
| `StatefulSet` | `omnifuse-redis` | 作為 `DualTrackSessionManager` 外部狀態層，配置 `maxmemory-policy volatile-lru` 與 30 分鐘滑動 TTL，防止單機 V8 Heap 堆積 |
| `ConfigMap` | `omnifuse-v32-policy` | 統一管理冷寫入 ITPM 令牌桶、4 秒軟截止熔斷、15% 重試預算與 DRR 租戶權重表 |
| `NetworkPolicy` | `omnifuse-strict-isolation` | 白名單鎖定僅允許 `app=omnifuse-router` 存取 `omnifuse-shadow-pod:8000` 與 `omnifuse-redis:6379`，杜絕側向直連 |

### 1.2 Router 與 Sticky Ingress 關鍵清單摘錄

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: omnifuse-router
  namespace: omnifuse-prod
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  template:
    metadata:
      labels:
        app: omnifuse-router
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: omnifuse-router
          image: ghcr.io/omnifuse/omnifuse-agent:3.2.0
          ports:
            - containerPort: 4180
          env:
            - name: OMNIFUSE_DUAL_TRACK_MODE
              value: "milestone_hybrid"
            - name: REDIS_URL
              value: "redis://omnifuse-redis.omnifuse-prod.svc.cluster.local:6379"
            - name: SHADOW_POD_URL
              value: "http://omnifuse-shadow-pod.omnifuse-prod.svc.cluster.local:8000/v1"
          resources:
            requests: { cpu: "500m", memory: "512Mi" }
            limits: { cpu: "2000m", memory: "2Gi" }
          readinessProbe:
            httpGet: { path: /api/health, port: 4180 }
            initialDelaySeconds: 5
            periodSeconds: 5
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: omnifuse-router-sticky-ingress
  namespace: omnifuse-prod
  annotations:
    nginx.ingress.kubernetes.io/upstream-hash-by: "$http_x_omnifuse_session"
    nginx.ingress.kubernetes.io/upstream-hash-by-subset: "true"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "60"
```

### 1.3 Shadow GPU Pod（vLLM 前綴快取推論層）關鍵清單摘錄

Shadow Pod 專職承接里程碑階段的本機輔助模型（Contributor）或低延遲草稿推理，透過 `--kv-cache-dtype fp8` 與 `--max-num-seqs 4` 從硬體層徹底切斷 24–48 GB 顯卡溢流至系統 RAM 的風險：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: omnifuse-shadow-pod
  namespace: omnifuse-prod
spec:
  replicas: 2
  template:
    metadata:
      labels:
        app: omnifuse-shadow-pod
    spec:
      nodeSelector:
        accelerator: nvidia-l40s
      tolerations:
        - key: "nvidia.com/gpu"
          operator: "Exists"
          effect: "NoSchedule"
      containers:
        - name: vllm-shadow-contributor
          image: vllm/vllm-openai:v0.7.3
          args:
            - "--model"
            - "Qwen/Qwen2.5-Coder-32B-Instruct-AWQ"
            - "--max-model-len"
            - "32768"
            - "--enable-prefix-caching"
            - "--enable-chunked-prefill"
            - "--kv-cache-dtype"
            - "fp8"
            - "--gpu-memory-utilization"
            - "0.90"
            - "--max-num-seqs"
            - "4"
          resources:
            requests: { cpu: "4", memory: "24Gi", nvidia.com/gpu: "1" }
            limits: { cpu: "8", memory: "32Gi", nvidia.com/gpu: "1" }
```

---

## 二、OmniFuse v3.2 多租戶 DRR 公平排程演算法數學模型

在多租戶共用冷寫入配額池（Cache Write ITPM）時，各請求夾帶的 L1 程式碼快照長度差異極大（從 7,000 tokens 到 24,000 tokens 不等）。普通輪詢（Round-Robin）按「請求數」輪流放行，會讓專送 24,000 tokens 大包的吵雜鄰居竊取超過 3 倍的實際 Token 頻寬；OmniFuse v3.2 因此採用以 **Token 成本為單位** 的加權赤字輪詢（Weighted DRR）。

### 2.1 狀態變數與轉移方程

設系統存在 $N$ 個活躍租戶佇列 $q_1, q_2, \dots, q_N$，全域冷寫入服務速率為 $R$（tokens/sec），每個租戶具備靜態權重 $w_i \in \mathbb{Z}^+$（例如企業級 $w=4$、標準級 $w=2$、入門級 $w=1$），基準配額量（Base Quantum）為 $Q_0$（預設 12,000 tokens，設為接近中位數 L1 大小以確保每次輪詢能以 $O(1)$ 攤還成本完成發送）。

每當排程指標輪到非空活躍佇列 $i$ 時，其加權配額量與赤字計數器（Deficit Counter, $DC_i$）依以下三條不變量更新：

1. **加權配額發放**：
   $$Q_i = w_i \cdot Q_0, \qquad DC_i \leftarrow DC_i + Q_i$$
2. **變長 Token 批次放行**：令佇列頭請求的冷寫入 Token 成本為 $L(h_i)$，當 $q_i$ 非空且 $L(h_i) \le DC_i$ 且未超時（$t_{\text{now}} - t_{\text{arr}}(h_i) \le T_{\text{SLA}}$）時，持續彈出並放行：
   $$DC_i \leftarrow DC_i - L(h_i)$$
3. **防囤積歸零不變量（Anti-Hoarding Reset）**：若放行後 $q_i$ 變為空佇列，強制重設：
   $$DC_i \leftarrow 0$$

第三條歸零不變量至關重要。若允許空閒租戶長期累積未用完的 $DC_i$，某個沉默 10 分鐘的租戶一旦突然爆發，就會憑藉累積的巨額信用瞬間獨佔全部 ITPM，製造二次延遲尖峰。歸零確保 DRR 同時具備 **工作守恆（Work-Conserving）** 特性：當其他租戶空閒時，活躍租戶可免費借用全部剩餘頻寬；一旦高權重無辜租戶的新請求抵達，下一輪輪詢便立刻奪回其應得比例。

### 2.2 公平性、最壞延遲上界與複雜度證明

設單一請求最大允許冷寫入長度為 $L_{\max}$（OmniFuse 預設 24,000 tokens），在任意連續擁塞視窗 $[t_1, t_2]$ 內，對任意兩個持續有待處理請求的活躍租戶 $i, j$，其獲得的正規化 Token 服務量差距嚴格有界：

$$\left| \frac{S_i(t_1, t_2)}{w_i} - \frac{S_j(t_1, t_2)}{w_j} \right| \le Q_0 + \frac{L_{\max}}{\min(w_i, w_j)}$$

同時，只要每個租戶的配額滿足 $Q_i \ge L_{\max}$（若 $Q_0 = 12,000$，對 $w_i \ge 2$ 即成立；$w_i = 1$ 最多跨兩輪），單一租戶 $i$ 的佇列頭請求在滿載系統中的最壞排隊延遲上界為：

$$W_i^{\max} \le \frac{\sum_{k \neq i} (Q_k + L_{\max})}{R}$$

當全域配額速率 $R = 10,000\text{ tok/s}$（600,000 ITPM）時，每個請求進入或離開活躍鏈結串列皆只涉及常數次指標與算術操作，均攤時間複雜度為嚴格的 **$O(1)$**，完全不隨租戶數 $N$ 惡化。公平性則以 **Jain 公平指數（Jain's Fairness Index）** 量化，令 $x_i = S_i / w_i$：

$$J(x_1, \dots, x_N) = \frac{\left(\sum_{i=1}^{N} x_i\right)^2}{N \sum_{i=1}^{N} x_i^2} \in \left[\frac{1}{N}, 1\right]$$

$J$ 越接近 $1.0$，代表各租戶獲得的吞吐比例越嚴格貼合其付費權重。

---

## 三、多租戶 DRR 與 FIFO 效能壓測實測數據

壓測腳本位於 `omnifuse-agent/benchmark/drr_multitenant_benchmark.mjs`，採固定亂數種子（Mulberry32, `seed=20261210`）重現 10 分鐘（600 秒）高壓多租戶環境，冷寫入排隊降級門檻設為 `LOAD_SHED_SLA = 4,000 ms`（逾時即降級為單 Anchor 熱迴圈啟動，避免阻塞用戶）。

### 3.1 壓測場景一：Tier-4 企業配額池（600,000 ITPM）遭遇吵雜鄰居風暴

4 個租戶共發起 740 筆冷寫入請求：無辜租戶 B（企業級 $w=4$，140 筆）、C（標準級 $w=2$，90 筆）、D（入門級 $w=1$，60 筆）平穩佔用約 55% 產能；吵雜鄰居 A（標準級 $w=2$，450 筆大包 14K–24K tokens）將 75% 流量集中在第 60 至 240 秒的 180 秒風暴視窗，瞬間把總負載推高至產能的 240%。

| 租戶（等級／權重） | 策略 | 實際放行／總請求 | 逾時降級率（Shed%） | P50 排隊延遲 | P95 排隊延遲 | P99 排隊延遲 | 風暴期吞吐佔比 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `tenant_B_enterprise`（$w=4$） | FIFO | 106 / 140 | 24.3% | 2,281 ms | 4,000 ms | 4,000 ms | 5.2% |
| `tenant_B_enterprise`（$w=4$） | **Weighted DRR** | **139 / 140** | **0.7%（-97.1%）** | **1,004 ms（-56.0%）** | **2,966 ms** | **3,704 ms** | **25.1%（4.8×）** |
| `tenant_C_backend`（$w=2$） | FIFO | 68 / 90 | 24.4% | 2,112 ms | 4,000 ms | 4,000 ms | 2.3% |
| `tenant_C_backend`（$w=2$） | **Weighted DRR** | **80 / 90** | **11.1%（-54.5%）** | **1,249 ms（-40.9%）** | 4,000 ms | 4,000 ms | **12.4%（5.4×）** |
| `tenant_D_frontend`（$w=1$） | FIFO | 43 / 60 | 28.3% | 2,992 ms | 4,000 ms | 4,000 ms | 2.3% |
| `tenant_D_frontend`（$w=1$） | **Weighted DRR** | **53 / 60** | **11.7%（-58.7%）** | **1,552 ms（-48.1%）** | 4,000 ms | 4,000 ms | **8.4%（3.7×）** |
| `tenant_A_noisy`（$w=2$，風暴源） | FIFO | 154 / 450 | 65.8% | 4,000 ms | 4,000 ms | 4,000 ms | 90.2% |
| `tenant_A_noisy`（$w=2$，風暴源） | **Weighted DRR** | 115 / 450 | 74.4%（吸收反壓） | 4,000 ms | 4,000 ms | 4,000 ms | 54.2%（借用閒置頻寬） |

從整體指標看，DRR 把所有無辜租戶（B＋C＋D）的合計降級率從 **25.2% 壓低至 6.2%**（降幅 **75.4%**），企業級租戶 B 甚至連 P99 延遲（3,704 ms）都完整守在 4,000 ms SLA 之內。值得注意的是，DRR 並沒有為了懲罰租戶 A 而浪費產能：當 B、C、D 在請求間隙佇列為空時，DRR 依工作守恆原則讓 A 承接 54.2% 的閒置頻寬；一旦 B、C、D 送入請求，DRR 立刻搶佔放行，把風暴期 Jain 公平指數從 FIFO 的 **0.3044 提升至 0.6514**（+114%）。

### 3.2 壓測場景二：極端全飽和擁塞（80,000 ITPM，四租戶同時持續滿載）

為驗證上述理論公式在 100% 持續擁塞下是否收斂至權重比例，腳本亦實測了 80,000 ITPM 窄通道（1,200 筆請求全時滿載）的極端對照：

| 指標 | FIFO（無公平隔離） | OmniFuse v3.2 Weighted DRR | 差異解析 |
| :--- | :---: | :---: | :--- |
| 風暴期 Jain 公平指數（理想值 1.0） | 0.4311 | **0.9009** | 極端滿載下迅速收斂至 0.90+ 高公平度 |
| 吵雜租戶 A 風暴吞吐佔比 | 72.4%（嚴重壟斷） | **33.7%** | 成功把吵雜鄰居壓回合理配額區間 |
| 企業租戶 B 風暴吞吐佔比 | 13.8% | **30.3%** | 吞吐保護提升 2.2 倍 |
| 後端／前端租戶（C＋D）合計佔比 | 13.8% | **36.0%** | 中小租戶免於在長佇列中餓死 |

### 3.3 排程器本機 CPU 與記憶體微基準（100,000 次排程循環）

針對 16 個活躍租戶佇列連續執行 100,000 次 DRR 入列與出列運算（Node.js v24.22.1 實測）：

| 微基準指標 | 實測數值 | 工程結論 |
| :--- | :---: | :--- |
| 100,000 次排程總耗時 | 5.72 ms | 均攤時間複雜度驗證為 $O(1)$ |
| 單核排程吞吐量 | 17,479,767 ops/sec | 遠高於任何雲端 LLM API 的 RPM 上限 |
| 單次請求排程開銷 | 0.057 微秒（57 奈秒） | 相對毫秒級網路延遲開銷幾乎為零 |
| V8 Heap 記憶體增量 | +1.29 MB | 適合直接常駐於 `omnifuse-router` 閘道程序 |

### 3.4 重現壓測與套用 Kubernetes 清單指令

```powershell
# 重現多租戶 DRR vs FIFO 壓測與 10 萬次排程微基準
& "C:\Program Files\nodejs\node.exe" ".\omnifuse-agent\benchmark\drr_multitenant_benchmark.mjs"

# 套用 OmniFuse v3.2 Kubernetes 生產部署清單（需先建立 omnifuse-upstream-secrets 與 PVC）
kubectl apply -f ".\omnifuse-agent\deploy\k8s\omnifuse-v32-manifests.yaml"
```
