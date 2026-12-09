# OmniFuse

<p align="center">
  <strong>English</strong> |
  <a href="./README.zh-TW.md">繁體中文</a> |
  <a href="./README.zh-CN.md">简体中文</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a>
</p>

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI & Security Gate](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Runtime_Dependencies-0-brightgreen.svg)](./package.json)
[![i18n](https://img.shields.io/badge/i18n-EN_%7C_繁中_%7C_简中_%7C_日本語_%7C_한국어-informational.svg)](#multi-language-support)

**OmniFuse** is an open-source (Apache-2.0), zero-dependency **Pareto Non-Degrading Dual-Model Fusion AI Agent** built on pure ESM Node.js.

It tackles the core trade-off in coding and reasoning agents: running a single model leaves blind spots on multi-file refactors and edge cases, while naively running two models in parallel mutates prompt prefixes, breaks cloud prompt caching (triggering 12.5x cold-write pricing), and amplifies tail latency. OmniFuse combines any cloud API (**Anthropic Claude, OpenAI, DeepSeek, Google Gemini**) with local inference engines (**Ollama, vLLM, LM Studio**) or local `.safetensors` weights via **L0/L1/L2 immutable prefix caching**, **Dual-Track Shadow History**, and a built-in **MCP JSON-RPC 2.0 sandbox**—ensuring fused output never degrades below the stronger single model while dramatically reducing multi-turn token cost and latency.

---

## Benchmarks & Key Metrics

All figures below are reproducible locally via `npm run bench:prefix` and `npm run bench:drr` (no API keys required):

| Metric | Naive Dual-Model Direct Pass | OmniFuse Architecture | Improvement |
| :--- | :---: | :---: | :---: |
| 10-Turn Uncached Prefill Tokens | 147,500 tokens | 13,550 tokens | **-90.8%** |
| 10-Turn Simulated Cloud API Cost | $1.3886 | $0.4217 | **-69.6%** |
| Mean Prefill Latency (TTFT Benchmark) | 1,648 ms | 323 ms | **-80.4%** |
| Cross-File Symbol Collisions (`file::symbol` Guard) | High Risk | **0 / 10** | Zero Overwrites |
| Enterprise Tenant Shed Rate under Cold-Write Storm (DRR vs FIFO) | 24.3% | **0.7%** | **-97.1%** |
| Weighted DRR 100k-Op Micro-Benchmark Throughput | — | 5.72 ms (17.48M ops/s) | 0.057 µs/req |

---

## Architecture

```mermaid
flowchart TB
    Client["Developer / Multilingual Web Studio / CLI / MCP Client"]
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

## Quick Start

### Option 1: Native Node.js (Zero `npm install` Required)

Requirement: **Node.js >= 20.0.0**.

```bash
git clone https://github.com/Danny0118/OmniFuse.git
cd OmniFuse

# Run all 6 E2E fusion, prefix-cache, and MCP sandbox tests
npm test

# Start the local Web Studio (5-language UI) & MCP JSON-RPC 2.0 server
npm start
# Web Studio: http://127.0.0.1:4180/
# MCP JSON-RPC 2.0: http://127.0.0.1:4180/mcp
```

### Option 2: Docker / Docker Compose

```bash
# Start OmniFuse core (non-root Alpine container with built-in /api/health probe)
docker compose up --build -d

# Verify health
curl http://127.0.0.1:4180/api/health

# Start OmniFuse + pre-provisioned 10-panel Grafana monitoring dashboard
docker compose --profile monitoring up --build -d
```

### Option 3: Trigger Your First Dual-Model Fusion & Benchmarks

Built-in offline fallback lets you test the full fusion pipeline and UI before adding any API keys. Once you configure local Ollama/vLLM or cloud BYOK keys (stored locally only), OmniFuse seamlessly switches to live model calls:

```bash
# Run Pareto non-degrading dual-model fusion via REST API
curl -X POST http://127.0.0.1:4180/api/agent/fuse \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Implement an async task queue with timeout cancellation and concurrency limits",
    "strategy": "best_of_both",
    "dualTrackMode": "milestone_hybrid",
    "sessionKey": "demo-session-01"
  }'

# Run reproducible benchmarks and strict secret/PII security audit
npm run bench:prefix     # L0/L1/L2 prefix cache & dual-track cost benchmark
npm run bench:drr        # Multi-tenant Weighted DRR vs FIFO storm benchmark
npm run security:scan    # Strict secret & PII scanner
```

---

## Multi-Language Support

Both the repository documentation and the live Web Studio UI support **5 languages** out of the box with zero external dependencies:

- **Documentation**: [English](./README.md) · [繁體中文](./README.zh-TW.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md)
- **Web Studio UI (`http://127.0.0.1:4180/`)**: Auto-detects your browser locale and provides a live top-bar language switcher (`English / 繁體中文 / 简体中文 / 日本語 / 한국어`) persisted in `localStorage`.

---

## Kubernetes Production Deployment

Production blueprints live in `deploy/k8s/` and `deploy/monitoring/`, including Sticky Session Ingress, Redis StatefulSet, vLLM FP8 Shadow GPU Pod, custom-metrics asymmetric HPA, and a 10-panel Grafana dashboard.

```bash
# 1. Apply Namespace, ConfigMap, Redis, Router, Sticky Ingress, vLLM Shadow Pod & NetworkPolicy
kubectl apply -f deploy/k8s/omnifuse-v32-manifests.yaml

# 2. Inject BYOK cloud API keys as a Kubernetes Secret (never hardcode in YAML)
kubectl create secret generic omnifuse-upstream-keys \
  -n omnifuse-prod \
  --from-literal=ANTHROPIC_API_KEY="<YOUR_ANTHROPIC_KEY>" \
  --from-literal=OPENAI_API_KEY="<YOUR_OPENAI_KEY>" \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. Apply ServiceMonitor, PrometheusRule, Prometheus Adapter rules & Dual HPA
kubectl apply -f deploy/k8s/omnifuse-v32-autoscaling-metrics.yaml

# 4. Provision the 10-panel Grafana dashboard (kube-prometheus-stack sidecar)
kubectl create configmap omnifuse-v32-grafana-dashboard \
  -n monitoring \
  --from-file="omnifuse-v32.json=deploy/monitoring/omnifuse-v32-grafana-dashboard.json" \
  --dry-run=client -o yaml | kubectl label --local -f - grafana_dashboard=1 -o yaml | kubectl apply -f -

# 5. Inspect Pods, Sticky Ingress, and Custom-Metrics HPA
kubectl get pods,ingress,hpa -n omnifuse-prod
```

Key cloud-native highlights:
- **Consistent Hash Sticky Ingress**: Routes by `$http_x_omnifuse_session` with `scaleDown.stabilizationWindowSeconds: 300` so scale-in does not thrash L0/L1 prefix caches.
- **vLLM Shadow Pod OOM Guardrails**: Enables `--enable-prefix-caching`, `--enable-chunked-prefill`, `--kv-cache-dtype fp8`, and `--max-num-seqs 4`, scaled by `vllm:gpu_cache_usage_perc` (75%).
- **Zero-Trust NetworkPolicy**: Default-deny ingress/egress limiting Redis and Shadow Pod access strictly to `omnifuse-router`.

---

## Repository Layout & Technical Docs

```text
OmniFuse/
├── src/                    # Zero-dependency core runtime (Fusion, Prefix Cache, MCP Sandbox, Safetensors)
├── public/                 # Multilingual Web Studio UI (EN / 繁中 / 简中 / 日本語 / 한국어)
├── benchmark/              # Reproducible prefix-cache & multi-tenant DRR benchmarks
├── deploy/                 # Kubernetes manifests, custom-metrics HPA & Grafana dashboard JSON
├── docs/                   # Security audit, launch playbook, v3.3 roadmap & 12 architecture deep-dives
├── python_engine/          # Optional 7B–70B PyTorch/CUDA binary weight merger
├── scripts/                # Automated strict secret & PII gate (security-audit.mjs)
├── Dockerfile              # Non-root node:22-alpine minimal container
└── .github/workflows/      # CI (Node 20/22 + Benchmarks + Security + Docker) & Tag Release pipeline
```

Further reading:
- [Pre-Public Security Audit Report](./docs/PUBLIC_RELEASE_SECURITY_AUDIT.md)
- [v3.3 Roadmap, Speaker Script & Launch Kit](./docs/V3_3_ROADMAP_AND_LAUNCH_KIT.md)
- [Kubernetes Deployment & Weighted DRR Analysis](./docs/reports/omnifuse_v3_2_k8s_and_drr_analysis.md)
- [Multi-Region Latency Optimization & Custom HPA](./docs/reports/omnifuse_v3_2_multiregion_and_custom_hpa.md)
- [Grafana Observability & Cross-Cloud 3-Layer Circuit Breaker](./docs/reports/omnifuse_v3_2_grafana_and_crosscloud_failover.md)

---

## Contributing, Security & License

- Pull requests and issues are welcome—please read [CONTRIBUTING.md](./CONTRIBUTING.md).
- For security boundaries and private vulnerability reporting, see [SECURITY.md](./SECURITY.md).
- Licensed under the [Apache License 2.0](./LICENSE).
