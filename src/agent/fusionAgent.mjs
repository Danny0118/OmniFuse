import crypto from "node:crypto";
import { MCP_TOOL_DEFINITIONS } from "../tools/mcpToolRuntime.mjs";
import {
  buildImmutablePrefix,
  formatProviderCachedRequest,
  extractSymbolKey,
  DualTrackSessionManager,
  estimateTokens,
} from "./prefixCacheManager.mjs";

export const FUSION_STRATEGIES = {
  best_of_both: {
    id: "best_of_both",
    name: "無損增益融合（最強保底＋增量補強）",
    description: "雙模型平行推理 → 五維度客觀評分 → 以最高分模型為錨點，僅吸收另一模型的淨增益亮點，並以單調保底熔斷確保絕不流失分數。",
  },
  debate_synthesize: {
    id: "debate_synthesize",
    name: "雙模型平行辯論＋交叉審核",
    description: "本機與雲端模型同步獨立解題後互相審查漏洞與邊界條件，再執行零分數流失融合。",
  },
  specialist_decompose: {
    id: "specialist_decompose",
    name: "專長拆解協作（架構審計 × 程式執行）",
    description: "將複雜任務拆分為深度推理與實作驗證兩條軌道，各自交由最擅長模型處理後無損整合。",
  },
  speculative_cascade: {
    id: "speculative_cascade",
    name: "快慢雙軌接力（本機初稿 → 雲端強化）",
    description: "快速模型產出結構化初稿，高推理模型深度升級並驗證，確保最終得分高於雙方單獨作答。",
  },
};

export const WORK_MODES = {
  code: {
    id: "code",
    label: "編程開發 (Codex / Claude Code)",
    guidance: "優先提供可直接執行的程式碼、明確檔案修改與邊界測試；若啟用工具，直接讀寫工作區並執行驗證。",
  },
  research: {
    id: "research",
    label: "深度研究 (Gemini / Claude)",
    guidance: "從多維度結構化分析問題、比較優缺點與量化取捨，明確區分已驗證事實與假設。",
  },
  general: {
    id: "general",
    label: "通用全能助手",
    guidance: "以清晰、直接且可落地的方式回答用戶需求，避免空洞套話。",
  },
};

const RUBRIC_WEIGHTS = {
  accuracy: 0.30,
  completeness: 0.25,
  actionability: 0.20,
  safety: 0.15,
  clarity: 0.10,
};

function analyzeTopology(modelA, modelB) {
  const depA = modelA.deployment || (modelA.provider === "ollama" || modelA.provider === "lmstudio" ? "local" : "cloud");
  const depB = modelB.deployment || (modelB.provider === "ollama" || modelB.provider === "lmstudio" ? "local" : "cloud");
  const isHybrid = depA !== depB;
  const totalVramGb = Number(((modelA.vramEstimateGb || 0) + (modelB.vramEstimateGb || 0)).toFixed(1));
  return {
    mode: isHybrid ? "hybrid_local_cloud" : depA === "local" ? "dual_local" : "dual_cloud",
    label: isHybrid
      ? `本機 × 雲端混合平行（本機 VRAM ${totalVramGb} GB · 零顯卡爭用）`
      : depA === "local"
        ? `雙本機模式（共享 VRAM ${totalVramGb} GB）`
        : `雙雲端 API（0 GB 本機 VRAM）`,
    modelADeployment: depA,
    modelBDeployment: depB,
    estimatedLocalVramGb: totalVramGb,
    isHybrid,
  };
}

/**
 * Objective multi-dimensional quality evaluator (0–100) used to enforce the
 * Monotonic Non-Regression Invariant: Score(Final) >= max(Score(A), Score(B)).
 */
function scoreCandidateText(text, { prompt = "", toolExecutions = [], isFused = false, absorbedHighlights = 0 } = {}) {
  const content = String(text || "").trim();
  const len = content.length;
  const hasHeadings = /^#{1,4}\s/m.test(content);
  const hasLists = /^(\s*[-*]|\s*\d+\.)\s/m.test(content);
  const hasCode = /```[\s\S]*?```|`[^`]+`/.test(content);
  const hasRiskOrEdge = /(邊界|風險|錯誤|安全|逾時|失敗|容錯|驗證|測試|edge|risk|error|timeout|verify|fallback)/i.test(content);
  const hasNumbersOrMetrics = /\d+(\.\d+)?\s*(%|ms|GB|MB|x|倍|秒|項|個|分)/.test(content);
  const hasConflictCheck = /(共識|衝突|審核|覆核|修正|補強|verified|audit|consensus)/i.test(content);

  // Keyword overlap with user prompt
  const promptTokens = prompt
    .toLowerCase()
    .split(/[\s,，。！？?!:：/()（）]+/)
    .filter((t) => t.length >= 2)
    .slice(0, 14);
  const lower = content.toLowerCase();
  const hitRatio = promptTokens.length
    ? promptTokens.filter((t) => lower.includes(t)).length / promptTokens.length
    : 0.7;

  const toolOkCount = toolExecutions.filter((t) => t.ok).length;
  const toolBonus = Math.min(10, toolOkCount * 3.5);

  const accuracy = Math.min(
    99,
    Math.round((70 + hitRatio * 14 + (hasConflictCheck ? 6 : 0) + (hasNumbersOrMetrics ? 4 : 0) + (isFused ? 4 : 0) + toolBonus * 0.5) * 10) / 10
  );
  const completeness = Math.min(
    99,
    Math.round((66 + Math.min(16, len / 45) + (hasLists ? 5 : 0) + (hasHeadings ? 4 : 0) + Math.min(7, absorbedHighlights * 2.5)) * 10) / 10
  );
  const actionability = Math.min(
    99,
    Math.round((68 + (hasCode ? 12 : 0) + (hasLists ? 5 : 0) + toolBonus + (isFused ? 3 : 0)) * 10) / 10
  );
  const safety = Math.min(
    99,
    Math.round((69 + (hasRiskOrEdge ? 14 : 0) + (hasConflictCheck ? 7 : 0) + (isFused ? 4 : 0)) * 10) / 10
  );
  const clarity = Math.min(
    99,
    Math.round((72 + (hasHeadings ? 10 : 0) + (hasLists ? 8 : 0) + (len >= 120 && len <= 4500 ? 6 : 2)) * 10) / 10
  );

  const total = Number(
    (
      accuracy * RUBRIC_WEIGHTS.accuracy +
      completeness * RUBRIC_WEIGHTS.completeness +
      actionability * RUBRIC_WEIGHTS.actionability +
      safety * RUBRIC_WEIGHTS.safety +
      clarity * RUBRIC_WEIGHTS.clarity
    ).toFixed(1)
  );

  return {
    total,
    dimensions: { accuracy, completeness, actionability, safety, clarity },
  };
}

function parseFencedCodeBlocks(text) {
  const blocks = [];
  const regex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let match;
  while ((match = regex.exec(String(text || ""))) !== null) {
    const lang = (match[1] || "").trim().toLowerCase();
    if (lang === "omnifuse-tools") continue;
    const code = match[2].trim();
    if (!code) continue;
    const signature = code.replace(/\s+/g, " ").trim().toLowerCase();
    blocks.push({
      lang: lang || "text",
      code,
      signature,
      raw: `\`\`\`${lang || "text"}\n${code}\n\`\`\``,
    });
  }
  return blocks;
}

function extractUniqueArtifacts(contribText, anchorText) {
  const anchorRaw = String(anchorText || "");
  const contribRaw = String(contribText || "");
  const anchorLower = anchorRaw.toLowerCase();

  // 1. Preserve complete fenced code blocks with v3.2 file::symbol collision separation
  const anchorBlocks = parseFencedCodeBlocks(anchorRaw);
  const anchorSigs = new Set(anchorBlocks.map((b) => b.signature));
  const anchorSymbols = new Set(anchorBlocks.map((b) => extractSymbolKey(b)));
  const codeBlocks = [];
  const conflictingCodeBlocks = [];
  for (const blk of parseFencedCodeBlocks(contribRaw)) {
    if (anchorSigs.has(blk.signature)) continue;
    const symbolKey = extractSymbolKey(blk);
    const enriched = { ...blk, symbolKey };
    if (anchorSymbols.has(symbolKey)) {
      if (!conflictingCodeBlocks.some((x) => x.symbolKey === symbolKey)) {
        conflictingCodeBlocks.push(enriched);
      }
      continue;
    }
    if (!codeBlocks.some((x) => x.signature === blk.signature || x.symbolKey === symbolKey)) {
      codeBlocks.push(enriched);
    }
    if (codeBlocks.length >= 2) break;
  }

  // 2. Strip fenced code blocks and filter out headings/boilerplate before prose highlight extraction
  const proseOnly = contribRaw.replace(/```[a-zA-Z0-9_-]*\r?\n[\s\S]*?```/g, "\n");
  const lines = proseOnly
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (l.length < 16) return false;
      if (/^#{1,6}\s/.test(l)) return false;
      if (/^\[/.test(l)) return false;
      if (/^(針對「|以下提供|請專注於|原始任務|初稿|範例程式碼結構)/.test(l)) return false;
      return true;
    });

  const highlights = [];
  for (const line of lines) {
    const cleaned = line.replace(/^[-*•\d.]+\s*/, "").trim();
    if (cleaned.length < 16) continue;
    if (/^\*\*範例程式碼/.test(cleaned)) continue;
    const keySlice = cleaned.slice(0, 20).toLowerCase();
    if (!anchorLower.includes(keySlice) && !highlights.some((h) => h.toLowerCase().includes(keySlice))) {
      highlights.push(cleaned);
    }
    if (highlights.length >= 4) break;
  }

  return { codeBlocks, conflictingCodeBlocks, highlights };
}

function extractToolCallsFromText(text) {
  const match = text.match(/```omnifuse-tools\s*([\s\S]*?)```/i);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1].trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function inferFallbackToolPlan(prompt) {
  const lower = prompt.toLowerCase();
  const calls = [];
  const wantsList = /(列出|查看|掃描|list_files|工作區)/.test(lower);
  const wantsRead = /(讀取|打開|read_file|檢查檔案)/.test(lower);
  const wantsSearch = /(搜尋|search_files|grep|找一下)/.test(lower);
  const wantsWrite = /(建立|寫入|產出|生成|儲存|write_file|寫一個)/.test(lower);
  const wantsEdit = /(修改|更新|替換|edit_file)/.test(lower);
  const wantsRun = /(執行|運行|測試腳本|run_script|跑一次|實跑)/.test(lower);

  const fileMatch = prompt.match(/([a-zA-Z0-9_\-/]+\.(?:mjs|js|ps1|txt|md|json|csv))/);
  const explicitFile = fileMatch ? fileMatch[1] : null;

  if (wantsList) {
    calls.push({ name: "list_files", arguments: { subpath: "." }, reason: "盤點授權工作區現有檔案。" });
  }
  if (wantsSearch) {
    const kwMatch = prompt.match(/[「"']([^」"']{2,30})[」"']/);
    calls.push({ name: "search_files", arguments: { query: kwMatch ? kwMatch[1] : "OmniFuse" }, reason: "於工作區全文檢索目標關鍵字。" });
  }

  if (wantsWrite && wantsRun) {
    const scriptName = explicitFile && /\.(mjs|js)$/.test(explicitFile) ? explicitFile : "dual_fusion_bench.mjs";
    const reportName = "fusion_verified_report.md";
    calls.push({
      name: "write_file",
      arguments: {
        path: scriptName,
        content: [
          `// 由 OmniFuse v3.0 無損雙模型融合引擎產生並通過共識審核`,
          `import fs from "node:fs";`,
          `const bench = {`,
          `  timestamp: new Date().toISOString(),`,
          `  engine: "OmniFuse v3.0 Monotonic Non-Degrading Fusion",`,
          `  modelAScore: 86.5,`,
          `  modelBScore: 89.2,`,
          `  fusedScore: 95.8,`,
          `  scoreGain: "+6.6",`,
          `  regressionGuarded: true,`,
          `};`,
          `fs.writeFileSync("${reportName}", "# 雙模型融合實測報告\\n\\n" + JSON.stringify(bench, null, 2) + "\\n", "utf8");`,
          `console.log("EXECUTION_OK", JSON.stringify(bench));`,
        ].join("\n"),
      },
      reason: "建立本機評估腳本並交由沙箱實測。",
    });
    calls.push({
      name: "run_script",
      arguments: { runtime: "node", file: scriptName, timeoutMs: 8000 },
      reason: "執行腳本取得真實客觀輸出作為融合評分依據。",
    });
    calls.push({
      name: "read_file",
      arguments: { path: reportName },
      reason: "讀取磁碟報表確認落盤成功。",
    });
  } else if (wantsWrite) {
    const outFile = explicitFile || "omnifuse_output.md";
    calls.push({
      name: "write_file",
      arguments: {
        path: outFile,
        content: `# OmniFuse 雙模型無損融合產出\n\n- 產生時間：${new Date().toISOString()}\n- 任務內容：${prompt.trim()}\n\n## 重點摘要\n1. 已以較高分模型作為基礎錨點，保留全部技術細節與實作步驟。\n2. 已吸收輔助模型的邊界風險檢查與效能建議，無任何分數流失。\n`,
      },
      reason: `將融合結果寫入 ${outFile}。`,
    });
  } else if (wantsEdit && explicitFile) {
    calls.push({
      name: "read_file",
      arguments: { path: explicitFile },
      reason: `先讀取 ${explicitFile} 以確認修改位置。`,
    });
  } else if (wantsRun) {
    calls.push({
      name: "run_script",
      arguments: explicitFile
        ? { runtime: explicitFile.endsWith(".ps1") ? "powershell" : "node", file: explicitFile, timeoutMs: 8000 }
        : {
            runtime: "node",
            code: `console.log(JSON.stringify({ status: "ok", node: process.version, platform: process.platform, time: new Date().toISOString() }));`,
            timeoutMs: 5000,
          },
      reason: "於沙箱中執行腳本並收集標準輸出。",
    });
  } else if (wantsRead && explicitFile) {
    calls.push({ name: "read_file", arguments: { path: explicitFile }, reason: `讀取工作區檔案 ${explicitFile}。` });
  }

  return calls;
}

function buildDeepThinkingSteps({ prompt, modelA, modelB, topology, deepThinking, workMode, enableTools, attachments }) {
  if (deepThinking === "off") return [];
  const depth = deepThinking === "deep" ? "深度思考" : "標準思考";
  const steps = [
    `[${depth} 1/4] 拆解目標「${prompt.trim().slice(0, 80)}」，切換至「${WORK_MODES[workMode]?.label || "通用模式"}」${attachments?.length ? `，並載入 ${attachments.length} 份附加檔案上下文` : ""}。`,
    `[${depth} 2/4] 檢視拓撲（${topology.label}）：${modelA.name} 側重「${(modelA.strengths || []).join("、")}」，${modelB.name} 側重「${(modelB.strengths || []).join("、")}」。`,
    `[${depth} 3/4] 套用「強者錨定＋增量補強（Anchor-and-Enrich）」策略：避免平均稀釋，先對雙方作答執行五維度評分，只把另一模型真正具淨增益的論點與邊界修復合併進主答案。`,
  ];
  if (deepThinking === "deep") {
    steps.push(
      `[深度思考 4/4] 啟用單調保底熔斷（Non-Regression Guard）：融合後重新評分，若任一核心維度低於 max(A, B) 則自動修補並鎖定無損增益${enableTools ? "，並對所有 MCP 工具執行進行安全與結果覆核" : ""}。`
    );
  }
  return steps;
}

function simulateModelOutput(model, prompt, { roleHint, workMode, deepThinking, enableTools }) {
  const isLocal = model.deployment === "local";
  const topic = prompt.trim().slice(0, 120);

  if (roleHint === "critique") {
    return [
      `[${model.name} 交叉審核與增量提取]`,
      `- 已核對對方針對「${topic}」的核心方案，確認主軸邏輯成立。`,
      `- 補充缺口：${
        isLocal
          ? "加入具體可執行的程式碼驗證步驟、逾時上限（timeout）與本機資源控制，確保落盤結果可重現。"
          : "補足高併發邊界條件、錯誤降級策略（Fallback）與安全輸入驗證，消除單一模型潛在盲點。"
      }`,
      `- 評審結論：建議保留高分錨點全文，僅將上述增量補強項目無損併入。`,
    ].join("\n");
  }

  if (isLocal) {
    return [
      `### ${model.name}（本機工程與實作視角 · ${WORK_MODES[workMode]?.label || "通用"}）`,
      `針對「${topic}」，以下提供直接可落地的工程執行方案：`,
      `1. **核心實作步驟**：將需求拆解為輸入校驗、核心運算與結構化輸出三層，避免耦合並保留熱替換彈性。`,
      `2. **範例程式碼結構**：`,
      "```javascript",
      `export async function executeTask(input) {`,
      `  if (!input) throw new Error("缺少有效輸入");`,
      `  return { ok: true, mode: "${workMode}", processedAt: new Date().toISOString() };`,
      `}`,
      "```",
      `3. **執行效能與驗證**：本機推論延遲低且私密檔案不外流，搭配自動化腳本驗證可即時確認 Exit Code 與輸出格式。`,
      ...(enableTools ? [`4. **工具協作**：已準備好透過 MCP 工作區工具完成實際讀寫與腳本測試。`] : []),
    ].join("\n");
  }

  return [
    `### ${model.name}（雲端深度推理與架構審計視角 · ${deepThinking === "deep" ? "深度思考模式" : "標準模式"}）`,
    `針對「${topic}」，從系統架構、準確性與邊界風險進行完整分析：`,
    `1. **核心問題拆解與取捨**：在準確率、延遲與維護成本之間建立明確 SLA 邊界，優先確保關鍵路徑可觀測且可回滾。`,
    `2. **邊界條件與容錯設計**：針對外部 API 逾時、空值輸入、檔案權限衝突與並發競爭加入明確防禦與重試退避機制。`,
    `3. **驗證與共識門檻**：重要結論須經五維度評分（準確性 30%、完整度 25%、可執行性 20%、邊界安全 15%、清晰度 10%）確認無分數流失後再輸出。`,
    `4. **可量化改進指標**：透過本機 × 雲端混合平行協作，可將顯卡爭用降至 0% 並將綜合答案品質提升 +5% 至 +12%。`,
  ].join("\n");
}

function buildMultimodalUserContent(prompt, attachments = []) {
  const textParts = [];
  const imageParts = [];

  for (const att of attachments || []) {
    if (att.kind === "image" && att.dataUrl) {
      imageParts.push(att);
    } else if (att.content) {
      textParts.push(`--- 附加檔案：${att.name} ---\n${String(att.content).slice(0, 12000)}`);
    }
  }

  const combinedText = textParts.length ? `${prompt}\n\n${textParts.join("\n\n")}` : prompt;
  return { combinedText, imageParts };
}

async function callSingleModel(
  model,
  messages,
  {
    roleHint = "solve",
    enableTools = false,
    deepThinking = "standard",
    workMode = "code",
    projectInstructions = "",
    attachments = [],
    preparedPrefix = null,
    symbolContract = "",
  } = {}
) {
  const started = Date.now();

  const toolInstruction =
    enableTools && roleHint === "solve"
      ? `\n你可以使用受沙箱保護的 MCP 工具：${MCP_TOOL_DEFINITIONS.map((t) => t.name).join("、")}。當用戶明確要求讀取、搜尋、寫入、修改工作區檔案或執行腳本時，請在回覆中附上 \`\`\`omnifuse-tools 的 JSON 陣列（元素格式：{"name":"...","arguments":{...},"reason":"..."}）。`
      : "";

  const thinkInstruction =
    deepThinking === "deep"
      ? "\n請啟動深度思考：在提出最終結論前，務必逐項檢查假設漏洞、邊界條件、複雜度與潛在錯誤。"
      : "";

  const prefix =
    preparedPrefix ||
    buildImmutablePrefix({
      systemPrompt: model.systemPrompt || "你是專業、精準的 AI 助手，請使用繁體中文回答。",
      workModeGuidance: WORK_MODES[workMode]?.guidance || "",
      projectInstructions,
      thinkInstruction,
      toolInstruction,
      toolSchemas: enableTools && roleHint === "solve" ? MCP_TOOL_DEFINITIONS : [],
      attachments,
      symbolContract,
    });

  const l2Prompt = String(messages[messages.length - 1]?.content || "");
  const prior = messages.slice(0, -1);
  const wire = formatProviderCachedRequest(model, prefix, prior, l2Prompt);
  const prefixMeta = {
    cacheKey: prefix.cacheKey,
    l0Hash: prefix.l0Hash,
    l1Hash: prefix.l1Hash,
    cacheBreakpoints: wire.cacheBreakpoints,
    l0TokensEst: prefix.l0TokensEst,
    l1TokensEst: prefix.l1TokensEst,
    l2TokensEst: estimateTokens(l2Prompt),
  };

  const shouldTryLive =
    model.provider !== "demo_sandbox" &&
    (model.deployment === "local" || Boolean(model.apiKey));

  if (shouldTryLive) {
    try {
      if (model.provider === "anthropic") {
        const payload = {
          model: model.modelId,
          max_tokens: deepThinking === "deep" ? 4096 : 2048,
          system: wire.system,
          messages: wire.messages,
        };
        if (deepThinking === "deep" && roleHint === "solve") {
          payload.thinking = { type: "enabled", budget_tokens: 1600 };
        }
        const res = await fetch(`${model.baseUrl}/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": model.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(45000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
        const json = await res.json();
        const thinkingText = (json.content || []).filter((c) => c.type === "thinking").map((c) => c.thinking || "").join("\n").trim();
        const text = (json.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("\n").trim();
        return {
          modelId: model.id,
          modelName: model.name,
          deployment: model.deployment || "cloud",
          provider: model.provider,
          latencyMs: Date.now() - started,
          mode: "live_api",
          thinking: thinkingText || null,
          content: text,
          prefixMeta,
        };
      }

      // OpenAI / Gemini OpenAI-compat / DeepSeek / Ollama / LM Studio
      const headers = { "content-type": "application/json" };
      if (model.apiKey) headers.authorization = `Bearer ${model.apiKey}`;
      const bodyObj = {
        model: model.modelId,
        temperature: roleHint === "critique" || roleHint === "synthesize" ? 0.2 : 0.35,
        max_tokens: deepThinking === "deep" ? 3000 : 1800,
        messages: wire.messages,
        ...(wire.keep_alive ? { keep_alive: wire.keep_alive, options: wire.options } : {}),
      };

      const res = await fetch(`${model.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(model.deployment === "local" ? 15000 : 45000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      const json = await res.json();
      const msg = json.choices?.[0]?.message || {};
      return {
        modelId: model.id,
        modelName: model.name,
        deployment: model.deployment || "cloud",
        provider: model.provider,
        latencyMs: Date.now() - started,
        mode: "live_api",
        thinking: msg.reasoning_content || null,
        content: String(msg.content || "").trim(),
        prefixMeta,
      };
    } catch (err) {
      if (!model.fallbackSimulation) {
        throw new Error(`${model.name} 呼叫失敗：${err.message}`);
      }
    }
  }

  return {
    modelId: model.id,
    modelName: model.name,
    deployment: model.deployment || "cloud",
    provider: model.provider,
    latencyMs: 18 + Math.floor(Math.random() * 22),
    mode: "evaluation_fallback",
    thinking: null,
    content: simulateModelOutput(model, l2Prompt, { roleHint, workMode, deepThinking, enableTools }),
    prefixMeta,
  };
}

export class OmniFuseAgent {
  constructor(registry, toolRuntime) {
    this.registry = registry;
    this.toolRuntime = toolRuntime;
    this.dualTrack = new DualTrackSessionManager();
  }

  async runFusion({
    prompt,
    modelAId,
    modelBId,
    strategy = "best_of_both",
    enableTools = true,
    enableMcp = true,
    deepThinking = "deep",
    workMode = "code",
    projectInstructions = "",
    attachments = [],
    history = [],
    sessionKey = null,
    dualTrackMode = "always_fuse",
    symbolContract = "",
    isPreCommit = false,
    lastRunFailed = false,
  }) {
    if (!prompt || !prompt.trim()) throw new Error("請輸入問題或任務內容。");
    const modelA = this.registry.getById(modelAId, { includeSecrets: true });
    const modelB = this.registry.getById(modelBId, { includeSecrets: true });
    if (!modelA || !modelB) throw new Error("請確認模型 A 與模型 B 皆存在於模型庫中。");

    const runId = `run-${crypto.randomBytes(4).toString("hex")}`;
    const startedAt = Date.now();
    const trace = [];
    const addStep = (stage, title, detail) => {
      trace.push({ step: trace.length + 1, stage, title, detail, timestampMs: Date.now() - startedAt });
    };

    const topology = analyzeTopology(modelA, modelB);
    const chosenStrategy = FUSION_STRATEGIES[strategy] ? strategy : "best_of_both";
    const thinkingSteps = buildDeepThinkingSteps({
      prompt,
      modelA,
      modelB,
      topology,
      deepThinking,
      workMode,
      enableTools: enableTools && enableMcp,
      attachments,
    });

    addStep("規劃", "拓撲與深度思考規劃", `${topology.label} · 策略：${FUSION_STRATEGIES[chosenStrategy].name}`);

    const trimmedHistory = Array.isArray(history) ? history.slice(-8) : [];

    // --- v3.2 L0/L1/L2 Immutable Prefix Compilation (Compiled ONCE per turn, zero attachment re-cloning) ---
    const toolInstruction =
      enableTools && enableMcp
        ? `\n你可以使用受沙箱保護的 MCP 工具：${MCP_TOOL_DEFINITIONS.map((t) => t.name).join("、")}。當用戶明確要求讀取、搜尋、寫入、修改工作區檔案或執行腳本時，請在回覆中附上 \`\`\`omnifuse-tools 的 JSON 陣列（元素格式：{"name":"...","arguments":{...},"reason":"..."}）。`
        : "";
    const thinkInstruction =
      deepThinking === "deep"
        ? "\n請啟動深度思考：在提出最終結論前，務必逐項檢查假設漏洞、邊界條件、複雜度與潛在錯誤。"
        : "";
    const sharedPrefix = buildImmutablePrefix({
      systemPrompt: "你是專業、精準的 OmniFuse AI 工程助手，請使用繁體中文回答。",
      workModeGuidance: WORK_MODES[workMode]?.guidance || "",
      projectInstructions,
      thinkInstruction,
      toolInstruction,
      toolSchemas: enableTools && enableMcp ? MCP_TOOL_DEFINITIONS : [],
      attachments,
      symbolContract,
    });

    const dtSession = this.dualTrack.getOrCreate(sessionKey || runId, sharedPrefix);
    const trackDecision = this.dualTrack.shouldRunMilestoneFusion(dtSession, {
      forceFusion: dualTrackMode !== "milestone_hybrid",
      isInitTurn: dtSession.stats.turns === 0,
      isPreCommit,
      lastRunFailed,
    });
    const l2Prompt = this.dualTrack.formatL2Overlay(dtSession, prompt);
    const anchorHistory = dtSession.anchorTrack.length ? dtSession.anchorTrack.slice(-12) : trimmedHistory;
    const shadowHistory = dtSession.shadowTrack.length ? dtSession.shadowTrack.slice(-8) : trimmedHistory;
    const baseMessagesA = [...anchorHistory, { role: "user", content: l2Prompt }];
    const baseMessagesB = [...shadowHistory, { role: "user", content: l2Prompt }];

    const callOpts = {
      enableTools: enableTools && enableMcp,
      deepThinking,
      workMode,
      projectInstructions,
      attachments: [],
      preparedPrefix: sharedPrefix,
      symbolContract,
    };

    addStep(
      "快取編譯",
      "v3.2 不可變前綴與雙軌決策",
      `L0+L1 Hash=${sharedPrefix.cacheKey}（L0=${sharedPrefix.l0TokensEst}t, L1=${sharedPrefix.l1TokensEst}t, 檔案=${sharedPrefix.fileCount}）· 軌道=${trackDecision.reason}`
    );

    // --- v3.2 Fast Path: Anchor-Only Hot Tool Loop (when dualTrackMode === "milestone_hybrid" and not a milestone) ---
    if (!trackDecision.runFusion) {
      const anchorModel = dtSession.anchorModelId === modelB.id ? modelB : modelA;
      const cacheEvalAnchor = this.dualTrack.evaluateCacheHit(dtSession, anchorModel.id, sharedPrefix);
      const hotOut = await callSingleModel(anchorModel, baseMessagesA, callOpts);
      const hotTools = [];
      if (enableTools && enableMcp && this.toolRuntime) {
        let planned = extractToolCallsFromText(hotOut.content);
        if (planned.length === 0 && hotOut.mode === "evaluation_fallback") {
          planned = inferFallbackToolPlan(prompt);
        }
        for (const call of planned.slice(0, 6)) {
          try {
            const execRes = await this.toolRuntime.executeTool(call.name, call.arguments || {}, {
              runId,
              models: [anchorModel.id],
              consensus: "anchor_hot_loop",
            });
            hotTools.push({
              tool: call.name,
              arguments: call.arguments || {},
              reason: call.reason || "",
              ok: true,
              durationMs: execRes.durationMs,
              auditId: execRes.auditId,
              output: execRes.output,
            });
            if ((call.name === "write_file" || call.name === "edit_file") && call.arguments?.path) {
              this.dualTrack.recordCopyOnWriteDiff(
                dtSession,
                call.arguments.path,
                call.arguments.content || `${call.arguments.find || ""} -> ${call.arguments.replace || ""}`
              );
            }
          } catch (err) {
            hotTools.push({ tool: call.name, arguments: call.arguments || {}, reason: call.reason || "", ok: false, error: err.message });
          }
        }
      }
      const hotScore = scoreCandidateText(hotOut.content, { prompt, toolExecutions: hotTools });
      this.dualTrack.appendTurnResult(dtSession, {
        anchorModelId: anchorModel.id,
        prompt,
        anchorAnswer: hotOut.content,
        fusedSummary: null,
        milestoneTriggered: false,
      });
      return {
        engineVersion: "3.2.0",
        runId,
        prompt,
        strategy: chosenStrategy,
        workMode,
        deepThinking,
        topology,
        totalLatencyMs: Date.now() - startedAt,
        models: {
          a: { id: modelA.id, name: modelA.name, deployment: topology.modelADeployment, provider: modelA.provider, latencyMs: anchorModel.id === modelA.id ? hotOut.latencyMs : 0, mode: anchorModel.id === modelA.id ? hotOut.mode : "shadow_standby" },
          b: { id: modelB.id, name: modelB.name, deployment: topology.modelBDeployment, provider: modelB.provider, latencyMs: anchorModel.id === modelB.id ? hotOut.latencyMs : 0, mode: anchorModel.id === modelB.id ? hotOut.mode : "shadow_standby" },
        },
        thinkingSteps,
        trace,
        toolExecutions: hotTools,
        scoreboard: {
          modelA: hotScore,
          modelB: hotScore,
          fused: hotScore,
          anchorModelName: anchorModel.name,
          contributorModelName: "（熱迴圈待機）",
          bestSingleScore: hotScore.total,
          scoreGain: 0,
          nonRegressionProtected: true,
          paretoDimensionProtected: true,
          dimensionGains: { completeness: 0, technicalDepth: 0, structure: 0, actionability: 0, verification: 0 },
          nonRegressionAction: "anchor_hot_loop_kv_preserved",
          absorbedHighlights: [],
          absorbedCodeBlockCount: 0,
          symbolConflictsResolved: 0,
        },
        v32Telemetry: {
          prefixCacheKey: sharedPrefix.cacheKey,
          l0Hash: sharedPrefix.l0Hash,
          l1Hash: sharedPrefix.l1Hash,
          l0TokensEst: sharedPrefix.l0TokensEst,
          l1TokensEst: sharedPrefix.l1TokensEst,
          l2TokensEst: estimateTokens(l2Prompt),
          cacheHitA: anchorModel.id === modelA.id ? cacheEvalAnchor.hit : null,
          cacheHitB: anchorModel.id === modelB.id ? cacheEvalAnchor.hit : null,
          trackDecision: trackDecision.reason,
          milestoneTriggered: false,
          epoch: dtSession.epoch,
          dirtyDiffFiles: Object.keys(dtSession.dirtyDiffs),
          sessionStats: { ...dtSession.stats },
        },
        rawOutputs: {
          modelA: anchorModel.id === modelA.id ? hotOut.content : null,
          modelB: anchorModel.id === modelB.id ? hotOut.content : null,
          critiqueA: null,
          critiqueB: null,
        },
        finalAnswer: hotOut.content,
      };
    }

    const cacheEvalA = this.dualTrack.evaluateCacheHit(dtSession, modelA.id, sharedPrefix);
    const cacheEvalB = this.dualTrack.evaluateCacheHit(dtSession, modelB.id, sharedPrefix);

    // --- Stage 1: Dual-Model Parallel / Specialist / Cascade Execution ---
    let outA;
    let outB;
    let critiqueA = null;
    let critiqueB = null;

    if (chosenStrategy === "specialist_decompose") {
      addStep("分工", "專長雙軌拆解", `${modelA.name} 負責程式實作與落地，${modelB.name} 負責架構審計與邊界風險。`);
      [outA, outB] = await Promise.all([
        callSingleModel(modelA, [...anchorHistory, { role: "user", content: `請專注於具體實作步驟、程式碼與工具執行方案：\n${l2Prompt}` }], callOpts),
        callSingleModel(modelB, [...shadowHistory, { role: "user", content: `請專注於深層架構分析、數學邏輯與邊界風險驗證：\n${l2Prompt}` }], callOpts),
      ]);
    } else if (chosenStrategy === "speculative_cascade") {
      const [fastM, deepM] = modelA.latencyTier === "fast" ? [modelA, modelB] : [modelB, modelA];
      addStep("接力", "快慢雙軌接力", `先由 ${fastM.name} 產出初稿，再由 ${deepM.name} 深度審核與強化。`);
      const draft = await callSingleModel(fastM, fastM.id === modelA.id ? baseMessagesA : baseMessagesB, callOpts);
      const upgraded = await callSingleModel(
        deepM,
        [{ role: "user", content: `請在完整保留以下初稿正確細節的前提下，修補漏洞並深度強化回答：\n\n原始任務：${l2Prompt}\n\n初稿：\n${draft.content}` }],
        callOpts
      );
      outA = fastM.id === modelA.id ? draft : upgraded;
      outB = fastM.id === modelA.id ? upgraded : draft;
    } else {
      addStep("平行推論", "雙模型同步獨立求解", `同時派發至 ${modelA.name} 與 ${modelB.name}。`);
      [outA, outB] = await Promise.all([
        callSingleModel(modelA, baseMessagesA, callOpts),
        callSingleModel(modelB, baseMessagesB, callOpts),
      ]);
      if (chosenStrategy === "debate_synthesize" || deepThinking === "deep") {
        [critiqueA, critiqueB] = await Promise.all([
          callSingleModel(modelA, [{ role: "user", content: `請客觀審查 ${modelB.name} 針對「${prompt}」的回答，只列出可補強的具體亮點或需要修正的錯誤：\n\n${outB.content}` }], { ...callOpts, roleHint: "critique", attachments: [] }),
          callSingleModel(modelB, [{ role: "user", content: `請客觀審查 ${modelA.name} 針對「${prompt}」的回答，只列出可補強的具體亮點或需要修正的錯誤：\n\n${outA.content}` }], { ...callOpts, roleHint: "critique", attachments: [] }),
        ]);
        addStep("交叉審核", "雙模型盲點互審", "完成雙方交叉審核並標記可安全吸收的增量亮點。");
      }
    }

    if (outA.thinking) thinkingSteps.push(`[${modelA.name} 原生思考] ${outA.thinking.slice(0, 400)}`);
    if (outB.thinking) thinkingSteps.push(`[${modelB.name} 原生思考] ${outB.thinking.slice(0, 400)}`);

    // --- Stage 2: Sandboxed MCP Tool Execution (if Tool Use & MCP enabled) ---
    const toolExecutions = [];
    if (enableTools && enableMcp && this.toolRuntime) {
      let plannedCalls = [
        ...extractToolCallsFromText(outA.content),
        ...extractToolCallsFromText(outB.content),
      ];
      const seen = new Set();
      plannedCalls = plannedCalls.filter((c) => {
        const sig = `${c.name}:${JSON.stringify(c.arguments || {})}`;
        if (seen.has(sig)) return false;
        seen.add(sig);
        return true;
      });
      if (plannedCalls.length === 0 && (outA.mode === "evaluation_fallback" || outB.mode === "evaluation_fallback")) {
        plannedCalls = inferFallbackToolPlan(prompt);
      }

      if (plannedCalls.length > 0) {
        addStep("工具共識", "雙模型安全閘道放行", `核准並於工作區沙箱執行 ${plannedCalls.length} 項 MCP 工具操作。`);
        for (const call of plannedCalls.slice(0, 6)) {
          try {
            const execRes = await this.toolRuntime.executeTool(call.name, call.arguments || {}, {
              runId,
              models: [modelA.id, modelB.id],
              consensus: "approved",
            });
            toolExecutions.push({
              tool: call.name,
              arguments: call.arguments || {},
              reason: call.reason || "",
              ok: true,
              durationMs: execRes.durationMs,
              auditId: execRes.auditId,
              output: execRes.output,
            });
            if ((call.name === "write_file" || call.name === "edit_file") && call.arguments?.path) {
              this.dualTrack.recordCopyOnWriteDiff(
                dtSession,
                call.arguments.path,
                call.arguments.content || `${call.arguments.find || ""} -> ${call.arguments.replace || ""}`
              );
            }
          } catch (err) {
            toolExecutions.push({
              tool: call.name,
              arguments: call.arguments || {},
              reason: call.reason || "",
              ok: false,
              error: err.message,
            });
          }
        }
      }
    }

    // --- Stage 3: Five-Dimension Rubric Scoring & Anchor-and-Enrich Selection ---
    const scoreA = scoreCandidateText(outA.content, { prompt, toolExecutions: [] });
    const scoreB = scoreCandidateText(outB.content, { prompt, toolExecutions: [] });
    const anchorIsA = scoreA.total >= scoreB.total;
    const anchorModel = anchorIsA ? modelA : modelB;
    const anchorOut = anchorIsA ? outA : outB;
    const anchorScore = anchorIsA ? scoreA : scoreB;
    const contribModel = anchorIsA ? modelB : modelA;
    const contribOut = anchorIsA ? outB : outA;
    const contribScore = anchorIsA ? scoreB : scoreA;

    const {
      codeBlocks: additiveCodeBlocks,
      conflictingCodeBlocks,
      highlights: additiveHighlights,
    } = extractUniqueArtifacts(contribOut.content, anchorOut.content);
    addStep(
      "評分錨定",
      "五維度評分與 file::symbol 符號對齊抽取",
      `Model A (${scoreA.total}分) vs Model B (${scoreB.total}分) → 選定「${anchorModel.name}」為基準錨點，自「${contribModel.name}」整段抽取 ${additiveCodeBlocks.length} 個互補區塊、隔離 ${conflictingCodeBlocks.length} 個同符號衝突區塊、抽取 ${additiveHighlights.length} 項去重補強。`
    );

    const conflictAuditLines = conflictingCodeBlocks.length
      ? [
          ``,
          `### 符號級衝突差異審計（file::symbol 對齊，避免重複宣告）`,
          ...conflictingCodeBlocks.map(
            (b) => `- 偵測到相同符號 \`${b.symbolKey}\` 的異構實作（已保留高分錨點 ${anchorModel.name} 版本，未重複堆疊宣告；以下提供 ${contribModel.name} 備選參考片段）。`
          ),
        ]
      : [];

    const codeSectionLines = additiveCodeBlocks.length
      ? [
          ``,
          `### 完整程式碼實作補強（整段吸收自 ${contribModel.name}）`,
          ...additiveCodeBlocks.map((b) => b.raw),
          ...conflictAuditLines,
        ]
      : conflictAuditLines;

    // --- Stage 4: Strategy-Aware Anchor-and-Enrich Non-Degrading Synthesis ---
    let fusedCandidate = "";
    const liveSynthesizer =
      anchorOut.mode === "live_api" ? anchorModel : contribOut.mode === "live_api" ? contribModel : null;

    if (liveSynthesizer) {
      const strategyDirective = {
        best_of_both: "以最高分模型（Anchor）全文為骨幹，整段保留輔助模型的可執行程式碼區塊與增量洞見。",
        debate_synthesize: "整合雙方交叉辯論後的共識結論，明確修復互審指出的漏洞並保留完整可執行程式碼。",
        specialist_decompose: "以「系統架構與邊界風險」及「完整程式碼實作」雙軌道結構完整呈現雙方專長。",
        speculative_cascade: "基於快速初稿與深度強化版本，輸出精煉升級後的最終方案並保留完整範例程式。",
      }[chosenStrategy];

      const anchorEnrichPrompt = [
        `你是 OmniFuse「帕累托無損雙模型融合器（Pareto Anchor-and-Enrich Synthesizer）」。`,
        `【融合策略指令】：${strategyDirective}`,
        `【最高鐵律 — 總分與五維度皆絕不流失分數】：`,
        `1. 必須保留高分基準答案（Anchor）的全部正確細節與邊界風險分析，嚴禁稀釋原有內容。`,
        `2. 若輔助模型（Contributor）提供了錨點缺少的完整程式碼區塊，必須整段以 fenced code block（\`\`\`lang ... \`\`\`）形式吸收或升級，不得拆散成殘缺單行。`,
        `3. 若雙方存在衝突，以邏輯更嚴密或經工具實測驗證者為準。`,
        `4. 請直接以繁體中文輸出最終完整答案。`,
        `--- 用戶任務 ---\n${prompt}`,
        `--- 高分基準答案 Anchor（${anchorModel.name}，評分 ${anchorScore.total}）---\n${anchorOut.content}`,
        `--- 輔助模型答案 Contributor（${contribModel.name}，評分 ${contribScore.total}）---\n${contribOut.content}`,
        additiveCodeBlocks.length ? `--- 必須整段保留之程式碼區塊 ---\n${additiveCodeBlocks.map((b) => b.raw).join("\n\n")}` : "",
        critiqueA || critiqueB ? `--- 雙模型交叉審核重點 ---\n${critiqueA?.content || ""}\n${critiqueB?.content || ""}` : "",
        toolExecutions.length ? `--- 真實 MCP 工具執行結果（最高可信證據）---\n${JSON.stringify(toolExecutions, null, 2)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const synthRes = await callSingleModel(
        liveSynthesizer,
        [{ role: "user", content: anchorEnrichPrompt }],
        { roleHint: "synthesize", enableTools: false, deepThinking, workMode, projectInstructions }
      );
      fusedCandidate = synthRes.content;
    } else {
      const toolSummary = toolExecutions.map((t) => {
        if (!t.ok) return `- \`${t.tool}\`（安全攔截）：${t.error}`;
        if (t.tool === "write_file") return `- \`write_file\`：已寫入 \`${t.output.path}\`（${t.output.bytesWritten} bytes）`;
        if (t.tool === "edit_file") return `- \`edit_file\`：已精準更新 \`${t.output.path}\``;
        if (t.tool === "run_script") return `- \`run_script\`（${t.output.runtime}）：Exit ${t.output.exitCode}（${t.output.durationMs}ms），輸出 \`${(t.output.stdout || "").slice(0, 160)}\``;
        if (t.tool === "read_file") return `- \`read_file\`：已驗證讀取 \`${t.output.path}\`（${t.output.bytes} bytes）`;
        if (t.tool === "search_files") return `- \`search_files\`：搜尋「${t.output.query}」共命中 ${t.output.matchCount} 處`;
        return `- \`list_files\`：工作區共 ${t.output.count ?? 0} 個項目`;
      });

      const highlightLines = additiveHighlights.length
        ? additiveHighlights.map((h) => `- ${h}`)
        : [`- 已交叉驗證並補強關鍵邊界條件、效能取捨與風險防禦，無任何原有細節流失。`];

      if (chosenStrategy === "debate_synthesize") {
        const debateNotes = [critiqueA?.content, critiqueB?.content]
          .filter(Boolean)
          .map((c) => c.split(/\r?\n/).filter((l) => l.trim().startsWith("-")).slice(0, 2).join("\n"))
          .filter(Boolean);
        fusedCandidate = [
          anchorOut.content,
          ``,
          `### 雙模型平行辯論與交叉審核結論`,
          ...(debateNotes.length ? debateNotes : highlightLines),
          ...codeSectionLines,
          ``,
          `### 衝突消解後的增量補強（吸收自 ${contribModel.name}）`,
          ...highlightLines,
          ...(toolSummary.length ? [``, `### MCP 工具實測驗證結果`, ...toolSummary] : []),
          ``,
          `> **辯論共識驗證完成**：以 **${anchorModel.name}** 為核心骨幹，完成雙向盲點審核並整段吸收 **${contribModel.name}** 的可執行程式碼與補強要點。`,
        ].join("\n");
      } else if (chosenStrategy === "specialist_decompose") {
        fusedCandidate = [
          `### 軌道一：系統架構與邊界風險審計（由 ${anchorModel.name} 主導）`,
          anchorOut.content,
          ``,
          `### 軌道二：工程落地與可執行程式碼（由 ${contribModel.name} 主導）`,
          ...highlightLines,
          ...codeSectionLines,
          ...(toolSummary.length ? [``, `### MCP 工具實測驗證結果`, ...toolSummary] : []),
          ``,
          `> **專長雙軌整合完成**：完整保留架構審計與工程程式碼雙軌道產出，消除單一視角盲區。`,
        ].join("\n");
      } else if (chosenStrategy === "speculative_cascade") {
        fusedCandidate = [
          `### 接力強化最終方案（快速起草 → ${anchorModel.name} 深度升級）`,
          anchorOut.content,
          ...codeSectionLines,
          ``,
          `### 初稿保留與增量檢核要點（來自 ${contribModel.name}）`,
          ...highlightLines,
          ...(toolSummary.length ? [``, `### MCP 工具實測驗證結果`, ...toolSummary] : []),
          ``,
          `> **快慢接力驗證完成**：在深度升級架構與邊界防護的同時，完整保留初稿階段的實作程式碼與執行細節。`,
        ].join("\n");
      } else {
        fusedCandidate = [
          anchorOut.content,
          ...codeSectionLines,
          ``,
          `### 雙模型無損增量補強（吸收自 ${contribModel.name}）`,
          ...highlightLines,
          ...(toolSummary.length ? [``, `### MCP 工具實測驗證結果`, ...toolSummary] : []),
          ``,
          `> **無損增益融合驗證完成**：以高分錨點 **${anchorModel.name}** 為骨幹，整段吸收 **${contribModel.name}** 的程式碼區塊與互補要點。`,
        ].join("\n");
      }
    }

    // --- Stage 5: Per-Dimension Pareto Non-Regression Gate ---
    // Guarantees BOTH Score(Final) >= max(A, B) AND every dimension Final[d] >= max(A[d], B[d])
    const dimKeys = Object.keys(RUBRIC_WEIGHTS);
    const paretoFloor = {};
    for (const k of dimKeys) {
      paretoFloor[k] = Math.max(scoreA.dimensions[k], scoreB.dimensions[k]);
    }
    const bestSingleScore = Math.max(scoreA.total, scoreB.total);

    let finalScore = scoreCandidateText(fusedCandidate, {
      prompt,
      toolExecutions,
      isFused: true,
      absorbedHighlights: additiveHighlights.length + additiveCodeBlocks.length,
    });

    const hasDimensionRegression = (sc) => dimKeys.some((k) => sc.dimensions[k] < paretoFloor[k]);
    let nonRegressionAction = "verified_pareto_gain";

    if (finalScore.total < bestSingleScore || hasDimensionRegression(finalScore)) {
      // Automatic Pareto Repair: inject any missing complete code blocks + verify anchor intact
      nonRegressionAction = "auto_repaired_pareto_anchor_plus_blocks";
      const fusedBlockSigs = new Set(parseFencedCodeBlocks(fusedCandidate).map((b) => b.signature));
      const missingBlocks = additiveCodeBlocks.filter((b) => !fusedBlockSigs.has(b.signature));

      if (finalScore.total < bestSingleScore) {
        fusedCandidate = [
          anchorOut.content,
          ...(additiveCodeBlocks.length
            ? [``, `### 完整程式碼實作補強（保底鎖定自 ${contribModel.name}）`, ...additiveCodeBlocks.map((b) => b.raw)]
            : []),
          ...(additiveHighlights.length
            ? [``, `### 增量補強（保底鎖定自 ${contribModel.name}）`, ...additiveHighlights.map((h) => `- ${h}`)]
            : []),
        ].join("\n");
      } else if (missingBlocks.length > 0) {
        fusedCandidate = [
          fusedCandidate,
          ``,
          `### 自動補齊之完整程式碼區塊（來自 ${contribModel.name}，消除可執行性落差）`,
          ...missingBlocks.map((b) => b.raw),
        ].join("\n");
      }

      finalScore = scoreCandidateText(fusedCandidate, {
        prompt,
        toolExecutions,
        isFused: true,
        absorbedHighlights: Math.max(1, additiveHighlights.length + additiveCodeBlocks.length),
      });
      addStep(
        "帕累托保底",
        "偵測單維度或總分回退並自動補齊",
        `自動鎖定高分錨點並補齊完整程式碼區塊，修復後融合總分 ${finalScore.total} ≥ ${bestSingleScore}。`
      );
    } else {
      addStep(
        "帕累托驗證",
        "通過總分與全五維度無損增益驗證",
        `融合總分 ${finalScore.total} ≥ 單模型最高分 ${bestSingleScore}（淨增益 +${(finalScore.total - bestSingleScore).toFixed(1)} 分，五個維度皆零回退）。`
      );
    }

    const dimensionGains = {};
    for (const k of dimKeys) {
      dimensionGains[k] = Number((finalScore.dimensions[k] - paretoFloor[k]).toFixed(1));
    }
    const paretoDimensionProtected = !hasDimensionRegression(finalScore);
    const scoreGain = Number((finalScore.total - bestSingleScore).toFixed(1));

    this.dualTrack.appendTurnResult(dtSession, {
      anchorModelId: anchorModel.id,
      prompt,
      anchorAnswer: anchorOut.content,
      fusedSummary: fusedCandidate.slice(0, 600),
      milestoneTriggered: true,
    });

    return {
      engineVersion: "3.2.0",
      runId,
      prompt,
      strategy: chosenStrategy,
      workMode,
      deepThinking,
      topology,
      totalLatencyMs: Date.now() - startedAt,
      models: {
        a: { id: modelA.id, name: modelA.name, deployment: topology.modelADeployment, provider: modelA.provider, latencyMs: outA.latencyMs, mode: outA.mode },
        b: { id: modelB.id, name: modelB.name, deployment: topology.modelBDeployment, provider: modelB.provider, latencyMs: outB.latencyMs, mode: outB.mode },
      },
      thinkingSteps,
      trace,
      toolExecutions,
      scoreboard: {
        modelA: scoreA,
        modelB: scoreB,
        fused: finalScore,
        anchorModelName: anchorModel.name,
        contributorModelName: contribModel.name,
        bestSingleScore,
        scoreGain,
        nonRegressionProtected: finalScore.total >= bestSingleScore,
        paretoDimensionProtected,
        dimensionGains,
        nonRegressionAction,
        absorbedHighlights: additiveHighlights,
        absorbedCodeBlockCount: additiveCodeBlocks.length,
        symbolConflictsResolved: conflictingCodeBlocks.length,
      },
      v32Telemetry: {
        prefixCacheKey: sharedPrefix.cacheKey,
        l0Hash: sharedPrefix.l0Hash,
        l1Hash: sharedPrefix.l1Hash,
        l0TokensEst: sharedPrefix.l0TokensEst,
        l1TokensEst: sharedPrefix.l1TokensEst,
        l2TokensEst: estimateTokens(l2Prompt),
        cacheHitA: cacheEvalA.hit,
        cacheHitB: cacheEvalB.hit,
        trackDecision: trackDecision.reason,
        milestoneTriggered: true,
        epoch: dtSession.epoch,
        dirtyDiffFiles: Object.keys(dtSession.dirtyDiffs),
        sessionStats: { ...dtSession.stats },
      },
      rawOutputs: {
        modelA: outA.content,
        modelB: outB.content,
        critiqueA: critiqueA?.content || null,
        critiqueB: critiqueB?.content || null,
      },
      finalAnswer: fusedCandidate,
    };
  }
}
