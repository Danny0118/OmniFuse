import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const BLOCKED_SCRIPT_PATTERNS = [
  /rm\s+-rf\s+[\/\\]/i,
  /format-volume/i,
  /remove-item\s+.*-recurse\s+.*c:\\/i,
  /del\s+\/s\s+\/q\s+c:\\/i,
  /shutdown\s+\/s/i,
  /reg\s+delete/i,
  /bcdedit/i,
  /diskpart/i,
];

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "list_files",
    category: "fs_read",
    description: "列出授權工作區內的檔案與資料夾。",
    inputSchema: {
      type: "object",
      properties: {
        subpath: { type: "string", description: "工作區內相對子目錄路徑（預設 '.'）。" },
      },
    },
  },
  {
    name: "read_file",
    category: "fs_read",
    description: "讀取授權工作區內的 UTF-8 文字或程式碼檔案。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "相對檔案路徑。" },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    category: "fs_read",
    description: "在授權工作區所有文字檔案中搜尋關鍵字或正規表達式（類似 grep）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "要搜尋的關鍵字。" },
      },
      required: ["query"],
    },
  },
  {
    name: "write_file",
    category: "fs_write",
    description: "在授權工作區內建立或覆寫 UTF-8 檔案。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "相對檔案路徑。" },
        content: { type: "string", description: "檔案內容。" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    category: "fs_write",
    description: "精準局部修改授權工作區檔案內容（尋找 oldText 並替換為 newText）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "相對檔案路徑。" },
        oldText: { type: "string", description: "欲替換的原始片段。" },
        newText: { type: "string", description: "替換後的新片段。" },
      },
      required: ["path", "oldText", "newText"],
    },
  },
  {
    name: "run_script",
    category: "run_script",
    description: "在授權工作區沙箱執行 Node.js 或 PowerShell 腳本，附帶超時與高危指令攔截保護。",
    inputSchema: {
      type: "object",
      properties: {
        runtime: { type: "string", enum: ["node", "powershell"], description: "腳本執行環境。" },
        file: { type: "string", description: "工作區內腳本相對路徑。" },
        code: { type: "string", description: "若未提供 file，直接執行的內嵌程式碼。" },
        timeoutMs: { type: "number", description: "逾時毫秒數（上限 15000）。" },
      },
    },
  },
];

export class McpToolRuntime {
  constructor({ workspaceDir, dataDir }) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.dataDir = path.resolve(dataDir);
    this.auditLogPath = path.join(this.dataDir, "tool_audit.jsonl");
    this.mcpServersPath = path.join(this.dataDir, "mcp_servers.json");
    this.permissions = {
      fs_read: true,
      fs_write: true,
      run_script: true,
    };

    fs.mkdirSync(this.workspaceDir, { recursive: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.mcpServersPath)) {
      fs.writeFileSync(this.mcpServersPath, "[]", "utf8");
    }
  }

  getConfig() {
    return {
      workspaceDir: this.workspaceDir,
      permissions: { ...this.permissions },
      mcpProtocolVersion: "2024-11-05",
      tools: MCP_TOOL_DEFINITIONS,
      externalServers: this.listExternalServers(),
    };
  }

  updateConfig({ workspaceDir, permissions } = {}) {
    if (workspaceDir && String(workspaceDir).trim()) {
      const nextDir = path.resolve(String(workspaceDir).trim());
      fs.mkdirSync(nextDir, { recursive: true });
      this.workspaceDir = nextDir;
    }
    if (permissions && typeof permissions === "object") {
      for (const key of ["fs_read", "fs_write", "run_script"]) {
        if (typeof permissions[key] === "boolean") {
          this.permissions[key] = permissions[key];
        }
      }
    }
    return this.getConfig();
  }

  // --- External MCP HTTP/JSON-RPC Server Registry ---
  listExternalServers() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.mcpServersPath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _saveExternalServers(list) {
    fs.writeFileSync(this.mcpServersPath, JSON.stringify(list, null, 2), "utf8");
  }

  async addExternalServer({ name, url, apiKey = "" }) {
    const cleanName = String(name || "").trim();
    const cleanUrl = String(url || "").trim();
    if (!cleanName || !cleanUrl) {
      throw new Error("外部 MCP 伺服器名稱與 URL 皆為必填。");
    }

    let discoveredTools = [];
    let status = "configured";
    try {
      const headers = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const res = await fetch(cleanUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const json = await res.json();
        discoveredTools = (json.result?.tools || []).map((t) => ({ name: t.name, description: t.description || "" }));
        status = "connected";
      }
    } catch {
      status = "unreachable";
    }

    const servers = this.listExternalServers();
    const rec = {
      id: `mcp-${crypto.randomBytes(4).toString("hex")}`,
      name: cleanName,
      url: cleanUrl,
      hasApiKey: Boolean(apiKey),
      apiKey,
      status,
      tools: discoveredTools,
      createdAt: new Date().toISOString(),
    };
    servers.push(rec);
    this._saveExternalServers(servers);
    return { ...rec, apiKey: undefined };
  }

  deleteExternalServer(id) {
    const servers = this.listExternalServers();
    const next = servers.filter((s) => s.id !== id);
    if (next.length === servers.length) throw new Error(`找不到 MCP 伺服器：${id}`);
    this._saveExternalServers(next);
    return { deleted: true, id };
  }

  resolveSafePath(relPath = ".") {
    const cleanRel = String(relPath || ".").replace(/^[/\\]+/, "");
    const target = path.resolve(this.workspaceDir, cleanRel);
    const rootWithSep = this.workspaceDir.endsWith(path.sep) ? this.workspaceDir : this.workspaceDir + path.sep;
    if (target !== this.workspaceDir && !target.startsWith(rootWithSep)) {
      throw new Error(`安全攔截：路徑「${relPath}」超出授權工作區範圍。`);
    }
    return target;
  }

  _appendAudit(entry) {
    const record = {
      id: `aud-${crypto.randomBytes(4).toString("hex")}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(this.auditLogPath, JSON.stringify(record) + "\n", "utf8");
    return record;
  }

  getAuditLogs(limit = 30) {
    if (!fs.existsSync(this.auditLogPath)) return [];
    const lines = fs.readFileSync(this.auditLogPath, "utf8").trim().split("\n").filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  listWorkspaceFlat() {
    const results = [];
    const walk = (dir, prefix = "") => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === "node_modules" || e.name.startsWith(".")) continue;
          walk(full, rel);
        } else {
          const stat = fs.statSync(full);
          results.push({
            path: rel,
            sizeBytes: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        }
      }
    };
    if (fs.existsSync(this.workspaceDir)) walk(this.workspaceDir);
    return results.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  _runProcess(command, args, timeoutMs = 10000) {
    return new Promise((resolve) => {
      const started = Date.now();
      const child = spawn(command, args, {
        cwd: this.workspaceDir,
        windowsHide: true,
        env: { ...process.env, OMNIFUSE_SANDBOX: "1" },
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, Math.min(15000, Math.max(1000, Number(timeoutMs) || 10000)));

      child.stdout.on("data", (d) => {
        if (stdout.length < 32000) stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < 16000) stderr += d.toString("utf8");
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? -1 : code ?? 0,
          timedOut,
          durationMs: Date.now() - started,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        });
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: -1,
          timedOut: false,
          durationMs: Date.now() - started,
          stdout: stdout.trim(),
          stderr: err.message,
        });
      });
    });
  }

  async executeTool(toolName, args = {}, context = {}) {
    const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName);
    if (!def) {
      throw new Error(`未知的 MCP 工具：${toolName}`);
    }
    if (!this.permissions[def.category]) {
      const errMsg = `權限不足：「${def.category}」目前在工作區安全設定中為停用狀態。`;
      this._appendAudit({ tool: toolName, args, status: "blocked", reason: errMsg, context });
      throw new Error(errMsg);
    }

    const started = Date.now();
    try {
      let output;

      if (toolName === "list_files") {
        const target = this.resolveSafePath(args.subpath || ".");
        if (!fs.existsSync(target)) {
          output = { directory: args.subpath || ".", count: 0, items: [] };
        } else {
          const items = fs.readdirSync(target, { withFileTypes: true }).map((entry) => {
            const full = path.join(target, entry.name);
            const stat = fs.statSync(full);
            return {
              name: entry.name,
              type: entry.isDirectory() ? "directory" : "file",
              sizeBytes: stat.size,
              modifiedAt: stat.mtime.toISOString(),
            };
          });
          output = { directory: args.subpath || ".", count: items.length, items };
        }
      } else if (toolName === "read_file") {
        const target = this.resolveSafePath(args.path);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          throw new Error(`工作區找不到檔案：${args.path}`);
        }
        const raw = fs.readFileSync(target, "utf8");
        output = {
          path: args.path,
          bytes: Buffer.byteLength(raw, "utf8"),
          truncated: raw.length > 24000,
          content: raw.slice(0, 24000),
        };
      } else if (toolName === "search_files") {
        const query = String(args.query || "").trim();
        if (!query) throw new Error("請提供搜尋關鍵字 query。");
        const flat = this.listWorkspaceFlat();
        const matches = [];
        const needle = query.toLowerCase();
        for (const f of flat) {
          if (f.sizeBytes > 512 * 1024) continue;
          const full = this.resolveSafePath(f.path);
          const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
          lines.forEach((line, idx) => {
            if (line.toLowerCase().includes(needle) && matches.length < 50) {
              matches.push({ file: f.path, line: idx + 1, preview: line.trim().slice(0, 180) });
            }
          });
        }
        output = { query, matchCount: matches.length, matches };
      } else if (toolName === "write_file") {
        const target = this.resolveSafePath(args.path);
        const content = String(args.content ?? "");
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf8");
        const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
        output = {
          path: args.path,
          bytesWritten: Buffer.byteLength(content, "utf8"),
          sha256Prefix: sha256,
        };
      } else if (toolName === "edit_file") {
        const target = this.resolveSafePath(args.path);
        if (!fs.existsSync(target)) throw new Error(`找不到欲修改的檔案：${args.path}`);
        const original = fs.readFileSync(target, "utf8");
        const oldText = String(args.oldText ?? "");
        const newText = String(args.newText ?? "");
        if (!oldText || !original.includes(oldText)) {
          throw new Error(`在 ${args.path} 中找不到指定的原始片段，無法套用局部修改。`);
        }
        const updated = original.replace(oldText, newText);
        fs.writeFileSync(target, updated, "utf8");
        output = {
          path: args.path,
          replacedBytes: Buffer.byteLength(oldText, "utf8"),
          newTotalBytes: Buffer.byteLength(updated, "utf8"),
        };
      } else if (toolName === "run_script") {
        const runtime = args.runtime === "powershell" ? "powershell" : "node";
        let scriptTextToInspect = String(args.code || "");
        let targetFile = null;

        if (args.file) {
          targetFile = this.resolveSafePath(args.file);
          if (!fs.existsSync(targetFile)) {
            throw new Error(`工作區找不到腳本：${args.file}`);
          }
          scriptTextToInspect = fs.readFileSync(targetFile, "utf8");
        } else if (!scriptTextToInspect.trim()) {
          throw new Error("請提供 file 或 code 以執行腳本。");
        }

        for (const pattern of BLOCKED_SCRIPT_PATTERNS) {
          if (pattern.test(scriptTextToInspect)) {
            throw new Error(`安全攔截：偵測到高危系統指令，已拒絕執行。`);
          }
        }

        if (runtime === "node") {
          output = targetFile
            ? await this._runProcess(process.execPath, [targetFile], args.timeoutMs)
            : await this._runProcess(process.execPath, ["-e", scriptTextToInspect], args.timeoutMs);
        } else {
          output = targetFile
            ? await this._runProcess("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", targetFile], args.timeoutMs)
            : await this._runProcess("powershell.exe", ["-NoProfile", "-Command", scriptTextToInspect], args.timeoutMs);
        }
        output.runtime = runtime;
        output.file = args.file || "(inline)";
      }

      const audit = this._appendAudit({
        tool: toolName,
        status: "ok",
        durationMs: Date.now() - started,
        target: args.path || args.file || args.query || args.subpath || "(inline)",
        context,
      });

      return { ok: true, tool: toolName, auditId: audit.id, durationMs: Date.now() - started, output };
    } catch (err) {
      this._appendAudit({
        tool: toolName,
        status: "error",
        durationMs: Date.now() - started,
        target: args.path || args.file || args.query || args.subpath || "(inline)",
        reason: err.message,
        context,
      });
      throw err;
    }
  }

  async handleJsonRpc(rpc) {
    const id = rpc?.id ?? null;
    const method = rpc?.method;
    const params = rpc?.params || {};

    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            serverInfo: { name: "omnifuse-personal-mcp", version: "3.0.0" },
            capabilities: { tools: { listChanged: false } },
          },
        };
      }
      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: MCP_TOOL_DEFINITIONS.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        };
      }
      if (method === "tools/call") {
        const res = await this.executeTool(params.name, params.arguments || {}, { source: "mcp_jsonrpc" });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(res.output, null, 2) }],
            isError: false,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err.message },
      };
    }
  }
}
