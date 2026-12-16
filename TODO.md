> fix regex guards in pre-hook.mjs that can be bypassed
  Fail-open edges: If the adversarial reviewer fails to execute
  (modules/home/productivity/agentic/harness/stop-hook.mjs:314-322) or opencode-pre throws
  (modules/home/productivity/agentic/harness/opencode-plugin.mjs:159-160), the harness fails open—pragmatic for
    usability, but silent regressions can slip through.
    • Test depth vs. breadth: Hook contracts and stdio JSON-RPC are well tested, but live paths (speculate.mjs worktree
  runs, lsp.mjs against real language servers, stop-hook.mjs live reviewer calls) lack automated E2E coverage, and there
  is no remote CI workflow
    enforcing scripts/check.sh.
    • Repo-side runtime tests are minimal: Outside of scripts/check.sh's strong static/dry-build checks,
  .flint-verify.json currently wires only one targeted runtime assertion (sleep-config).
