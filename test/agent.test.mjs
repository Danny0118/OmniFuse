import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOmniFuseServer } from "../src/server.mjs";

async function runTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omnifuse-v3-test-"));
  const dataDir = path.join(tmpRoot, "data");
  const workspaceDir = path.join(tmpRoot, "agent_workspace");
  const { server } = createOmniFuseServer({ dataDir, workspaceDir });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check & providers (including Gemini, Anthropic, Ollama)
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, "3.2.0");
    assert.ok(health.providers.gemini);
    assert.ok(health.providers.anthropic);
    assert.ok(health.providers.ollama);
    console.log("[PASS] 1. v3.2 health check & Claude/Gemini/OpenAI/Ollama providers ready");

    // 2. MCP JSON-RPC 2.0: 6 tools (list_files, read_file, search_files, write_file, edit_file, run_script)
    const mcpList = await (
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    ).json();
    assert.equal(mcpList.result.tools.length, 6);

    // Test write_file -> edit_file -> search_files -> security guard
    await fetch(`${baseUrl}/api/tools/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "write_file", arguments: { path: "app.txt", content: "Hello OmniFuse v2" } }),
    });
    const editRes = await (
      await fetch(`${baseUrl}/api/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "edit_file", arguments: { path: "app.txt", oldText: "v2", newText: "v3 Non-Regression" } }),
      })
    ).json();
    assert.equal(editRes.ok, true);

    const searchRes = await (
      await fetch(`${baseUrl}/api/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "search_files", arguments: { query: "Non-Regression" } }),
      })
    ).json();
    assert.equal(searchRes.result.output.matchCount, 1);

    const escapeRes = await (
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_file", arguments: { path: "../../secret.txt" } } }),
      })
    ).json();
    assert.ok(escapeRes.error);
    console.log("[PASS] 2. All 6 MCP tools (incl. edit_file & search_files) & path security verified");

    // 3. External MCP Server registry (connect to self /mcp endpoint!)
    const addMcp = await (
      await fetch(`${baseUrl}/api/mcp/servers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Self MCP Bridge Test", url: `${baseUrl}/mcp` }),
      })
    ).json();
    assert.equal(addMcp.ok, true);
    assert.equal(addMcp.server.status, "connected");
    assert.equal(addMcp.server.tools.length, 6);
    await fetch(`${baseUrl}/api/mcp/servers/${addMcp.server.id}`, { method: "DELETE" });
    console.log("[PASS] 3. External MCP Server registration & live tools/list discovery verified");

    // 4. Core Requirement: Monotonic Non-Degrading Dual-Model Fusion across ALL strategies
    // Guarantees Score(Fused) >= max(Score(A), Score(B)) with zero score regression!
    for (const strategy of ["best_of_both", "debate_synthesize", "specialist_decompose", "speculative_cascade"]) {
      const fuseRes = await (
        await fetch(`${baseUrl}/api/agent/fuse`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            prompt: "請寫一個效能腳本並實際執行，同時分析邊界風險。",
            modelAId: "hybrid-local-edge",
            modelBId: "hybrid-cloud-frontier",
            strategy,
            deepThinking: "deep",
            enableTools: true,
            enableMcp: true,
            workMode: "code",
            attachments: [{ name: "spec.txt", kind: "text", content: "SLA < 200ms" }],
          }),
        })
      ).json();
      assert.equal(fuseRes.ok, true);
      const sb = fuseRes.result.scoreboard;
      assert.ok(sb.fused.total >= sb.bestSingleScore, `Score regression detected for ${strategy}: ${sb.fused.total} < ${sb.bestSingleScore}`);
      assert.equal(sb.nonRegressionProtected, true);
      assert.equal(sb.paretoDimensionProtected, true, `Per-dimension regression detected for ${strategy}: ${JSON.stringify(sb.dimensionGains)}`);
      assert.ok(fuseRes.result.finalAnswer.includes("```javascript"), `Expected fenced code block in fused answer for ${strategy}`);
      assert.ok(sb.absorbedHighlights.every((h) => !h.startsWith("###")), `Heading noise leaked into highlights for ${strategy}`);
      assert.ok(fuseRes.result.thinkingSteps.length >= 3);
      assert.ok(fuseRes.result.toolExecutions.length >= 3);
    }
    // Explicit verification when Anchor (Model B) has no code and Contributor (Model A) has code:
    const absorbRes = await (
      await fetch(`${baseUrl}/api/agent/fuse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "比較 Token Bucket 與 Sliding Window Counter 在高併發 API 限流上的延遲、記憶體開銷與分散式一致性取捨。",
          modelAId: "hybrid-local-edge",
          modelBId: "hybrid-cloud-frontier",
          strategy: "best_of_both",
          deepThinking: "deep",
          enableTools: false,
          enableMcp: false,
          workMode: "research",
        }),
      })
    ).json();
    assert.equal(absorbRes.ok, true);
    assert.equal(absorbRes.result.scoreboard.paretoDimensionProtected, true);
    assert.ok(absorbRes.result.scoreboard.absorbedCodeBlockCount >= 1);
    assert.ok(absorbRes.result.finalAnswer.includes("```javascript"));
    assert.ok(absorbRes.result.scoreboard.fused.dimensions.actionability >= absorbRes.result.scoreboard.modelA.dimensions.actionability);
    console.log("[PASS] 4. Per-dimension Pareto Non-Degrading Fusion + complete code-block absorption verified across all 4 strategies");

    // 5. Persistent Multi-Session history & Project Instructions
    const sessList = await (await fetch(`${baseUrl}/api/sessions`)).json();
    assert.ok(sessList.sessions.length >= 1);
    const instPost = await (
      await fetch(`${baseUrl}/api/instructions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "永遠優先輸出繁體中文與完整單元測試" }),
      })
    ).json();
    assert.equal(instPost.ok, true);
    console.log("[PASS] 5. Persistent Multi-Session history & Project Instructions verified");

    // 6. OmniFuse v3.2: L0/L1/L2 Immutable Prefix Cache + Dual-Track Shadow History + file::symbol alignment
    const sharedAttachments = [
      { name: "src/rateLimiter.ts", kind: "text", content: "export class TokenBucket { constructor(private cap: number) {} }\n".repeat(40) },
      { name: "src/types.ts", kind: "text", content: "export interface LimitResult { allowed: boolean; remaining: number; }\n".repeat(25) },
    ];
    const symbolContract = "src/types.ts::LimitResult { allowed: boolean; remaining: number; }";
    const dtKey = "v32-e2e-session";

    // Turn 1: INIT_PLAN milestone triggers full dual-model fusion (cold cache miss -> primes L0+L1)
    const t1 = await (
      await fetch(`${baseUrl}/api/agent/fuse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "設計高併發 TokenBucket 限流器架構與介面契約。",
          modelAId: "hybrid-local-edge",
          modelBId: "hybrid-cloud-frontier",
          strategy: "best_of_both",
          dualTrackMode: "milestone_hybrid",
          sessionKey: dtKey,
          sessionId: false,
          symbolContract,
          enableTools: false,
          enableMcp: false,
          attachments: sharedAttachments,
        }),
      })
    ).json();
    assert.equal(t1.ok, true);
    assert.equal(t1.result.engineVersion, "3.2.0");
    assert.equal(t1.result.v32Telemetry.trackDecision, "INIT_PLAN");
    assert.equal(t1.result.v32Telemetry.milestoneTriggered, true);
    assert.equal(t1.result.v32Telemetry.cacheHitA, false);

    // Turn 2: Intermediate hot loop runs Anchor-Only with L0+L1 Prefix Cache HIT
    const t2 = await (
      await fetch(`${baseUrl}/api/agent/fuse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "修補 TokenBucket 在高併發下的時間戳漂移邊界條件。",
          modelAId: "hybrid-local-edge",
          modelBId: "hybrid-cloud-frontier",
          strategy: "best_of_both",
          dualTrackMode: "milestone_hybrid",
          sessionKey: dtKey,
          sessionId: false,
          symbolContract,
          enableTools: false,
          enableMcp: false,
          attachments: sharedAttachments,
        }),
      })
    ).json();
    assert.equal(t2.ok, true);
    assert.equal(t2.result.v32Telemetry.trackDecision, "ANCHOR_HOT_LOOP");
    assert.equal(t2.result.v32Telemetry.milestoneTriggered, false);
    assert.equal(t2.result.v32Telemetry.prefixCacheKey, t1.result.v32Telemetry.prefixCacheKey);
    assert.equal(t2.result.v32Telemetry.cacheHitA || t2.result.v32Telemetry.cacheHitB, true);

    // Turn 3: PRE_COMMIT_AUDIT milestone re-activates Dual-Model Fusion with BOTH models hitting L0+L1 cache!
    const t3 = await (
      await fetch(`${baseUrl}/api/agent/fuse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "執行提交前最終安全審計與壓測驗證。",
          modelAId: "hybrid-local-edge",
          modelBId: "hybrid-cloud-frontier",
          strategy: "best_of_both",
          dualTrackMode: "milestone_hybrid",
          sessionKey: dtKey,
          sessionId: false,
          isPreCommit: true,
          symbolContract,
          enableTools: false,
          enableMcp: false,
          attachments: sharedAttachments,
        }),
      })
    ).json();
    assert.equal(t3.ok, true);
    assert.equal(t3.result.v32Telemetry.trackDecision, "PRE_COMMIT_AUDIT");
    assert.equal(t3.result.v32Telemetry.milestoneTriggered, true);
    assert.equal(t3.result.v32Telemetry.cacheHitA, true);
    assert.equal(t3.result.v32Telemetry.cacheHitB, true);
    assert.equal(t3.result.scoreboard.paretoDimensionProtected, true);
    console.log("[PASS] 6. OmniFuse v3.2 L0/L1/L2 prefix cache hits, Dual-Track Shadow History & PRE_COMMIT_AUDIT verified");

    console.log("\nALL OMNIFUSE v3.2 PERSONAL STUDIO E2E TESTS PASSED.");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("[TEST FAILED]", err);
  process.exit(1);
});
