import crypto from "node:crypto";

export function sha256Short(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 12);
}

export function estimateTokens(text) {
  const s = String(text || "");
  if (!s) return 0;
  // Conservative cross-lingual token estimator (CJK ~1.5 chars/token, ASCII ~3.8 chars/token)
  const cjk = (s.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length;
  const other = s.length - cjk;
  return Math.ceil(cjk / 1.5 + other / 3.8);
}

/**
 * L0 / L1 / L2 Immutable Prefix Compiler
 * Strictly separates static system rules (L0), deterministic hashed codebase snapshot (L1),
 * and per-turn dynamic prompt / Copy-on-Write diffs (L2) to maximize Prefix KV-Cache hits.
 */
export function buildImmutablePrefix({
  systemPrompt = "",
  workModeGuidance = "",
  projectInstructions = "",
  thinkInstruction = "",
  toolInstruction = "",
  toolSchemas = [],
  attachments = [],
  symbolContract = "",
} = {}) {
  const sortedTools = [...toolSchemas].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const l0Text = [
    systemPrompt,
    workModeGuidance,
    projectInstructions ? `【用戶專案全域指令】\n${String(projectInstructions).trim()}` : "",
    thinkInstruction,
    toolInstruction,
    sortedTools.length ? `【MCP 工具契約】\n${JSON.stringify(sortedTools.map((t) => ({ name: t.name, required: t.inputSchema?.required || [] })))}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const textAttachments = [...(attachments || [])]
    .filter((a) => a.kind !== "image" && a.content)
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

  const imageParts = (attachments || []).filter((a) => a.kind === "image" && a.dataUrl);

  const l1Sections = [];
  if (symbolContract && symbolContract.trim()) {
    l1Sections.push(`=== SYMBOL_CONTRACT (sha256:${sha256Short(symbolContract)}) ===\n${symbolContract.trim()}`);
  }
  for (const att of textAttachments) {
    const body = String(att.content).slice(0, 12000);
    l1Sections.push(`=== FILE: ${att.name} (sha256:${sha256Short(body)}) ===\n${body}`);
  }
  const l1Text = l1Sections.join("\n\n");

  const l0Hash = sha256Short(l0Text);
  const l1Hash = sha256Short(l1Text);

  return {
    l0Text,
    l1Text,
    l0Hash,
    l1Hash,
    cacheKey: `${l0Hash}:${l1Hash}`,
    l0TokensEst: estimateTokens(l0Text),
    l1TokensEst: estimateTokens(l1Text),
    fileCount: textAttachments.length,
    imageParts,
  };
}

/**
 * Provider-specific wire formatting preserving explicit or automatic Prefix KV-Cache breakpoints.
 */
export function formatProviderCachedRequest(model, prefix, trackMessages = [], l2Prompt = "") {
  const imageParts = prefix.imageParts || [];

  if (model.provider === "anthropic") {
    const system = [{ type: "text", text: prefix.l0Text, cache_control: { type: "ephemeral" } }];
    const prefixMsgs = prefix.l1Text
      ? [
          {
            role: "user",
            content: [{ type: "text", text: prefix.l1Text, cache_control: { type: "ephemeral" } }],
          },
          { role: "assistant", content: "已載入不可變程式碼庫與符號契約，準備就緒。" },
        ]
      : [];

    const l2Blocks = [{ type: "text", text: l2Prompt }];
    for (const img of imageParts) {
      const m = img.dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (m) {
        l2Blocks.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
      }
    }

    return {
      system,
      messages: [...prefixMsgs, ...trackMessages, { role: "user", content: l2Blocks }],
      cacheBreakpoints: prefix.l1Text ? 2 : 1,
    };
  }

  const l2UserContent = imageParts.length
    ? [{ type: "text", text: l2Prompt }, ...imageParts.map((img) => ({ type: "image_url", image_url: { url: img.dataUrl } }))]
    : l2Prompt;

  const messages = [{ role: "system", content: prefix.l0Text }];
  if (prefix.l1Text) {
    messages.push({ role: "user", content: prefix.l1Text });
    messages.push({ role: "assistant", content: "已載入不可變程式碼庫與符號契約，準備就緒。" });
  }
  messages.push(...trackMessages, { role: "user", content: l2UserContent });

  const extraOptions = model.provider === "ollama" ? { keep_alive: "15m", options: { num_ctx: 32768 } } : {};
  return {
    messages,
    cacheBreakpoints: prefix.l1Text ? 2 : 1,
    ...extraOptions,
  };
}

/**
 * Extracts a deterministic `file::symbol` alignment key from a fenced code block so
 * OmniFuse distinguishes complementary new modules from conflicting re-declarations.
 */
export function extractSymbolKey(block) {
  const code = String(block?.code || "");
  const fileMatch = code.match(/^(?:\/\/|#|\/\*)\s*(?:file|path):\s*([^\r\n*]+)/i);
  const fileHint = fileMatch ? fileMatch[1].trim().toLowerCase() : "default";
  const symMatch = code.match(
    /(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|def|struct)\s+([A-Za-z_][A-Za-z0-9_]*)/
  );
  const symbol = symMatch ? symMatch[1] : `anon_${(block?.signature || sha256Short(code)).slice(0, 16)}`;
  return `${fileHint}::${symbol}`;
}

/**
 * Dual-Track Shadow History Manager
 * Keeps Anchor model on an Append-Only hot track while isolating Contributor model
 * onto a milestone-driven shadow track sharing the same immutable L0+L1 cache prefix.
 */
export class DualTrackSessionManager {
  constructor() {
    this.sessions = new Map();
  }

  getOrCreate(sessionKey, prefix) {
    const key = sessionKey || "ephemeral";
    let sess = this.sessions.get(key);
    if (!sess) {
      sess = {
        key,
        epoch: 1,
        lastCacheKeys: {}, // modelId -> cacheKey
        anchorModelId: null,
        anchorTrack: [],
        shadowTrack: [],
        dirtyDiffs: {}, // filePath -> unified diff / patch text (Copy-on-Write L2 overlay)
        workingMemory: {
          contractHash: prefix.l1Hash,
          verifiedFiles: [],
          anchorDecisions: [],
          consecutiveFailures: 0,
        },
        stats: {
          turns: 0,
          cacheHits: 0,
          cacheMisses: 0,
          cachedTokensSaved: 0,
          uncachedPrefillTokens: 0,
          milestoneFusions: 0,
          hotLoopTurns: 0,
        },
      };
      this.sessions.set(key, sess);
    }
    return sess;
  }

  evaluateCacheHit(sess, modelId, prefix) {
    const prevKey = sess.lastCacheKeys[modelId];
    const hit = prevKey === prefix.cacheKey;
    const prefixTokens = prefix.l0TokensEst + prefix.l1TokensEst;
    if (hit) {
      sess.stats.cacheHits += 1;
      sess.stats.cachedTokensSaved += prefixTokens;
    } else {
      sess.stats.cacheMisses += 1;
      sess.stats.uncachedPrefillTokens += prefixTokens;
      sess.lastCacheKeys[modelId] = prefix.cacheKey;
    }
    return { hit, prefixTokens };
  }

  /**
   * Decides whether a turn should execute full Dual-Model Fusion (Milestone) or stay in
   * Anchor-Only Hot Tool Loop to protect KV-Cache and TTFT.
   */
  shouldRunMilestoneFusion(sess, { forceFusion = true, isInitTurn = false, isPreCommit = false, lastRunFailed = false } = {}) {
    if (lastRunFailed) sess.workingMemory.consecutiveFailures += 1;
    else sess.workingMemory.consecutiveFailures = 0;

    if (forceFusion) return { runFusion: true, reason: "explicit_fusion" };
    if (isInitTurn || sess.stats.turns === 0) return { runFusion: true, reason: "INIT_PLAN" };
    if (isPreCommit) return { runFusion: true, reason: "PRE_COMMIT_AUDIT" };
    if (sess.workingMemory.consecutiveFailures >= 2) return { runFusion: true, reason: "STUCK_RECOVERY" };
    return { runFusion: false, reason: "ANCHOR_HOT_LOOP" };
  }

  recordCopyOnWriteDiff(sess, filePath, diffText) {
    sess.dirtyDiffs[filePath] = String(diffText || "").slice(0, 3000);
    sess.epoch += 1;
  }

  formatL2Overlay(sess, prompt) {
    const diffEntries = Object.entries(sess.dirtyDiffs || {});
    if (!diffEntries.length) return prompt;
    const overlay = diffEntries.map(([f, d]) => `[COW-DIFF ${f} @epoch=${sess.epoch}]\n${d}`).join("\n\n");
    return `${prompt}\n\n【目前未寫回 L1 之寫時複製 Diff 覆蓋層】\n${overlay}`;
  }

  appendTurnResult(sess, { anchorModelId, prompt, anchorAnswer, fusedSummary, milestoneTriggered }) {
    sess.stats.turns += 1;
    sess.anchorModelId = anchorModelId;

    // Append-Only to Anchor track (never mutates prior entries!)
    sess.anchorTrack.push({ role: "user", content: prompt });
    sess.anchorTrack.push({ role: "assistant", content: anchorAnswer });
    if (sess.anchorTrack.length > 24) {
      sess.anchorTrack = sess.anchorTrack.slice(-24);
    }

    if (milestoneTriggered) {
      sess.stats.milestoneFusions += 1;
      if (fusedSummary) {
        // Patch-back as append-only delta message so anchor KV-Cache prefix stays intact
        sess.shadowTrack.push({ role: "user", content: `[Milestone #${sess.stats.milestoneFusions}] ${prompt.slice(0, 240)}` });
        sess.shadowTrack.push({ role: "assistant", content: fusedSummary.slice(0, 600) });
        if (sess.shadowTrack.length > 12) {
          sess.shadowTrack = sess.shadowTrack.slice(-12);
        }
      }
    } else {
      sess.stats.hotLoopTurns += 1;
    }
  }
}
