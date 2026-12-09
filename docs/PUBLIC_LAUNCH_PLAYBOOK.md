# OmniFuse 正式開源手冊：從 Private 轉為 Public 完整操作指南

本手冊整理將 GitHub 私有倉庫 `Danny0118/OmniFuse` 正式轉為 **Public（公開開源）** 的標準作業步驟、安全開關與文件核對清單。由於私有轉公開後歷史紀錄會立即被外部爬蟲索引，請依序完成下列五個階段再執行切換。

---

## 階段一：確認開源核心文件就位

正式公開前，GitHub 倉庫根目錄必須包含以下四份標準檔案（均已於本次更新整備完成）：

1. **`LICENSE`（完整 Apache License 2.0 原文）**：必須為完整 201 行官方條文而非精簡標頭，GitHub 側邊欄才會自動辨識並顯示 `Apache-2.0 license` 徽章。Apache-2.0 內含明確專利授權條款（第 3 條）與商業友善授權，是企業級 AI 基礎設施專案的主流選擇。
2. **`CONTRIBUTING.md`**：清楚載明環境需求（Node >= 20、零外部相依原則）、模組職責導覽、分支與 Conventional Commits 規範、Apache-2.0 貢獻授權約定與 PR 前必跑指令（`npm test`、`npm run security:scan`）。
3. **`SECURITY.md`**：提供私密漏洞回報通道（GitHub Private Vulnerability Reporting）與 MCP 沙箱／BYOK 金鑰安全邊界說明。
4. **`README.md`**：面向外部開發者的專案門面，涵蓋 CI／License 徽章、基準數據、Mermaid 架構圖、Node／Docker 快速上手與 Kubernetes 部署範例。

---

## 階段二：人工最後複核非技術檔案

在切換 Public 前，建議花 2 分鐘人工檢視兩項內容：
- 確認 `docs/COMMERCIAL_PITCH.md` 中的商業定價與定位草案是否希望一併公開；若暫不想對外公開，執行 `git rm docs/COMMERCIAL_PITCH.md` 並推送後再轉公開。
- 確認 `https://github.com/Danny0118/OmniFuse/actions` 最新一次 CI 工作流（`Test, Benchmark & Security Scan` 與 `Verify Container Image & Healthcheck`）皆為綠燈。

---

## 階段三：開啟 GitHub 平台安全防護（轉公開前／當下）

進入 `https://github.com/Danny0118/OmniFuse/settings`：

1. **Code security**（左側選單 `Security → Code security`）：
   - 啟用 **Private vulnerability reporting**（讓外部研究員私密回報漏洞）
   - 啟用 **Secret scanning** 與 **Push protection**（防止任何人日後誤傳 API Key）
   - 啟用 **Dependabot alerts** 與 **Dependabot security updates**（監控 Dockerfile 與 GitHub Actions 版本漏洞）
2. **Branch protection**（左側選單 `Code and automation → Rules → Rulesets` 或 `Branches`）：
   - 針對 `main` 分支建立保護規則，勾選 **Require a pull request before merging**
   - 勾選 **Require status checks to pass**，綁定以下三項檢查：
     - `Test, Benchmark & Security Scan (Node 20)`
     - `Test, Benchmark & Security Scan (Node 22)`
     - `Verify Container Image & Healthcheck`
   - 勾選 **Block force pushes**，防止覆寫公開歷史。

---

## 階段四：正式將倉庫從 Private 轉為 Public

### 方法 A：透過 GitHub 網頁介面（最直覺）
1. 開啟 `https://github.com/Danny0118/OmniFuse/settings`。
2. 捲動至最下方 **Danger Zone**。
3. 點選 **Change repository visibility → Change visibility → Change to public**。
4. 依提示輸入 `Danny0118/OmniFuse` 並完成二次驗證確認。

### 方法 B：透過 GitHub CLI 指令（確認無誤後執行）
```powershell
gh repo edit Danny0118/OmniFuse --visibility public --accept-visibility-change-consequences
```

---

## 階段五：公開後社群曝光與首版 Release

1. **設定 Repository Topics與簡介**：於倉庫首頁右側 `About` 填入標籤：`ai-agent`, `dual-model-fusion`, `llm-router`, `prompt-caching`, `mcp`, `vllm`, `kubernetes`, `nodejs`。
2. **建立首個正式標籤與 Release**：
   ```powershell
   git tag -a v3.2.0 -m "OmniFuse v3.2.0: Public Open-Source Release"
   git push origin v3.2.0
   gh release create v3.2.0 --repo Danny0118/OmniFuse --title "OmniFuse v3.2.0 — Public Open-Source Release" --generate-notes
   ```
3. **上傳 Social Preview 圖片**：於 Settings → General → Social preview 上傳簡報封面圖（1280×640），讓分享至 Hacker News、Reddit（r/LocalLLaMA）、X 與 Discord 時顯示專業縮圖。
