# OmniFuse

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI & Security Gate](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Runtime_Dependencies-0-brightgreen.svg)](./package.json)

**OmniFuse** 是一個開源（Apache-2.0）、零外部 Node.js 執行期相依的 **帕累托不退化雙模型融合 AI Agent 平台（Pareto Non-Degrading Dual-Model Fusion AI Agent）**。

它解決了現今 AI Agent 在「單模型盲點與幻覺」和「多模型上下文翻倍、KV-Cache 失效率飆升」之間的兩難——讓你自由組合任意雲端 API（Anthropic Claude、OpenAI、DeepSeek、Gemini）與本機推理引擎（Ollama、vLLM、LM Studio）或 `.safetensors` 權重，透過 **L0/L1/L2 不可變前綴快取**、**雙軌陰影歷史（Dual-Track Shadow History）** 與 **標準 MCP 沙箱工具執行**，在確保雙模型融合分數不低於單一主力模型的同時，大幅壓低多輪 Token 成本與延遲。

---

## 核心亮點與基準實測數據

| 指標維度 | 傳統雙模型上下文直傳 | OmniFuse 架構實測 | 改善幅度 |
| :--- | :---: | :---: | :---: |
| 10 輪複雜編碼未快取 Prefill Tokens | 147,500 tokens | 13,550 tokens | **-90.8%** |
| 10 輪雲端 API 總費用（基準模擬） | $1.3886 | $0.4217 | **-69.6%** |
| 平均 Prefill 首字延遲（TTFT 基準） | 1,648 ms | 323 ms | **-80.4%** |
| 跨檔案符號碰撞率（`file::symbol` 隔離） | 高風險 | **0 / 10** | 零符號覆蓋 |
| 多租戶冷寫入風暴下企業租戶降級率（DRR vs FIFO） | 24.3% | **0.7%** | **-97.1%** |
| DRR 10 萬次排程微基準吞吐 | — | 5.72 ms（17.48M ops/s） | 0.057 µs/req |

---

## 系統架構圖（Architecture）

```mermaid
flowchart TB
    Client["開發者 / Web Studio / CLI / MCP Client"]
    Ingress["Sticky Ingress / API Gateway<br/>Consistent Hash on X-OmniFuse-Session"]

    subgraph Router["OmniFuse Router (Zero-Dependency Node.js)"]
        direction TB
        DRR["Weighted DRR Scheduler & EWMA Circuit Breaker"]
        Prefix["L0 / L1 / L2 Immutable Prefix Compiler<br/>CoW Diff Overlay + file::symbol Guard"]
        DualTrack["Dual-Track Shadow History<br/>Hot Loop (Single Anchor) vs Milestones (Dual Fusion)"]
        Fusion["Pareto Non-Degrading Fusion Engine<br/>best_of_both / debate / specialist / consensus"]
        MCP["MCP JSON-RPC 2.0 Sandbox<br/>list / read / search / write / edit / run_script"]
    end

    Redis[("Redis StatefulSet<br/>Epoch & CoW Dirty Diffs")]
    CloudA["Cloud Anchor Model<br/>Anthropic / OpenAI / DeepSeek / Gemini"]
    ShadowB["Local Shadow GPU Pod<br/>vLLM (FP8 KV-Cache + Prefix Caching) / Ollama"]
    Obs["Prometheus + Grafana<br/>Custom Metrics HPA (DRR P95 & vLLM VRAM)"]

    Client --> Ingress --> DRR
    DRR --> Prefix --> DualTrack --> Fusion
    Fusion <--> MCP
    DualTrack <--> Redis
    Fusion -->|"Hot Loop + Milestones (L0/L1 Cached)"| CloudA
    Fusion -->|"Milestones Only (Soft-Deadline 4s)"| ShadowB
    Router -.->|"/metrics"| Obs
    ShadowB -.->|"/metrics"| Obs
```

---

## 快速上手指南（Quick Start）

### 方式一：本機 Node.js 直接啟動（免安裝任何套件）

需求：**Node.js >= 20.0.0**。

```bash
git clone https://github.com/Danny0118/OmniFuse.git
cd OmniFuse

# 執行 6 項端到端融合、前綴快取與 MCP 沙箱測試
npm test

# 啟動本機工作台與 MCP 端點
npm start
# Web Studio: http://127.0.0.1:4180/
# MCP JSON-RPC 2.0: http://127.0.0.1:4180/mcp
```

### 方式二：Docker / Docker Compose 一鍵啟動

```bash
# 僅啟動 OmniFuse 核心服務（非 root 容器，內建 /api/health 探測）
docker compose up --build -d

# 驗證服務健康狀態
curl http://127.0.0.1:4180/api/health

# 連同 Grafana 即時監控儀表板一併啟動
docker compose --profile monitoring up --build -d
```

### 方式三：發起你的第一次雙模型融合請求（API & CLI）

透過內建離線回退模式，無須先填 API Key 即可測試完整融合管線；填入本機 Ollama 與雲端 Key 後即自動切換為真實模型呼叫：

```bash
# 透過 REST API 執行帕累托不退化雙模型融合
curl -X POST http://127.0.0.1:4180/api/agent/fuse \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "實作一個支援逾時取消與併發上限的非同步任務佇列",
    "strategy": "best_of_both",
    "dualTrackMode": "milestone_hybrid",
    "sessionKey": "demo-session-01"
  }'

# 或執行可重現基準測試與嚴格資安掃描
npm run bench:prefix     # 前綴快取與雙軌歷史降本基準
npm run bench:drr        # 多租戶加權 DRR vs FIFO 風暴壓測
npm run security:scan    # 嚴格金鑰與個資路徑掃描
```

---

## Kubernetes 生產部署範例

本專案在 `deploy/k8s/` 與 `deploy/monitoring/` 隨附可直接套用的生產清單，涵蓋 Sticky Session Ingress、Redis 狀態層、vLLM Shadow GPU Pod、自訂指標非對稱 HPA 與 Grafana 10 面板儀表板。

### 1. 最小化核心部署步驟

```bash
# 1. 套用 Namespace、ConfigMap、Redis、OmniFuse Router、Sticky Ingress、vLLM GPU Shadow Pod 與 NetworkPolicy
kubectl apply -f deploy/k8s/omnifuse-v32-manifests.yaml

# 2. 注入雲端模型 API Key（BYOK Secret，請勿寫死於 YAML）
kubectl create secret generic omnifuse-upstream-keys \
  -n omnifuse-prod \
  --from-literal=ANTHROPIC_API_KEY="<YOUR_ANTHROPIC_KEY>" \
  --from-literal=OPENAI_API_KEY="<YOUR_OPENAI_KEY>" \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. 套用 ServiceMonitor、PrometheusRule、Prometheus Adapter 規則與雙組非對稱 HPA
kubectl apply -f deploy/k8s/omnifuse-v32-autoscaling-metrics.yaml

# 4. 自動掛載 Grafana 即時監控儀表板（適用 kube-prometheus-stack）
kubectl create configmap omnifuse-v32-grafana-dashboard \
  -n monitoring \
  --from-file="omnifuse-v32.json=deploy/monitoring/omnifuse-v32-grafana-dashboard.json" \
  --dry-run=client -o yaml | kubectl label --local -f - grafana_dashboard=1 -o yaml | kubectl apply -f -

# 5. 檢查 Pod、Sticky Ingress 與自訂指標 HPA 狀態
kubectl get pods,ingress,hpa -n omnifuse-prod
```

### 2. 關鍵部署配置亮點

- **會話黏著路由（Consistent Hash Sticky Ingress）**：依 `$http_x_omnifuse_session` 進行一致性雜湊，搭配 `scaleDown.stabilizationWindowSeconds: 300` 避免縮容雜湊環震盪打斷 L0/L1 前綴快取。
- **GPU Shadow Pod 防 OOM 護欄**：`omnifuse-shadow-pod` 預設開啟 `--enable-prefix-caching`、`--enable-chunked-prefill`、`--kv-cache-dtype fp8` 與 `--max-num-seqs 4`，並以 `vllm:gpu_cache_usage_perc`（75%）驅動 GPU HPA。
- **預設拒絕網路隔離（Zero-Trust NetworkPolicy）**：僅允許 `omnifuse-router` 存取本區 Redis 與 Shadow GPU Pod，阻斷跨租戶橫向移動。

---

## 專案目錄與技術文件

```text
OmniFuse/
├── src/                    # 零相依核心引擎（Fusion、Prefix Cache、MCP Sandbox、Safetensors）
├── public/                 # 繁體中文雙模型融合 Web Studio
├── benchmark/              # 前綴快取與多租戶 DRR 壓測腳本
├── deploy/                 # Kubernetes 部署清單、自訂指標 HPA 與 Grafana 儀表板 JSON
├── docs/                   # 公開前資安稽核、上線手冊與 12 份深度架構報告（docs/reports/）
├── python_engine/          # 7B–70B PyTorch/CUDA 實體權重合併引擎
├── scripts/                # 自動化金鑰與個資掃描閘門（security-audit.mjs）
├── Dockerfile              # 非 root node:22-alpine 最小化容器
└── .github/workflows/      # GitHub Actions CI（Node 20/22 + 壓測 + 資安掃描 + Docker 驗證）
```

延伸閱讀：
- [公開開源前安全檢查與稽核報告](./docs/PUBLIC_RELEASE_SECURITY_AUDIT.md)
- [Private 轉 Public 正式開源操作手冊](./docs/PUBLIC_LAUNCH_PLAYBOOK.md)
- [Kubernetes 部署與 DRR 公平排程分析](./docs/reports/omnifuse_v3_2_k8s_and_drr_analysis.md)
- [跨雲多區域延遲最佳化與自訂指標 HPA](./docs/reports/omnifuse_v3_2_multiregion_and_custom_hpa.md)
- [Grafana 監控與跨雲高抖動三層熔斷](./docs/reports/omnifuse_v3_2_grafana_and_crosscloud_failover.md)

---

## 貢獻、安全與授權

- 歡迎透過 Pull Request 參與開發，請先閱讀 [CONTRIBUTING.md](./CONTRIBUTING.md)。
- 漏洞私密回報與安全邊界說明請見 [SECURITY.md](./SECURITY.md)。
- 本專案採用 [Apache License 2.0](./LICENSE) 開源授權。
