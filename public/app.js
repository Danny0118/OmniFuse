const state = {
  models: [],
  providers: {},
  sessions: [],
  activeSessionId: null,
  chatHistory: [],
  turnsData: [],
  workMode: "code",
  attachments: [],
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `請求失敗 (${res.status})`);
  }
  return data;
}

/* --- 富文本 Markdown + 程式碼區塊一鍵複製渲染器 --- */
function renderMarkdown(mdText) {
  const text = String(mdText || "");
  const codeBlocks = [];
  let tokenized = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "text", code: code.replace(/\n$/, "") });
    return `@@CODEBLOCK_${idx}@@`;
  });

  const inlineFormat = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, `<code class="inline-code">$1</code>`)
      .replace(/\*\*([^*]+)\*\*/g, `<strong>$1</strong>`);

  const lines = tokenized.split(/\r?\n/);
  const html = [];
  let inList = false;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const cbMatch = line.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (cbMatch) {
      if (inList) {
        html.push("</ul>");
        inList = false;
      }
      const blk = codeBlocks[Number(cbMatch[1])];
      html.push(
        `<div class="cc-code-wrap"><div class="cc-code-head"><span>${esc(blk.lang)}</span><button type="button" class="cc-copy-code">複製程式碼</button></div><pre><code>${esc(blk.code)}</code></pre></div>`
      );
      continue;
    }

    if (/^###\s+/.test(line)) {
      if (inList) { html.push("</ul>"); inList = false; }
      html.push(`<h3>${inlineFormat(line.replace(/^###\s+/, ""))}</h3>`);
    } else if (/^##\s+/.test(line)) {
      if (inList) { html.push("</ul>"); inList = false; }
      html.push(`<h2>${inlineFormat(line.replace(/^##\s+/, ""))}</h2>`);
    } else if (/^>\s+/.test(line)) {
      if (inList) { html.push("</ul>"); inList = false; }
      html.push(`<blockquote>${inlineFormat(line.replace(/^>\s+/, ""))}</blockquote>`);
    } else if (/^(\s*[-*]|\s*\d+\.)\s+/.test(line)) {
      if (!inList) { html.push("<ul>"); inList = true; }
      html.push(`<li>${inlineFormat(line.replace(/^(\s*[-*]|\s*\d+\.)\s+/, ""))}</li>`);
    } else if (line.trim() === "") {
      if (inList) { html.push("</ul>"); inList = false; }
    } else {
      if (inList) { html.push("</ul>"); inList = false; }
      html.push(`<p>${inlineFormat(line)}</p>`);
    }
  }
  if (inList) html.push("</ul>");
  return html.join("\n");
}

function switchView(viewId) {
  $$(".cc-nav-item[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === viewId));
  $$(".cc-view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewId}`));
  if (viewId === "mcp") refreshMcpState().catch(() => {});
}

function updateTopologyBadge() {
  const mA = state.models.find((m) => m.id === $("#select-model-a").value);
  const mB = state.models.find((m) => m.id === $("#select-model-b").value);
  const badge = $("#topology-badge");
  const welcomeTopo = $("#welcome-topology");
  if (!mA || !mB) {
    badge.textContent = "請選擇兩個模型";
    return;
  }
  const depA = mA.deployment || "cloud";
  const depB = mB.deployment || "cloud";
  const vram = ((mA.vramEstimateGb || 0) + (mB.vramEstimateGb || 0)).toFixed(1);

  if (depA !== depB) {
    badge.className = "cc-topo-badge";
    badge.textContent = `本機 × 雲端混合平行 · ${vram}G VRAM`;
    if (welcomeTopo) welcomeTopo.textContent = `本機 × 雲端混合平行（本機 ${vram} GB VRAM）`;
  } else if (depA === "local") {
    badge.className = "cc-topo-badge warn";
    badge.textContent = `雙本機模式 · ${vram}G 共享 VRAM`;
    if (welcomeTopo) welcomeTopo.textContent = `雙本機共享顯存（${vram} GB）`;
  } else {
    badge.className = "cc-topo-badge";
    badge.textContent = `雙雲端 API · 0G VRAM`;
    if (welcomeTopo) welcomeTopo.textContent = `雙雲端 API（0 GB 本機顯存）`;
  }
}

function renderModels() {
  const listEl = $("#model-list");
  if (!state.models.length) {
    listEl.innerHTML = `<div class="cc-muted-sm">尚未匯入模型，請點「+ 匯入模型」。</div>`;
  } else {
    listEl.innerHTML = state.models
      .map((m) => {
        const badgeClass = m.deployment === "local" ? "local" : "cloud";
        const badgeText = m.deployment === "local" ? `本機 ${m.vramEstimateGb ?? 5}G` : "雲端";
        return `
          <div class="cc-fleet-item" data-id="${esc(m.id)}">
            <div class="cc-fleet-row">
              <span class="cc-fleet-name" title="${esc(m.name)}">${esc(m.name)}</span>
              <span class="cc-badge ${badgeClass}">${esc(badgeText)}</span>
            </div>
            <div class="cc-fleet-meta">${esc(m.modelId || m.provider)}</div>
            <div class="cc-fleet-actions">
              <button class="cc-micro-btn btn-test-model" data-id="${esc(m.id)}">測試連線</button>
              <button class="cc-micro-btn danger btn-del-model" data-id="${esc(m.id)}">移除</button>
            </div>
          </div>`;
      })
      .join("");
  }

  const prevA = $("#select-model-a").value;
  const prevB = $("#select-model-b").value;
  const optionsHtml = state.models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
  $("#select-model-a").innerHTML = optionsHtml;
  $("#select-model-b").innerHTML = optionsHtml;

  const defaultLocal = state.models.find((m) => m.id === "hybrid-local-edge") || state.models.find((m) => m.deployment === "local") || state.models[0];
  const defaultCloud = state.models.find((m) => m.id === "hybrid-cloud-frontier") || state.models.find((m) => m.deployment === "cloud") || state.models[1] || state.models[0];

  $("#select-model-a").value = state.models.some((m) => m.id === prevA) ? prevA : defaultLocal?.id || "";
  $("#select-model-b").value = state.models.some((m) => m.id === prevB) ? prevB : defaultCloud?.id || "";
  updateTopologyBadge();
}

function renderSessions() {
  const el = $("#session-list");
  if (!state.sessions.length) {
    el.innerHTML = `<div class="cc-muted-sm">尚無歷史對話</div>`;
    return;
  }
  el.innerHTML = state.sessions
    .map(
      (s) => `
      <div class="cc-session-item ${s.id === state.activeSessionId ? "active" : ""}" data-id="${esc(s.id)}">
        <span class="cc-session-name" title="${esc(s.title)}">${esc(s.title)}</span>
        <button class="cc-del-x" data-del-sess="${esc(s.id)}" title="刪除對話">×</button>
      </div>`
    )
    .join("");
}

function renderAttachmentBar() {
  const bar = $("#attachment-bar");
  if (!state.attachments.length) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = state.attachments
    .map(
      (a, idx) =>
        `<span class="cc-attach-pill">${a.kind === "image" ? "圖片" : "檔案"}：${esc(a.name)} <button type="button" data-rm-att="${idx}">×</button></span>`
    )
    .join("");
}

async function refreshModels() {
  const data = await api("/api/models");
  state.models = data.models || [];
  state.providers = data.providers || {};
  renderModels();
}

async function refreshSessions() {
  const data = await api("/api/sessions");
  state.sessions = data.sessions || [];
  renderSessions();
}

async function refreshMcpState() {
  const data = await api("/api/tools");
  $("#mcp-workspace-dir").textContent = data.config.workspaceDir;
  const parts = data.config.workspaceDir.split(/[\\/]/);
  $("#sidebar-workspace-label").textContent = `~/${parts[parts.length - 1] || "agent_workspace"}`;
  $("#perm-fs-read").checked = Boolean(data.config.permissions.fs_read);
  $("#perm-fs-write").checked = Boolean(data.config.permissions.fs_write);
  $("#perm-run-script").checked = Boolean(data.config.permissions.run_script);

  const extEl = $("#external-mcp-list");
  const servers = data.config.externalServers || [];
  extEl.innerHTML = servers.length
    ? servers
        .map(
          (s) => `
          <div class="cc-file-row">
            <div><strong>${esc(s.name)}</strong> <span class="cc-muted">(${esc(s.status)} · ${(s.tools || []).length} 工具)</span><br/><code>${esc(s.url)}</code></div>
            <button class="cc-micro-btn danger" data-del-mcp="${esc(s.id)}">移除</button>
          </div>`
        )
        .join("")
    : `<div class="cc-muted-sm">尚未外接外部 MCP 伺服器。</div>`;

  const filesEl = $("#workspace-files-list");
  filesEl.innerHTML = data.files.length
    ? data.files
        .map(
          (f) => `
          <div class="cc-file-row" data-path="${esc(f.path)}">
            <code>${esc(f.path)}</code>
            <span class="cc-muted">${f.sizeBytes} B</span>
          </div>`
        )
        .join("")
    : `<div class="cc-muted-sm">工作區目前沒有檔案。</div>`;

  const auditEl = $("#audit-log-box");
  auditEl.innerHTML = data.auditLogs.length
    ? `<table class="cc-table">
        <thead><tr><th>時間</th><th>工具</th><th>目標</th><th>狀態</th></tr></thead>
        <tbody>
          ${data.auditLogs
            .slice(0, 15)
            .map((a) => `<tr><td>${esc((a.timestamp || "").slice(11, 19))}</td><td>${esc(a.tool)}</td><td>${esc(a.target || "")}</td><td>${esc(a.status)}</td></tr>`)
            .join("")}
        </tbody>
      </table>`
    : `<div class="cc-muted-sm">尚無工具執行紀錄。</div>`;
}

function formatToolLabel(t) {
  const map = {
    list_files: { title: "列出目錄", arg: t.arguments?.subpath || "." },
    read_file: { title: "讀取檔案", arg: t.arguments?.path || "" },
    search_files: { title: "搜尋工作區", arg: t.arguments?.query || "" },
    write_file: { title: "寫入檔案", arg: t.arguments?.path || "" },
    edit_file: { title: "修改檔案", arg: t.arguments?.path || "" },
    run_script: { title: "執行腳本", arg: t.arguments?.file || `${t.arguments?.runtime || "node"} 內嵌` },
  };
  return map[t.tool] || { title: t.tool, arg: "" };
}

function appendUserTurn(text, attachments = []) {
  const feed = $("#chat-feed");
  const welcome = feed.querySelector(".cc-welcome");
  if (welcome) welcome.remove();

  const attHtml = attachments.length
    ? `<div class="cc-user-att-row">${attachments.map((a) => `<span class="cc-att-chip">${a.kind === "image" ? "圖片" : "檔案"}：${esc(a.name)}</span>`).join("")}</div>`
    : "";

  const turn = document.createElement("div");
  turn.className = "cc-turn";
  turn.innerHTML = `
    <div class="cc-user-msg">
      <span class="cc-prompt-chevron">&gt;</span>
      <div class="cc-user-text">${esc(text)}${attHtml}</div>
    </div>`;
  feed.appendChild(turn);
  feed.scrollTop = feed.scrollHeight;
}

function appendLoadingTurn(nameA, nameB) {
  const feed = $("#chat-feed");
  const turn = document.createElement("div");
  turn.className = "cc-turn";
  turn.innerHTML = `
    <div class="cc-agent-turn">
      <div class="cc-agent-meta">
        <span class="cc-agent-mark">✳ 雙模型無損融合運算中...</span>
        <span>${esc(nameA)} × ${esc(nameB)}</span>
      </div>
      <div class="cc-muted-sm">正在執行深度思考、雙模型平行求解、五維度評分錨定與無損增益驗證...</div>
    </div>`;
  feed.appendChild(turn);
  feed.scrollTop = feed.scrollHeight;
  return turn;
}

function renderAgentTurn(turnEl, res, originalPrompt) {
  const sb = res.scoreboard;
  const scoreboardHtml = sb
    ? `
      <div class="cc-scoreboard">
        <div class="cc-score-row">
          <div class="cc-score-pills">
            <span class="cc-score-chip">模型 A：${sb.modelA.total} 分</span>
            <span class="cc-score-chip">模型 B：${sb.modelB.total} 分</span>
            <span class="cc-score-chip fused">融合最終得分：${sb.fused.total} 分（${sb.scoreGain >= 0 ? "+" : ""}${sb.scoreGain} 淨增益）</span>
          </div>
          <span class="cc-guard-badge">${sb.nonRegressionProtected ? "✓ 零分數流失保護已鎖定" : "已觸發自動修正"}</span>
        </div>
        <details class="cc-score-details">
          <summary>展開五維度評分明細與增量吸收項目（錨點：${esc(sb.anchorModelName)}）</summary>
          <table class="cc-table">
            <thead><tr><th>評分維度</th><th>模型 A</th><th>模型 B</th><th>融合最終得分</th></tr></thead>
            <tbody>
              <tr><td>準確性 (30%)</td><td>${sb.modelA.dimensions.accuracy}</td><td>${sb.modelB.dimensions.accuracy}</td><td><strong>${sb.fused.dimensions.accuracy}</strong></td></tr>
              <tr><td>完整度 (25%)</td><td>${sb.modelA.dimensions.completeness}</td><td>${sb.modelB.dimensions.completeness}</td><td><strong>${sb.fused.dimensions.completeness}</strong></td></tr>
              <tr><td>可執行性 (20%)</td><td>${sb.modelA.dimensions.actionability}</td><td>${sb.modelB.dimensions.actionability}</td><td><strong>${sb.fused.dimensions.actionability}</strong></td></tr>
              <tr><td>邊界安全 (15%)</td><td>${sb.modelA.dimensions.safety}</td><td>${sb.modelB.dimensions.safety}</td><td><strong>${sb.fused.dimensions.safety}</strong></td></tr>
              <tr><td>結構清晰 (10%)</td><td>${sb.modelA.dimensions.clarity}</td><td>${sb.modelB.dimensions.clarity}</td><td><strong>${sb.fused.dimensions.clarity}</strong></td></tr>
            </tbody>
          </table>
          ${
            sb.absorbedHighlights?.length
              ? `<p class="cc-muted-sm" style="margin-top:8px;"><strong>從「${esc(sb.contributorModelName)}」無損吸收的淨增益亮點：</strong><br/>${sb.absorbedHighlights.map((h) => `• ${esc(h)}`).join("<br/>")}</p>`
              : ""
          }
        </details>
      </div>`
    : "";

  const thinkingHtml = (res.thinkingSteps || []).length || (res.trace || []).length
    ? `
      <details class="cc-thought">
        <summary>深度思考與融合排程（${(res.thinkingSteps || []).length} 段思考 · ${(res.trace || []).length} 步執行 · ${res.totalLatencyMs}ms）</summary>
        <div class="cc-trace-list">
          ${(res.thinkingSteps || []).map((st) => `<div class="cc-trace-row"><span class="cc-trace-tag">深度思考</span><span>${esc(st)}</span></div>`).join("")}
          ${(res.trace || []).map((s) => `<div class="cc-trace-row"><span class="cc-trace-tag">${esc(s.stage)}</span><span><strong>${esc(s.title)}</strong> — ${esc(s.detail)} <span class="cc-muted">(${s.timestampMs}ms)</span></span></div>`).join("")}
        </div>
      </details>`
    : "";

  const toolsHtml = (res.toolExecutions || []).length
    ? `<div class="cc-tool-group">
        ${res.toolExecutions
          .map((t) => {
            const lbl = formatToolLabel(t);
            const body = t.ok ? `⎿ ${JSON.stringify(t.output, null, 2).slice(0, 950)}` : `⎿ 錯誤：${t.error}`;
            return `
              <details class="cc-tool-call" open>
                <summary>
                  <span class="cc-tool-left">
                    <span class="cc-tool-dot ${t.ok ? "" : "err"}"></span>
                    <span class="cc-tool-name">${esc(lbl.title)}</span>
                    <span class="cc-tool-arg">(${esc(lbl.arg)})</span>
                  </span>
                  <span class="cc-tool-stat">${t.ok ? `${t.durationMs}ms · ${esc(t.auditId)}` : "已攔截"}</span>
                </summary>
                <pre class="cc-tool-body">${esc(body)}</pre>
              </details>`;
          })
          .join("")}
       </div>`
    : "";

  turnEl.innerHTML = `
    <div class="cc-agent-turn">
      <div class="cc-agent-meta">
        <span class="cc-agent-mark">✳ OmniFuse 無損雙模型融合</span>
        <span>${esc(res.models.a.name)} (${res.models.a.latencyMs}ms) × ${esc(res.models.b.name)} (${res.models.b.latencyMs}ms)</span>
      </div>
      ${scoreboardHtml}
      ${thinkingHtml}
      ${toolsHtml}
      <div class="cc-md">${renderMarkdown(res.finalAnswer)}</div>
      <div class="cc-turn-actions">
        <button type="button" class="cc-act-btn btn-copy-answer">複製回覆</button>
        <button type="button" class="cc-act-btn btn-regen-answer">重新融合</button>
      </div>
      <details class="cc-compare">
        <summary>展開檢視模型 A 與模型 B 原始作答及交叉審核</summary>
        <div class="cc-compare-grid">
          <div class="cc-compare-pane"><strong>模型 A — ${esc(res.models.a.name)}</strong>\n\n${esc(res.rawOutputs.modelA)}</div>
          <div class="cc-compare-pane"><strong>模型 B — ${esc(res.models.b.name)}</strong>\n\n${esc(res.rawOutputs.modelB)}</div>
        </div>
        ${
          res.rawOutputs.critiqueA || res.rawOutputs.critiqueB
            ? `<div class="cc-compare-grid">
                 <div class="cc-compare-pane"><strong>交叉審核（A 審 B）</strong>\n\n${esc(res.rawOutputs.critiqueA || "無")}</div>
                 <div class="cc-compare-pane"><strong>交叉審核（B 審 A）</strong>\n\n${esc(res.rawOutputs.critiqueB || "無")}</div>
               </div>`
            : ""
        }
      </details>
    </div>`;

  turnEl.querySelector(".btn-copy-answer")?.addEventListener("click", (e) => {
    navigator.clipboard.writeText(res.finalAnswer || "");
    e.target.textContent = "已複製 ✓";
    setTimeout(() => (e.target.textContent = "複製回覆"), 1400);
  });

  turnEl.querySelector(".btn-regen-answer")?.addEventListener("click", () => {
    if (originalPrompt) handleChatSubmit(originalPrompt);
  });

  $("#chat-feed").scrollTop = $("#chat-feed").scrollHeight;
}

async function applyHybridPreset() {
  const res = await api("/api/presets/hybrid-local-cloud", { method: "POST", body: JSON.stringify({}) });
  await refreshModels();
  $("#select-model-a").value = res.localModel.id;
  $("#select-model-b").value = res.cloudModel.id;
  $("#select-strategy").value = "best_of_both";
  $("#select-thinking").value = "deep";
  $("#toggle-tools").checked = true;
  $("#toggle-mcp").checked = true;
  updateTopologyBadge();
}

function resetChatCanvas(title = "雙模型無損融合對話") {
  state.activeSessionId = null;
  state.chatHistory = [];
  state.turnsData = [];
  $("#current-session-title").textContent = title;
  renderSessions();
  $("#chat-feed").innerHTML = `
    <div class="cc-welcome">
      <div class="cc-welcome-spark" aria-hidden="true">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none">
          <path d="M12 1.5L14.6 9.4L22.5 12L14.6 14.6L12 22.5L9.4 14.6L1.5 12L9.4 9.4L12 1.5Z" fill="currentColor"/>
        </svg>
      </div>
      <h2 class="cc-welcome-heading">新的雙模型融合對話</h2>
      <p class="cc-welcome-sub">已啟用無損增益保護（Score(融合) ≥ max(A, B)），可隨時附加檔案／圖片、使用工作區工具或切換深度思考。</p>
    </div>`;
}

async function loadSession(sessionId) {
  const { session } = await api(`/api/sessions/${encodeURIComponent(sessionId)}`);
  state.activeSessionId = session.id;
  state.turnsData = session.turns || [];
  state.chatHistory = [];
  $("#current-session-title").textContent = session.title;
  $("#chat-feed").innerHTML = "";

  if (!state.turnsData.length) {
    resetChatCanvas(session.title);
    state.activeSessionId = session.id;
  } else {
    for (const t of state.turnsData) {
      appendUserTurn(t.prompt, t.attachments || []);
      const holder = document.createElement("div");
      holder.className = "cc-turn";
      $("#chat-feed").appendChild(holder);
      renderAgentTurn(holder, t.result, t.prompt);
      state.chatHistory.push({ role: "user", content: t.prompt });
      state.chatHistory.push({ role: "assistant", content: t.result.finalAnswer });
    }
  }
  switchView("chat");
  renderSessions();
}

async function handleChatSubmit(rawText) {
  const prompt = rawText.trim();
  if (!prompt) return;

  if (prompt === "/清除" || prompt === "/clear") {
    $("#chat-input").value = "";
    resetChatCanvas();
    return;
  }
  if (prompt === "/mcp") {
    $("#chat-input").value = "";
    switchView("mcp");
    return;
  }
  if (prompt === "/指令") {
    $("#chat-input").value = "";
    openInstructionsModal();
    return;
  }
  if (prompt === "/本機雲端" || prompt === "/hybrid") {
    $("#chat-input").value = "";
    await applyHybridPreset();
    appendUserTurn("/本機雲端");
    const note = document.createElement("div");
    note.className = "cc-turn";
    note.innerHTML = `<div class="cc-agent-turn"><div class="cc-agent-meta"><span class="cc-agent-mark">✳ 系統提示</span></div><div class="cc-md"><p>已切換為「本機邊緣模型 × 雲端主力模型」無損增益融合模式，深度思考與 MCP 工具皆已就緒。</p></div></div>`;
    $("#chat-feed").appendChild(note);
    return;
  }

  const modelAId = $("#select-model-a").value;
  const modelBId = $("#select-model-b").value;
  const strategy = $("#select-strategy").value;
  const deepThinking = $("#select-thinking").value;
  const enableTools = $("#toggle-tools").checked;
  const enableMcp = $("#toggle-mcp").checked;
  const attachedSnapshot = [...state.attachments];

  const modelA = state.models.find((m) => m.id === modelAId);
  const modelB = state.models.find((m) => m.id === modelBId);

  appendUserTurn(prompt, attachedSnapshot);
  $("#chat-input").value = "";
  state.attachments = [];
  renderAttachmentBar();
  $("#btn-send").disabled = true;

  const loadingTurn = appendLoadingTurn(modelA?.name || modelAId, modelB?.name || modelBId);
  try {
    const data = await api("/api/agent/fuse", {
      method: "POST",
      body: JSON.stringify({
        sessionId: state.activeSessionId,
        prompt,
        modelAId,
        modelBId,
        strategy,
        deepThinking,
        enableTools,
        enableMcp,
        workMode: state.workMode,
        attachments: attachedSnapshot,
        history: state.chatHistory,
      }),
    });
    if (data.sessionId) state.activeSessionId = data.sessionId;
    $("#current-session-title").textContent = prompt.slice(0, 24);
    renderAgentTurn(loadingTurn, data.result, prompt);
    state.turnsData.push({ prompt, result: data.result });
    state.chatHistory.push({ role: "user", content: prompt });
    state.chatHistory.push({ role: "assistant", content: data.result.finalAnswer });
    refreshSessions().catch(() => {});
    refreshMcpState().catch(() => {});
  } catch (err) {
    loadingTurn.innerHTML = `<div class="cc-error">執行失敗：${esc(err.message)}</div>`;
  } finally {
    $("#btn-send").disabled = false;
  }
}

function readFilesToAttachments(fileList) {
  for (const file of Array.from(fileList || [])) {
    const reader = new FileReader();
    if (file.type.startsWith("image/")) {
      reader.onload = () => {
        state.attachments.push({ name: file.name, kind: "image", dataUrl: reader.result });
        renderAttachmentBar();
      };
      reader.readAsDataURL(file);
    } else {
      reader.onload = () => {
        state.attachments.push({ name: file.name, kind: "text", content: String(reader.result || "") });
        renderAttachmentBar();
      };
      reader.readAsText(file);
    }
  }
}

function updateImportProviderUI() {
  const provider = $("#imp-provider").value;
  $("#imp-api-fields").classList.toggle("hidden", provider === "demo_sandbox");
  const preset = state.providers[provider];
  if (preset) {
    if (preset.defaultBaseUrl) $("#imp-url").value = preset.defaultBaseUrl;
    if (preset.defaultModelId) $("#imp-model-id").value = preset.defaultModelId;
    $("#imp-deployment").value = preset.defaultDeployment || "cloud";
    $("#imp-vram").value = String(preset.defaultVramGb ?? 0);
  }
}

async function openInstructionsModal() {
  const data = await api("/api/instructions");
  $("#inst-textarea").value = data.text || "";
  $("#instructions-modal").classList.remove("hidden");
}

function bindEvents() {
  $$(".cc-nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  $("#btn-new-session").addEventListener("click", () => {
    switchView("chat");
    resetChatCanvas();
  });

  $$(".cc-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$(".cc-mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.workMode = btn.dataset.mode;
    });
  });

  $("#select-model-a").addEventListener("change", updateTopologyBadge);
  $("#select-model-b").addEventListener("change", updateTopologyBadge);
  $("#btn-hybrid-preset").addEventListener("click", applyHybridPreset);

  // 匯出對話為 Markdown
  $("#btn-export-md").addEventListener("click", () => {
    if (!state.turnsData.length) {
      alert("目前對話沒有內容可匯出。");
      return;
    }
    const md = state.turnsData
      .map((t, i) => `## 第 ${i + 1} 輪提問\n\n${t.prompt}\n\n### OmniFuse 無損融合回覆\n\n${t.result.finalAnswer}\n`)
      .join("\n---\n\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `omnifuse_chat_${Date.now()}.md`;
    a.click();
  });

  // 歷史會話點擊／刪除
  $("#session-list").addEventListener("click", async (e) => {
    const delBtn = e.target.closest("[data-del-sess]");
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.dataset.delSess;
      await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (state.activeSessionId === id) resetChatCanvas();
      await refreshSessions();
      return;
    }
    const row = e.target.closest(".cc-session-item");
    if (row) await loadSession(row.dataset.id);
  });

  // 模型庫操作
  $("#model-list").addEventListener("click", async (e) => {
    const testBtn = e.target.closest(".btn-test-model");
    if (testBtn) {
      const id = testBtn.dataset.id;
      testBtn.textContent = "檢測中...";
      try {
        const res = await api(`/api/models/${encodeURIComponent(id)}/test`, { method: "POST" });
        alert(res.ok ? `連線成功：${res.message}` : `提示：${res.message}`);
      } catch (err) {
        alert(`錯誤：${err.message}`);
      } finally {
        testBtn.textContent = "測試連線";
      }
      return;
    }
    const delBtn = e.target.closest(".btn-del-model");
    if (delBtn) {
      if (!confirm("確定從模型庫移除這個模型？")) return;
      await api(`/api/models/${encodeURIComponent(delBtn.dataset.id)}`, { method: "DELETE" });
      await refreshModels();
    }
  });

  // 匯入模型彈窗
  const openImport = () => {
    $("#import-error").classList.add("hidden");
    updateImportProviderUI();
    $("#import-modal").classList.remove("hidden");
  };
  const closeImport = () => $("#import-modal").classList.add("hidden");
  $("#btn-open-import").addEventListener("click", openImport);
  $("#btn-close-modal").addEventListener("click", closeImport);
  $("#btn-cancel-modal").addEventListener("click", closeImport);
  $("#imp-provider").addEventListener("change", updateImportProviderUI);

  $("#import-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#import-error").classList.add("hidden");
    try {
      await api("/api/models/import", {
        method: "POST",
        body: JSON.stringify({
          name: $("#imp-name").value,
          provider: $("#imp-provider").value,
          deployment: $("#imp-deployment").value,
          vramEstimateGb: Number($("#imp-vram").value || 0),
          baseUrl: $("#imp-url").value,
          modelId: $("#imp-model-id").value || $("#imp-name").value,
          apiKey: $("#imp-key").value,
          strengths: $("#imp-strengths").value,
          latencyTier: $("#imp-tier").value,
          fallbackSimulation: $("#imp-fallback").checked,
        }),
      });
      $("#import-form").reset();
      closeImport();
      await refreshModels();
    } catch (err) {
      $("#import-error").textContent = err.message;
      $("#import-error").classList.remove("hidden");
    }
  });

  // 專案指令彈窗
  const closeInst = () => $("#instructions-modal").classList.add("hidden");
  $("#btn-open-instructions").addEventListener("click", openInstructionsModal);
  $("#btn-close-inst").addEventListener("click", closeInst);
  $("#btn-cancel-inst").addEventListener("click", closeInst);
  $("#instructions-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await api("/api/instructions", { method: "POST", body: JSON.stringify({ text: $("#inst-textarea").value }) });
    closeInst();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeImport();
      closeInst();
    }
  });

  // 檔案附加、拖放與引用工作區檔案
  $("#btn-attach-file").addEventListener("click", () => $("#file-attach-input").click());
  $("#file-attach-input").addEventListener("change", (e) => {
    readFilesToAttachments(e.target.files);
    e.target.value = "";
  });
  $("#attachment-bar").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-rm-att]");
    if (rm) {
      state.attachments.splice(Number(rm.dataset.rmAtt), 1);
      renderAttachmentBar();
    }
  });

  const composer = $("#chat-form");
  composer.addEventListener("dragover", (e) => {
    e.preventDefault();
    composer.classList.add("drag-over");
  });
  composer.addEventListener("dragleave", () => composer.classList.remove("drag-over"));
  composer.addEventListener("drop", (e) => {
    e.preventDefault();
    composer.classList.remove("drag-over");
    if (e.dataTransfer?.files?.length) readFilesToAttachments(e.dataTransfer.files);
  });

  $("#btn-ref-workspace").addEventListener("click", async () => {
    const data = await api("/api/tools");
    if (!data.files.length) {
      alert("工作區目前還沒有檔案，可以先讓 Agent 寫入檔案或手動放檔案進 agent_workspace。");
      return;
    }
    const listStr = data.files.map((f, i) => `${i + 1}. ${f.path}`).join("\n");
    const picked = prompt(`請輸入要附加到對話的工作區檔案名稱：\n${listStr}`, data.files[0].path);
    if (!picked) return;
    const readRes = await api("/api/tools/call", {
      method: "POST",
      body: JSON.stringify({ name: "read_file", arguments: { path: picked.trim() } }),
    });
    state.attachments.push({ name: `@${picked.trim()}`, kind: "text", content: readRes.result.output.content });
    renderAttachmentBar();
  });

  // 發送對話與複製程式碼按鈕委派
  $("#chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleChatSubmit($("#chat-input").value);
  });
  $("#chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleChatSubmit($("#chat-input").value);
    }
  });
  $("#chat-feed").addEventListener("click", (e) => {
    const starter = e.target.closest(".cc-starter");
    if (starter) {
      handleChatSubmit(starter.dataset.prompt);
      return;
    }
    const copyBtn = e.target.closest(".cc-copy-code");
    if (copyBtn) {
      const codeEl = copyBtn.closest(".cc-code-wrap")?.querySelector("pre code");
      if (codeEl) {
        navigator.clipboard.writeText(codeEl.textContent || "");
        copyBtn.textContent = "已複製 ✓";
        setTimeout(() => (copyBtn.textContent = "複製程式碼"), 1400);
      }
    }
  });

  // MCP 頁面控制
  $("#btn-refresh-mcp").addEventListener("click", () => refreshMcpState());
  $("#btn-save-perms").addEventListener("click", async () => {
    await api("/api/tools/config", {
      method: "POST",
      body: JSON.stringify({
        permissions: {
          fs_read: $("#perm-fs-read").checked,
          fs_write: $("#perm-fs-write").checked,
          run_script: $("#perm-run-script").checked,
        },
      }),
    });
    alert("工作區安全權限已更新。");
    await refreshMcpState();
  });

  $("#mcp-server-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await api("/api/mcp/servers", {
      method: "POST",
      body: JSON.stringify({ name: $("#mcp-srv-name").value, url: $("#mcp-srv-url").value }),
    });
    $("#mcp-server-form").reset();
    await refreshMcpState();
  });

  $("#external-mcp-list").addEventListener("click", async (e) => {
    const delBtn = e.target.closest("[data-del-mcp]");
    if (!delBtn) return;
    await api(`/api/mcp/servers/${encodeURIComponent(delBtn.dataset.delMcp)}`, { method: "DELETE" });
    await refreshMcpState();
  });

  $("#workspace-files-list").addEventListener("click", async (e) => {
    const row = e.target.closest(".cc-file-row");
    if (!row) return;
    try {
      const data = await api("/api/tools/call", {
        method: "POST",
        body: JSON.stringify({ name: "read_file", arguments: { path: row.dataset.path } }),
      });
      $("#workspace-file-preview").textContent = data.result.output.content;
    } catch (err) {
      $("#workspace-file-preview").textContent = `讀取失敗：${err.message}`;
    }
  });
}

bindEvents();
Promise.all([refreshModels(), refreshSessions(), refreshMcpState()]).catch((err) => {
  $("#model-list").innerHTML = `<div class="cc-error">初始化失敗：${esc(err.message)}</div>`;
});
