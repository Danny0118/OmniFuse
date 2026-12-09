#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const targetDir = path.resolve(process.argv[2] || ".");
const strictMode = process.argv.includes("--strict");

const SKIP_DIRS = new Set([".git", "node_modules", ".github"]);
const SKIP_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp",
  ".bin", ".safetensors", ".woff", ".woff2", ".zip", ".tar", ".gz", ".pdf", ".pptx"
]);

// High-confidence secret & personal information patterns
const RULES = [
  {
    id: "OPENAI_ANTHROPIC_KEY",
    severity: "CRITICAL",
    regex: /\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,})\b/g,
  },
  {
    id: "GITHUB_TOKEN",
    severity: "CRITICAL",
    regex: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,})\b/g,
  },
  {
    id: "CLOUD_SAAS_KEY",
    severity: "CRITICAL",
    regex: /\b(AIza[0-9A-Za-z\-_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|ntn_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{24,})\b/g,
  },
  {
    id: "PRIVATE_KEY_BLOCK",
    severity: "CRITICAL",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    id: "PAYMENT_OR_CRYPTO_KEY",
    severity: "CRITICAL",
    regex: /\b(sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|0x[a-fA-F0-9]{64})\b/g,
  },
  {
    id: "HARDCODED_SECRET_LITERAL",
    severity: "HIGH",
    regex: /(?:api[_-]?key|client_secret|access_token|auth_token|password)\s*[:=]\s*["'](?!your[-_]|placeholder|changeme|example|demo|dummy|test|mock|\$\{|<\w+>)([^"'\s$<>]{12,})["']/gi,
  },
  {
    id: "WINDOWS_USER_PATH_OR_PII",
    severity: "HIGH",
    regex: /C:\\Users\\[^\\\s"'`]+|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|OneDrive\\Documents\\/gi,
  },
  {
    id: "PRIVATE_NOTION_LINK",
    severity: "MEDIUM",
    regex: /app\.notion\.com\/p\/[a-f0-9]{16,}|notion\.so\/[^\s"'`]*[a-f0-9]{32}/gi,
  },
  {
    id: "DB_CONN_WITH_PASSWORD",
    severity: "MEDIUM",
    regex: /\b(?:postgres|postgresql|mysql|mongodb\+srv|mongodb|redis):\/\/[^:\s]+:[^@\s]+@[^\s"'`]+/gi,
  },
  {
    id: "PERSONAL_EMAIL",
    severity: "MEDIUM",
    regex: /[a-zA-Z0-9._%+-]+@(?!example\.com|omnifuse\.dev|omnifuse\.local|users\.noreply\.github\.com|manus\.ai)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  },
];

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

const files = walkFiles(targetDir);
const findings = [];

for (const file of files) {
  const rel = path.relative(targetDir, file).replace(/\\/g, "/");
  if (rel === "scripts/security-audit.mjs") continue; // Skip scanner definitions itself
  const ext = path.extname(file).toLowerCase();
  if (SKIP_EXTS.has(ext)) continue;

  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    continue;
  }

  const lines = text.split(/\r?\n/);
  for (const rule of RULES) {
    rule.regex.lastIndex = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const matches = [...line.matchAll(rule.regex)].map((m) => m[0]);
      if (matches.length > 0) {
        findings.push({
          severity: rule.severity,
          rule: rule.id,
          file: rel,
          line: i + 1,
          sample: matches[0].slice(0, 60),
        });
      }
    }
  }
}

const summary = {
  scannedDir: targetDir,
  totalFilesScanned: files.length,
  totalFindings: findings.length,
  critical: findings.filter((f) => f.severity === "CRITICAL").length,
  high: findings.filter((f) => f.severity === "HIGH").length,
  medium: findings.filter((f) => f.severity === "MEDIUM").length,
};

console.log(JSON.stringify({ summary, files: files.map((f) => path.relative(targetDir, f).replace(/\\/g, "/")), findings }, null, 2));

if (strictMode && findings.length > 0) {
  process.exit(1);
}
