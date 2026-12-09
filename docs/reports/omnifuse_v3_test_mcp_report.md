# OmniFuse v3.0 雙模型融合實測對比與 MCP 檢視報告

在 `http://127.0.0.1:4180/` 執行的唯讀實測顯示，OmniFuse v3.0 的四種融合策略總分皆達 **92.8 分**，比單一最高分模型高出 **5.5 至 5.7 分**，且全數觸發並通過零分數流失保護。測試同時抓出兩個可繼續改進的細節：融合階段尚未完整保留輔助模型的程式碼區塊，且本機 Ollama 與雲端 API Key 尚未接入，目前仍由離線評估模式回退運行。

MCP 服務端點 `/mcp` 運作正常，遵循 `2024-11-05` 協定版本，已暴露 6 項本機工作區工具並全開讀寫與腳本權限，目前尚未掛載外部 MCP 伺服器。

## 融合輸出與單一模型的五維度表現對比

本次測試採純唯讀模式（關閉工具寫入與腳本執行，工作模式為 `research`，開啟 `deep` 深度思考），以同一道高併發 API 限流架構題目，實測本機節點（Model A：`Qwen2.5-Coder 7B`）與雲端節點（Model B：`Claude / Gemini / DeepSeek`）在四種融合策略下的分數變化。

| 策略 | Model A 總分 | Model B 總分 | 錨點模型 | 融合最終總分 | 較最強單模型淨增益 | 耗時 (ms) | 保底保護狀態 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `best_of_both` | 85.8 | 87.1 | Model B | 92.8 | +5.7 | 21 | 已通過 (`verified_gain`) |
| `debate_synthesize` | 85.8 | 87.1 | Model B | 92.8 | +5.7 | 5 | 已通過 (`verified_gain`) |
| `specialist_decompose` | 85.9 | 87.2 | Model B | 92.8 | +5.6 | 3 | 已通過 (`verified_gain`) |
| `speculative_cascade` | 85.8 | 87.3 | Model B | 92.8 | +5.5 | 2 | 已通過 (`verified_gain`) |

拆開 `best_of_both` 的五個評分維度，可以清楚看到兩組模型的互補性與融合後的變化。

| 評分維度（權重） | Model A（本機實作） | Model B（雲端推理 / 錨點） | 融合最終得分 | 與雙模型最高值比較 |
| --- | --- | --- | --- | --- |
| 準確性 (30%) | 84.0 | 94.0 | 98.0 | +4.0 |
| 完整度 (25%) | 86.0 | 84.8 | 98.0 | +12.0 |
| 可執行性 (20%) | 85.0 | 73.0 | 76.0 | -9.0（低於 Model A，高於錨點 Model B） |
| 邊界安全 (15%) | 83.0 | 90.0 | 94.0 | +4.0 |
| 結構清晰 (10%) | 96.0 | 96.0 | 96.0 | 持平 |
| 加權總分 | 85.8 | 87.1 | 92.8 | +5.7 |

在內容結構上，Model A 偏向工程實作與程式碼範例（輸出 494 字），Model B 偏向架構分析與邊界風險（輸出 440 字）。融合引擎選擇總分較高的 Model B 作為骨幹，再把 Model A 的 4 條差異化要點併入，最終產出 835 字，同時保留雙方的核心判斷與 4 段深度思考步驟。

## 實測發現的三個具體改進點

第一，單維度仍存在未完全吸收的落差。雖然融合總分（92.8）高於最強單模型（87.1），但「可執行性」只拿到 76 分，低於 Model A 原本的 85 分。原因在於 `fusionAgent.mjs` 的 `extractUniqueHighlights()` 跳過了以三重反引號開頭的程式碼區段，導致 Model A 的完整範例程式被打散成單行文字，沒有以完整程式碼區塊併入最終答案。

第二，亮點抽取仍夾帶少量非實質標題。實測中抽取到的 4 條亮點裡，第一條是 Markdown 標題行（`### 本機邊緣模型...`），另有一條是單行函式簽名。濾除標題與前言並支援整段程式碼區塊抽取後，融合輸出會更乾淨，單維度分數也不會落後於輔助模型。

第三，目前兩個預設模型都在離線評估回退模式（`evaluation_fallback`）下運作。本機尚未啟動 Ollama 服務，雲端節點也未填入 API Key（`hasApiKey: false`），因此四種策略目前都收斂到相同的 92.8 分。只要啟動本機 Ollama 並替雲端節點補上 Claude、Gemini 或 DeepSeek 的 API Key，引擎就會切換為真實模型呼叫與真實 LLM 融合器，四種策略的差異也會直接顯現。

## 目前 MCP 整合設定與安全狀態

透過 `/api/tools` 與 `POST /mcp`（`initialize` 及 `tools/list`）唯讀查詢確認，目前本機 MCP 服務設定如下：

- JSON-RPC 2.0 端點：`http://127.0.0.1:4180/mcp`
- 伺服器識別：`omnifuse-personal-mcp` v3.0.0，協定版本 `2024-11-05`
- 授權工作區目錄：`<WORKSPACE_ROOT>/agent_workspace`
- 權限開關：`fs_read = true`、`fs_write = true`、`run_script = true`
- 外部 MCP 伺服器：目前為 0 台（`externalServers: []`），可隨時於前端「MCP 伺服器與工作區」頁面輸入 HTTP JSON-RPC URL 新增並自動探測工具
- 目前工作區狀態：0 個檔案、0 筆工具執行稽核紀錄

## 可用 MCP 工具清單（共 6 項）

| 工具名稱 | 權限類別 | 必填參數 | 功能與安全邊界 |
| --- | --- | --- | --- |
| `list_files` | `fs_read` | 無（選填 `subpath`） | 列出工作區內檔案與子目錄 |
| `read_file` | `fs_read` | `path` | 讀取工作區內 UTF-8 文字或程式碼檔案，攔截路徑越界 |
| `search_files` | `fs_read` | `query` | 全文搜尋工作區檔案的關鍵字或正規表達式 |
| `write_file` | `fs_write` | `path`、`content` | 於授權工作區內建立或覆寫 UTF-8 檔案 |
| `edit_file` | `fs_write` | `path`、`oldText`、`newText` | 精準替換檔案內的指定文字片段 |
| `run_script` | `run_script` | 無（選填 `runtime`、`file`、`code`、`timeoutMs`） | 於工作區沙箱執行 Node.js 或 PowerShell 腳本，強制 15000ms 上限與高危指令攔截 |
