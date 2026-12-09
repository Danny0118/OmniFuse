# OmniFuse

<p align="center">
  <a href="./README.md">English</a> |
  <strong>繁體中文</strong> |
  <a href="./README.zh-CN.md">简体中文</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a>
</p>

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI & Security Gate](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Runtime_Dependencies-0-brightgreen.svg)](./package.json)
[![i18n](https://img.shields.io/badge/i18n-EN_%7C_繁中_%7C_简中_%7C_日本語_%7C_한국어-informational.svg)](#多語言支援)

**OmniFuse** 是一個開源（Apache-2.0）、零外部 Node.js 執行期相依的 **帕累托不退化雙模型融合 AI Agent 平台（Pareto Non-Degrading Dual-Model Fusion AI Agent）**。

它解決了現今 AI Agent 在「單模型盲點與幻覺」與「多模型上下文翻倍、KV-Cache 失效率飆升」之間的兩難——讓你自由組合任意雲端 API（**Anthropic Claude、OpenAI、DeepSeek、Google Gemini**）與本機推理引擎（**Ollama、vLLM、LM Studio**）或 `.safetensors` 權重，透過 **L0/L1/L2 不可變前綴快取**、**雙軌陰影歷史（Dual-Track Shadow History）** 與 **標準 MCP 沙箱工具執行**，在確保雙模型融合分數不低於單一主力模型的同時，大幅壓低多輪 Token 成本與延遲。

---

## 核心亮點與基準實測數據

以下數據皆可透過 `npm run bench:prefix` 與 `npm run bench:drr` 在本機免 API Key 重現：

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
    Client["開發者 / 多語系 Web Studio / CLI / MCP Client"]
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

# 啟動本機工作台（內建五語系即時切換）與 MCP 端點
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

# 連同 10 面板 Grafana 即時監控儀表板一併啟動
docker compose --profile monitoring up --build -d
```

### 方式三：發起你的第一次雙模型融合請求（API & CLI）

透過內建離線回退模式，無須先填 API Key 即可測試完整融合管線與介面；填入本機 Ollama 與雲端 BYOK Key（僅儲存在本機）後即自動切換為真實模型呼叫：

```bash
curl -X POST http://127.0.0.1:4180/api/agent/fuse \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "實作一個支援逾時取消與併發上限的非同步任務佇列",
    "strategy": "best_of_both",
    "dualTrackMode": "milestone_hybrid",
    "sessionKey": "demo-session-01"
  }'

# 執行可重現基準測試與嚴格資安掃描
npm run bench:prefix     # 前綴快取與雙軌歷史降本基準
npm run bench:drr        # 多租戶加權 DRR vs FIFO 風暴壓測
npm run security:scan    # 嚴格金鑰與個資路徑掃描
```

---

## 多語言支援

本專案的文件與執行期 Web Studio 工作台皆原生內建 **5 種語言**（零外部套件依賴）：

- **開源文件**：[English](./README.md) · [繁體中文](./README.zh-TW.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md)
- **Web Studio 介面（`http://127.0.0.1:4180/`）**：自動偵測瀏覽器語系，並於頂部工具列提供即時切換選單（`English / 繁體中文 / 简体中文 / 日本語 / 한국어`），自動記憶於 `localStorage`。

---

## Kubernetes 生產部署範例

本專案在 `deploy/k8s/` 與 `deploy/monitoring/` 隨附可直接套用的生產清單，涵蓋 Sticky Session Ingress、Redis 狀態層、vLLM Shadow GPU Pod、自訂指標非對稱 HPA 與 Grafana 10 面板儀表板：

```bash
kubectl apply -f deploy/k8s/omnifuse-v32-manifests.yaml

kubectl create secret generic omnifuse-upstream-keys \
  -n omnifuse-prod \
  --from-literal=ANTHROPIC_API_KEY="<YOUR_ANTHROPIC_KEY>" \
  --from-literal=OPENAI_API_KEY="<YOUR_OPENAI_KEY>" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f deploy/k8s/omnifuse-v32-autoscaling-metrics.yaml

kubectl create configmap omnifuse-v32-grafana-dashboard \
  -n monitoring \
  --from-file="omnifuse-v32.json=deploy/monitoring/omnifuse-v32-grafana-dashboard.json" \
  --dry-run=client -o yaml | kubectl label --local -f - grafana_dashboard=1 -o yaml | kubectl apply -f -

kubectl get pods,ingress,hpa -n omnifuse-prod
```

---

## 延伸閱讀、貢獻與授權

- [公開開源前安全檢查與稽核報告](./docs/PUBLIC_RELEASE_SECURITY_AUDIT.md)
- [v3.3 路線圖、簡報逐字稿與社群發表手冊](./docs/V3_3_ROADMAP_AND_LAUNCH_KIT.md)
- [Kubernetes 部署與 DRR 公平排程分析](./docs/reports/omnifuse_v3_2_k8s_and_drr_analysis.md)
- 貢獻指南請見 [CONTRIBUTING.md](./CONTRIBUTING.md)，資安回報請見 [SECURITY.md](./SECURITY.md)，授權條款為 [Apache License 2.0](./LICENSE)。
