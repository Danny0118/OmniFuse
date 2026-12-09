# OmniFuse

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-TW.md">繁體中文</a> |
  <strong>简体中文</strong> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a>
</p>

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI & Security Gate](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Runtime_Dependencies-0-brightgreen.svg)](./package.json)
[![i18n](https://img.shields.io/badge/i18n-EN_%7C_繁中_%7C_简中_%7C_日本語_%7C_한국어-informational.svg)](#多语言支持)

**OmniFuse** 是一个开源（Apache-2.0）、零外部 Node.js 运行时依赖的 **帕累托不退化双模型融合 AI Agent 平台（Pareto Non-Degrading Dual-Model Fusion AI Agent）**。

它正面解决当前编程与推理 Agent 在“单模型盲区/幻觉”与“双模型并发导致 Prompt Cache 失效、成本翻倍、长尾延迟失控”之间的矛盾——支持自由组合任意云端 API（**Anthropic Claude、OpenAI、DeepSeek、Google Gemini**）与本地推理引擎（**Ollama、vLLM、LM Studio**）或 `.safetensors` 权重，借助 **L0/L1/L2 不可变前缀缓存**、**双轨阴影历史（Dual-Track Shadow History）** 与内置 **MCP JSON-RPC 2.0 沙箱**，确保融合输出不低于单一更强模型，同时显著压低多轮 Token 费用与首字延迟。

---

## 核心基准实测数据

以下全部数据均可通过 `npm run bench:prefix` 与 `npm run bench:drr` 在本地免 API Key 复现：

| 指标维度 | 传统双模型上下文直传 | OmniFuse 架构实测 | 改善幅度 |
| :--- | :---: | :---: | :---: |
| 10 轮复杂编码未缓存 Prefill Tokens | 147,500 tokens | 13,550 tokens | **-90.8%** |
| 10 轮模拟云端 API 总费用 | $1.3886 | $0.4217 | **-69.6%** |
| 平均 Prefill 首字延迟（TTFT 基准） | 1,648 ms | 323 ms | **-80.4%** |
| 跨文件符号冲突率（`file::symbol` 隔离） | 高风险 | **0 / 10** | 零符号覆盖 |
| 多租户冷写入风暴企业租户降级率（DRR vs FIFO） | 24.3% | **0.7%** | **-97.1%** |
| 加权 DRR 10 万次调度微基准吞吐 | — | 5.72 ms（17.48M ops/s） | 0.057 µs/req |

---

## 系统架构图（Architecture）

```mermaid
flowchart TB
    Client["开发者 / 多语言 Web Studio / CLI / MCP Client"]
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

## 快速上手（Quick Start）

### 方式一：本地 Node.js 直接运行（无需 `npm install`）

环境要求：**Node.js >= 20.0.0**。

```bash
git clone https://github.com/Danny0118/OmniFuse.git
cd OmniFuse

# 运行 6 项端到端融合、前缀缓存与 MCP 沙箱测试
npm test

# 启动本地多语言 Web 工作台与 MCP 服务端
npm start
# Web Studio: http://127.0.0.1:4180/
# MCP JSON-RPC 2.0: http://127.0.0.1:4180/mcp
```

### 方式二：Docker / Docker Compose 一键启动

```bash
# 启动 OmniFuse 核心服务（非 root Alpine 容器，内置 /api/health 探针）
docker compose up --build -d

# 检查健康状态
curl http://127.0.0.1:4180/api/health

# 连同 10 面板 Grafana 监控仪表板一并启动
docker compose --profile monitoring up --build -d
```

### 方式三：运行基准测试与首次融合请求

内置离线回退模式，无需先填 API Key 即可完整体验 UI 与融合流程；配置本地 Ollama/vLLM 或云端 BYOK Key（仅本地存储）后自动切换真实推理：

```bash
npm run bench:prefix     # 前缀缓存与双轨历史降本基准
npm run bench:drr        # 多租户加权 DRR vs FIFO 风暴压测
npm run security:scan    # 严格密钥与敏感路径安全扫描
```

---

## 多语言支持

仓库文档与 Web Studio 界面均原生支持 **5 种语言**（零第三方依赖）：

- **开源文档**：[English](./README.md) · [繁體中文](./README.zh-TW.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md)
- **Web Studio 界面（`http://127.0.0.1:4180/`）**：自动识别浏览器语言，并在顶部栏提供一键即时切换（`English / 繁體中文 / 简体中文 / 日本語 / 한국어`），持久化保存至 `localStorage`。

---

## Kubernetes 生产部署与文档

`deploy/k8s/` 与 `deploy/monitoring/` 提供完整的 Sticky Session Ingress、Redis、vLLM FP8 Shadow GPU Pod、自定义指标非对称 HPA 与 Grafana 10 面板配置，可直接通过 `kubectl apply -f deploy/k8s/omnifuse-v32-manifests.yaml` 部署。

更多资料请参考 [安全审计报告](./docs/PUBLIC_RELEASE_SECURITY_AUDIT.md)、[v3.3 路线图与社区发布手册](./docs/V3_3_ROADMAP_AND_LAUNCH_KIT.md)、[CONTRIBUTING.md](./CONTRIBUTING.md)、[SECURITY.md](./SECURITY.md) 与 [Apache License 2.0](./LICENSE)。
