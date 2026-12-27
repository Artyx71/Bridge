# Bridge V2 · audit and checkpoints

Baseline 74c50ac, 0.1.1. No repository AGENTS.md. Existing task example describes one goal.

|Existing component|Responsibility|Reuse|Required extension|New component|Compatibility risk|
|---|---|---|---|---|---|
|Store|WAL v1, run JSON, events|BEGIN IMMEDIATE|additive v2|delivery journal|old binary rejects v2, back up before opening|
|Project, service|passport, models, actions|createRun|bind issue revision|profile|avoid implicit command discovery|
|Runner|pm, orchestrator DAG, lead, implementer, QA, reviewer, attempts, decisions, resume, final gates|one run per revision|budget, scoped commit|scheduler|keep old defaults|
|Guardian, codex|writer flock, PID/start/boot, recovery, JSONL, schema, timeout|same workers|resource constraints|preflight|host secrets, nested sandbox|
|workspace|worktree, capture, materialize without .git, verify, commit-tree|tree proof|ordinary commit opt-in|publication|hooks and signing|
|run-proofs, safety|generation, QA revision, artifact allowlist, redaction|exact snapshot|export whitelist|review transport|stale evidence|
|CLI, HTTP, React|loopback, origin, drawer, polling|same app|delivery commands and view|queue|retain existing routes|
|tests|Git, fixture agents, crash, browser|isolated state|fake providers|delivery scenarios|no live writes|

The target uses registered slots, a private TEST database and separate human gates. A generic worktree is insufficient. The detailed target audit stays in the private evidence package.

## Checkpoints

A — audited existing flows and local CLI 0.177.4. No weekly remaining value in exec help. B–J tracked by successive commits.
