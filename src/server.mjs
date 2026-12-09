import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ModelRegistry, PROVIDER_PRESETS } from "./registry/modelRegistry.mjs";
import { McpToolRuntime } from "./tools/mcpToolRuntime.mjs";
import { OmniFuseAgent, FUSION_STRATEGIES, WORK_MODES } from "./agent/fusionAgent.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 12 * 1024 * 1024) {
        reject(new Error("請求內容過大（超過 12MB 上限）。"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`無效的 JSON 格式：${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

class SessionStore {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, "sessions.json");
    if (!fs.existsSync(this.filePath)) {
      fs.writeFileSync(this.filePath, "[]", "utf8");
    }
  }
  list() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  _save(sessions) {
    fs.writeFileSync(this.filePath, JSON.stringify(sessions.slice(0, 40), null, 2), "utf8");
  }
  get(id) {
    return this.list().find((s) => s.id === id) || null;
  }
  create(title = "新的雙模型融合對話") {
    const sessions = this.list();
    const s = {
      id: `sess-${crypto.randomBytes(4).toString("hex")}`,
      title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turns: [],
    };
    sessions.unshift(s);
    this._save(sessions);
    return s;
  }
  appendTurn(sessionId, turn) {
    const sessions = this.list();
    let target = sessions.find((s) => s.id === sessionId);
    if (!target) {
      target = {
        id: sessionId || `sess-${crypto.randomBytes(4).toString("hex")}`,
        title: turn.prompt.slice(0, 26),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turns: [],
      };
      sessions.unshift(target);
    } else if (target.turns.length === 0) {
      target.title = turn.prompt.slice(0, 28);
    }
    target.turns.push(turn);
    target.updatedAt = new Date().toISOString();
    // Move active session to top
    const reordered = [target, ...sessions.filter((s) => s.id !== target.id)];
    this._save(reordered);
    return target;
  }
  delete(id) {
    const sessions = this.list().filter((s) => s.id !== id);
    this._save(sessions);
    return { deleted: true, id };
  }
}

export function createOmniFuseServer({ dataDir, workspaceDir } = {}) {
  const resolvedDataDir = dataDir || path.join(PROJECT_ROOT, "data");
  const resolvedWorkspaceDir = workspaceDir || path.join(PROJECT_ROOT, "agent_workspace");

  fs.mkdirSync(resolvedDataDir, { recursive: true });
  fs.mkdirSync(resolvedWorkspaceDir, { recursive: true });

  const instructionsPath = path.join(resolvedDataDir, "instructions.json");
  if (!fs.existsSync(instructionsPath)) {
    fs.writeFileSync(
      instructionsPath,
      JSON.stringify({ text: "請優先以繁體中文回覆；遇到程式碼與系統架構問題時，確保提供可執行、具邊界錯誤處理的完整方案。" }, null, 2),
      "utf8"
    );
  }

  const readInstructions = () => {
    try {
      return JSON.parse(fs.readFileSync(instructionsPath, "utf8")).text || "";
    } catch {
      return "";
    }
  };

  const registry = new ModelRegistry(resolvedDataDir);
  const toolRuntime = new McpToolRuntime({ workspaceDir: resolvedWorkspaceDir, dataDir: resolvedDataDir });
  const agent = new OmniFuseAgent(registry, toolRuntime);
  const sessionStore = new SessionStore(resolvedDataDir);

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;
    const method = req.method || "GET";

    try {
      // --- Standard MCP JSON-RPC 2.0 Endpoint ---
      if (pathname === "/mcp" && method === "POST") {
        const rpc = await readJsonBody(req);
        const rpcResp = await toolRuntime.handleJsonRpc(rpc);
        return sendJson(res, 200, rpcResp);
      }

      // --- Health ---
      if (pathname === "/api/health" && method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          product: "OmniFuse 個人雙模型融合工作台",
          version: "3.2.0",
          modelCount: registry.list().length,
          mcpEndpoint: "/mcp",
          workspaceDir: toolRuntime.workspaceDir,
          strategies: Object.values(FUSION_STRATEGIES),
          workModes: Object.values(WORK_MODES),
          providers: PROVIDER_PRESETS,
        });
      }

      // --- Project Instructions (CLAUDE.md / AGENTS.md style) ---
      if (pathname === "/api/instructions" && method === "GET") {
        return sendJson(res, 200, { ok: true, text: readInstructions() });
      }
      if (pathname === "/api/instructions" && method === "POST") {
        const body = await readJsonBody(req);
        const text = String(body.text ?? "");
        fs.writeFileSync(instructionsPath, JSON.stringify({ text }, null, 2), "utf8");
        return sendJson(res, 200, { ok: true, text });
      }

      // --- Multi-Session Management ---
      if (pathname === "/api/sessions" && method === "GET") {
        const summaries = sessionStore.list().map((s) => ({
          id: s.id,
          title: s.title,
          turnCount: s.turns.length,
          updatedAt: s.updatedAt,
        }));
        return sendJson(res, 200, { ok: true, sessions: summaries });
      }
      if (pathname === "/api/sessions" && method === "POST") {
        const body = await readJsonBody(req);
        const created = sessionStore.create(body.title || "新的雙模型融合對話");
        return sendJson(res, 201, { ok: true, session: created });
      }
      if (pathname.startsWith("/api/sessions/") && method === "GET") {
        const id = decodeURIComponent(pathname.slice("/api/sessions/".length));
        const session = sessionStore.get(id);
        if (!session) throw new Error(`找不到會話：${id}`);
        return sendJson(res, 200, { ok: true, session });
      }
      if (pathname.startsWith("/api/sessions/") && method === "DELETE") {
        const id = decodeURIComponent(pathname.slice("/api/sessions/".length));
        return sendJson(res, 200, { ok: true, ...sessionStore.delete(id) });
      }

      // --- Model Fleet APIs ---
      if (pathname === "/api/models" && method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          models: registry.list({ includeSecrets: false }),
          providers: PROVIDER_PRESETS,
        });
      }
      if (pathname === "/api/models/import" && method === "POST") {
        const body = await readJsonBody(req);
        const imported = registry.importModel(body);
        return sendJson(res, 201, { ok: true, model: imported });
      }
      if (pathname === "/api/presets/hybrid-local-cloud" && method === "POST") {
        const body = await readJsonBody(req);
        const pair = registry.configureHybridPreset(body);
        return sendJson(res, 200, { ok: true, ...pair });
      }
      if (pathname.startsWith("/api/models/") && pathname.endsWith("/test") && method === "POST") {
        const id = decodeURIComponent(pathname.slice("/api/models/".length, -"/test".length));
        const result = await registry.testConnection(id);
        return sendJson(res, 200, result);
      }
      if (pathname.startsWith("/api/models/") && method === "DELETE") {
        const id = decodeURIComponent(pathname.slice("/api/models/".length));
        return sendJson(res, 200, { ok: true, ...registry.deleteModel(id) });
      }

      // --- MCP Tools, Permissions & External MCP Servers ---
      if (pathname === "/api/tools" && method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          config: toolRuntime.getConfig(),
          files: toolRuntime.listWorkspaceFlat(),
          auditLogs: toolRuntime.getAuditLogs(30),
        });
      }
      if (pathname === "/api/tools/config" && method === "POST") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, config: toolRuntime.updateConfig(body) });
      }
      if (pathname === "/api/tools/call" && method === "POST") {
        const body = await readJsonBody(req);
        const result = await toolRuntime.executeTool(body.name, body.arguments || {}, { source: "studio_ui" });
        return sendJson(res, 200, { ok: true, result });
      }
      if (pathname === "/api/mcp/servers" && method === "POST") {
        const body = await readJsonBody(req);
        const serverRec = await toolRuntime.addExternalServer(body);
        return sendJson(res, 201, { ok: true, server: serverRec });
      }
      if (pathname.startsWith("/api/mcp/servers/") && method === "DELETE") {
        const id = decodeURIComponent(pathname.slice("/api/mcp/servers/".length));
        return sendJson(res, 200, { ok: true, ...toolRuntime.deleteExternalServer(id) });
      }

      // --- Core Dual-Model Non-Degrading Fusion API ---
      if (pathname === "/api/agent/fuse" && method === "POST") {
        const body = await readJsonBody(req);
        const result = await agent.runFusion({
          prompt: body.prompt,
          modelAId: body.modelAId,
          modelBId: body.modelBId,
          strategy: body.strategy || "best_of_both",
          enableTools: body.enableTools !== false,
          enableMcp: body.enableMcp !== false,
          deepThinking: body.deepThinking || "deep",
          workMode: body.workMode || "code",
          projectInstructions: readInstructions(),
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
          history: Array.isArray(body.history) ? body.history : [],
          sessionKey: body.sessionKey || (typeof body.sessionId === "string" ? body.sessionId : null),
          dualTrackMode: body.dualTrackMode || "always_fuse",
          symbolContract: typeof body.symbolContract === "string" ? body.symbolContract : "",
          isPreCommit: Boolean(body.isPreCommit),
          lastRunFailed: Boolean(body.lastRunFailed),
        });

        let savedSession = null;
        if (body.sessionId !== false) {
          savedSession = sessionStore.appendTurn(body.sessionId, {
            prompt: body.prompt,
            attachments: (body.attachments || []).map((a) => ({ name: a.name, kind: a.kind })),
            result,
            createdAt: new Date().toISOString(),
          });
        }

        return sendJson(res, 200, {
          ok: true,
          sessionId: savedSession?.id || null,
          result,
        });
      }

      // --- Static UI Routes ---
      const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/, ""));
      const fullPath = path.resolve(PUBLIC_DIR, rel);
      if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 Not Found");
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
  });

  return { server, registry, toolRuntime, agent, sessionStore };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const PORT = Number(process.env.PORT || 4180);
  const HOST = process.env.HOST || "127.0.0.1";
  const { server } = createOmniFuseServer();
  server.listen(PORT, HOST, () => {
    console.log(`[OmniFuse v3.0 個人雙模型融合工作台] http://${HOST}:${PORT}/`);
    console.log(`[MCP JSON-RPC 2.0 端點] http://${HOST}:${PORT}/mcp`);
  });
}
