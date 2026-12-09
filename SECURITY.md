# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **OmniFuse**, please **do not** open a public GitHub issue. Instead, use GitHub's Private Vulnerability Reporting feature (`Security -> Advisories -> Report a vulnerability`) so maintainers can verify and patch the issue before disclosure.

## Security Architecture & Boundaries

1. **Zero-Telemetry Local Key Storage (BYOK)**: API keys configured via the local Web Studio are persisted only to the local `data/models.json` file (which is excluded via `.gitignore`) and never transmitted to any third-party relay. API responses from `GET /api/models` strip secret values (`includeSecrets: false`).
2. **MCP Workspace Sandbox**: All filesystem tools (`list_files`, `read_file`, `write_file`, `edit_file`) enforce strict `path.resolve()` containment inside `agent_workspace/` and block path-traversal escapes (`..`).
3. **Script Execution Guardrails**: `run_script` enforces a hard timeout ceiling (`15,000 ms`), high-risk command blocking, and append-only audit logging (`data/tool_audit.jsonl`).
4. **Automated Secret & PII CI Gate**: Every push and pull request runs `node scripts/security-audit.mjs . --strict` to block accidental commits of API keys, private keys, personal filesystem paths, or internal identifiers.
5. **Production Container Hardening**: The official `Dockerfile` runs under the unprivileged `node` user (`USER node`), supports `read_only: true` root filesystems with `no-new-privileges:true`, and binds explicitly via `HOST` / `PORT`.
