import fs from "node:fs";
import path from "node:path";

const DTYPE_BYTES = {
  F64: 8,
  F32: 4,
  F16: 2,
  BF16: 2,
  I64: 8,
  I32: 4,
  I16: 2,
  I8: 1,
  U8: 1,
  BOOL: 1,
};

function fp16ToFp32(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : (s ? -Infinity : Infinity);
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function bf16ToFp32(b) {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setUint32(0, b << 16, true);
  return view.getFloat32(0, true);
}

function extractLayerIndex(tensorName) {
  const m = tensorName.match(/(?:layers|blocks|h)\.(\d+)\./);
  return m ? Number(m[1]) : null;
}

export function inspectSafetensorsFile(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const lenBuf = Buffer.alloc(8);
    fs.readSync(fd, lenBuf, 0, 8, 0);
    const headerLen = Number(lenBuf.readBigUInt64LE(0));
    if (headerLen <= 0 || headerLen > 64 * 1024 * 1024) {
      throw new Error(`Invalid safetensors header length: ${headerLen}`);
    }
    const headerBuf = Buffer.alloc(headerLen);
    fs.readSync(fd, headerBuf, 0, headerLen, 8);
    const header = JSON.parse(headerBuf.toString("utf8"));

    const metadata = header.__metadata__ || {};
    const tensors = [];
    const layerIndices = new Set();
    let totalParams = 0;
    const dtypes = new Set();

    for (const [name, info] of Object.entries(header)) {
      if (name === "__metadata__") continue;
      const shape = info.shape || [];
      const params = shape.reduce((a, b) => a * b, 1);
      totalParams += params;
      dtypes.add(info.dtype);
      const layerIdx = extractLayerIndex(name);
      if (layerIdx !== null) layerIndices.add(layerIdx);
      tensors.push({
        name,
        dtype: info.dtype,
        shape,
        params,
        data_offsets: info.data_offsets,
      });
    }

    return {
      format: "safetensors",
      filePath,
      fileName: path.basename(filePath),
      fileSizeBytes: stat.size,
      headerLengthBytes: headerLen,
      tensorCount: tensors.length,
      totalParams,
      dtypes: [...dtypes],
      estimatedLayers: layerIndices.size > 0 ? Math.max(...layerIndices) + 1 : 0,
      metadata,
      sampleTensors: tensors.slice(0, 12),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectGgufFile(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.min(24, stat.size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    const magic = buf.subarray(0, 4).toString("ascii");
    if (magic !== "GGUF") {
      throw new Error(`Invalid GGUF magic header: ${magic}`);
    }
    const version = buf.readUInt32LE(4);
    const tensorCount = Number(buf.readBigUInt64LE(8));
    const kvCount = Number(buf.readBigUInt64LE(16));
    return {
      format: "gguf",
      filePath,
      fileName: path.basename(filePath),
      fileSizeBytes: stat.size,
      ggufVersion: version,
      tensorCount,
      kvMetadataCount: kvCount,
      note: "GGUF quantized checkpoints are supported for runtime Ollama/llama.cpp serving; convert to safetensors for direct weight merging.",
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readSafetensorsToFloat32Map(filePath) {
  const raw = fs.readFileSync(filePath);
  const headerLen = Number(raw.readBigUInt64LE(0));
  const header = JSON.parse(raw.subarray(8, 8 + headerLen).toString("utf8"));
  const dataStart = 8 + headerLen;
  const tensors = new Map();

  for (const [name, info] of Object.entries(header)) {
    if (name === "__metadata__") continue;
    const [startOff, endOff] = info.data_offsets;
    const slice = raw.subarray(dataStart + startOff, dataStart + endOff);
    const count = info.shape.reduce((a, b) => a * b, 1);
    const f32 = new Float32Array(count);

    if (info.dtype === "F32") {
      for (let i = 0; i < count; i++) f32[i] = slice.readFloatLE(i * 4);
    } else if (info.dtype === "F16") {
      for (let i = 0; i < count; i++) f32[i] = fp16ToFp32(slice.readUInt16LE(i * 2));
    } else if (info.dtype === "BF16") {
      for (let i = 0; i < count; i++) f32[i] = bf16ToFp32(slice.readUInt16LE(i * 2));
    } else {
      throw new Error(`Unsupported dtype ${info.dtype} in tensor ${name} (Node merger supports F32/F16/BF16; use python_engine for quantized tensors).`);
    }

    tensors.set(name, { dtype: info.dtype, shape: info.shape, data: f32 });
  }

  return { metadata: header.__metadata__ || {}, tensors };
}

export function writeSafetensorsFloat32(filePath, tensorEntries, metadata = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const headerObj = { __metadata__: metadata };
  const chunks = [];
  let offset = 0;

  for (const [name, entry] of tensorEntries) {
    const byteLen = entry.data.length * 4;
    const buf = Buffer.allocUnsafe(byteLen);
    for (let i = 0; i < entry.data.length; i++) {
      buf.writeFloatLE(entry.data[i], i * 4);
    }
    headerObj[name] = {
      dtype: "F32",
      shape: entry.shape,
      data_offsets: [offset, offset + byteLen],
    };
    chunks.push(buf);
    offset += byteLen;
  }

  const headerBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);

  const full = Buffer.concat([lenBuf, headerBuf, ...chunks]);
  fs.writeFileSync(filePath, full);
  return { filePath, sizeBytes: full.length, tensorCount: tensorEntries.size };
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function norm(a) {
  return Math.sqrt(dot(a, a));
}

function cosineSimilarity(a, b) {
  const denom = norm(a) * norm(b);
  return denom > 1e-12 ? dot(a, b) / denom : 0;
}

function slerpArrays(a, b, alpha) {
  const na = norm(a);
  const nb = norm(b);
  const out = new Float32Array(a.length);
  if (na < 1e-12 || nb < 1e-12) {
    for (let i = 0; i < a.length; i++) out[i] = (1 - alpha) * a[i] + alpha * b[i];
    return out;
  }
  const cosVal = Math.max(-1, Math.min(1, dot(a, b) / (na * nb)));
  if (Math.abs(cosVal) > 0.9995) {
    for (let i = 0; i < a.length; i++) out[i] = (1 - alpha) * a[i] + alpha * b[i];
    return out;
  }
  const omega = Math.acos(cosVal);
  const sinOmega = Math.sin(omega);
  const wA = Math.sin((1 - alpha) * omega) / sinOmega;
  const wB = Math.sin(alpha * omega) / sinOmega;
  const targetNorm = (1 - alpha) * na + alpha * nb;

  for (let i = 0; i < a.length; i++) {
    out[i] = targetNorm * (wA * (a[i] / na) + wB * (b[i] / nb));
  }
  return out;
}

function tiesArrays(a, b, alpha, density = 0.65, scaleMultiplier = 1.0) {
  const n = a.length;
  const out = new Float32Array(n);
  const absA = Array.from(a, Math.abs).sort((x, y) => x - y);
  const absB = Array.from(b, Math.abs).sort((x, y) => x - y);
  const cutIdx = Math.min(n - 1, Math.max(0, Math.floor(n * (1 - density))));
  const threshA = absA[cutIdx];
  const threshB = absB[cutIdx];

  let conflicts = 0;
  let kept = 0;

  for (let i = 0; i < n; i++) {
    const va = Math.abs(a[i]) >= threshA ? a[i] : 0;
    const vb = Math.abs(b[i]) >= threshB ? b[i] : 0;
    if (va === 0 && vb === 0) {
      out[i] = 0;
      continue;
    }
    kept++;
    const weightedSum = (1 - alpha) * va + alpha * vb;
    const electedSign = weightedSum >= 0 ? 1 : -1;
    if (va !== 0 && vb !== 0 && Math.sign(va) !== Math.sign(vb)) {
      conflicts++;
    }
    let acc = 0;
    let wAcc = 0;
    if (va !== 0 && Math.sign(va) === electedSign) {
      acc += (1 - alpha) * va;
      wAcc += 1 - alpha;
    }
    if (vb !== 0 && Math.sign(vb) === electedSign) {
      acc += alpha * vb;
      wAcc += alpha;
    }
    out[i] = wAcc > 0 ? (acc / wAcc) * scaleMultiplier : 0;
  }

  return {
    merged: out,
    signConflictRate: kept > 0 ? conflicts / kept : 0,
    effectiveSparsity: 1 - kept / n,
  };
}

/**
 * Plan monotonic layer alignment when Model A and Model B have different layer depths.
 * Uses CKA-inspired cosine similarity + Dynamic Time Warping (DTW) monotonic matching,
 * returning each target layer -> list of source layers and the sqrt(k) rescaling factor.
 */
export function planAsymmetricLayerAlignment(layersA, layersB, layerNormVectorsA, layerNormVectorsB) {
  const cost = Array.from({ length: layersA }, (_, i) =>
    Array.from({ length: layersB }, (_, j) => {
      const va = layerNormVectorsA?.[i];
      const vb = layerNormVectorsB?.[j];
      if (va && vb && va.length === vb.length) {
        return 1 - Math.max(-1, Math.min(1, cosineSimilarity(va, vb)));
      }
      const posA = layersA > 1 ? i / (layersA - 1) : 0;
      const posB = layersB > 1 ? j / (layersB - 1) : 0;
      return Math.abs(posA - posB);
    })
  );

  const dp = Array.from({ length: layersA }, () => Array(layersB).fill(Infinity));
  const back = Array.from({ length: layersA }, () => Array(layersB).fill(null));
  dp[0][0] = cost[0][0];

  for (let i = 0; i < layersA; i++) {
    for (let j = 0; j < layersB; j++) {
      if (i === 0 && j === 0) continue;
      const candidates = [];
      if (i > 0 && j > 0) candidates.push([dp[i - 1][j - 1], [i - 1, j - 1]]);
      if (i > 0) candidates.push([dp[i - 1][j], [i - 1, j]]);
      if (j > 0) candidates.push([dp[i][j - 1], [i, j - 1]]);
      candidates.sort((x, y) => x[0] - y[0]);
      dp[i][j] = cost[i][j] + candidates[0][0];
      back[i][j] = candidates[0][1];
    }
  }

  const pathPairs = [];
  let ci = layersA - 1;
  let cj = layersB - 1;
  while (ci !== null && cj !== null) {
    pathPairs.push([ci, cj]);
    const prev = back[ci][cj];
    if (!prev) break;
    [ci, cj] = prev;
  }
  pathPairs.reverse();

  const mapping = Array.from({ length: layersA }, (_, idx) => ({
    targetLayer: idx,
    sourceLayersB: [],
    sqrtKRescale: 1.0,
  }));

  for (const [aIdx, bIdx] of pathPairs) {
    if (!mapping[aIdx].sourceLayersB.includes(bIdx)) {
      mapping[aIdx].sourceLayersB.push(bIdx);
    }
  }

  for (const entry of mapping) {
    const k = Math.max(1, entry.sourceLayersB.length);
    entry.sqrtKRescale = Number((1 / Math.sqrt(k)).toFixed(4));
  }

  return {
    asymmetric: layersA !== layersB,
    layersA,
    layersB,
    totalDtwCost: Number(dp[layersA - 1][layersB - 1].toFixed(4)),
    mapping,
  };
}

export function analyzeWeightCompatibility(filePathA, filePathB) {
  const infoA = inspectSafetensorsFile(filePathA);
  const infoB = inspectSafetensorsFile(filePathB);
  const namesA = new Set(infoA.sampleTensors.map((t) => t.name));
  const rawA = readSafetensorsToFloat32Map(filePathA);
  const rawB = readSafetensorsToFloat32Map(filePathB);

  let exactMatches = 0;
  let shapeMismatches = 0;
  for (const [name, tA] of rawA.tensors) {
    const tB = rawB.tensors.get(name);
    if (!tB) continue;
    if (JSON.stringify(tA.shape) === JSON.stringify(tB.shape)) {
      exactMatches++;
    } else {
      shapeMismatches++;
    }
  }

  const symmetric = infoA.estimatedLayers === infoB.estimatedLayers && shapeMismatches === 0;
  const alignment =
    infoA.estimatedLayers > 0 && infoB.estimatedLayers > 0
      ? planAsymmetricLayerAlignment(infoA.estimatedLayers, infoB.estimatedLayers)
      : null;

  return {
    modelA: infoA,
    modelB: infoB,
    exactTensorMatches: exactMatches,
    shapeMismatches,
    symmetric,
    recommendedStrategy: symmetric
      ? "SLERP (for closely aligned domains) or TIES (for distinct specialist domains)"
      : "Asymmetric CKA-DTW Layer Alignment + sqrt(k) Rescaled TIES",
    alignmentPlan: alignment,
    sampleOverlapCount: namesA.size,
  };
}

export function mergeSafetensorsWeights({
  filePathA,
  filePathB,
  outputPath,
  method = "ties",
  alpha = 0.5,
  density = 0.65,
  enableSqrtK = true,
}) {
  const loadedA = readSafetensorsToFloat32Map(filePathA);
  const loadedB = readSafetensorsToFloat32Map(filePathB);

  const infoA = inspectSafetensorsFile(filePathA);
  const infoB = inspectSafetensorsFile(filePathB);

  const alignment =
    infoA.estimatedLayers > 0 && infoB.estimatedLayers > 0
      ? planAsymmetricLayerAlignment(infoA.estimatedLayers, infoB.estimatedLayers)
      : null;

  const mergedMap = new Map();
  const layerTelemetry = [];
  let totalCosine = 0;
  let totalSignConflict = 0;
  let mergedCount = 0;

  for (const [name, tensorA] of loadedA.tensors) {
    const layerIdx = extractLayerIndex(name);
    let tensorBData = null;
    let rescale = 1.0;

    if (loadedB.tensors.has(name)) {
      const candidateB = loadedB.tensors.get(name);
      if (JSON.stringify(candidateB.shape) === JSON.stringify(tensorA.shape)) {
        tensorBData = candidateB.data;
      }
    }

    if (!tensorBData && layerIdx !== null && alignment && alignment.mapping[layerIdx]) {
      const plan = alignment.mapping[layerIdx];
      const matchedArrays = [];
      for (const bLayerIdx of plan.sourceLayersB) {
        const bName = name.replace(
          new RegExp(`(layers|blocks|h)\\.${layerIdx}\\.`),
          `$1.${bLayerIdx}.`
        );
        const candidateB = loadedB.tensors.get(bName);
        if (candidateB && JSON.stringify(candidateB.shape) === JSON.stringify(tensorA.shape)) {
          matchedArrays.push(candidateB.data);
        }
      }
      if (matchedArrays.length > 0) {
        const avg = new Float32Array(tensorA.data.length);
        for (const arr of matchedArrays) {
          for (let i = 0; i < avg.length; i++) avg[i] += arr[i] / matchedArrays.length;
        }
        tensorBData = avg;
        if (enableSqrtK && matchedArrays.length > 1) {
          rescale = 1 / Math.sqrt(matchedArrays.length);
        }
      }
    }

    if (!tensorBData) {
      mergedMap.set(name, { shape: tensorA.shape, data: new Float32Array(tensorA.data) });
      layerTelemetry.push({
        tensor: name,
        status: "kept_model_a_only",
        shape: tensorA.shape,
        cosineAB: null,
        signConflictRate: 0,
      });
      continue;
    }

    const cosAB = cosineSimilarity(tensorA.data, tensorBData);
    let mergedData;
    let signConflictRate = 0;

    if (method === "slerp") {
      mergedData = slerpArrays(tensorA.data, tensorBData, alpha);
    } else if (method === "dare_ties") {
      // Deterministic DARE-TIES: slight magnitude rescale before TIES sign election
      const dareScale = 1 / Math.max(0.25, density);
      const res = tiesArrays(tensorA.data, tensorBData, alpha, density, rescale * Math.min(1.25, Math.sqrt(dareScale)));
      mergedData = res.merged;
      signConflictRate = res.signConflictRate;
    } else {
      const res = tiesArrays(tensorA.data, tensorBData, alpha, density, rescale);
      mergedData = res.merged;
      signConflictRate = res.signConflictRate;
    }

    mergedMap.set(name, { shape: tensorA.shape, data: mergedData });
    totalCosine += cosAB;
    totalSignConflict += signConflictRate;
    mergedCount++;

    layerTelemetry.push({
      tensor: name,
      status: rescale !== 1.0 ? `merged_asymmetric_sqrtk(${rescale.toFixed(3)})` : "merged",
      shape: tensorA.shape,
      cosineAB: Number(cosAB.toFixed(4)),
      signConflictRate: Number((signConflictRate * 100).toFixed(2)),
      normA: Number(norm(tensorA.data).toFixed(4)),
      normB: Number(norm(tensorBData).toFixed(4)),
      normMerged: Number(norm(mergedData).toFixed(4)),
    });
  }

  const saved = writeSafetensorsFloat32(outputPath, mergedMap, {
    omnifuse_version: "1.0.0",
    fusion_method: method,
    alpha: String(alpha),
    density: String(density),
    source_a: path.basename(filePathA),
    source_b: path.basename(filePathB),
    asymmetric_dtw: String(Boolean(alignment?.asymmetric)),
    created_at: new Date().toISOString(),
  });

  return {
    outputFile: saved.filePath,
    outputSizeBytes: saved.sizeBytes,
    method,
    alpha,
    density,
    mergedTensorCount: mergedCount,
    totalTensorCount: mergedMap.size,
    avgCosineSimilarity: mergedCount > 0 ? Number((totalCosine / mergedCount).toFixed(4)) : 0,
    avgSignConflictPct: mergedCount > 0 ? Number(((totalSignConflict / mergedCount) * 100).toFixed(2)) : 0,
    alignment,
    telemetry: layerTelemetry,
  };
}

export function generateDemoSafetensorsPair(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });

  const makePseudoWeights = (size, seed, bias) => {
    const arr = new Float32Array(size);
    let state = seed >>> 0;
    for (let i = 0; i < size; i++) {
      state = (1664525 * state + 1013904223) >>> 0;
      const u = state / 0xffffffff - 0.5;
      arr[i] = Number((u * 0.45 + bias).toFixed(6));
    }
    return arr;
  };

  // Model A: 4 transformer blocks, hidden=32 (Reasoning specialist)
  const tensorsA = new Map();
  tensorsA.set("model.embed_tokens.weight", { shape: [32, 32], data: makePseudoWeights(1024, 101, 0.02) });
  for (let l = 0; l < 4; l++) {
    tensorsA.set(`model.layers.${l}.self_attn.q_proj.weight`, { shape: [32, 32], data: makePseudoWeights(1024, 200 + l * 17, 0.03) });
    tensorsA.set(`model.layers.${l}.mlp.down_proj.weight`, { shape: [32, 32], data: makePseudoWeights(1024, 300 + l * 19, -0.02) });
  }
  tensorsA.set("lm_head.weight", { shape: [32, 32], data: makePseudoWeights(1024, 999, 0.01) });

  // Model B: 6 transformer blocks, hidden=32 (Asymmetric Coding specialist to demonstrate CKA-DTW + sqrt(k)!)
  const tensorsB = new Map();
  tensorsB.set("model.embed_tokens.weight", { shape: [32, 32], data: makePseudoWeights(1024, 109, 0.015) });
  for (let l = 0; l < 6; l++) {
    tensorsB.set(`model.layers.${l}.self_attn.q_proj.weight`, { shape: [32, 32], data: makePseudoWeights(1024, 500 + l * 23, 0.01) });
    tensorsB.set(`model.layers.${l}.mlp.down_proj.weight`, { shape: [32, 32], data: makePseudoWeights(1024, 600 + l * 29, 0.025) });
  }
  tensorsB.set("lm_head.weight", { shape: [32, 32], data: makePseudoWeights(1024, 998, 0.012) });

  const pathA = path.join(targetDir, "sample_reasoner_4L.safetensors");
  const pathB = path.join(targetDir, "sample_coder_6L.safetensors");

  writeSafetensorsFloat32(pathA, tensorsA, { architecture: "omnifuse_demo_transformer", role: "reasoning", layers: "4" });
  writeSafetensorsFloat32(pathB, tensorsB, { architecture: "omnifuse_demo_transformer", role: "coding", layers: "6" });

  return {
    modelA: inspectSafetensorsFile(pathA),
    modelB: inspectSafetensorsFile(pathB),
  };
}
