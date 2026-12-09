import { performance } from "node:perf_hooks";

// OmniFuse v3.2 Multi-Tenant Cold-Write Weighted Deficit Round-Robin (DRR) vs FIFO Benchmark
// Strictly read-only, deterministic PRNG (Mulberry32) for reproducible empirical metrics.

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TENANTS = [
  { id: "tenant_A_noisy", tier: "standard", weight: 2, reqCount: 450, minTok: 14000, maxTok: 24000, burstMode: true },
  { id: "tenant_B_enterprise", tier: "enterprise", weight: 4, reqCount: 140, minTok: 10000, maxTok: 15000, burstMode: false },
  { id: "tenant_C_backend", tier: "standard", weight: 2, reqCount: 90, minTok: 9000, maxTok: 13000, burstMode: false },
  { id: "tenant_D_frontend", tier: "starter", weight: 1, reqCount: 60, minTok: 7000, maxTok: 10000, burstMode: false },
];

// Enterprise Tier-4 / Multi-Key Pool Cold-Write ITPM capacity: 600,000 tokens/min (10,000 tok/sec)
// Steady innocent load uses ~55% of capacity; Noisy Neighbor A spikes total demand to ~240% during [60s, 240s] storm
const SIM_DURATION_MS = 600_000; // 10 minutes
const COLD_WRITE_ITPM = 600_000;
const TOKENS_PER_MS = COLD_WRITE_ITPM / 60_000;
const BASE_QUANTUM_TOKENS = 12_000;
const LOAD_SHED_SLA_MS = 4_000;

function generateWorkload(seed = 20261210) {
  const rand = mulberry32(seed);
  const events = [];
  let seq = 0;

  for (const t of TENANTS) {
    for (let i = 0; i < t.reqCount; i += 1) {
      let arrivalMs;
      if (t.burstMode) {
        // Noisy neighbor packs 75% of its 600 requests into a brutal 180s storm window [60s, 240s]
        if (i < t.reqCount * 0.75) {
          arrivalMs = 60_000 + Math.floor(rand() * 180_000);
        } else {
          arrivalMs = Math.floor(rand() * SIM_DURATION_MS);
        }
      } else {
        arrivalMs = Math.floor(rand() * SIM_DURATION_MS);
      }
      const tokens = Math.round(t.minTok + rand() * (t.maxTok - t.minTok));
      events.push({
        id: `req_${++seq}`,
        tenantId: t.id,
        weight: t.weight,
        arrivalMs,
        tokens,
      });
    }
  }
  events.sort((a, b) => a.arrivalMs - b.arrivalMs || a.id.localeCompare(b.id));
  return events;
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return Math.round(sortedArr[idx]);
}

function computeJainFairness(weightedShares) {
  const vals = Object.values(weightedShares);
  const n = vals.length;
  const sum = vals.reduce((a, b) => a + b, 0);
  const sumSq = vals.reduce((a, b) => a + b * b, 0);
  return sumSq === 0 ? 1 : Number(((sum * sum) / (n * sumSq)).toFixed(4));
}

function simulateFifo(events) {
  let tokenBucketFreeAtMs = 0;
  const stats = {};
  for (const t of TENANTS) {
    stats[t.id] = { weight: t.weight, waits: [], servedTokens: 0, servedCount: 0, shedCount: 0, stormServedTokens: 0 };
  }

  for (const ev of events) {
    const startMs = Math.max(ev.arrivalMs, tokenBucketFreeAtMs);
    const waitMs = startMs - ev.arrivalMs;
    const st = stats[ev.tenantId];

    if (waitMs > LOAD_SHED_SLA_MS) {
      // Request exceeded 3,000 ms cold-write queue SLA -> shed to single-anchor degraded mode
      st.shedCount += 1;
      st.waits.push(LOAD_SHED_SLA_MS);
      continue;
    }

    st.waits.push(waitMs);
    st.servedCount += 1;
    st.servedTokens += ev.tokens;
    if (ev.arrivalMs >= 60_000 && ev.arrivalMs <= 240_000) {
      st.stormServedTokens += ev.tokens;
    }
    const serviceMs = ev.tokens / TOKENS_PER_MS;
    tokenBucketFreeAtMs = startMs + serviceMs;
  }
  return summarize("FIFO (Naive Shared Queue)", stats);
}

function simulateWeightedDrr(events) {
  const queues = new Map();
  const deficit = new Map();
  const weights = new Map();
  const stats = {};
  const activeList = [];
  const inActive = new Set();

  for (const t of TENANTS) {
    queues.set(t.id, []);
    deficit.set(t.id, 0);
    weights.set(t.id, t.weight);
    stats[t.id] = { weight: t.weight, waits: [], servedTokens: 0, servedCount: 0, shedCount: 0, stormServedTokens: 0 };
  }

  let idx = 0;
  let nowMs = 0;
  let rrPtr = 0;

  const enqueueReady = (upToMs) => {
    while (idx < events.length && events[idx].arrivalMs <= upToMs) {
      const ev = events[idx++];
      queues.get(ev.tenantId).push(ev);
      if (!inActive.has(ev.tenantId)) {
        activeList.push(ev.tenantId);
        inActive.add(ev.tenantId);
      }
    }
  };

  while (idx < events.length || activeList.length > 0) {
    if (activeList.length === 0) {
      nowMs = Math.max(nowMs, events[idx].arrivalMs);
      enqueueReady(nowMs);
    }

    if (rrPtr >= activeList.length) rrPtr = 0;
    const tid = activeList[rrPtr];
    const q = queues.get(tid);

    // Expire head-of-line requests that already breached the 3,000 ms queue SLA
    while (q.length > 0 && nowMs - q[0].arrivalMs > LOAD_SHED_SLA_MS) {
      q.shift();
      stats[tid].shedCount += 1;
      stats[tid].waits.push(LOAD_SHED_SLA_MS);
    }

    if (q.length === 0) {
      // Anti-hoarding invariant: reset deficit to 0 whenever a tenant queue empties
      deficit.set(tid, 0);
      activeList.splice(rrPtr, 1);
      inActive.delete(tid);
      continue;
    }

    // Add weighted quantum Q_i = w_i * BASE_QUANTUM_TOKENS
    let dc = deficit.get(tid) + weights.get(tid) * BASE_QUANTUM_TOKENS;
    let servedInTurn = false;

    while (q.length > 0) {
      if (nowMs - q[0].arrivalMs > LOAD_SHED_SLA_MS) {
        q.shift();
        stats[tid].shedCount += 1;
        stats[tid].waits.push(LOAD_SHED_SLA_MS);
        continue;
      }
      if (q[0].tokens <= dc) {
        const ev = q.shift();
        const waitMs = Math.max(0, nowMs - ev.arrivalMs);
        dc -= ev.tokens;
        stats[tid].waits.push(waitMs);
        stats[tid].servedCount += 1;
        stats[tid].servedTokens += ev.tokens;
        if (ev.arrivalMs >= 60_000 && ev.arrivalMs <= 240_000) {
          stats[tid].stormServedTokens += ev.tokens;
        }
        nowMs += ev.tokens / TOKENS_PER_MS;
        enqueueReady(nowMs);
        servedInTurn = true;
      } else {
        break;
      }
    }

    if (q.length === 0) {
      deficit.set(tid, 0);
      activeList.splice(rrPtr, 1);
      inActive.delete(tid);
    } else {
      deficit.set(tid, dc);
      rrPtr = (rrPtr + 1) % activeList.length;
    }

    // Safety advance if quantum was smaller than a giant packet (impossible here since min Q=12k, max=24k -> 2 rounds)
    if (!servedInTurn && activeList.length === 1) {
      continue;
    }
  }

  return summarize("OmniFuse v3.2 Weighted DRR", stats);
}

function summarize(policyName, stats) {
  const totalStormTok = Object.values(stats).reduce((a, s) => a + s.stormServedTokens, 0);
  const stormNormalized = {};
  const perTenant = {};
  let innocentShed = 0;
  let innocentTotal = 0;

  for (const t of TENANTS) {
    const s = stats[t.id];
    const sorted = [...s.waits].sort((a, b) => a - b);
    const totalReq = s.servedCount + s.shedCount;
    const shedPct = Number(((s.shedCount / totalReq) * 100).toFixed(1));
    const stormSharePct = totalStormTok ? Number(((s.stormServedTokens / totalStormTok) * 100).toFixed(1)) : 0;
    stormNormalized[t.id] = s.stormServedTokens / t.weight;

    if (!t.burstMode) {
      innocentShed += s.shedCount;
      innocentTotal += totalReq;
    }

    perTenant[t.id] = {
      tier: t.tier,
      weight: t.weight,
      idealWeightSharePct: Number(((t.weight / 9) * 100).toFixed(1)),
      totalRequests: totalReq,
      servedCount: s.servedCount,
      shedCount: s.shedCount,
      shedRatePct: shedPct,
      p50WaitMs: percentile(sorted, 50),
      p95WaitMs: percentile(sorted, 95),
      p99WaitMs: percentile(sorted, 99),
      stormThroughputSharePct: stormSharePct,
    };
  }

  return {
    policyName,
    stormJainFairnessIndex: computeJainFairness(stormNormalized),
    innocentTenantsShedRatePct: Number(((innocentShed / innocentTotal) * 100).toFixed(1)),
    perTenant,
  };
}

// Microbenchmark: 100,000 DRR enqueue+dequeue scheduling operations to prove O(1) amortized overhead
function runDrrCpuMicrobenchmark(ops = 100_000) {
  const heapBefore = process.memoryUsage().heapUsed;
  const queues = Array.from({ length: 16 }, () => []);
  const deficits = new Float64Array(16);
  const quanta = new Float64Array(16).fill(12000);
  for (let i = 0; i < 16; i += 1) quanta[i] = (i % 4 === 0 ? 4 : 2) * 12000;

  const t0 = performance.now();
  for (let i = 0; i < ops; i += 1) {
    queues[i & 15].push(11000 + (i % 5000));
  }
  let dequeued = 0;
  let ptr = 0;
  while (dequeued < ops) {
    const q = queues[ptr];
    if (q.length > 0) {
      deficits[ptr] += quanta[ptr];
      while (q.length > 0 && q[q.length - 1] <= deficits[ptr]) {
        deficits[ptr] -= q.pop();
        dequeued += 1;
      }
      if (q.length === 0) deficits[ptr] = 0;
    }
    ptr = (ptr + 1) & 15;
  }
  const elapsedMs = performance.now() - t0;
  const heapAfter = process.memoryUsage().heapUsed;
  return {
    operations: ops,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    throughputOpsPerSec: Math.round((ops / elapsedMs) * 1000),
    avgOverheadUsPerReq: Number(((elapsedMs * 1000) / ops).toFixed(3)),
    heapDeltaMB: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)),
  };
}

const workload = generateWorkload(20261210);
const fifoResult = simulateFifo(workload);
const drrResult = simulateWeightedDrr(workload);
const microbench = runDrrCpuMicrobenchmark(100_000);

console.log(
  JSON.stringify(
    {
      config: {
        simDurationSec: SIM_DURATION_MS / 1000,
        globalColdWriteItpm: COLD_WRITE_ITPM,
        baseQuantumTokens: BASE_QUANTUM_TOKENS,
        loadShedSlaMs: LOAD_SHED_SLA_MS,
        totalRequests: workload.length,
      },
      fifoResult,
      drrResult,
      microbench,
    },
    null,
    2
  )
);
