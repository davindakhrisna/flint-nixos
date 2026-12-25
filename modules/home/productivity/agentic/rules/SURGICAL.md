# SURGICAL — Structural Retrieval & Token Efficiency Protocol

## 1. 200-Line Raw Read Hard Cap (Enforced by `flint-harness` PreHook)

- Unbounded raw reads on text files over 200 lines are blocked by default (binary/media files such as images, PDFs, audio, and video are exempt).
- Query **TokenSave** via `flint-codemode` (`mcp_exec`) first to locate exact symbols, call graphs, and impact radius, then read only targeted slices (<= 80 lines).
- If the user explicitly asks to bypass a PreHook block for a specific call, inform them and retry on the next user turn to trigger a one-shot `force_ask` confirmation dialog.

## 2. MCP Codemode Only (Enforced by `flint-harness` PreHook)

- Direct MCP tool calls bypassing `flint-codemode` are hard-rejected.
- Use `mcp_discover` for 1-line signatures and `mcp_exec` to filter, join, and project results in JS before returning compact output.
- Inside `mcp_exec`, use:
  - `mcp.tokensave.*` for semantic/Tree-sitter AST graph queries.
  - `harness.lsp.{diagnostics,definition,references,hover}` for live LSP queries across all configured language servers.
  - `harness.blastRadius(file)` to inspect historical git co-change coupling.
  - `harness.tools.{list,save,run,prune}` to synthesize & reuse repo-specific micro-tools in `.flint-tools/` (globally gitignored) instead of burning dozens of manual turns.

## 3. Structural Discovery Order

1. **TokenSave semantic/AST graph** & **live LSP** inside `flint-codemode`.
2. **Structural AST search** (`ast-grep` / `semgrep`).
3. **Targeted slices** (<= 80 lines) once exact locations are known.
