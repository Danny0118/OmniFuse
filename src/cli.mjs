#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRegistry } from "./registry/modelRegistry.mjs";
import { OmniFuseAgent } from "./agent/fusionAgent.mjs";
import {
  analyzeWeightCompatibility,
  generateDemoSafetensorsPair,
  mergeSafetensorsWeights,
} from "./weights/safetensorsEngine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(PROJECT_ROOT, "data");
const OUTPUT_DIR = path.join(PROJECT_ROOT, "outputs");

function parseArgs(argv) {
  const cmd = argv[0] || "help";
  const flags = {};
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { cmd, flags, positional };
}

function printHelp() {
  console.log(`
OmniFuse Agent CLI — Open-Source Dual-Model Fusion AI Agent

Usage:
  node src/cli.mjs list
  node src/cli.mjs import --name "My DeepSeek" --provider openai_compatible --url https://api.deepseek.com/v1 --model deepseek-reasoner --key sk-... --strengths reasoning,math
  node src/cli.mjs import --name "Local Qwen" --provider ollama --url http://127.0.0.1:11434/v1 --model qwen2.5-coder:14b --strengths coding,fast
  node src/cli.mjs import --name "My Weights" --provider local_safetensors --file ./model.safetensors
  node src/cli.mjs fuse --a <modelA_id> --b <modelB_id> --strategy auto --prompt "Design a fault-tolerant job queue"
  node src/cli.mjs gen-demo-weights
  node src/cli.mjs merge-weights --a <weightsA_id> --b <weightsB_id> --method ties --alpha 0.5 --density 0.65 --out fused.safetensors
`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const registry = new ModelRegistry(DATA_DIR);
  const agent = new OmniFuseAgent(registry);

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "list") {
    const models = registry.list({ includeSecrets: false });
    console.table(
      models.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        kind: m.kind,
        modelId: m.modelId,
        strengths: (m.strengths || []).join(","),
      }))
    );
    return;
  }

  if (cmd === "import") {
    const imported = registry.importModel({
      id: flags.id,
      name: flags.name,
      provider: flags.provider || "openai_compatible",
      baseUrl: flags.url,
      modelId: flags.model,
      apiKey: flags.key || "",
      filePath: flags.file || "",
      strengths: flags.strengths || "general",
      latencyTier: flags.tier || "medium",
    });
    console.log("Imported model successfully:");
    console.log(JSON.stringify(imported, null, 2));
    return;
  }

  if (cmd === "fuse") {
    const res = await agent.runFusion({
      prompt: flags.prompt,
      modelAId: flags.a || "demo-reasoner-pro",
      modelBId: flags.b || "demo-coder-fast",
      strategy: flags.strategy || "auto",
    });
    console.log(`\n=== OmniFuse Run ${res.runId} | Strategy: ${res.strategy} | ${res.totalLatencyMs}ms ===`);
    for (const step of res.trace) {
      console.log(`  [${step.step}] (${step.stage}) ${step.title} — ${step.detail}`);
    }
    console.log("\n--- Final Synthesized Answer ---\n");
    console.log(res.finalAnswer);
    return;
  }

  if (cmd === "gen-demo-weights") {
    const pair = generateDemoSafetensorsPair(path.join(DATA_DIR, "demo_weights"));
    const a = registry.importModel({
      id: "local-demo-reasoner-4l",
      name: "Demo Reasoner 4L (.safetensors)",
      provider: "local_safetensors",
      filePath: pair.modelA.filePath,
      strengths: ["reasoning", "4-layer"],
    });
    const b = registry.importModel({
      id: "local-demo-coder-6l",
      name: "Demo Coder 6L (.safetensors)",
      provider: "local_safetensors",
      filePath: pair.modelB.filePath,
      strengths: ["coding", "6-layer"],
    });
    console.log("Generated & imported demo asymmetric .safetensors pair:");
    console.log({ modelA: a.id, modelB: b.id });
    return;
  }

  if (cmd === "merge-weights") {
    const mA = registry.getById(flags.a);
    const mB = registry.getById(flags.b);
    if (!mA?.filePath || !mB?.filePath) {
      throw new Error("Both --a and --b must reference imported local_safetensors models.");
    }
    const compat = analyzeWeightCompatibility(mA.filePath, mB.filePath);
    console.log(`Compatibility: symmetric=${compat.symmetric}, recommended=${compat.recommendedStrategy}`);
    const outPath = path.join(OUTPUT_DIR, flags.out || `merged_${Date.now()}.safetensors`);
    const report = mergeSafetensorsWeights({
      filePathA: mA.filePath,
      filePathB: mB.filePath,
      outputPath: outPath,
      method: flags.method || "ties",
      alpha: Number(flags.alpha ?? 0.5),
      density: Number(flags.density ?? 0.65),
      enableSqrtK: flags["no-sqrtk"] ? false : true,
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run 'node src/cli.mjs help' for usage.`);
}

main().catch((err) => {
  console.error(`[OmniFuse CLI Error] ${err.message}`);
  process.exit(1);
});
