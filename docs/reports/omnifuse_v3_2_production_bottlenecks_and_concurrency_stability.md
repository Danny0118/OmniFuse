# OmniFuse v3.2 生產環境硬體與網路瓶頸分析暨高併發路由穩定性對比

把 OmniFuse v3.2 從本機單人工作台推向高併發生產環境時，效能天花板並不在 Node.js 的融合演算法（10 輪本機編排僅需 2.93 ms），而是集中在四個外部與系統邊界：**本機 GPU 的 VRAM KV-Cache 併發膨脹**、**跨供應商並行的長尾延遲放大（$\max(T_A, T_B)$）**、**冷啟動 L1 快取寫入觸發的 429 配額爭搶**，以及**有狀態雙軌會話在多副本擴展時的快取親和性（Sticky Routing）**。在高併發穩定性上，OmniFuse v3.2 的核心優勢是具備天然的雙供應商容錯與帕累托品質下限保護，但代價是里程碑輪次的尾延遲與狀態管理複雜度高於無狀態單模型路由器，必須搭配軟截止降級（Soft-Deadline Circuit Breaker）與 Redis 外部化狀態才能穩定承壓。

---

## 一、生產環境部署的硬體瓶頸

### 1.1 本機 GPU VRAM 與多會話 KV-Cache 擠兌

當 OmniFuse 採用「本機推論節點（Ollama / vLLM）＋雲端 API」混合拓撲時，本機顯示卡是最先撞牆的元件。OmniFuse v3.2 在 `prefixCacheManager.mjs` 為本機 Ollama 預設 `num_ctx: 32768` 與 `keep_alive: "15m"`，在單人使用下表現極佳，但在多人高併發下會遇到嚴重的 KV-Cache 記憶體膨脹。

以常見的 32B 程式模型（Q4_K_M 量化）為例，模型權重本身佔用約 19.8 GB VRAM。每多一條 32K 上下文的並發會話，即使有分組查詢注意力（GQA）壓縮，仍需額外消耗約 3.5 至 5 GB VRAM 存放 KV-Cache。若部署在單張 24 GB 消費級顯示卡上，第 2 條並發長會話就會逼近顯存上限，觸發 Ollama 將部分層卸載至系統主記憶體（CPU Offload），導致 Decode 速度從 45 tok/s 驟降至 3–6 tok/s。一旦本機節點變慢，就會在里程碑融合階段把整個 `Promise.all` 拖垮成慢節點。

生產環境若需承載超過 3 條以上併發長會話，應將本機推論層由 Ollama 升級為具備 PagedAttention 與前綴快取的 vLLM 或 SGLang（啟用 `--enable-prefix-caching`），並明確配置 `max_num_seqs` 與量化 KV-Cache（如 FP8 KV-Cache），嚴禁讓請求溢流至系統 RAM。

### 1.2 Prefill 與 Decode 混跑干擾（PD Interference）

雙軌混合模式讓大量會話在大多數時間處於輕量熱迴圈，但在突發流量下，若多個新會話同時進入第 1 輪 `INIT_PLAN`（各帶入 10K–30K tokens 的 L1 程式碼快照），本機 GPU 會瞬間陷入計算密集型（Compute-bound）的長 Prefill 運算。由於單一推論引擎預設共用算力佇列，這批長 Prefill 會阻塞正在進行中的 Decode 請求，使其他用戶在串流輸出時出現 500 至 2,000 ms 的間歇停頓（Inter-Token Latency Spike）。

高併發本機部署必須開啟 Chunked Prefill（將長 L1 切塊穿插排程），並在 QPS 超過單卡承載點時採取 Prefill 與 Decode 節點分離（PD Disaggregation），避免冷啟動寫入影響熱迴圈互動流暢度。

### 1.3 閘道層（Node.js 單執行緒與記憶體狀態）限制

現階段 `omnifuse-agent` 的 `DualTrackSessionManager` 將所有會話的 `anchorTrack`、`shadowTrack` 與 `dirtyDiffs` 保存在單一程序的記憶體 `Map` 內，且沒有設定閒置驅逐機制（LRU / TTL）。在單機壓測 80 併發時僅消耗 13.84 MB Heap，但若長期承載數萬活躍會話，會產生兩個結構性問題：

1. **記憶體累積與 GC 停頓**：未驅逐的 `dirtyDiffs` 與歷史陣列會長期滯留於 V8 Old Space，觸發週期性的 Major GC 停頓。
2. **水平擴展破壞前綴快取**：一旦前端掛上多台 OmniFuse 實例做輪詢負載均衡，同一會話的第 1 輪落在實例 A、第 2 輪落在實例 B，實例 B 查不到先前的 `anchorTrack` 與 `dirtyDiffs`，會強制退回 `INIT_PLAN` 重算，導致快取命中率直接歸零。

生產級部署需將 `DualTrackSessionManager` 的會話狀態遷移至 Redis（附帶 30 分鐘滑動 TTL），並在反向代理層（Nginx / Envoy）啟用基於 `sessionKey` 的一致性雜湊路由（Sticky Routing）；若單一閘道實例需同時處理超過數百個大型程式碼附件的 SHA-256 與符號正規解析，則建議將解析與評分搬進 Worker Threads 或改以 Rust（Tokio + Axum）承接高併發閘道。

---

## 二、生產環境的網路延遲與上游限流瓶頸

### 2.1 長尾延遲放大效應（Tail-Latency Amplification）

在里程碑輪次（`INIT_PLAN`、`STUCK_RECOVERY`、`PRE_COMMIT_AUDIT`），OmniFuse 會並行呼叫 Model A 與 Model B，整體等待時間取決於較慢的一方（$T_{\text{stage1}} = \max(T_A, T_B)$）。即使單一雲端供應商的慢請求機率（P95 以上異常抖動）只有 5%，兩個獨立供應商同時並行時，至少一方踩中長尾的機率會立刻翻倍至 $1 - 0.95^2 = 9.75\%$。若策略啟用了第二階段雙向交叉審核（`debate_synthesize`），兩段串聯下來遭遇異常延遲的機率會攀升至 18.5%。

為了切斷長尾放大，生產環境必須導入 **軟截止熔斷（Soft-Deadline Circuit Breaker）**：只要 Anchor 模型已完成回覆，系統只再給 Contributor 額外 3 至 5 秒的寬限期。若 Contributor 逾時或回傳異常，系統不應卡死整條請求，而是直接放行 Anchor 的單模型輸出（維持帕累托單模型底線），同時於遙測標記 `degraded_single_anchor`，並於背景非同步記錄告警。

### 2.2 冷啟動突發流量下的 429 配額爭搶與重試風暴

v3.2 雙軌模式雖然把 10 輪平均呼叫次數從 40 次降至 19 次，但流量分布極度不均：第 1 輪 `INIT_PLAN` 瞬間對兩家供應商同時送出 2 次大型 L1 Cache Write 與 2 次 Critique（4× RPM）。各大雲端供應商（特別是 Anthropic）對 **Cache Write ITPM（每分鐘輸入 Token 上限）** 設有比一般讀取更嚴格的獨立配額。當數十名工程師在上午同時開啟新任務時，第 1 輪的集體冷寫入很容易打穿 ITPM 上限並觸發 `HTTP 429` 或 `HTTP 529 (Overloaded)`。

如果兩家供應商其中一家開始回傳 429，而閘道層沒有退避機制，盲目重試會引發重試風暴，連帶拖慢還沒超限的另一家模型。生產環境應在閘道層實施三項限流防護：對冷寫入階段啟用 Token-Bucket 入場排隊、嚴格遵守上游回傳的 `Retry-After` 標頭搭配指數退避與隨機抖動（Exponential Backoff + Jitter），以及在配額水位高於 85% 時自動將非關鍵的 `PRE_COMMIT_AUDIT` 降級為輕量單模型檢查。

### 2.3 雲端 Prefix Cache 區域親和性、TTL 斷裂與 TLS 連線開銷

雲端 Prompt Cache 並非全球共享，而是綁定在供應商的特定地理叢集與滑動存活視窗（Anthropic 預設 5 分鐘、OpenAI 自動快取約 5–10 分鐘）。如果在多區域容災設計中隨意將同一會話的流量從美東切換到美西，或因用戶閱讀程式碼超過 5 分鐘才輸入下一輪指令，L0+L1 的前綴快取就會失效，導致單輪輸入成本瞬間跳漲 12.5 倍（由 $0.30/M 跳回 $3.75/M Cache Write）。

同時，雙軌熱迴圈把單輪互動時間壓縮得很短，若每次請求都重新建立 HTTPS/TLS 連線，跨洋 RTT 加上 TLS 握手就會白白吃掉 150–300 ms。生產部署應使用支援 HTTP/2 與長連線池的客戶端（如 Node.js `undici` `Agent` 設定 `keepAliveTimeout`），將同一 `sessionKey` 鎖定在單一雲端 Region，並對長間隔工作流評估啟用供應商的 1 小時長效快取或由本機推論節點承接常駐角色。

---

## 三、OmniFuse v3.2 與主流 AI 路由架構在高併發下的穩定性對比

以下將 OmniFuse v3.2 分層雙模型 Pod 與目前業界四類主流 AI 路由架構，放在高併發（100+ 併發會話、含上游偶發 429／延遲尖峰、多輪大型程式碼編輯）情境下進行對比。

### 3.1 五大架構高併發穩定性矩陣

| 穩定性評估維度 | 單模型無狀態輪詢（LiteLLM LB / Round-Robin） | 語意分類前路由（RouteLLM / Semantic Router / OpenRouter Auto） | 快慢級聯路由（FrugalGPT / Speculative Cascade） | 前綴感知自託管路由（vLLM / SGLang Prefix Router） | OmniFuse v3.2 分層雙模型 Pod（L0/L1/L2＋雙軌＋帕累托） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| P99 尾延遲穩定度 | 高（取決於單一供應商） | 中高（額外加 10–40 ms 分類器延遲） | 低至中（小模型失敗再升級時為兩段延遲相加 $T_S + T_L$） | 極高（單一私有叢集，無跨雲抖動） | 熱迴圈高；里程碑中（$\max(T_A, T_B)$ 需靠軟截止熔斷收斂） |
| 突發 429／配額抗壓能力 | 中（可橫向切多組 API Key，但無減量機制） | 高（可把簡單請求分流至廉價高配額模型） | 中（低信心度升高時會瞬間把壓力全數倒向旗艦模型） | 受限於自有 GPU 顯卡總數，超載即排隊 | 熱迴圈高（呼叫數降 52.5%）；冷寫入波峰需 Token-Bucket 削峰 |
| 上游單點故障容錯 | 需等超時後重新發起整筆請求，TTFT 翻倍 | 分類器若誤判或目標供應商故障需二次重送 | 小模型可用但大模型掛點時無法完成難題 | 依賴單一私有叢集高可用（無異構雲端備援） | 極高（里程碑雙供應商並跑，單方故障零重試直接降級輸出 Anchor） |
| 高併發快取命中穩定度 | 極低（輪詢把同一會話打散到不同後端／供應商） | 低（不同輪次常被路由到不同模型，KV-Cache 無法跨模型共享） | 低至中（小模型與大模型各自維護前綴，升級輪次必冷啟動） | 極高（依前綴雜湊導流至同一 GPU Worker） | 高（雙軌鎖定 Anchor＋CoW 鎖定 L1，第 2–10 輪 100% 命中；跨實例需 Sticky Routing） |
| 多輪上下文一致性 | 高（單一線性歷史，無跨模型語意分歧） | 差（第 1 輪 GPT、第 2 輪 Claude 易出現風格與假設斷裂） | 中（重做輪次容易覆蓋小模型先前的局部改動） | 高（單模型一致狀態） | 極高（凍結 L1 契約＋`file::symbol` 衝突隔離＋CoW Epoch 驗證） |
| 異常或高壓下的品質下限 | 隨單模型波動，降級換小模型時品質斷崖下跌 | 分類器邊界誤判會把複雜編碼丟給弱模型，無品質兜底 | 信心評分器（Verifier）漏判時直接輸出弱模型錯誤答案 | 取決於單一自託管開源模型能力上限 | 極高（帕累托五維度保底確保最差仍不低於單一最強模型） |
| 維運與狀態管理複雜度 | 低（完全無狀態） | 中（需維護分類器權重與路由規則） | 中（需調校升級信心閾值） | 高（需維運 GPU 叢集與前綴路由層） | 高（需維護 Redis 會話狀態、Sticky Routing 與雙端配額控管） |

### 3.2 高併發情境下的核心差異解讀

對比結果顯示，沒有任何架構在所有穩定性維度都佔絕對優勢，真正的分水嶺在於 **「無狀態吞吐優先」與「有狀態品質與容錯優先」的工程取捨**。

首先，在 **高併發下的快取穩定度** 方面，語意分類前路由（如 Semantic Router 或 OpenRouter Auto）在單輪問答場景很穩定，但在多輪複雜編碼場景下會出現隱藏的穩定性災難：當第 1 輪被判為難題路由到 Claude、第 2 輪被判為簡單改動路由到 DeepSeek、第 3 輪又切回 Claude 時，每一次跨模型切換都在不斷摧毀剛建立好的 KV-Cache，高併發時會同時引發大量重複 Prefill 並加速觸發上游 TPM 限流。反觀 OmniFuse v3.2 透過「固定 Anchor 熱迴圈＋CoW 保護不可變 L1」，讓 70% 的中間輪次鎖定在同一個模型的同一段前綴快取上，在多輪長上下文任務中的快取穩定度明顯優於動態跨模型前路由。

其次，在 **上游單點抖動與品質下限** 方面，單模型輪詢與快慢級聯路由在遇到上游雲端 API 突然回應 529 或超時時，必須等到超時發生後才觸發 Failover 重傳，導致該筆請求延遲倍增；而若為了保吞吐強行降級到弱模型，複雜編碼的正確率會急劇下滑。OmniFuse v3.2 在高風險里程碑天然同時調度兩個異構供應商，搭配軟截止熔斷機制後，即使其中一家雲端 API 瞬間斷線或限流，另一家模型在同一個時間視窗內已經產出完整結果，用戶體感幾乎無縫降級，且絕不會因為分類器誤判而把關鍵架構題誤派給弱模型。

最後，OmniFuse v3.2 真正的弱點集中在 **有狀態架構的維運門檻**。無狀態負載均衡器（如 LiteLLM Proxy）可以隨意增減節點而不必關心會話黏著性；OmniFuse v3.2 則必須把 `DualTrackSessionManager` 當成有狀態微服務對待——沒有 Sticky Routing 與 Redis 狀態共享，水平擴展反而會讓 v3.2 退化成 v3.1。

---

## 四、OmniFuse v3.2 生產部署穩定性強化清單

若要將目前的 `omnifuse-agent` 正式投入團隊或商業高併發環境，建議依序補齊以下六項基礎設施改造：

1. **狀態外部化與黏著路由**：將 `DualTrackSessionManager` 內的 `Map` 改寫為 Redis Hash/Stream（設定 30 分鐘滑動 TTL），並在 Nginx／Envoy 層以 `sessionKey` 做一致性雜湊導流。
2. **軟截止降級熔斷（Soft-Deadline Guard）**：於 `fusionAgent.mjs` 的里程碑 `Promise.all` 外層改用 `Promise.allSettled` 搭配軟逾時（Anchor 完成後最多等待 Contributor 4 秒），超時直接安全降級為單 Anchor 輸出。
3. **冷寫入配額削峰（Cold-Write Token Bucket）**：針對第 1 輪 `INIT_PLAN` 的大型 L1 Cache Write 設立每供應商獨立的 ITPM 令牌桶，配額水位超過 85% 時自動排隊或將非緊急審計暫緩。
4. **本機推論層升級為 vLLM／SGLang**：當本機併發超過 2 條 32K 會話時，以 vLLM 取代 Ollama，啟用 `--enable-prefix-caching`、`--enable-chunked-prefill` 與 FP8 KV-Cache，徹底杜絕顯存溢流至系統 RAM。
5. **Epoch Checkpoint 壓縮機制**：當 `dirtyDiffs` 覆蓋層累積長度超過 L1 靜態快照的 25% 時，主動觸發一次受控的快照重編與 `dirtyDiffs` 清空，防止 L2 尾部長時間膨脹拉低快取效益。
6. **HTTP/2 長連線與區域鎖定**：以 `undici` 設定長連線池消除重複 TLS 握手延遲，並將同一會話鎖定於單一雲端供應商 Region，確保 5 分鐘／1 小時 Prompt Cache 存活率維持在 90% 以上。
