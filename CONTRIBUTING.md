# Contributing to OmniFuse

感謝你有興趣參與 **OmniFuse** 的開發與改進！本文件說明外部開發者的環境建置、分支與提交規範、模組分界、本地驗證流程以及 Pull Request 審核標準。

---

## 1. 行為準則（Code of Conduct）

參與本專案的所有討論、Issue、Pull Request 與程式碼審查皆應保持專業、友善與建設性。請針對技術設計與客觀數據討論，尊重不同背景的貢獻者。

---

## 2. 開發環境與零相依原則

OmniFuse 核心執行期堅持 **零外部 npm 相依（Zero Runtime Dependencies）**，以維持極低冷啟動時間與最小供應鏈攻擊面：

- **Node.js**：`>= 20.0.0`（CI 於 Node 20 與 Node 22 矩陣雙重驗證）
- **選配工具**：Docker（驗證容器映像）、Python 3.10+ 與 PyTorch（僅在開發 `python_engine/` GPU 實體權重合併時需要）

```bash
# 1. Fork 後複製你的遠端倉庫
git clone https://github.com/<your-username>/OmniFuse.git
cd OmniFuse

# 2. 執行全套自動化測試與嚴格資安掃描
npm test
npm run security:scan

# 3. 啟動本機工作台（預設 http://127.0.0.1:4180）
npm start
```

---

## 3. 核心程式碼導覽（Where to Contribute）

| 目錄／檔案 | 職責說明 | 適合貢獻項目 |
| :--- | :--- | :--- |
| `src/agent/fusionAgent.mjs` | 帕累托不退化雙模型融合引擎與 4 種協作策略 | 新增融合評分維度、強化程式碼區塊對齊與摘要器 |
| `src/agent/prefixCacheManager.mjs` | L0/L1/L2 不可變前綴編譯、CoW Diff 與雙軌陰影歷史 | 支援更多供應商快取協定（如 Gemini Context Caching） |
| `src/tools/mcpToolRuntime.mjs` | 標準 MCP JSON-RPC 2.0 沙箱與外掛工具探測 | 新增只讀安全工具、強化指令過濾與稽核欄位 |
| `src/registry/modelRegistry.mjs` | 模型匯入、連線測試與 BYOK 金鑰隔離儲存 | 擴充模型供應商預設模板（Bedrock、Vertex AI 等） |
| `src/weights/safetensorsEngine.mjs` | 純 Node.js `.safetensors` 解析與 TIES／SLERP 合併 | 支援更多量化精度與張量對齊最佳化 |
| `deploy/k8s/` & `deploy/monitoring/` | Kubernetes 清單、自訂指標 HPA 與 Grafana 儀表板 | Helm Chart 封裝、KEDA ScaledObject 整合 |
| `benchmark/` | 可重現降本基準與多租戶 DRR 排程壓測 | 擴充真實雲端 API 端到端基準測試腳本 |

---

## 4. 分支策略與 Commit 規範

1. 從最新 `main` 分支切出主題分支：
   - 新功能：`feat/<short-name>`
   - 錯誤修復：`fix/<short-name>`
   - 文件與部署範例：`docs/<short-name>`
   - 基準與測試：`test/<short-name>`
2. 建議採用 **Conventional Commits** 格式：
   - `feat(cache): add Gemini explicit context caching wire formatter`
   - `fix(mcp): tighten symlink resolution inside agent_workspace`
   - `docs(k8s): add Helm values example for Shadow GPU Pod`
3. 依據 **Apache License 2.0 第 5 條（Submission of Contributions）**，提交至本倉庫的所有貢獻均預設採用 Apache-2.0 授權條款發布。

---

## 5. 送出 Pull Request 前的必檢清單

每次送出 PR 前，請務必在本機執行下列四項指令並確認全部通過（與 `.github/workflows/ci.yml` 一致）：

```bash
npm test                 # 6 項端到端融合、前綴快取與 MCP 沙箱安全測試
npm run bench:prefix     # 確認前綴快取降本基準無效能迴歸
npm run bench:drr        # 確認多租戶 DRR 排程無公平性迴歸
npm run security:scan    # 確認 0 筆 API Key、本機路徑或私有資訊外洩
```

送出 PR 時請確認：
- [ ] 未新增任何非必要的第三方 npm 套件；若確有必要，請於 PR 說明原因與安全評估。
- [ ] 未提交 `data/`、`agent_workspace/`、`outputs/`、`.env*` 或模型權重檔。
- [ ] 若修改 API、MCP 工具或 K8s 配置，已同步更新 `README.md` 與相關文件。
- [ ] 資安漏洞請勿提交公開 Issue 或 PR，請依 [SECURITY.md](./SECURITY.md) 私密回報。
