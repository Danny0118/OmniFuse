# OmniFuse

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-TW.md">繁體中文</a> |
  <a href="./README.zh-CN.md">简体中文</a> |
  <a href="./README.ja.md">日本語</a> |
  <strong>한국어</strong>
</p>

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI & Security Gate](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml/badge.svg)](https://github.com/Danny0118/OmniFuse/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Runtime_Dependencies-0-brightgreen.svg)](./package.json)
[![i18n](https://img.shields.io/badge/i18n-EN_%7C_繁中_%7C_简中_%7C_日本語_%7C_한국어-informational.svg)](#다국어-지원)

**OmniFuse**는 Apache-2.0 라이선스의 외부 npm 의존성 제로(Zero-Dependency) 순수 ESM Node.js 기반 **파레토 비열화 듀얼 모델 융합 AI 에이전트(Pareto Non-Degrading Dual-Model Fusion AI Agent)** 입니다.

단일 모델 에이전트의 맹점·환각 문제와 단순 듀얼 모델 병렬 실행 시 발생하는 Prompt Cache 붕괴(12.5배 콜드 라이트 비용) 및 테일 레이턴시 증가 문제를 동시에 해결합니다. 클라우드 API(**Anthropic Claude, OpenAI, DeepSeek, Google Gemini**)와 로컬 추론 엔진(**Ollama, vLLM, LM Studio**) 또는 `.safetensors` 가중치를 자유롭게 결합하고, **L0/L1/L2 불변 프리픽스 캐싱**, **듀얼 트랙 섀도우 히스토리**, 내장 **MCP JSON-RPC 2.0 샌드박스**를 통해 단일 최강 모델 이상의 품질을 보장하면서 멀티턴 토큰 비용과 지연을 대폭 줄입니다.

---

## 벤치마크 핵심 지표

아래 수치는 API 키 없이 로컬에서 즉시 재현할 수 있습니다 (`npm run bench:prefix`, `npm run bench:drr`):

| 지표 | 기존 단순 듀얼 모델 직전송 | OmniFuse 아키텍처 | 개선 폭 |
| :--- | :---: | :---: | :---: |
| 10턴 미캐시 Prefill Tokens | 147,500 tokens | 13,550 tokens | **-90.8%** |
| 10턴 시뮬레이션 클라우드 API 비용 | $1.3886 | $0.4217 | **-69.6%** |
| 평균 Prefill 지연(TTFT 벤치마크) | 1,648 ms | 323 ms | **-80.4%** |
| 파일 간 심볼 충돌률 (`file::symbol` 격리) | 고위험 | **0 / 10** | 충돌 제로 |
| 멀티테넌트 폭주 시 기업 테넌트 드롭률 (DRR vs FIFO) | 24.3% | **0.7%** | **-97.1%** |
| 가중 DRR 10만 회 스케줄링 처리 속도 | — | 5.72 ms (17.48M ops/s) | 0.057 µs/req |

---

## 아키텍처

```mermaid
flowchart TB
    Client["개발자 / 다국어 Web Studio / CLI / MCP Client"]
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

## 빠른 시작 (Quick Start)

### 방법 1: 로컬 Node.js 실행 (`npm install` 불필요)

요구 사항: **Node.js >= 20.0.0**

```bash
git clone https://github.com/Danny0118/OmniFuse.git
cd OmniFuse

# 6개 E2E 융합·프리픽스 캐시·MCP 샌드박스 테스트 실행
npm test

# 다국어 로컬 Web Studio 및 MCP 서버 시작
npm start
# Web Studio: http://127.0.0.1:4180/
# MCP JSON-RPC 2.0: http://127.0.0.1:4180/mcp
```

### 방법 2: Docker Compose 원클릭 실행

```bash
docker compose up --build -d
curl http://127.0.0.1:4180/api/health

# 10패널 Grafana 모니터링 대시보드 포함 실행
docker compose --profile monitoring up --build -d
```

### 벤치마크 및 보안 검사

```bash
npm run bench:prefix     # L0/L1/L2 프리픽스 캐시 비용 절감 벤치마크
npm run bench:drr        # 멀티테넌트 가중 DRR vs FIFO 스트레스 테스트
npm run security:scan    # 엄격한 시크릿·개인정보 스캔
```

---

## 다국어 지원

저장소 문서와 Web Studio UI 모두 외부 의존성 없이 **5개 언어**를 기본 지원합니다:

- **문서**: [English](./README.md) · [繁體中文](./README.zh-TW.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md)
- **Web Studio UI (`http://127.0.0.1:4180/`)**: 브라우저 언어를 자동 감지하며 상단 바에서 5개 언어(`English / 繁體中文 / 简体中文 / 日本語 / 한국어`)를 실시간 전환할 수 있습니다.

---

## Kubernetes 배포, 기여 및 라이선스

`deploy/k8s/` 및 `deploy/monitoring/` 디렉터리에 Sticky Ingress, vLLM FP8 Shadow GPU Pod, 커스텀 메트릭 HPA 및 Grafana JSON이 포함되어 있습니다. 자세한 내용은 [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), [Apache License 2.0](./LICENSE)를 참고하세요.
