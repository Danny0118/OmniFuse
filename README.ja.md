# OmniFuse

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-TW.md">繁體中文</a> |
  <a href="./README.zh-CN.md">简体中文</a> |
  <strong>日本語</strong> |
  <a href="./README.ko.md">한국어</a>
</p>

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI & Security Gate](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Runtime_Dependencies-0-brightgreen.svg)](./package.json)
[![i18n](https://img.shields.io/badge/i18n-EN_%7C_繁中_%7C_简中_%7C_日本語_%7C_한국어-informational.svg)](#多言語サポート)

**OmniFuse** は、Apache-2.0 ライセンス・外部 npm 依存ゼロの純粋な ESM Node.js で構築された **パレート非劣化デュアルモデル融合 AI エージェント（Pareto Non-Degrading Dual-Model Fusion AI Agent）** です。

単一モデルエージェントの盲点・ハルシネーションと、単純な 2 モデル並列実行による Prompt Cache 崩壊（12.5 倍のコールドライト課金）およびテールレイテンシ増大というジレンマを解決します。クラウド API（**Anthropic Claude、OpenAI、DeepSeek、Google Gemini**）とローカル推論エンジン（**Ollama、vLLM、LM Studio**）または `.safetensors` 重みを自由に組み合わせ、**L0/L1/L2 イミュータブル・プレフィックスキャッシュ**、**デュアルトラック・シャドウ履歴**、組み込み **MCP JSON-RPC 2.0 サンドボックス** により、品質を劣化させることなくマルチターン推論コストと遅延を大幅に削減します。

---

## ベンチマーク実測値

以下の数値はすべて API キー不要でローカル再現可能です（`npm run bench:prefix` / `npm run bench:drr`）：

| 指標 | 従来の単純 2 モデル直伝 | OmniFuse アーキテクチャ | 改善率 |
| :--- | :---: | :---: | :---: |
| 10 ターン未キャッシュ Prefill Tokens | 147,500 tokens | 13,550 tokens | **-90.8%** |
| 10 ターン仮想クラウド API コスト | $1.3886 | $0.4217 | **-69.6%** |
| 平均 Prefill レイテンシ（TTFT 基準） | 1,648 ms | 323 ms | **-80.4%** |
| ファイル横断シンボル衝突率（`file::symbol` 隔離） | 高リスク | **0 / 10** | 衝突ゼロ |
| マルチテナント嵐におけるエンタープライズ劣化率（DRR vs FIFO） | 24.3% | **0.7%** | **-97.1%** |
| 重み付き DRR 10 万回スケジューリング性能 | — | 5.72 ms（17.48M ops/s） | 0.057 µs/req |

---

## アーキテクチャ

```mermaid
flowchart TB
    Client["開発者 / 多言語 Web Studio / CLI / MCP Client"]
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

## クイックスタート

### 方法 1: Node.js で直接起動（`npm install` 不要）

要件：**Node.js >= 20.0.0**

```bash
git clone https://github.com/Danny0118/OmniFuse.git
cd OmniFuse

# E2E 融合・プレフィックスキャッシュ・MCP サンドボックステストを実行
npm test

# ローカル多言語 Web Studio と MCP サーバーを起動
npm start
# Web Studio: http://127.0.0.1:4180/
# MCP JSON-RPC 2.0: http://127.0.0.1:4180/mcp
```

### 方法 2: Docker Compose で起動

```bash
docker compose up --build -d
curl http://127.0.0.1:4180/api/health

# Grafana 10 パネル監視ダッシュボードも同時起動
docker compose --profile monitoring up --build -d
```

### ベンチマークおよびセキュリティ監査

```bash
npm run bench:prefix     # L0/L1/L2 プレフィックスキャッシュ基準テスト
npm run bench:drr        # マルチテナント DRR vs FIFO 負荷テスト
npm run security:scan    # 厳格なシークレット・個人情報スキャン
```

---

## 多言語サポート

ドキュメントと Web Studio UI の両方が外部依存ゼロで **5 言語** に対応しています：

- **ドキュメント**：[English](./README.md) · [繁體中文](./README.zh-TW.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md)
- **Web Studio UI（`http://127.0.0.1:4180/`）**：ブラウザ言語を自動検出し、上部バーからいつでも 5 言語（`English / 繁體中文 / 简体中文 / 日本語 / 한국어`）へ即時切替できます。

---

## Kubernetes デプロイ・コントリビュート・ライセンス

`deploy/k8s/` と `deploy/monitoring/` に本番向けマニフェスト（Sticky Ingress・vLLM FP8 Shadow Pod・カスタム指標 HPA・Grafana JSON）を同梱しています。詳細は [CONTRIBUTING.md](./CONTRIBUTING.md)、[SECURITY.md](./SECURITY.md)、[Apache License 2.0](./LICENSE) をご覧ください。
