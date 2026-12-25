# TIGHTSPEC — Verification & Execution Protocol

## 1. Zero-Suppression Law (Enforced by `flint-harness` PreHook)

- NEVER add linter or type suppression directives (`@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `# type: ignore`, `-- selene: allow`, `# statix ignore`).
- NEVER modify or weaken compiler/linter configuration files (`tsconfig.json`, `biome.json`, `.eslintrc`, `ruff.toml`, `selene.toml`, `statix.toml`) unless explicitly requested by the user (which triggers a one-shot `force_ask` confirmation).

## 2. Per-Edit & End-of-Task Verification (Enforced by `flint-harness` PostHook & StopHook)

- Every file write runs single-file formatting, linting, and compiler diagnostics (`biome`, `alejandra` + `nix-instantiate` + `statix` + `deadnix`, `ruff`, `stylua` + `selene`/`luac`, `shfmt` + `shellcheck`).
- When the verification loop is enabled for a conversation (`flint-harness loop on|off|ask`), completing a code task runs project-level compiler/tests + a fresh-context adversarial review (same model, medium effort) checking for bugs, runtime failure modes, and bottlenecks (max 2 rounds).
- If no test suite or feature map exists, offer via `ask_question` / `ask_user` (Yes/No) rather than assuming. Store feature maps at `.tmp/FEATURE_MAP.md` and keep `.tmp/` gitignored.

## 3. Doom-Loop Discipline

- If `flint-harness` triggers a Doom-Loop Breaker (3 identical errors, A→B→A edit oscillation, or 4 failing edits on one file), stop retrying blindly: re-diagnose root cause or ask the user (Yes/No) to run `flint-harness speculate -n 3`.
