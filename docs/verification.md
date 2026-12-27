# Verification and evidence

## A · Baseline

PR 1 at d56ca05 used a transport challenge as evidence of reviewer identity, trusted a cached approval for five minutes and listed CI artifact names. A regression test delivered an unsigned valid APPROVE with a correct checksum. The old loop issued ready_for_human. No original repository AGENTS.md or separate ROADMAP was present. The previous checkpoint is docs/autonomous-delivery.md.

## Engineering references

[Lauren Tan's post reproduced by the independent field manual](https://poteto.fyi/en/prompts/verification-is-the-entrypoint-into-the-agentic-loop/) motivates exercising actual interfaces and leaving reviewable observations. Evidence is approximate. [Matt Pocock's materials](https://github.com/mattpocock/skills/tree/c00d7366b32ef2322bdf338c32962d7599c189d9/skills/engineering) describe public behavior tests in tdd, short reproducible experiments in diagnosing-bugs, specification and dependent slices in to-spec, to-tickets and implement-spec, and small stable interfaces in codebase-design and improve-codebase-architecture. His current TDD reference separates refactoring from the red/green loop. Bridge reruns verification after any refactoring.

These are design influences. Bridge owns the policies for proof identity, SQLite transitions, budgets, cryptographic signatures and human gates. External skill files and scripts are not installed.
