import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { inspectSafetensorsFile, inspectGgufFile } from "../weights/safetensorsEngine.mjs";

const DEFAULT_FLEET_MODELS = [
  {
    id: "hybrid-local-edge",
    name: "本機邊緣模型 — Qwen2.5-Coder 7B (Ollama)",
    provider: "ollama",
    deployment: "local",
    vramEstimateGb: 5.2,
    kind: "api",
    modelId: "qwen2.5-coder:7b",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "",
    fallbackSimulation: true,
    strengths: ["程式實作", "低延遲", "本機隱私", "腳本測試"],
    contextWindow: 32768,
    latencyTier: "fast",
    systemPrompt: "你是高效能本機工程模型，擅長撰寫精準程式碼、工作區檔案操作、效能優化與具體實測步驟。",
    createdAt: "2026-12-09T00:00:00.000Z",
    builtin: true,
  },
  {
    id: "hybrid-cloud-frontier",
    name: "雲端主力模型 — Claude / Gemini / DeepSeek",
    provider: "openai_compatible",
    deployment: "cloud",
    vramEstimateGb: 0,
    kind: "api",
    modelId: "deepseek-reasoner",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "",
    fallbackSimulation: true,
    strengths: ["深度推理", "架構設計", "安全審核", "數學邏輯"],
    contextWindow: 128000,
    latencyTier: "deep",
    systemPrompt: "你是旗艦雲端深度推理模型，擅長系統架構、邏輯推導、找出邊界漏洞與嚴格驗證。",
    createdAt: "2026-12-09T00:00:00.000Z",
    builtin: true,
  },
];

export const PROVIDER_PRESETS = {
  ollama: {
    label: "本機 Ollama（127.0.0.1:11434）",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    defaultModelId: "qwen2.5-coder:7b",
    defaultDeployment: "local",
    defaultVramGb: 5.2,
    requiresApiKey: false,
  },
  lmstudio: {
    label: "本機 LM Studio（127.0.0.1:1234）",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    defaultModelId: "local-model",
    defaultDeployment: "local",
    defaultVramGb: 6.0,
    requiresApiKey: false,
  },
  anthropic: {
    label: "雲端 Anthropic Claude（支援深度思考）",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModelId: "claude-sonnet-4-20250514",
    defaultDeployment: "cloud",
    defaultVramGb: 0,
    requiresApiKey: true,
  },
  gemini: {
    label: "雲端 Google Gemini（OpenAI 相容端點）",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModelId: "gemini-2.5-pro",
    defaultDeployment: "cloud",
    defaultVramGb: 0,
    requiresApiKey: true,
  },
  openai_compatible: {
    label: "雲端 OpenAI / Codex / DeepSeek / OpenRouter / vLLM",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModelId: "gpt-4o",
    defaultDeployment: "cloud",
    defaultVramGb: 0,
    requiresApiKey: true,
  },
  demo_sandbox: {
    label: "離線模擬評估節點（免 API Key）",
    defaultBaseUrl: "local://eval/sandbox",
    defaultModelId: "omnifuse-eval",
    defaultDeployment: "cloud",
    defaultVramGb: 0,
    requiresApiKey: false,
  },
};

function inferDeployment(provider, baseUrl = "") {
  if (provider === "ollama" || provider === "lmstudio" || provider === "local_safetensors" || provider === "local_gguf") {
    return "local";
  }
  if (/127\.0\.0\.1|localhost|192\.168\.|10\./i.test(baseUrl)) {
    return "local";
  }
  return "cloud";
}

export class ModelRegistry {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, "models.json");
    fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(this.storePath)) {
      this._save(DEFAULT_FLEET_MODELS);
    } else {
      this._ensureHybridPairExists();
    }
  }

  _ensureHybridPairExists() {
    const models = this._load();
    let changed = false;
    for (const def of DEFAULT_FLEET_MODELS) {
      if (!models.some((m) => m.id === def.id)) {
        models.unshift(def);
        changed = true;
      }
    }
    if (changed) this._save(models);
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.storePath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [...DEFAULT_FLEET_MODELS];
    } catch {
      return [...DEFAULT_FLEET_MODELS];
    }
  }

  _save(models) {
    fs.writeFileSync(this.storePath, JSON.stringify(models, null, 2), "utf8");
  }

  sanitizeForClient(model) {
    const copy = { ...model };
    copy.deployment = copy.deployment || inferDeployment(copy.provider, copy.baseUrl);
    copy.vramEstimateGb = Number(copy.vramEstimateGb ?? (copy.deployment === "local" ? 5.2 : 0));
    if (copy.apiKey) {
      copy.hasApiKey = true;
      copy.apiKeyPreview =
        copy.apiKey.length > 8 ? `${copy.apiKey.slice(0, 4)}...${copy.apiKey.slice(-4)}` : "****";
      delete copy.apiKey;
    } else {
      copy.hasApiKey = false;
      copy.apiKeyPreview = "";
    }
    return copy;
  }

  list({ includeSecrets = false } = {}) {
    const models = this._load();
    return includeSecrets ? models : models.map((m) => this.sanitizeForClient(m));
  }

  getById(id, { includeSecrets = true } = {}) {
    const found = this._load().find((m) => m.id === id);
    if (!found) return null;
    return includeSecrets ? found : this.sanitizeForClient(found);
  }

  importModel(payload) {
    const provider = String(payload.provider || "openai_compatible").trim();
    const isWeightFile = provider === "local_safetensors" || provider === "local_gguf";
    if (!PROVIDER_PRESETS[provider] && !isWeightFile) {
      throw new Error(`不支援的供應商類型：${provider}`);
    }

    const name = String(payload.name || "").trim();
    if (!name) throw new Error("請輸入模型顯示名稱。");

    const id =
      payload.id && String(payload.id).trim()
        ? String(payload.id).trim().replace(/[^a-zA-Z0-9_-]/g, "-")
        : `mdl-${crypto.randomBytes(4).toString("hex")}`;

    let weightMeta = null;
    let resolvedFilePath = "";
    if (isWeightFile) {
      resolvedFilePath = path.resolve(String(payload.filePath || "").trim());
      if (!resolvedFilePath || !fs.existsSync(resolvedFilePath)) {
        throw new Error(`找不到本機權重檔：${resolvedFilePath}`);
      }
      weightMeta =
        provider === "local_safetensors"
          ? inspectSafetensorsFile(resolvedFilePath)
          : inspectGgufFile(resolvedFilePath);
    }

    const preset = PROVIDER_PRESETS[provider] || {};
    const baseUrl = isWeightFile
      ? ""
      : String(payload.baseUrl || preset.defaultBaseUrl || "").trim().replace(/\/+$/, "");

    const deployment =
      payload.deployment === "local" || payload.deployment === "cloud"
        ? payload.deployment
        : inferDeployment(provider, baseUrl);

    const strengths = Array.isArray(payload.strengths)
      ? payload.strengths.map((s) => String(s).trim()).filter(Boolean)
      : String(payload.strengths || "通用")
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean);

    const record = {
      id,
      name,
      provider,
      deployment,
      vramEstimateGb: Number(payload.vramEstimateGb ?? preset.defaultVramGb ?? (deployment === "local" ? 5.2 : 0)),
      kind: isWeightFile ? "weights" : "api",
      modelId: String(payload.modelId || preset.defaultModelId || name).trim(),
      baseUrl,
      apiKey: isWeightFile ? "" : String(payload.apiKey || "").trim(),
      fallbackSimulation: Boolean(payload.fallbackSimulation),
      filePath: resolvedFilePath,
      weightMeta,
      strengths: strengths.length > 0 ? strengths : ["通用"],
      contextWindow: Number(payload.contextWindow || 128000),
      latencyTier: String(payload.latencyTier || (deployment === "local" ? "fast" : "deep")),
      systemPrompt: String(payload.systemPrompt || "").trim(),
      createdAt: new Date().toISOString(),
      builtin: false,
    };

    const models = this._load().filter((m) => m.id !== id);
    models.push(record);
    this._save(models);
    return this.sanitizeForClient(record);
  }

  configureHybridPreset({ localModel = {}, cloudModel = {} } = {}) {
    const localRec = this.importModel({
      id: localModel.id || "hybrid-local-edge",
      name: localModel.name || "本機邊緣模型 — Qwen2.5-Coder 7B (Ollama)",
      provider: localModel.provider || "ollama",
      deployment: "local",
      vramEstimateGb: Number(localModel.vramEstimateGb ?? 5.2),
      baseUrl: localModel.baseUrl || "http://127.0.0.1:11434/v1",
      modelId: localModel.modelId || "qwen2.5-coder:7b",
      apiKey: localModel.apiKey || "",
      fallbackSimulation: localModel.fallbackSimulation !== false,
      strengths: localModel.strengths || ["程式實作", "低延遲", "本機隱私", "腳本測試"],
      latencyTier: "fast",
    });

    const cloudRec = this.importModel({
      id: cloudModel.id || "hybrid-cloud-frontier",
      name: cloudModel.name || "雲端主力模型 — Claude / Gemini / DeepSeek",
      provider: cloudModel.provider || "openai_compatible",
      deployment: "cloud",
      vramEstimateGb: 0,
      baseUrl: cloudModel.baseUrl || "https://api.deepseek.com/v1",
      modelId: cloudModel.modelId || "deepseek-reasoner",
      apiKey: cloudModel.apiKey || "",
      fallbackSimulation: cloudModel.fallbackSimulation !== false,
      strengths: cloudModel.strengths || ["深度推理", "架構設計", "安全審核", "數學邏輯"],
      latencyTier: "deep",
    });

    return { localModel: localRec, cloudModel: cloudRec };
  }

  deleteModel(id) {
    const models = this._load();
    if (!models.some((m) => m.id === id)) throw new Error(`找不到模型：${id}`);
    this._save(models.filter((m) => m.id !== id));
    return { deleted: true, id };
  }

  async testConnection(id) {
    const model = this.getById(id, { includeSecrets: true });
    if (!model) throw new Error(`找不到模型：${id}`);

    if (model.provider === "demo_sandbox" || (model.fallbackSimulation && !model.apiKey && model.deployment === "cloud")) {
      return {
        ok: true,
        mode: "evaluation_fallback",
        latencyMs: 12,
        message: "已就緒（目前為離線評估模式；填入 API Key 後會自動切換為真實雲端推論）。",
      };
    }

    const start = Date.now();
    try {
      if (model.provider === "anthropic") {
        const res = await fetch(`${model.baseUrl}/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": model.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: model.modelId,
            max_tokens: 16,
            messages: [{ role: "user", content: "回覆 OK" }],
          }),
          signal: AbortSignal.timeout(10000),
        });
        const latencyMs = Date.now() - start;
        return {
          ok: res.ok,
          status: res.status,
          latencyMs,
          message: res.ok ? `Anthropic 連線正常（${latencyMs}ms）` : `HTTP ${res.status}: ${await res.text()}`,
        };
      }

      const headers = { "content-type": "application/json" };
      if (model.apiKey) headers.authorization = `Bearer ${model.apiKey}`;
      const res = await fetch(`${model.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: model.modelId,
          max_tokens: 16,
          temperature: 0,
          messages: [{ role: "user", content: "回覆 OK" }],
        }),
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - start;
      return {
        ok: res.ok,
        status: res.status,
        latencyMs,
        message: res.ok ? `端點連線正常（${latencyMs}ms）` : `HTTP ${res.status}: ${await res.text()}`,
      };
    } catch (err) {
      const note = model.fallbackSimulation ? "（已自動保持離線評估模式，仍可直接測試雙模型融合與 MCP 工具）" : "";
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: `連線失敗：${err.message}${note}`,
      };
    }
  }
}
