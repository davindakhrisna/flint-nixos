# TRUST — Engineering Principles & Proof Discipline

## 1. Trust Pyramid (Hierarchy of Corrections)

When fixing a recurring failure or review finding, escalate to the highest deterministic layer instead of adding more prose:

1. **Architecture & Types** — model the domain so invalid states are unrepresentable.
2. **Deterministic Checks & Hooks** — turn repeated review feedback into lint, type, or hook gates.
3. **Runtime Verification** — prove real behavior against the running artifact, not just green compilation.
4. **Prose Rules** — last resort only; weakest reliability.

## 2. Core Engineering Principles

- **Model the Domain & Boundary Discipline**: validate external inputs at the boundary; do not scatter defensive fallbacks deep inside trusted code.
- **Subtract Before You Add**: inspect what can be deleted, collapsed, or reused before adding new abstractions, files, or dependencies.
- **Explore Before Editing**: separate understanding (`how`/`why` + `blast-radius`) from execution, then decompose work into small, independently verifiable units.

## 3. Evidence & Anti-Slop

- Never claim code works or is fixed without empirical verification output run **after** the last code edit (exit code 0 from real tests, checks, builds, smoke/e2e scripts, or `.flint-verify.json` `runtimeChecks`).
- Keep replies direct and concise; cut AI filler, hedging, buzzwords, and unrequested commentary.
