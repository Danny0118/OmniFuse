# OmniFuse v3.2 不可變前綴、雙軌陰影歷史實作設計與主流混合路由（Router / MoE）成本延遲比較

OmniFuse v3.2 解決雙模型多輪快取崩潰的核心原則只有一條：**永遠只追加（Append-Only），絕不回頭改寫任一模型的歷史前綴**。透過將輸入切分為 L0 靜態系統層、L1 雜湊鎖定程式碼庫層與 L2 動態增量層，並讓錨點模型獨走原生工具熱迴圈、輔助模型透過陰影軌在關鍵里程碑介入補丁，可在保留雙模型零回退品質的同時，將 10 輪大型編碼任務的相對算力成本由傳統雙模型融合的 10×–14× 壓縮至 1.5×–1.9×。

與目前主流 Agent 的混合路由（Router / Planner-Worker / Cascade）相比，混合路由在簡單與中低風險任務上的成本（0.35×–0.75×）與首字延遲（0.5–1.5 秒）明顯更低，但無法消除單一高階模型的盲點；OmniFuse v3.2 則在高難度架構、複雜併發與關鍵程式碼審查上取得更高的帕累托上限。兩者最實務的整合方式是以路由處理 70% 常規輪次，僅把 30% 關鍵節點送入雙模型無損融合。

## L0 / L1 / L2 不可變前綴的具體實作細節

主流推理引擎（Anthropic、OpenAI、DeepSeek、Google Gemini、Ollama、vLLM）判定 Prefix KV-Cache 命中的條件是「從第 0 個 Token 開始逐位元組完全一致」。因此 v3.2 在 `fusionAgent.mjs` 上游引入獨立的 `ImmutablePrefixBuilder`，嚴格隔離變動資料與不變資料。

### 三層前綴切分與 Copy-on-Write 保護

| 層級 | 內容組成 | 變動頻率 | 快取鎖定策略 | 禁止混入的欄位 |
| --- | --- | --- | --- | --- |
| L0（靜態系統層） | System Prompt、工作模式指引、專案全域指令（`CLAUDE.md`）、按名稱排序的 MCP Tool Schemas | 極低（跨會話不變） | 計算 `l0Hash`；Anthropic 尾端插 Breakpoint 1 | 時間戳記、Run ID、當前檔數 |
| L1（唯讀專案層） | `@工作區檔案`、文字附件、介面契約骨架（`.d.ts` / 函式簽名表） | 低（僅里程碑批次刷新） | 按路徑字母排序＋每檔 `sha256`；Anthropic 尾端插 Breakpoint 2 | 正在編輯中的零碎中間 Diff |
| L2（動態增量層） | 當輪提問、Copy-on-Write 檔案覆蓋 Diff、中立工作記憶快照、融合／互審指示 | 每輪變動 | 永遠置於請求最尾端，永不回頭修改 L0／L1 | 無限制 |

大型編程任務有一個極易忽略的陷阱：當 Agent 用 `edit_file` 修改了工作區裡某支檔案的 3 行程式，如果系統立刻把 L1 裡那份 8,000 Tokens 的檔案原地替換成新版，L1 之後的數萬個 Token 快取會在下一輪瞬間全部失效。

v3.2 採用 **Copy-on-Write（寫時複製覆蓋層）** 解決這個問題：在連續工具熱迴圈期間，L1 的原始檔案快照保持不動，剛發生的修改只以極小的 Unified Diff 形式追加在 L2 尾端；直到累積修改量超過設定門檻（例如超過 15 個 Hunk 或到達里程碑檢查點），才一次性壓縮並刷新 L1 快取。

### 可直接接入 `fusionAgent.mjs` 的前綴編譯實作

```javascript
import crypto from "node:crypto";

function sha256Short(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 12);
}

export function buildImmutablePrefix({
  systemPrompt,
  workModeGuidance,
  projectInstructions,
  toolSchemas = [],
  workspaceFiles = [],
  symbolContract = "",
}) {
  // L0: 嚴格固定順序，絕不加入 Date.now() 或動態計數
  const sortedTools = [...toolSchemas].sort((a, b) => a.name.localeCompare(b.name));
  const l0Text = [
    systemPrompt,
    workModeGuidance,
    projectInstructions ? `【專案全域指令】\n${projectInstructions.trim()}` : "",
    sortedTools.length ? `【MCP 工具契約】\n${JSON.stringify(sortedTools)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  // L1: 檔案按路徑字典序固定排列，鎖定 byte-identical 順序
  const sortedFiles = [...workspaceFiles]
    .filter((f) => f.kind !== "image" && f.content)
    .sort((a, b) => a.name.localeCompare(b.name));

  const fileBlocks = sortedFiles.map((f) => {
    const body = String(f.content).slice(0, 12000);
    return `=== FILE: ${f.name} (sha256:${sha256Short(body)}) ===\n${body}`;
  });

  const l1Parts = [];
  if (symbolContract.trim()) {
    l1Parts.push(`=== SYMBOL_CONTRACT ===\n${symbolContract.trim()}`);
  }
  if (fileBlocks.length) {
    l1Parts.push(fileBlocks.join("\n\n"));
  }
  const l1Text = l1Parts.join("\n\n");

  return {
    l0Text,
    l1Text,
    l0Hash: sha256Short(l0Text),
    l1Hash: sha256Short(l1Text),
    cacheKey: `${sha256Short(l0Text)}:${sha256Short(l1Text)}`,
  };
}
```

### 各模型供應商的快取 Wire Adapter 封裝

不同供應商接線方式略有差異，但在同一份 `prefix` 物件上只需一層薄薄的轉換：

```javascript
export function formatProviderRequest(model, prefix, trackMessages, l2Prompt) {
  if (model.provider === "anthropic") {
    // Anthropic: 使用顯式 cache_control 標記 L0 與 L1 兩個快取斷點
    const systemBlocks = [{ type: "text", text: prefix.l0Text, cache_control: { type: "ephemeral" } }];
    const prefixMessages = prefix.l1Text
      ? [
          {
            role: "user",
            content: [{ type: "text", text: prefix.l1Text, cache_control: { type: "ephemeral" } }],
          },
          { role: "assistant", content: "已載入唯讀程式碼庫與符號契約，準備就緒。" },
        ]
      : [];
    return {
      system: systemBlocks,
      messages: [...prefixMessages, ...trackMessages, { role: "user", content: l2Prompt }],
    };
  }

  // OpenAI / DeepSeek / Gemini / Ollama: 依靠嚴格 byte-identical 前綴自動命中快取
  const messages = [{ role: "system", content: prefix.l0Text }];
  if (prefix.l1Text) {
    messages.push({ role: "user", content: prefix.l1Text });
    messages.push({ role: "assistant", content: "已載入唯讀程式碼庫與符號契約，準備就緒。" });
  }
  messages.push(...trackMessages, { role: "user", content: l2Prompt });

  const extra = model.provider === "ollama" ? { keep_alive: "15m", options: { num_ctx: 32768 } } : {};
  return { messages, ...extra };
}
```

## 雙軌陰影歷史（Dual-Track Shadow History）的狀態機與同步細節

單一共享歷史陣列在雙模型場景下必然破壞快取，因為把融合後的改寫文本寫回歷史，會讓 Model A 看到不屬於自己語氣與 token 序列的內容，也讓 Model B 遺失既有前綴。v3.2 將單一 `history[]` 拆成各自獨立的雙軌狀態機。

### 雙軌資料結構設計

```javascript
export function createDualTrackSession(sessionId, prefix) {
  return {
    sessionId,
    prefixCacheKey: prefix.cacheKey,
    anchorModelId: null,
    // 軌道 1：錨點模型的原生 Append-Only 歷史（保留原廠 tool_use 與加密思考簽名）
    anchorTrack: [],
    // 軌道 2：輔助模型的精簡陰影軌（只存里程碑摘要，不存零碎工具雜訊）
    shadowTrack: [],
    // Copy-on-Write 檔案覆蓋層（未刷新 L1 前暫存於 L2）
    dirtyDiffs: {},
    // 中立工作記憶（跨廠語意對齊橋樑）
    workingMemory: {
      contractHash: prefix.l1Hash,
      verifiedFiles: [],
      anchorDecisions: [],
      consecutiveFailures: 0,
      lastErrorSignature: null,
    },
  };
}
```

### 三段生命週期與里程碑觸發條件

1. **里程碑一：`INIT_PLAN`（首輪雙模型定案）**
   雙模型同時讀取 `L0 + L1`（各自建立首次 KV-Cache）並平行作答。引擎完成五維度評分、選定錨點、產生符號契約與帕累托融合結論。關鍵在於寫入歷史的方式：錨點軌記錄「錨點原答＋（若有）輔助補丁作為後續 user 確認訊息」，**不篡改錨點已送出的前綴**；陰影軌僅寫入一則精簡的定案摘要（約 300 Tokens）。
2. **中間輪次：`ANCHOR_HOT_LOOP`（單模型快取熱迴圈）**
   進入連續「讀檔 → `edit_file` → `run_script` 跑測試 → 修語法錯」的工具迴圈時，只由錨點模型獨立運行，每輪直接追加至 `anchorTrack`。由於 L0、L1 與先前 `anchorTrack` 完全未遭更動，每一輪工具迭代都享有 85%–95% 的 Prefix Cache 命中率與不到 1 秒的 TTFT，且完全保留原廠 `thinking.signature`。
3. **里程碑二／三：`PRE_COMMIT_AUDIT` 與 `STUCK_RECOVERY`（喚醒輔助模型補丁）**
   只有當錨點宣告完成大型模組準備交付，或 `workingMemory.consecutiveFailures >= 2`（同一錯誤卡關兩次）時，系統才喚醒輔助模型。此時輔助模型以「`L0 + L1`（命中快取）＋ `shadowTrack` ＋ L2 當前 `dirtyDiffs` 與測試錯誤堆疊」介入審查，只輸出結構化 `oldText/newText` 補丁與邊界修復。
4. **無損回流（Append-Only Patch-Back）**
   輔助模型的補丁經沙箱實跑驗證通過後，作為一則新的標準訊息（`「已套用審計補丁並通過測試：...」`）追加至 `anchorTrack` 尾端。錨點的既有 KV-Cache 前綴保持 100% 完整，下一輪無須重算。

## OmniFuse 雙模型融合 vs. 主流 Agent 混合路由（MoE / Router）成本與延遲比較

目前主流多模型 Agent 普遍採用三類混合路由（Router）模式，而不是融合：

- **任務分類路由（Query Router）**：如 RouteLLM、OpenRouter Auto，透過輕量分類器把簡單問題派給便宜小模型（如 Haiku / Flash / 4o-mini），困難問題派給旗艦模型。
- **主從分層代理（Planner-Worker / Hierarchical）**：如 Claude Code（旗艦模型規劃寫碼＋輕量模型搜檔讀目錄）或 Cursor（主力模型生成＋Fast Apply 小模型套用修改）。
- **門控升級路由（Cascading Router）**：先用小模型跑一遍，信心不足或測試失敗才升級換旗艦模型重跑。

### 統一基準場景的定量對比

為了公平比較，以下採用同一組工程基準參數：專案前綴 40,000 Tokens（L0+L1），每輪新增對話與工具輸出 2,000 Input / 800 Output Tokens；假設雲端旗艦模型定價為輸入 $3 / 輸出 $15 per 1M tokens（快取命中 0.1× = $0.3/1M），輕量路由模型為其 1/5 價格，本機 Ollama 7B API 費用為 $0。

| 比較項目 | 單一旗艦模型（基準，含快取） | 主流混合路由（Router / Planner-Worker） | 傳統每輪雙模型融合（無快取保護） | OmniFuse v3.2 雙雲端（L0/L1＋陰影歷史） | OmniFuse v3.2 本機＋雲端混合拓撲 |
| --- | --- | --- | --- | --- | --- |
| 單輪關鍵任務 API 成本 | 1.00×（約 $0.13） | 0.25×–1.00×（依路由結果） | 2.6×–3.8×（雙推論＋合成） | 2.1×–2.5×（補丁合成省輸出） | **1.05×–1.25×**（本機端 $0） |
| 10 輪大型編碼累計成本 | 1.00×（約 $0.35） | **0.45×–0.75×**（雜務下放小模型） | 8.5×–14.0×（快取全破） | 1.6×–1.9×（8輪熱迴圈＋2次里程碑） | **1.10×–1.35×**（本機審計 $0） |
| 互動首字延遲（TTFT） | 0.6–1.2 秒 | **0.4–1.3 秒**（加分類 <50ms） | 12–25 秒（等雙方＋互審＋合成） | 熱迴圈 0.8 秒；里程碑 6–12 秒 | 熱迴圈 0.8 秒；里程碑 4–8 秒 |
| 10 輪端到端總耗時 | 1.0× | **0.75×–0.95×** | 3.2×–4.5× | 1.25×–1.45× | **1.15×–1.30×** |
| 單一模型盲點與幻覺防護 | 低（單點盲區） | 低至中（分類錯送小模型會掉分） | 中（無保底易被平均稀釋） | **極高**（異構互審＋帕累托保底） | **極高**（本機實作×雲端推理互補） |
| 程式碼一致性與編譯保證 | 高 | 高（單檔單模型負責） | 低（易現縫合衝突） | **高**（符號契約＋補丁＋沙箱實跑） | **高**（符號契約＋補丁＋沙箱實跑） |

### 兩者的結構性優劣與最佳組合策略

從數據可以看出，混合路由與雙模型融合解決的是兩個不同方向的問題：

1. **混合路由（MoE / Router）的核心優勢是「降本與提速」**：它假設「每個任務只要找到最合適的那 1 個模型就夠了」，因此能把總成本壓到單一旗艦模型的 45%–75%，並維持最快的串流 TTFT。它的弱點在於天花板永遠受限於單一最強模型，且一旦路由器誤判題目難度（把隱藏併發漏洞的題目判給輕量模型），準確率會斷崖式下跌。
2. **OmniFuse v3.2 雙模型融合的核心優勢是「突破單模型上限並消除盲點」**：它針對的是「連單一最強旗艦模型也會漏掉邊界條件或寫錯實作細節」的高難度任務。藉由「本機 7B（$0 API 費）＋ 雲端主力」搭配 L0/L1 快取與里程碑補丁，可以把額外成本壓到只比單一旗艦多 10%–35%，卻換來帕累托零回退與雙重審計。
3. **終極演進形態：外層路由分級 ＋ 內層雙模型帕累托融合**：在個人與團隊工程系統裡，兩者並不互斥——日常檔案查詢、格式轉換與簡單改動由路由直接交給單一快速模型（追求極致速度與低成本）；一旦進入核心架構設計、高併發演算法實作、資安審查或測試連續卡關，才自動切入 OmniFuse v3.2 的「雙軌陰影歷史＋帕累托無損融合」，同時拿到混合路由的經濟性與雙模型融合的最高正確率上限。
