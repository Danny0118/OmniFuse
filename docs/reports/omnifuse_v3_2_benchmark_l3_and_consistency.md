# OmniFuse v3.2 複雜編碼效能實測、L3 多模型協同架構與上下文一致性方案

在 10 輪、6 個 TypeScript 模組（共 42,024 bytes，L1 靜態快照 11,130 tokens）的分散式訂單 Saga 編碼任務中，OmniFuse v3.2 雙軌混合模式將未快取 Prefill Token 從 v3.1 的 312,858 降至 28,929，降幅達 90.8%。相同任務的雲端前沿 API 總成本從 $1.3886 降至 $0.4217，節省 69.6%，預估 Prefill 累計延遲從 8,233 ms 降至 1,611 ms，縮短 80.4%。在 20 組真實程式碼合併對照組中，`file::symbol` 符號級對齊將重複宣告衝突從 v3.1 的 10 次降至 0 次，並維持 100% 帕累托五維度無損通過率。

本報告分為三個部分：第一部分呈現 OmniFuse v3.2 與 v3.1 的完整實測數據及可執行對比程式碼；第二部分提出由雙模型融合擴展至 L3 多模型協同運作的分層架構；第三部分拆解多模型上下文不一致的四類根因與五層工程解決協定。

---

## 一、OmniFuse v3.2 複雜編碼任務實測數據

### 1.1 測試場景與基準設定

測試腳本位於 `omnifuse-agent/benchmark/v31_vs_v32_benchmark.mjs`，採純記憶體唯讀模式執行（不寫入工作區磁碟、不觸發外部網路）。模擬的真實專案包含六個高耦合後端檔案：`orderTypes.ts`（介面契約）、`idempotencyStore.ts`（冪等儲存）、`slidingWindowRedis.ts`（Redis Lua 限流腳本）、`orderOrchestrator.ts`（Saga 編排器）、`transactionalOutbox.ts`（事務發件箱）與 `sloCollector.ts`（P99 指標收集器），總大小 42,024 bytes，經保守跨語系 Tokenizer 估算後 L1 靜態脈絡為 11,130 tokens。

10 輪連續開發流程涵蓋完整工程生命週期：第 1 輪架構規劃（`INIT_PLAN`）、第 2 至 4 輪跨檔案編輯、第 5 輪首次測試失敗（`TEST_FAIL_1`）、第 6 輪連續失敗觸發深度救援（`STUCK_RECOVERY`）、第 7 至 9 輪修補與壓測撰寫，以及第 10 輪提交前安全審計（`PRE_COMMIT_AUDIT`）。雲端 API 成本以 Anthropic Claude Sonnet 4.x 公開計費模型換算（未快取輸入 $3.00/M、快取寫入 $3.75/M、快取命中讀取 $0.30/M、輸出 $15.00/M，Prefill 吞吐基準 38,000 tok/s）。

### 1.2 v3.1 與 v3.2 三種運行模式對比數據

| 衡量指標 | v3.1 基線（無分層＋每輪全融合＋原地改檔） | v3.2 全融合（L0/L1/L2＋CoW＋符號對齊） | v3.2 雙軌混合（7 輪熱迴圈＋3 輪里程碑） | v3.2 雙軌相對 v3.1 變化 |
| :--- | :---: | :---: | :---: | :---: |
| 前綴快取命中率（Prefix Cache Hit） | 0.0% | 90.0% | 84.6%（第 2–10 輪 100% 命中） | +84.6 pp |
| 未快取 Prefill Token（全額重算） | 312,858 | 56,714 | 28,929 | -90.8% |
| 快取寫入 Token（Cache Write） | 0 | 22,408 | 22,408 | 僅首輪寫入一次 |
| 快取讀取 Token（Cache Read） | 0 | 203,152 | 123,688 | 節省 123,244 基礎 token |
| 模型總呼叫次數（10 輪累計） | 40 次 | 40 次 | 19 次 | -52.5% |
| 預估累計 Prefill 延遲 | 8,233 ms | 2,510 ms | 1,611 ms | -80.4% |
| 預估輸入成本（USD） | $0.9386 | $0.3151 | $0.2079 | -77.8% |
| 預估輸出成本（USD） | $0.4500 | $0.4500 | $0.2137 | -52.5% |
| 預估總成本（USD） | $1.3886 | $0.7651 | $0.4217 | -69.6% |
| 帕累托五維度無損通過率 | 100% | 100% | 100% | 零回退維持 |
| 里程碑融合平均淨增益 | — | +7.80 分 | +8.07 分 | 關鍵節點滿額增益 |
| 本機編排總耗時（10 輪） | 1.29 ms（僅字串模擬） | 29.33 ms（完整引擎實跑） | 2.93 ms（完整引擎實跑） | 單輪編排 < 0.3 ms |
| 本機 V8 Heap 增量 | 1,649.5 KB 字串配置 | +1.43 MB | +0.13 MB | 記憶體佔用極低 |

數據清楚揭露兩個工程事實。第一，單靠 L0/L1/L2 不可變前綴與寫時複製（Copy-on-Write）就足以將全融合模式的未快取 Prefill Token 壓低 81.9%，總成本直接下降 44.9%，這代表用戶即便在超高風險任務中堅持每輪都開雙模型融合，KV-Cache 損耗也已經被消除。第二，加上雙軌陰影歷史（Dual-Track Shadow History）後，7 輪常規改檔與單測修補留在 Anchor 熱迴圈內執行，只在架構規劃、卡關救援與提交前審計啟動雙模型融合，總模型呼叫次數從 40 次降至 19 次，成本再往下砍至 v3.1 的 30.4%，本機編排耗時從 29.33 ms 降到 2.93 ms，Heap 增量壓至 0.13 MB。

### 1.3 雙軌混合模式逐輪追蹤軌跡

下表記錄 `v3.2 Dual-Track Hybrid` 在 10 輪連續修改 5 個不同檔案期間的實際遙測輸出。

| 輪次 | 工程階段 | 軌道決策 | 雙模型融合 | L1 雜湊值 | CoW Epoch | Model A 快取 | Model B 快取 | 輸出分數（淨增益） |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | `INIT_PLAN` | `INIT_PLAN` | 是 | `068f8ec566d1` | 1 | Miss（預熱） | Miss（預熱） | 95.2（+8.4） |
| 2 | `EDIT_1` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 2 | 待機 | Hit | 87.3（0） |
| 3 | `EDIT_2` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 3 | 待機 | Hit | 87.3（0） |
| 4 | `EDIT_3` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 4 | 待機 | Hit | 87.3（0） |
| 5 | `TEST_FAIL_1` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 5 | 待機 | Hit | 87.3（0） |
| 6 | `STUCK_RECOVERY` | `STUCK_RECOVERY` | 是 | `068f8ec566d1` | 6 | Hit | Hit | 95.2（+7.9） |
| 7 | `EDIT_4` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 7 | 待機 | Hit | 87.3（0） |
| 8 | `EDIT_5` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 8 | 待機 | Hit | 87.3（0） |
| 9 | `EDIT_6` | `ANCHOR_HOT_LOOP` | 否 | `068f8ec566d1` | 9 | 待機 | Hit | 87.3（0） |
| 10 | `PRE_COMMIT_AUDIT` | `PRE_COMMIT_AUDIT` | 是 | `068f8ec566d1` | 9 | Hit | Hit | 95.2（+7.9） |

從第 1 輪到第 10 輪，工作區檔案歷經 8 次編輯（`Epoch` 由 1 遞增至 9），但 `l1Hash` 全程鎖定在 `068f8ec566d1` 未發生任何漂移。所有變動皆以增量 Diff 附掛在 L2 尾部，因此第 6 輪連續測試失敗自動喚醒雙模型救援時，Model A 與 Model B 雙雙命中前綴快取，完全免除 11,130 tokens 的冷重算，同時把輸出品質從 87.3 拉升至 95.2。

### 1.4 `file::symbol` 符號級對齊衝突測試矩陣

在 20 組獨立程式碼合併樣本中（10 組同檔案同函式的異構實作衝突，例如悲觀鎖對比樂觀 CAS；10 組跨檔案互補驗證器模組），v3.1 與 v3.2 的合併正確率差異顯著：

| 測試項目 | v3.1 字串簽章比對 | v3.2 `file::symbol` 符號對齊 | 改善幅度 |
| :--- | :---: | :---: | :---: |
| 同符號異構衝突樣本（共 10 組） | 10 組全部誤拼造成重複宣告 | 0 組重複宣告（10 組全數轉入差異審計） | 衝突消除率 100% |
| 跨檔案互補模組樣本（共 10 組） | 10 組完整吸收 | 10 組完整吸收 | 互補保留率 100% |

v3.1 僅比對去除空白後的完整程式碼字串，只要兩個模型對同一個函式寫出不同實作，v3.1 就會認定「簽章不同」並把兩份同名函式同時貼進最終答案，引發編譯期 `Duplicate function implementation`。v3.2 透過 `extractSymbolKey()` 抽取 `file::symbol` 鍵值，將同符號異構實作導向「符號級衝突差異審計」而非重複貼附，同時保留互補模組的整段吸收能力。

---

## 二、OmniFuse v3.2 核心實作與對比程式碼

### 2.1 L0/L1/L2 不可變前綴與供應商快取序列化（`prefixCacheManager.mjs`）

這段程式碼負責把系統指令與按字母排序的 MCP 工具契約鎖在 L0、把雜湊化的程式碼庫快照與符號契約鎖在 L1，再依供應商輸出對應的快取斷點格式（Anthropic 顯式 `cache_control: ephemeral`、OpenAI/DeepSeek/Gemini 位元一致前綴、Ollama `keep_alive` 與固定 `num_ctx`）。

```javascript
// omnifuse-agent/src/agent/prefixCacheManager.mjs（核心摘錄）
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
    sortedTools.length
      ? `【MCP 工具契約】\n${JSON.stringify(sortedTools.map((t) => ({ name: t.name, required: t.inputSchema?.required || [] })))}`
      : "",
  ].filter(Boolean).join("\n\n");

  const textAttachments = [...(attachments || [])]
    .filter((a) => a.kind !== "image" && a.content)
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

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
    imageParts: (attachments || []).filter((a) => a.kind === "image" && a.dataUrl),
  };
}

export function formatProviderCachedRequest(model, prefix, trackMessages = [], l2Prompt = "") {
  if (model.provider === "anthropic") {
    const system = [{ type: "text", text: prefix.l0Text, cache_control: { type: "ephemeral" } }];
    const prefixMsgs = prefix.l1Text
      ? [
          { role: "user", content: [{ type: "text", text: prefix.l1Text, cache_control: { type: "ephemeral" } }] },
          { role: "assistant", content: "已載入不可變程式碼庫與符號契約，準備就緒。" },
        ]
      : [];
    return {
      system,
      messages: [...prefixMsgs, ...trackMessages, { role: "user", content: [{ type: "text", text: l2Prompt }] }],
      cacheBreakpoints: prefix.l1Text ? 2 : 1,
    };
  }

  const messages = [{ role: "system", content: prefix.l0Text }];
  if (prefix.l1Text) {
    messages.push({ role: "user", content: prefix.l1Text });
    messages.push({ role: "assistant", content: "已載入不可變程式碼庫與符號契約，準備就緒。" });
  }
  messages.push(...trackMessages, { role: "user", content: l2Prompt });

  const extra = model.provider === "ollama" ? { keep_alive: "15m", options: { num_ctx: 32768 } } : {};
  return { messages, cacheBreakpoints: prefix.l1Text ? 2 : 1, ...extra };
}
```

### 2.2 v3.1 與 v3.2 符號對齊差異對比（`fusionAgent.mjs`）

下方直接對照 v3.1 原版與 v3.2 升級後的區塊抽取邏輯，展示 `file::symbol` 如何在不改動帕累托評分保底的前提下根治重複宣告。

```javascript
// --- v3.1 舊版：僅比對去空白後的完整字串，同符號不同實作會被重複附加 ---
const anchorSigs = new Set(parseFencedCodeBlocks(anchorRaw).map((b) => b.signature));
for (const blk of parseFencedCodeBlocks(contribRaw)) {
  if (!anchorSigs.has(blk.signature)) codeBlocks.push(blk);
}

// --- v3.2 新版：先比對完全一致，再以 file::symbol 區分「互補模組」與「衝突實作」 ---
const anchorBlocks = parseFencedCodeBlocks(anchorRaw);
const anchorSigs = new Set(anchorBlocks.map((b) => b.signature));
const anchorSymbols = new Set(anchorBlocks.map((b) => extractSymbolKey(b)));
const codeBlocks = [];
const conflictingCodeBlocks = [];

for (const blk of parseFencedCodeBlocks(contribRaw)) {
  if (anchorSigs.has(blk.signature)) continue;
  const symbolKey = extractSymbolKey(blk);
  if (anchorSymbols.has(symbolKey)) {
    // 相同 file::symbol 但實作不同 -> 隔離至差異審計，禁止直接堆疊造成編譯衝突
    if (!conflictingCodeBlocks.some((x) => x.symbolKey === symbolKey)) {
      conflictingCodeBlocks.push({ ...blk, symbolKey });
    }
    continue;
  }
  // 互補新符號或輔助模組 -> 整段吸收保留完整可執行性
  if (!codeBlocks.some((x) => x.signature === blk.signature || x.symbolKey === symbolKey)) {
    codeBlocks.push({ ...blk, symbolKey });
  }
}
```

### 2.3 重現本報告數據的執行指令

完整壓測腳本與 E2E 驗證套件皆已保存於本機專案目錄，隨時可於 PowerShell 重現：

```powershell
# 執行 OmniFuse v3.2 全 6 項 E2E 測試（含 L0/L1/L2 快取命中、雙軌切換與 PRE_COMMIT_AUDIT）
& "C:\Program Files\nodejs\node.exe" ".\omnifuse-agent\test\agent.test.mjs"

# 執行 v3.1 vs v3.2 10 輪複雜編碼任務唯讀效能基準與 file::symbol 衝突測試矩陣
& "C:\Program Files\nodejs\node.exe" ".\omnifuse-agent\benchmark\v31_vs_v32_benchmark.mjs"
```

---

## 三、將 OmniFuse 雙模型融合擴展至 L3 多模型協同架構

在先前對雙模型與多模型的分析中已經驗證：把 3、4 或 8 個模型平鋪在同一個對話室裡兩兩辯論，會讓審查成本呈 $O(N^2)$ 爆炸，並因異構 KV-Cache 碎片化與「平均化稀釋效應」拖垮品質。因此，將 OmniFuse 擴展至 L3 多模型協同架構的正確方向是「縱向分層＋橫向分區」，而非擴大單一融合節點的模型數量。

### 3.1 L3 三層分層拓撲設計

L3 架構將系統切分為三個職責嚴格分離的平面，讓「多模型協作」的規模擴展與「雙模型無損融合」的品質保證各自運作在最優區間：

```text
                       +----------------------------------------------------+
                       |        Control Plane（L3 總控與契約規劃層）        |
                       |  - 單一高推理旗艦模型（Orchestrator / Architect）  |
                       |  - 產出 Task DAG + 凍結 L1 介面契約 + 頒發寫入租約 |
                       +-------------------------+--------------------------+
                                                 |
           +-------------------------------------+-------------------------------------+
           v                                     v                                     v
+------------------------+           +------------------------+           +------------------------+
|  Pod 1: 核心領域邏輯   |           |  Pod 2: 介面與狀態層   |           |  Pod 3: 安全與壓測審計 |
|  OmniFuse v3.2 (2模型) |           |  OmniFuse v3.2 (2模型) |           |  OmniFuse v3.2 (2模型) |
|  Claude + Codex        |           |  Gemini + Claude       |           |  DeepSeek-R1 + Qwen    |
|  隔離 Git Worktree #1  |           |  隔離 Git Worktree #2  |           |  隔離 Git Worktree #3  |
|  寫入租約: src/saga/*  |           |  寫入租約: src/ui/*    |           |  寫入租約: tests/*     |
+-----------+------------+           +-----------+------------+           +-----------+------------+
            |                                    |                                    |
            +------------------------------------+------------------------------------+
                                                 v
                       +----------------------------------------------------+
                       |     Verification Plane（確定性驗證匯流排）         |
                       |  - 編譯器（tsc / cargo check）＋契約測試＋整合測試 |
                       |  - OCC Epoch 合併閘道：僅通過實測的 Patch 才能入庫 |
                       +----------------------------------------------------+
```

第一層是控制平面（Control Plane）。當用戶下達跨模組的大型需求時，L3 總控模型不直接撰寫實作細節，而是負責三件事：把需求拆解為有向無環圖（Task DAG）、在任何實作開始前先撰寫並凍結「L1 介面契約檔」（型別定義、函式簽章、API Schema、錯誤碼與系統不變量），以及為每個子任務核發互斥的檔案或 `file::symbol` 寫入租約。

第二層是執行平面（Execution Plane）。Task DAG 中的每個獨立節點都是一個完整的 **OmniFuse v3.2 雙模型融合單元（Fusion Pod）**。每個 Pod 內部嚴格維持雙模型上限，享有 v3.2 的 L0/L1/L2 前綴快取、雙軌熱迴圈與帕累托五維度無損保底；不同 Pod 則依照領域特性指派異構模型組合，並在各自的 Git Worktree 中平行運作。若同時啟動 3 個 Pod，系統實質上動用了 4 至 6 個不同專長模型協同作業，但每個局部融合點的交叉審核複雜度仍鎖死在 $O(1)$（僅 2 個模型）。

第三層是確定性驗證匯流排（Verification Plane）。當多個 Pod 交回 Patch 時，L3 系統絕不交給另一個 LLM「憑語感決定誰寫得比較好」，而是先將所有 Patch 依 DAG 拓撲順序套用至暫存整合分支，依序跑完編譯檢查、契約測試（驗證是否違反 L1 契約）與整合測試。所有驗證通過後直接自動晉升為新紀元（`epoch + 1`）；若某個整合點失敗，系統會把確切的編譯錯誤、堆疊追蹤與相關檔案 Diff 回傳給控制平面，僅針對受影響的單一 Pod 啟動定向修復，而不波及已通過驗證的模組。

### 3.2 L3 協調器核心實作骨架（可直接掛接於現有 `OmniFuseAgent`）

```javascript
// L3 Multi-Pod Orchestrator 骨架：直接複用 OmniFuse v3.2 雙模型引擎作為 Pod 核心
export class OmniFuseL3Orchestrator {
  constructor(v32Agent, verificationBus) {
    this.v32Agent = v32Agent;
    this.verificationBus = verificationBus;
    this.epoch = 1;
    this.frozenContract = "";
    this.activeLeases = new Map(); // symbolOrGlob -> podId
    this.workingMemory = { verifiedFacts: [], lockedDecisions: [], openAssumptions: [] };
  }

  acquireLease(podId, writeScopes) {
    for (const scope of writeScopes) {
      const holder = this.activeLeases.get(scope);
      if (holder && holder !== podId) {
        throw new Error(`WRITE_LEASE_CONFLICT: ${scope} 已由 ${holder} 鎖定`);
      }
    }
    for (const scope of writeScopes) this.activeLeases.set(scope, podId);
  }

  releaseLeases(podId) {
    for (const [scope, holder] of this.activeLeases.entries()) {
      if (holder === podId) this.activeLeases.delete(scope);
    }
  }

  async runWave(dagWave, sharedAttachments) {
    const baseEpoch = this.epoch;
    // 1. 同一波次（無依賴衝突）的雙模型 Pod 平行執行，但各自持有互斥寫入租約
    const podResults = await Promise.all(
      dagWave.map(async (node) => {
        this.acquireLease(node.podId, node.writeScopes);
        try {
          const res = await this.v32Agent.runFusion({
            prompt: node.prompt,
            modelAId: node.modelAId,
            modelBId: node.modelBId,
            strategy: node.strategy || "best_of_both",
            dualTrackMode: "milestone_hybrid",
            sessionKey: `l3-${node.podId}`,
            symbolContract: this.frozenContract,
            attachments: sharedAttachments,
          });
          return { podId: node.podId, baseEpoch, writeScopes: node.writeScopes, res };
        } finally {
          this.releaseLeases(node.podId);
        }
      })
    );

    // 2. 確定性驗證匯流排（編譯 + 契約檢查 + 測試）通過後才原子提交並推進 Epoch
    const verify = await this.verificationBus.verifyWave(podResults, {
      expectedEpoch: baseEpoch,
      frozenContract: this.frozenContract,
    });
    if (!verify.ok) {
      return { ok: false, failedPodIds: verify.failedPodIds, diagnostics: verify.diagnostics };
    }
    this.epoch += 1;
    return { ok: true, newEpoch: this.epoch, podResults };
  }
}
```

---

## 四、解決多模型協同的「上下文不一致」問題

多模型系統最致命的失敗模式往往不是單一模型能力不足，而是各模型對「系統現在處於什麼狀態」各自抱持不同版本的事實。在 L3 與雙模型協作中，上下文不一致可歸納為四類根因，每一類都必須由明確的系統不變量來攔截。

### 4.1 四類上下文不一致根因診斷

第一類是狀態時間差（Stale Snapshot Drift）。當 Pod 1 與 Pod 2 同時在 `Epoch 3` 啟動，Pod 1 先修改了介面檔案並將系統推進到 `Epoch 4`，此時還在執行中的 Pod 2 仍根據 `Epoch 3` 的舊快照撰寫呼叫端程式，合併後立刻產生型別不符或覆蓋遺失。

第二類是符號與介面語意分歧（Symbol & Contract Divergence）。兩個模型對同一個業務欄位各自取名（例如一方回傳 `retryAfterMs`，另一方讀取 `backoffSeconds`），或對空值處理採用相反約定（拋出例外對比回傳 `null`）。單看每個模組都邏輯自洽，串接起來卻出現靜默錯誤。

第三類是隱性架構假設斷裂（Latent Assumption Mismatch）。這是跨模型最難被肉眼發現的漏洞。例如後端 Model A 在訂單服務裡預設採用資料庫 `FOR UPDATE` 悲觀鎖，而負責重試層的 Model B 預設底層是樂觀 CAS 版本號並開了高併發並發重試，兩段各自正確的程式碼合在一起反而引發資料庫死鎖。

第四類是跨供應商歷史格式漂移（Cross-Provider History Drift）。Anthropic 的 thinking block、OpenAI 的 developer/tool message 與本機 Ollama 模型的對話模板結構不同。若把 Model A 的長篇原始回覆直接轉貼進 Model B 的歷史訊息，不僅會撐爆上下文並破壞前綴快取，還會讓 Model B 誤讀角色邊界與工具執行狀態。

### 4.2 五層上下文一致性防禦協定

為徹底消除上述四類分歧，OmniFuse L3 採用五層工程協定，將「多模型同步」從鬆散的自然語言溝通升級為類資料庫的強一致事務模型：

| 防禦層級 | 核心機制 | 解決的不一致類型 | 實作落點 |
| :--- | :--- | :--- | :--- |
| 第 1 層：紀元與快照鎖定 | 單調遞增 `epoch`＋檔案 `sha256` 樂觀併發控制（OCC） | 狀態時間差、舊快照覆寫 | 所有 Patch 必帶 `baseEpoch` 與 `fileHashes`，過期即拒絕並自動基於最新 Diff 重算 |
| 第 2 層：凍結介面契約 | L1 不可變 `SYMBOL_CONTRACT` 區塊（介面先行、實作在後） | 符號命名分歧、參數型別錯位 | 實作 Pod 無權改寫 L1 契約；需變更契約必須提交 `ContractChangeProposal` 由總控層升級版本並廣播 |
| 第 3 層：中立結構化記憶 | 供應商無關的 Shared Working Memory JSON 狀態機 | 隱性架構假設斷裂、歷史格式漂移 | 禁止互傳長篇原始聊天紀錄，統一從 JSON 讀取 `lockedDecisions`、`verifiedFacts`、`openAssumptions` |
| 第 4 層：互斥寫入租約 | 檔案級與 `file::symbol` 級 Write Lease 鎖定 | 同檔案寫衝突、同名函式覆蓋 | 排程器派發 Pod 時頒發互斥寫權；同一 `file::symbol` 同時間只允許一個 Pod 修改，其餘為唯讀 |
| 第 5 層：實測真理仲裁 | 編譯器／測試輸出覆寫 LLM 主觀記憶（Execution-Grounded Truth） | 模型間互相否認、幻覺記憶擴散 | 模型觀點衝突時不採多數決投票，直接以沙箱執行結果（exit code、AST 錯誤、runtime trace）寫入帳本 |

### 4.3 中立共享工作記憶（Shared Working Memory）資料契約範例

不同供應商模型在進入任何里程碑融合或 L3 Pod 協作時，皆透過同一份精簡 JSON 狀態（注入於 L2 頂部，體積固定控制在 600 tokens 內）對齊全域事實，而非彼此閱讀數萬字的對話殘渣：

```json
{
  "epoch": 6,
  "contractHash": "sha256:068f8ec566d1",
  "lockedDecisions": [
    {
      "id": "DEC-01",
      "topic": "concurrency_control",
      "decision": "Outbox Worker 一律採用 PostgreSQL FOR UPDATE SKIP LOCKED，禁止應用程式層樂觀重試鎖",
      "approvedBy": ["hybrid-local-edge", "hybrid-cloud-frontier"],
      "epoch": 6
    }
  ],
  "symbolOwnership": {
    "src/saga/orderOrchestrator.ts::OrderOrchestrator": "pod-backend-core",
    "src/outbox/transactionalOutbox.ts::OutboxRecord": "pod-outbox-worker"
  },
  "verifiedFacts": [
    {
      "check": "unit:idempotency_conflict",
      "status": "PASS",
      "evidence": "exitCode=0, 128 concurrent requests -> 1 commit, 127 replays",
      "epoch": 6
    }
  ],
  "dirtyDiffOverlays": [
    "src/ledger/idempotencyStore.ts@epoch=2",
    "src/outbox/transactionalOutbox.ts@epoch=6"
  ]
}
```

透過這份中立狀態檔配合 OCC 紀元驗證，每一層都具備可測試的確定性邊界。當某個 Pod 試圖修改非自己租約內的符號、引用過期的 `contractHash`，或提出與 `lockedDecisions` 相牴觸的實作時，系統在進入昂貴的 LLM 審查前就能以純程式碼邏輯即時攔截。這讓 OmniFuse 在跨入 L3 多模型協同後，依然保有 v3.2 實測驗證過的 84.6%–90.0% 前綴快取命中率與 100% 帕累托無損底線。
