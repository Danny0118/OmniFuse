# OmniFuse 私有轉公開（Private → Public）開源前安全檢查與文件準備稽核報告

將 GitHub 私有倉庫 `Danny0118/OmniFuse` 切換為 **Public（公開）** 是一項**不可完全撤回**的外部暴露動作——一旦公開，搜尋引擎、GitHub Archive 與第三方掃描機器人會在數秒內抓取所有檔案與完整 Git 提交歷史（Commit History）。本報告建立八維度公開前評鑑框架，並呈現對本倉庫執行的實際資安與個資稽核結果。

---

## 一、已執行的實際安全掃描與修復結果（本次推送前驗證）

我們使用內建於本專案的自動化掃描器 `scripts/security-audit.mjs`（同步掛載至 GitHub Actions CI 的 `--strict` 強制閘門），逐行掃描倉庫內全部程式碼、設定檔、部署清單與分析報告，涵蓋 OpenAI／Anthropic 金鑰、GitHub Token、雲端密鑰、私鑰區塊、硬編碼密鑰字面值、本機使用者路徑／姓名、個人 Email、私有 Notion 頁面連結與內部裝置／任務識別碼。

### 1.1 初次掃描攔截項目與脫敏處置

| 發現序號 | 嚴重等級 | 命中檔案與位置 | 原始外洩類型 | 修復與脫敏處置 | 複測狀態 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| 1 | HIGH | `docs/reports/omnifuse_v3_test_mcp_report.md`（原第 45 行） | 本機 Windows 使用者家目錄絕對路徑 | 已替換為通用佔位符 `<WORKSPACE_ROOT>/agent_workspace` | 已清零 |
| 2 | MEDIUM | `docs/reports/omnifuse_v3_test_mcp_report.md`（原第 45 行） | 內部工作區資料夾識別碼 | 已隨完整路徑一併替換移除 | 已清零 |
| 3 | MEDIUM | `docs/reports/omnifuse_stress_test_and_industry_analysis.md`（原第 49 行） | 私有 Notion 頁面網址與頁面 ID | 已移除私有 URL 與頁面 ID，改為通用內部設計紀錄描述 | 已清零 |

### 1.2 資產與憑證邊界核驗清單

| 查核面向 | 查核範圍與方式 | 實測結果 |
| :--- | :--- | :--- |
| API Keys 與存取權杖 | 掃描全倉庫與 `data/models.json`、`data/mcp_servers.json`、`data/sessions.json` | **0 筆外洩**（所有模型 `apiKey` 欄位均為空字串，且 `data/` 全數納入 `.gitignore` 不進版控） |
| 個人對話與執行期檔案 | 核查 `data/`、`agent_workspace/`、`outputs/` 與 `.gitignore` 規則 | **已完整隔離**，Git 追蹤清單（`git ls-files`）確認零筆執行期檔案或權重檔 |
| Git 提交歷史與作者 Email | 檢查本地 Git 初始化與初始提交設定 | 採用乾淨單一初始提交（無過往未脫敏歷史殘留），作者 Email 使用安全去識別化的 `Danny0118@users.noreply.github.com` |
| 容器與網路安全邊界 | 檢視 `Dockerfile` 與 `docker-compose.yml` | 非 root `node` 使用者執行、`no-new-privileges:true`、支援 `read_only: true` 唯讀根檔案系統與 `/api/health` 健康探測 |
| 自動化 CI 防回歸閘門 | `.github/workflows/ci.yml` | 每次 `push` 與 `pull_request` 在 Node 20 / 22 上強制執行 `--strict` 資安掃描、E2E 測試、雙基準測試與 Docker 煙霧測試 |

---

## 二、私有轉公開（Private → Public）前的八維度評鑑框架

在按下 GitHub Settings → **Change repository visibility → Make public** 之前，應依下列八個維度逐項打勾，缺一不可：

### 維度 1：機密憑證與 Git 歷史清白度（零容忍紅線）
- **評估標準**：不僅最新提交不能含金鑰，整個 `git log --all -p` 歷史也都不得出現曾提交後再刪除的金鑰或個資。若曾經誤傳，必須在公開前先撤銷（Revoke）金鑰並以 `git filter-repo` 重寫歷史。
- **本倉庫狀態**：**已通過**（本次採用脫敏後建立的全新初始提交，歷史完全乾淨）。

### 維度 2：個人身分資訊（PII）與本機環境去識別化
- **評估標準**：移除 Windows／macOS 本機使用者名稱路徑、內部裝置 ID、個人私人 Email、未公開專案連結與截圖中的私密資訊；Git commit email 改用 GitHub Noreply 地址。
- **本倉庫狀態**：**已通過**（3 處命中已全數脫敏，複掃 0 筆）。

### 維度 3：執行期資料與模型權重排除
- **評估標準**：`.gitignore` 與 `.dockerignore` 必須封鎖 `data/`、`agent_workspace/`、`outputs/`、`.env*`、`*.pem`、`*.key`、`*.safetensors`、`*.gguf`，避免開發者日後誤把本地輸入的 BYOK Key 或大型二進位檔推進遠端。
- **本倉庫狀態**：**已通過**。

### 維度 4：工具執行與輸入邊界安全（MCP Sandbox）
- **評估標準**：開源 Agent 若具讀寫檔與跑腳本能力，公開後會立刻面臨外部資安研究員的滲透測試。必須驗證路徑穿越攔截（`../../etc/passwd`）、Shell 高危指令封鎖、逾時強制終止與 12 MB 請求體上限。
- **本倉庫狀態**：**已通過核心驗證**（`test/agent.test.mjs` 含路徑穿越攔截測試；後續若開放網路多租戶使用，須再補上獨立容器／MicroVM 隔離）。

### 維度 5：軟體供應鏈與容器安全
- **評估標準**：固定基礎映像主版本（`node:22-alpine`）、非 root 執行、最小權限 GitHub Actions Token（`permissions: contents: read`）、零高危第三方 npm 相依套件。
- **本倉庫狀態**：**已通過**（核心 Node 執行期零外部 npm 相依，徹底免除絕大多數 npm 供應鏈攻擊面）。

### 維度 6：開源法務與授權完整性
- **評估標準**：確認 `LICENSE`（Apache-2.0）與 `package.json` 一致；確認無直接抄錄未授權專有程式碼或第三方商業機密；評估 `docs/COMMERCIAL_PITCH.md` 是否符合你想對外公開的商業定價與定位策略。
- **本倉庫狀態**：**建議人工最後確認**——請於轉 Public 前檢視 `docs/COMMERCIAL_PITCH.md`，若暫不打算公開商業定價草案，可先刪除該檔再公開。

### 維度 7：開源社群治理與必備文件
- **評估標準**：必備 `README.md`（清楚說明架構、限制與 Quick Start）、`LICENSE`、`SECURITY.md`（漏洞私密回報管道）、`CONTRIBUTING.md`（開發與 PR 規範），並誠實標註哪些功能已在本地核心實作、哪些屬企業級部署藍圖／基準模擬。
- **本倉庫狀態**：**已備齊**。

### 維度 8：GitHub 平台級安全防護開關（轉 Public 當下操作）
在 GitHub 網頁版開啟 `Danny0118/OmniFuse` → `Settings`：
1. **Code security and analysis**：啟用 **Secret scanning**、**Push protection**（在推送當下直接阻擋金鑰進入倉庫）、**Private vulnerability reporting** 與 **Dependabot alerts**。
2. **Branches → Branch protection rules（`main`）**：勾選 *Require status checks to pass before merging*，綁定 `Test, Benchmark & Security Scan` 與 `Verify Container Image & Healthcheck`，確保任何外部 PR 都無法繞過資安與測試閘門。

---

## 三、轉公開前的最終建議動作清單

1. 登入 GitHub 檢視私有倉庫 `https://github.com/Danny0118/OmniFuse`，確認 CI 兩項工作（`test-and-security` 與 `docker-build`）皆為綠燈。
2. 人工檢閱 `docs/COMMERCIAL_PITCH.md` 與 `docs/reports/` 目錄，決定是否全數公開或移出商業定價草案。
3. 於 GitHub Settings 啟用 **Secret scanning + Push protection + Private vulnerability reporting** 與 `main` 分支保護。
4. 確認無誤後，再於 Settings → Danger Zone 將倉庫切換為 **Public**。
