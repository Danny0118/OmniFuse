# OmniFuse v3.1 大型程式碼融合的 KV-Cache 損耗防治與上下文對齊技術剖析

OmniFuse v3.1 在現行實作中已透過固定順序的系統前綴、歷史視窗截斷、區塊級程式碼去重與錨點主導合成，控制住單輪融合的記憶體膨脹與程式碼遺漏。但面對數萬 Token 級別的大型程式碼庫與多輪工具迴圈時，現行版本尚未封裝顯式 Prompt Caching 斷點、也未建立跨模型陰影歷史，仍會在多輪互動中觸發快取失效與命名對齊風險。

要真正克服大型程式碼融合的 KV-Cache 損耗與上下文錯位，核心做法不是硬把兩份千行程式碼塞給合成器重寫，而是將系統拆成三層不可變前綴（L0/L1/L2）、以「錨點熱迴圈＋里程碑增量補丁」維持 85% 以上的快取命中率，並透過介面契約鎖定、符號級區塊對齊與沙箱實跑驗證完成跨模型語意收斂。

## OmniFuse v3.1 現行實作已做到什麼，與實務缺口在哪裡

對照目前 `omnifuse-agent/src/agent/fusionAgent.mjs` 的實際程式碼，v3.1 對大型程式碼上下文與快取已有五項基礎防護，同時存在四個明確的進階缺口。

| 技術面向 | v3.1 現行實作狀態 | 大型程式碼場景下的剩餘缺口 |
| --- | --- | --- |
| 系統前綴穩定性 | `sysText` 按固定順序拼接（角色、工作模式、專案指令、思考與工具規範），不含動態時間戳記 | 尚未對 Anthropic API 加上 `cache_control: { type: "ephemeral" }` 斷點，也未對附件排序做雜湊鎖定 |
| 歷史與附件上限 | `history.slice(-8)` 截斷舊對話；每份文字附件截斷於 `12,000` 字 | 每次 `callSingleModel()` 都重新拼接附件字串；大型單檔若超過 12,000 字會被硬截斷而缺少符號摘要 |
| 交叉審核與合成輸入 | 以 `anchorModel` 優先擔任 `liveSynthesizer` 並單獨注入差異程式碼區塊 | 互審與合成皆另開全新單輪陣列 `[{ role: "user", ... }]`，無法延續首輪對話前綴，導致兩次重算大型上下文 |
| 程式碼對齊粒度 | `parseFencedCodeBlocks()` 整段保留並以正規化文字簽名去重，再由帕累托保底檢查 | 簽名去重只看全文是否相同，尚未依「檔名＋函式簽名」區分同函式衝突版本與互補新模組 |
| 工具與思考狀態傳遞 | 將原始思考文字截斷 400 字記錄於 `thinkingSteps`，不直接跨廠透傳加密簽名 | 多輪工具呼叫尚未分離「錨點熱狀態」與「跨模型中立工作記憶快照」 |

## 克服大型程式碼 KV-Cache 損耗的四項關鍵技術

Prefix KV-Cache 的本質非常嚴格：只要請求開頭的前 $K$ 個 Token 與上一次請求「逐位元組完全相同」，推理引擎（Anthropic、OpenAI、DeepSeek、Google Gemini、vLLM、Ollama）就能直接複用已算好的 Key/Value 張量，跳過 Prefill 預填充階段。雙模型融合最容易犯的錯，是在不同位置插入變動文字或把融合結果覆寫進共同歷史，導致前綴從第 100 個 Token 就分岔。

### 一、三段式不可變前綴分層（L0 / L1 / L2 Prefix Partitioning）

將送給兩個模型的請求嚴格切為三個由靜到動的區塊，確保佔據 85% 以上 Token 的大型程式碼永遠位在最前端且順序固定：

1. **L0 靜態系統層（跨會話穩定）**：系統提示詞、專案全域指令（`CLAUDE.md`）、固定排序的 MCP 工具定義。
2. **L1 唯讀程式碼庫上下文層（按檔名排序＋SHA-256 鎖定）**：用戶附加的檔案、`@工作區檔案` 內容、型別定義與依賴摘要。檔案列表依路徑字母順序排列，只要檔案內容雜湊未變，送出的位元組序列就完全一致。
3. **L2 動態任務與增量層（置於末尾）**：當輪問題、工作記憶快照、差異 Diff 與融合指示。任何動態資訊都嚴禁插入 L0 或 L1 中間。

針對不同供應商的快取對接方式如下：

- **Anthropic Claude**：在 L0 結尾與 L1 結尾的內容區塊加上 `cache_control: { type: "ephemeral" }`（5 分鐘或 1 小時 TTL），讓 L0＋L1 的快取讀取費用降至原價 10%。
- **OpenAI / DeepSeek / Gemini**：依賴自動前綴匹配（Automatic Prefix Caching），關鍵在於固定 JSON 鍵順序與檔案排列，避免任何隨機 ID 或當前時間混入 L0／L1。
- **本機 Ollama / vLLM**：透過固定前綴＋設定 `keep_alive` 與足夠的 `num_ctx`，讓本機推理引擎直接命中 KV Slot，不必在互審或下一輪重算 8K–32K 的檔案 Prefill。

### 二、雙軌陰影歷史（Dual-Track Shadow History）與「熱迴圈＋里程碑融合」

在多輪編程任務中，若每輪都讓 Model A 與 Model B 同步跑完工具迴圈再融合覆寫歷史，雙方前綴每輪都會斷裂。工程上更優的排程是 **熱迴圈與融合解耦**：

1. **錨點單模型熱迴圈（Hot Tool Loop）**：進入連續「讀檔 → 局部修改 → 跑測試」的工具執行階段時，由當前錨點模型獨自維持原生多輪對話、完整保留其 Prefix KV-Cache 與原生加密思考簽名（如 Claude `thinking.signature`）。
2. **輔助模型里程碑掛載（Milestone Audit）**：僅在三個高價值節點觸發雙模型融合——(a) 初始架構與方案定案、(b) 大型模組實作完成進入合併前、(c) 單一模型連續兩次修復測試失敗時。
3. **陰影歷史隔離**：輔助模型不吞入錨點過去 20 輪零碎的工具日誌，而是共用不可變的 L0＋L1 程式碼庫快取前綴，只在 L2 接收「錨點最新 Diff 與測試結果摘要」。

以 40,000 Tokens 程式碼庫、每輪增量 2,000 Tokens、共跑 10 輪工具迴圈為例，兩種排程的 Prefill 算力對比如下：

| 排程模式 | 10 輪累計需重算 Prefill Tokens | L0+L1 快取命中率 | 相對單模型有效成本倍率 |
| --- | --- | --- | --- |
| 傳統每輪雙模型覆寫歷史融合 | 約 960,000 Tokens（雙方每輪全破快取） | < 10% | 約 10× 至 14× |
| 單模型基準（含 Prefix Cache） | 約 60,000 Tokens（首次 40K＋每輪 2K） | 約 90% | 1.0× |
| OmniFuse 雙軌陰影歷史＋里程碑融合（2 次融合） | 約 104,000 Tokens（雙邊首次各 40K＋熱迴圈增量） | 約 85%–92% | 約 1.5× 至 1.9× |

### 三、由「全文重寫融合」升級為「補丁級融合（Patch-Level / Diff Fusion）」

當兩個模型各自產出 600 行程式碼，把 1,200 行全部餵給合成器再重印 600 行，不僅 Input 與 Output Token 雙倍暴漲，還極易觸發長文輸出時的中段遺漏（Lost-in-the-Middle）。

更精準的做法是：**高分錨點保留完整檔案，輔助模型改為針對錨點輸出結構化補丁（Unified Diff 或 `edit_file` 形式的 `oldText` / `newText` 區塊）**。本地確定性引擎直接驗證 `oldText` 是否精準命中並套用補丁，再把結果交給語法檢查器。此舉可讓融合階段的 Output Token 減少 70% 至 85%，同時把合成延遲壓低一個數量級。

### 四、附件組裝快取與增量儲存

針對 v3.1 壓測中發現的本地記憶體開銷，可在 `fusionAgent.mjs` 單次融合入口先計算一次 `preparedContext`（快取截斷後的 L1 附件文字與 SHA-256 鍵），讓 A、B、互審與合成四次呼叫共用同一份不可變字串引用，並將 `sessions.json` 拆分為每會話單獨檔案（`data/sessions/<id>.json`），消除多輪大型程式碼對話的同步寫盤阻塞。

## 克服大型程式碼「上下文對齊（Context Alignment）」的四項技術細節

即使解決了 KV-Cache，兩個異構模型（例如本機 Qwen2.5-Coder 與雲端 Claude／Gemini）在處理大型專案時仍面臨四類對齊難題：介面命名打架、相同函式出現兩套實作、跨模型推理語意斷層，以及分歧無法客觀仲裁。

### 一、介面與符號契約鎖定（Interface & Symbol Contract Locking）

兩個模型之所以會產出無法整合的「縫合怪程式碼」，是因為雙方各自發明了不同的類別名稱、參數順序與錯誤型別（例如 A 寫 `class TokenBucketLimiter`、B 寫 `function createSlidingLimiter`）。

對齊機制是在大型程式碼派發前增加一個輕量步驟：先由架構模型（或從現有工作區檔案抽取）產出一份 30 至 60 行的 **符號契約骨架（TypeScript `.d.ts` Interface、函式簽名、輸入輸出資料結構與錯誤碼列舉）**，將該骨架鎖進 L1 唯讀前綴。Model A 與 Model B 被強制在同一組匯出名稱與型別契約下撰寫實作與邊界防護，合併時就能直接對接，不再發生命名空間衝突。

### 二、符號級區塊對齊（Symbol-Keyed Block Alignment）

OmniFuse v3.1 的 `parseFencedCodeBlocks()` 已避免程式碼被打散成單行，但目前僅以「整塊程式碼正規化文字」比對是否重複。在大型多檔任務中，需要升級為 **兩層對齊鍵**：

```javascript
function extractSymbolKey(block) {
  const fileHint = block.code.match(/^\/\/\s*(?:file|path):\s*([^\r\n]+)/i)?.[1]?.trim() || "default";
  const symMatch = block.code.match(
    /(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const)\s+([A-Za-z0-9_]+)/
  );
  const symbol = symMatch ? symMatch[1] : `anon_${block.signature.slice(0, 24)}`;
  return `${fileHint}::${symbol}`;
}
```

透過 `file::symbol` 對齊鍵，融合引擎可以把輔助模型的程式碼區塊精準分為兩類：

- **符號鍵不存在於錨點（互補模組／測試／輔助函式）**：無衝突，直接整段吸收並維持可執行性帕累托增益。
- **符號鍵與錨點重疊（同一函式的兩種實作）**：不允許兩個同名函式同時並存導致重複宣告錯誤，而是自動將該區塊轉為「針對錨點同符號函式的 Diff 審查輸入」，只吸收對方多出的邊界檢查或效能優化行。

### 三、跨廠商狀態淨化與中立工作記憶（Neutral Working Memory Snapshot）

不同模型供應商的內部狀態格式互不相容（Anthropic 加密思考塊、OpenAI 加密推理項目、Gemini 工具回應配對）。因此 OmniFuse 在跨模型傳遞上下文時，必須在 L2 層將狀態轉譯為供應商無關的結構化 JSON 快照：

```json
{
  "contractVersion": "sha256:9f3a...",
  "verifiedFiles": ["src/limiter.ts", "src/redisLua.ts"],
  "anchorDecisions": ["採用 Redis Lua 原子腳本", "本地記憶體降級上限 10000 keys"],
  "openRisks": ["時鐘漂移下的視窗邊界雙倍突刺"],
  "lastExecutionEvidence": { "command": "node --test", "exitCode": 0, "summary": "12/12 passed" }
}
```

這份中立快照體積小（通常不到 400 Tokens）、結構確定，既讓兩個模型對目前專案進度保持 100% 語意對齊，又完全不會污染 L0／L1 前綴或觸發他廠 API 的 Schema 驗證錯誤。

### 四、沙箱實證仲裁（Execution-Grounded Alignment）

面對大型程式碼的實作分歧，文字評分器無法 100% 判斷哪一段邏輯在邊界條件下會拋出執行期錯誤。OmniFuse 已具備 6 項工作區 MCP 工具，因此最終極的上下文對齊機制是 **把編譯器與測試執行結果當作最高權威仲裁者**：當雙模型對同一個 `file::symbol` 出現衝突版本時，先後於隔離沙箱執行語法檢查（`node --check` / `tsc --noEmit`）與關鍵邊界測試，自動淘汰執行失敗或型別不符的候選，並將真實 Exit Code 與堆疊訊息寫回帕累托評分器，確保最終融合出的程式碼不僅分數更高，而且可編譯、可執行。

## 落地演進路線（v3.1 → v3.2 實作優先序）

1. **優先項一（立即可省 80% 多輪費用）**：在 `fusionAgent.mjs` 的 Anthropic 請求路徑為 L0 與 L1 補上 `cache_control: { type: "ephemeral" }`，並將 `buildMultimodalUserContent()` 提到 `runFusion()` 頂層快取單次組裝與檔案排序雜湊。
2. **優先項二（消除大型多檔命名衝突）**：將 `parseFencedCodeBlocks()` 升級為 `file::symbol` 符號級對齊，區分「整段吸收」與「同符號 Diff 合併」。
3. **優先項三（長任務穩定度）**：導入「錨點單模型熱迴圈＋里程碑增量融合」與每會話獨立儲存檔（`data/sessions/<id>.json`），兼顧多輪低延遲與關鍵決策零回退。
