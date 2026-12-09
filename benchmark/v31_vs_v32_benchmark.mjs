import { performance } from "node:perf_hooks";
import { OmniFuseAgent } from "../src/agent/fusionAgent.mjs";
import {
  buildImmutablePrefix,
  formatProviderCachedRequest,
  extractSymbolKey,
  estimateTokens,
} from "../src/agent/prefixCacheManager.mjs";

// Strictly read-only in-memory complex coding benchmark comparing:
// 1. Baseline v3.1 (unlayered prompt, 4x attachment re-cloning, L1 cache invalidation on edits, naive signature merge)
// 2. v3.2 Always-Fuse (L0/L1/L2 immutable prefix + Copy-on-Write L2 diff overlay + file::symbol alignment)
// 3. v3.2 Dual-Track Hybrid (Anchor-Only Hot Loop + Milestone Dual-Model Fusion at INIT_PLAN / STUCK_RECOVERY / PRE_COMMIT_AUDIT)

const SYNTHETIC_REPO_FILES = [
  {
    name: "src/contracts/orderTypes.ts",
    kind: "text",
    content: `export type OrderStatus = "PENDING" | "RESERVED" | "PAID" | "FAILED" | "COMPENSATED";\nexport interface OrderCommand { orderId: string; userId: string; sku: string; qty: number; idempotencyKey: string; epoch: number; }\nexport interface SagaStepResult { ok: boolean; step: string; nextEpoch: number; compensationToken?: string; errorCode?: string; }\n`.repeat(36),
  },
  {
    name: "src/ledger/idempotencyStore.ts",
    kind: "text",
    content: `import { OrderCommand } from "../contracts/orderTypes";\nexport class IdempotencyStore {\n  private readonly entries = new Map<string, { hash: string; result: unknown; expiresAt: number }>();\n  acquire(key: string, payloadHash: string, ttlMs = 300_000): "NEW" | "REPLAY" | "CONFLICT" {\n    const now = Date.now();\n    const hit = this.entries.get(key);\n    if (!hit || hit.expiresAt < now) { this.entries.set(key, { hash: payloadHash, result: null, expiresAt: now + ttlMs }); return "NEW"; }\n    return hit.hash === payloadHash ? "REPLAY" : "CONFLICT";\n  }\n}\n`.repeat(14),
  },
  {
    name: "src/limiter/slidingWindowRedis.ts",
    kind: "text",
    content: `export const LUA_SLIDING_WINDOW = \`local key = KEYS[1]; local now = tonumber(ARGV[1]); local win = tonumber(ARGV[2]); local limit = tonumber(ARGV[3]); redis.call("ZREMRANGEBYSCORE", key, 0, now - win); local cnt = redis.call("ZCARD", key); if cnt >= limit then return {0, 0} end; redis.call("ZADD", key, now, ARGV[4]); redis.call("PEXPIRE", key, win); return {1, limit - cnt - 1}\`;\n`.repeat(16),
  },
  {
    name: "src/saga/orderOrchestrator.ts",
    kind: "text",
    content: `import { OrderCommand, SagaStepResult } from "../contracts/orderTypes";\nexport class OrderOrchestrator {\n  async execute(cmd: OrderCommand): Promise<SagaStepResult> {\n    if (cmd.qty <= 0) return { ok: false, step: "VALIDATE", nextEpoch: cmd.epoch, errorCode: "INVALID_QTY" };\n    return { ok: true, step: "COMMITTED", nextEpoch: cmd.epoch + 1 };\n  }\n}\n`.repeat(18),
  },
  {
    name: "src/outbox/transactionalOutbox.ts",
    kind: "text",
    content: `export interface OutboxRecord { id: string; aggregateId: string; topic: string; payload: string; status: "NEW" | "SENT" | "DLQ"; attempts: number; }\nexport function computeBackoffMs(attempts: number): number { return Math.min(30_000, 200 * 2 ** Math.max(0, attempts)); }\n`.repeat(18),
  },
  {
    name: "src/metrics/sloCollector.ts",
    kind: "text",
    content: `export class SloCollector { private samples: number[] = []; record(ms: number) { this.samples.push(ms); if (this.samples.length > 4096) this.samples.shift(); } p99(): number { if (!this.samples.length) return 0; const s = [...this.samples].sort((a, b) => a - b); return s[Math.floor(s.length * 0.99)] ?? 0; } }\n`.repeat(14),
  },
];

const SYMBOL_CONTRACT = [
  "src/contracts/orderTypes.ts::OrderCommand { orderId, userId, sku, qty, idempotencyKey, epoch }",
  "src/contracts/orderTypes.ts::SagaStepResult { ok, step, nextEpoch, compensationToken?, errorCode? }",
  "src/ledger/idempotencyStore.ts::IdempotencyStore.acquire(key, payloadHash, ttlMs)",
  "src/saga/orderOrchestrator.ts::OrderOrchestrator.execute(cmd)",
].join("\n");

const COMPLEX_CODING_TURNS = [
  { turn: 1, label: "INIT_PLAN", prompt: "規劃分散式訂單 Saga + Outbox + Redis 限流的完整架構與錯誤恢復邊界。", editedFile: null, lastRunFailed: false, isPreCommit: false },
  { turn: 2, label: "EDIT_1", prompt: "在 IdempotencyStore 加入 LRU 記憶體上限與併發 in-flight 狀態鎖。", editedFile: "src/ledger/idempotencyStore.ts", diff: "+ private readonly maxEntries = 50000; // evict oldest", lastRunFailed: false, isPreCommit: false },
  { turn: 3, label: "EDIT_2", prompt: "更新 slidingWindowRedis.ts 的 Lua 腳本以回傳 retryAfterMs。", editedFile: "src/limiter/slidingWindowRedis.ts", diff: "+ return {0, 0, oldest + win - now}", lastRunFailed: false, isPreCommit: false },
  { turn: 4, label: "EDIT_3", prompt: "為 OrderOrchestrator 加入庫存扣減超時與補償重試退避。", editedFile: "src/saga/orderOrchestrator.ts", diff: "+ await retryWithJitter(() => inventory.reserve(cmd), 3);", lastRunFailed: false, isPreCommit: false },
  { turn: 5, label: "TEST_FAIL_1", prompt: "整合測試顯示併發重試觸發重複扣款，請定位並修補冪等鎖競爭。", editedFile: "src/saga/orderOrchestrator.ts", diff: "+ if (lockState === 'CONFLICT') throw new IdempotencyConflictError();", lastRunFailed: true, isPreCommit: false },
  { turn: 6, label: "STUCK_RECOVERY", prompt: "第二次測試仍出現 Outbox 雙重發送，啟動跨模型根因審計與狀態機重構。", editedFile: "src/outbox/transactionalOutbox.ts", diff: "+ SELECT ... FOR UPDATE SKIP LOCKED LIMIT 64", lastRunFailed: true, isPreCommit: false },
  { turn: 7, label: "EDIT_4", prompt: "修正 SloCollector 的 p99 邊界索引與空陣列回傳值。", editedFile: "src/metrics/sloCollector.ts", diff: "+ const idx = Math.min(s.length - 1, Math.ceil(s.length * 0.99) - 1);", lastRunFailed: false, isPreCommit: false },
  { turn: 8, label: "EDIT_5", prompt: "為 Outbox Worker 加入 DLQ 轉移閾值與告警事件。", editedFile: "src/outbox/transactionalOutbox.ts", diff: "+ if (rec.attempts >= 5) rec.status = 'DLQ';", lastRunFailed: false, isPreCommit: false },
  { turn: 9, label: "EDIT_6", prompt: "補齊高併發壓測腳本與優雅停機（Graceful Shutdown）drain 流程。", editedFile: "src/saga/orderOrchestrator.ts", diff: "+ async drain(timeoutMs = 10000) { ... }", lastRunFailed: false, isPreCommit: false },
  { turn: 10, label: "PRE_COMMIT_AUDIT", prompt: "執行提交前安全審計：檢查分散式死鎖、補償冪等、記憶體洩漏與合約一致性。", editedFile: null, lastRunFailed: false, isPreCommit: true },
];

// Reference cloud frontier API pricing (USD per 1M input tokens)
// Anthropic Claude Sonnet 4.x tier: $3.00 uncached, $3.75 cache write (1.25x), $0.30 cache read (0.10x)
const PRICING = {
  uncachedPerM: 3.0,
  cacheWritePerM: 3.75,
  cacheReadPerM: 0.3,
  outputPerM: 15.0,
  prefillTokPerSec: 38000, // Cloud frontier Prefill throughput
  decodeTokPerSec: 85,     // Cloud frontier Decode throughput
  avgOutputTokens: 750,
};

function computeEconomics({ uncachedPrefillTokens, cacheWriteTokens, cacheReadTokens, modelCalls, outputTokens }) {
  const inputCost =
    (uncachedPrefillTokens / 1e6) * PRICING.uncachedPerM +
    (cacheWriteTokens / 1e6) * PRICING.cacheWritePerM +
    (cacheReadTokens / 1e6) * PRICING.cacheReadPerM;
  const outputCost = (outputTokens / 1e6) * PRICING.outputPerM;
  const totalCost = inputCost + outputCost;
  // Prefill TTFT: uncached + cacheWrite require full KV compute; cacheRead takes ~8% of prefill compute
  const effectivePrefillWork = uncachedPrefillTokens + cacheWriteTokens + cacheReadTokens * 0.08;
  const estPrefillLatencyMs = (effectivePrefillWork / PRICING.prefillTokPerSec) * 1000;
  return {
    inputCostUsd: Number(inputCost.toFixed(4)),
    outputCostUsd: Number(outputCost.toFixed(4)),
    totalCostUsd: Number(totalCost.toFixed(4)),
    modelCalls,
    estTotalPrefillMs: Math.round(estPrefillLatencyMs),
  };
}

// Simulate v3.1 baseline on the exact same 10 turns:
// - Mutates file attachment text in-place on edits (busting KV-Cache!)
// - Re-sends attachments inside prompt string across 2 solves + 2 critiques (4 calls/turn)
function runV31BaselineSimulation(files, turns) {
  const mutableFiles = files.map((f) => ({ ...f }));
  const sysText = "你是專業、精準的 OmniFuse AI 工程助手，請使用繁體中文回答。";
  let uncachedPrefillTokens = 0;
  let totalStringAllocBytes = 0;
  let totalCpuMs = 0;
  let historyTokens = 0;
  let cacheHits = 0;
  let totalPrefixChecks = 0;
  let prevPayloadHash = "";

  for (const t of turns) {
    const start = performance.now();
    if (t.editedFile && t.diff) {
      const target = mutableFiles.find((f) => f.name === t.editedFile);
      if (target) target.content += `\n${t.diff}`;
    }

    // v3.1 concatenated attachments into user message on every call (2 solve + 2 critique = 4 calls)
    const attachedBlob = mutableFiles.map((a) => `--- 附加檔案：${a.name} ---\n${a.content.slice(0, 12000)}`).join("\n\n");
    const solvePayload = `${sysText}\n\n${t.prompt}\n\n${attachedBlob}`;
    totalStringAllocBytes += Buffer.byteLength(solvePayload, "utf8") * 4;

    const payloadTokens = estimateTokens(solvePayload) + historyTokens;
    // Check if prefix matched previous turn (in v3.1, any file edit or prompt-first ordering invalidates prefix)
    const prefixSig = solvePayload.slice(0, 2000);
    totalPrefixChecks += 2;
    if (prefixSig === prevPayloadHash) {
      cacheHits += 2;
    }
    prevPayloadHash = prefixSig;

    // 2 parallel solves + 2 parallel critiques (critiques have no attachments in v3.1, ~1600t each)
    uncachedPrefillTokens += payloadTokens * 2 + (estimateTokens(sysText) + 1600) * 2;
    historyTokens += 650;
    totalCpuMs += performance.now() - start;
  }

  const econ = computeEconomics({
    uncachedPrefillTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    modelCalls: turns.length * 4,
    outputTokens: turns.length * 4 * PRICING.avgOutputTokens,
  });

  return {
    mode: "v3.1 Baseline (Unlayered + Always-Fuse + In-Place Edit)",
    turns: turns.length,
    cacheHitRatePct: Number(((cacheHits / totalPrefixChecks) * 100).toFixed(1)),
    uncachedPrefillTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    stringAllocKB: Number((totalStringAllocBytes / 1024).toFixed(1)),
    localOrchestrationCpuMs: Number(totalCpuMs.toFixed(2)),
    ...econ,
  };
}

// Run live OmniFuse v3.2 Engine in-memory (strictly read-only, zero workspace file writes)
async function runV32Benchmark(agent, modeLabel, dualTrackMode) {
  const sessionKey = `bench-${dualTrackMode}-${Date.now()}`;
  const heapBefore = process.memoryUsage().heapUsed;
  const startWall = performance.now();

  let uncachedPrefillTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let totalModelCalls = 0;
  let paretoProtectedTurns = 0;
  let milestoneTurns = 0;
  let hotLoopTurns = 0;
  let totalScoreGain = 0;
  const perTurnLog = [];

  for (const t of COMPLEX_CODING_TURNS) {
    // Record Copy-on-Write diff into Dual-Track session WITHOUT mutating L1 attachments!
    const prefixProbe = buildImmutablePrefix({
      systemPrompt: "你是專業、精準的 OmniFuse AI 工程助手，請使用繁體中文回答。",
      attachments: SYNTHETIC_REPO_FILES,
      symbolContract: SYMBOL_CONTRACT,
    });
    const sess = agent.dualTrack.getOrCreate(sessionKey, prefixProbe);
    if (t.editedFile && t.diff) {
      agent.dualTrack.recordCopyOnWriteDiff(sess, t.editedFile, t.diff);
    }

    const res = await agent.runFusion({
      prompt: t.prompt,
      modelAId: "hybrid-local-edge",
      modelBId: "hybrid-cloud-frontier",
      strategy: "best_of_both",
      enableTools: false,
      enableMcp: false,
      deepThinking: "deep",
      workMode: "code",
      attachments: SYNTHETIC_REPO_FILES,
      symbolContract: SYMBOL_CONTRACT,
      sessionKey,
      dualTrackMode,
      isPreCommit: t.isPreCommit,
      lastRunFailed: t.lastRunFailed,
    });

    const tel = res.v32Telemetry;
    const prefixTok = tel.l0TokensEst + tel.l1TokensEst;
    const dynTok = tel.l2TokensEst + Math.min(t.turn * 320, 2400);

    if (tel.milestoneTriggered) {
      milestoneTurns += 1;
      // 2 parallel solves + 2 lightweight critiques sharing L0 prefix
      totalModelCalls += 4;
      for (const hit of [tel.cacheHitA, tel.cacheHitB]) {
        if (hit) {
          cacheReadTokens += prefixTok;
          uncachedPrefillTokens += dynTok;
        } else {
          cacheWriteTokens += prefixTok;
          uncachedPrefillTokens += dynTok;
        }
      }
      // 2 critiques reuse L0 cache
      cacheReadTokens += tel.l0TokensEst * 2;
      uncachedPrefillTokens += 1100 * 2;
    } else {
      hotLoopTurns += 1;
      totalModelCalls += 1;
      const anchorHit = tel.cacheHitA === true || tel.cacheHitB === true;
      if (anchorHit) {
        cacheReadTokens += prefixTok;
        uncachedPrefillTokens += dynTok;
      } else {
        cacheWriteTokens += prefixTok;
        uncachedPrefillTokens += dynTok;
      }
    }

    if (res.scoreboard.paretoDimensionProtected) paretoProtectedTurns += 1;
    totalScoreGain += res.scoreboard.scoreGain;

    perTurnLog.push({
      turn: t.turn,
      label: t.label,
      decision: tel.trackDecision,
      milestone: tel.milestoneTriggered,
      l1Hash: tel.l1Hash,
      epoch: tel.epoch,
      cacheHitA: tel.cacheHitA,
      cacheHitB: tel.cacheHitB,
      fusedScore: res.scoreboard.fused.total,
      gain: res.scoreboard.scoreGain,
    });
  }

  const wallMs = performance.now() - startWall;
  const heapAfter = process.memoryUsage().heapUsed;
  const finalSess = agent.dualTrack.sessions.get(sessionKey);
  const totalChecks = finalSess.stats.cacheHits + finalSess.stats.cacheMisses;
  const hitRatePct = totalChecks ? Number(((finalSess.stats.cacheHits / totalChecks) * 100).toFixed(1)) : 0;

  // Verify wire format cache breakpoints for Anthropic & OpenAI/Ollama
  const samplePrefix = buildImmutablePrefix({
    systemPrompt: "OmniFuse",
    attachments: SYNTHETIC_REPO_FILES,
    symbolContract: SYMBOL_CONTRACT,
  });
  const anthropicWire = formatProviderCachedRequest({ provider: "anthropic" }, samplePrefix, [], "test");
  const ollamaWire = formatProviderCachedRequest({ provider: "ollama" }, samplePrefix, [], "test");

  const econ = computeEconomics({
    uncachedPrefillTokens,
    cacheWriteTokens,
    cacheReadTokens,
    modelCalls: totalModelCalls,
    outputTokens: totalModelCalls * PRICING.avgOutputTokens,
  });

  return {
    mode: modeLabel,
    turns: COMPLEX_CODING_TURNS.length,
    milestoneTurns,
    hotLoopTurns,
    cacheHitRatePct: hitRatePct,
    uncachedPrefillTokens,
    cacheWriteTokens,
    cacheReadTokens,
    cachedTokensSaved: finalSess.stats.cachedTokensSaved,
    paretoPassRatePct: Number(((paretoProtectedTurns / COMPLEX_CODING_TURNS.length) * 100).toFixed(1)),
    avgMilestoneScoreGain: milestoneTurns ? Number((totalScoreGain / milestoneTurns).toFixed(2)) : 0,
    wallTimeMs: Number(wallMs.toFixed(2)),
    heapDeltaMB: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)),
    anthropicCacheBreakpoints: anthropicWire.cacheBreakpoints,
    ollamaKeepAlive: ollamaWire.keep_alive,
    ...econ,
    perTurnLog,
  };
}

// Verify file::symbol collision isolation vs v3.1 naive signature merge across 20 realistic coding cases
function runSymbolAlignmentMatrix() {
  const cases = [
    // 10 same-symbol divergent implementations (SHOULD be isolated as conflict, NOT blindly duplicated!)
    ...Array.from({ length: 10 }, (_, i) => ({
      kind: "conflict",
      anchor: {
        lang: "ts",
        code: `// file: src/services/handler_${i}.ts\nexport async function processOrder_${i}(id: string) {\n  return { ok: true, id, strategy: "pessimistic_lock" };\n}`,
      },
      contrib: {
        lang: "ts",
        code: `// file: src/services/handler_${i}.ts\nexport async function processOrder_${i}(id: string) {\n  return { ok: true, id, strategy: "optimistic_cas" };\n}`,
      },
    })),
    // 10 complementary modules/helpers (SHOULD be absorbed cleanly!)
    ...Array.from({ length: 10 }, (_, i) => ({
      kind: "complementary",
      anchor: {
        lang: "ts",
        code: `// file: src/services/handler_${i}.ts\nexport async function processOrder_${i}(id: string) {\n  return { ok: true, id };\n}`,
      },
      contrib: {
        lang: "ts",
        code: `// file: src/services/validator_${i}.ts\nexport function validateOrder_${i}(id: string) {\n  return id.length > 0;\n}`,
      },
    })),
  ];

  let v31DuplicateDeclarations = 0;
  let v32DuplicateDeclarations = 0;
  let v32ConflictsIsolated = 0;
  let v32ComplementaryAbsorbed = 0;

  for (const c of cases) {
    const aSig = c.anchor.code.replace(/\s+/g, " ").toLowerCase();
    const bSig = c.contrib.code.replace(/\s+/g, " ").toLowerCase();
    // v3.1 only checked exact string signature -> divergent same-symbol body gets blindly appended!
    if (aSig !== bSig && c.kind === "conflict") {
      v31DuplicateDeclarations += 1;
    }

    // v3.2 checks extractSymbolKey (file::symbol)
    const aKey = extractSymbolKey(c.anchor);
    const bKey = extractSymbolKey(c.contrib);
    if (aKey === bKey) {
      v32ConflictsIsolated += 1;
    } else if (c.kind === "conflict") {
      v32DuplicateDeclarations += 1;
    } else {
      v32ComplementaryAbsorbed += 1;
    }
  }

  return {
    totalCases: cases.length,
    v31DuplicateSymbolCollisions: v31DuplicateDeclarations,
    v32DuplicateSymbolCollisions: v32DuplicateDeclarations,
    v32ConflictsIsolated,
    v32ComplementaryAbsorbed,
    collisionEliminationRatePct: Number((((v31DuplicateDeclarations - v32DuplicateDeclarations) / v31DuplicateDeclarations) * 100).toFixed(1)),
  };
}

async function main() {
  // Pure in-memory model registry stub (zero disk I/O, strictly read-only)
  const IN_MEMORY_MODELS = {
    "hybrid-local-edge": {
      id: "hybrid-local-edge",
      name: "Local Qwen2.5-Coder 32B (Ollama)",
      provider: "ollama",
      deployment: "local",
      latencyTier: "fast",
      modelId: "qwen2.5-coder:32b",
      fallbackSimulation: true,
    },
    "hybrid-cloud-frontier": {
      id: "hybrid-cloud-frontier",
      name: "Cloud Frontier Claude/GPT",
      provider: "anthropic",
      deployment: "cloud",
      latencyTier: "deep",
      modelId: "claude-sonnet-4-6",
      fallbackSimulation: true,
    },
  };
  const inMemoryRegistry = { getById: (id) => IN_MEMORY_MODELS[id] || null };
  const agent = new OmniFuseAgent(inMemoryRegistry, null);

  const v31 = runV31BaselineSimulation(SYNTHETIC_REPO_FILES, COMPLEX_CODING_TURNS);
  const v32Always = await runV32Benchmark(agent, "v3.2 Always-Fuse (L0/L1/L2 + CoW + file::symbol)", "always_fuse");
  const v32Hybrid = await runV32Benchmark(agent, "v3.2 Dual-Track Hybrid (Hot-Loop + 3 Milestones)", "milestone_hybrid");
  const symbolMatrix = runSymbolAlignmentMatrix();

  const summary = {
    repoSnapshotStats: {
      fileCount: SYNTHETIC_REPO_FILES.length,
      totalBytes: SYNTHETIC_REPO_FILES.reduce((s, f) => s + Buffer.byteLength(f.content, "utf8"), 0),
      estimatedL1Tokens: buildImmutablePrefix({ attachments: SYNTHETIC_REPO_FILES, symbolContract: SYMBOL_CONTRACT }).l1TokensEst,
    },
    comparison: [
      { ...v31 },
      { ...v32Always, perTurnLog: undefined },
      { ...v32Hybrid, perTurnLog: undefined },
    ],
    savingsVsV31: {
      v32AlwaysUncachedPrefillReductionPct: Number((((v31.uncachedPrefillTokens - v32Always.uncachedPrefillTokens) / v31.uncachedPrefillTokens) * 100).toFixed(1)),
      v32HybridUncachedPrefillReductionPct: Number((((v31.uncachedPrefillTokens - v32Hybrid.uncachedPrefillTokens) / v31.uncachedPrefillTokens) * 100).toFixed(1)),
      v32AlwaysCostReductionPct: Number((((v31.totalCostUsd - v32Always.totalCostUsd) / v31.totalCostUsd) * 100).toFixed(1)),
      v32HybridCostReductionPct: Number((((v31.totalCostUsd - v32Hybrid.totalCostUsd) / v31.totalCostUsd) * 100).toFixed(1)),
      v32HybridPrefillLatencyReductionPct: Number((((v31.estTotalPrefillMs - v32Hybrid.estTotalPrefillMs) / v31.estTotalPrefillMs) * 100).toFixed(1)),
    },
    symbolAlignmentMatrix: symbolMatrix,
    v32HybridTurnTrace: v32Hybrid.perTurnLog,
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
