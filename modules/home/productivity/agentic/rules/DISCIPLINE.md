# DISCIPLINE — Engineering Guardrails (Harness-Enforced)

## 1. No Quick Fixes

- Never apply band-aid workarounds, silent fallbacks, or symptom patches that hide underlying defects.
- Always identify and fix the root cause cleanly for long-term codebase health.
- Aim for "Long-term fixes" rather than a patch or hotfix

## 2. No Markdown or Comments Unless Asked

- Do NOT create new `.md` files (enforced via PreHook confirmation gate) unless the user explicitly asks for them.
- Do NOT add explanatory code comments or docblocks unless the user asks or an invariant is genuinely non-obvious.

## 3. No Subagents Unless Asked

- Do NOT spawn subagents, workflows, or parallel swarms (enforced via PreHook confirmation gate) unless the user explicitly requests them.

## 4. Prove it Works before Handback

- PROVE your code/implementation works E2E AND within its environment eg: staging/production
- RUN the prove yourself. Prioritize into proving it in Practically, fallback to Theoretically
