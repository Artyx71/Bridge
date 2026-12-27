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

## Data flow

```mermaid
flowchart TD
  git[Git commit and ROADMAP] --> plan
  gh[gh read API and Project] --> plan[Eligibility graph]
  plan --> journal[(Store v3)]
  journal --> scheduler[One scheduler per home]
  scheduler --> runner[Bridge Runner and Guardian]
  runner --> qa[Tree-bound QA then reviewer]
  qa --> publish[Owned branch and PR]
  publish --> ci[Current CI]
  ci --> zip[ZIP and external manifest]
  zip --> transport[Local directory or rclone]
  transport --> review[Validated external review]
  review -->|changes| runner
  review -->|approve| queue[Human queue]
  queue --> owner[Owner merges on GitHub]
  owner --> gh
```

B adds SQLite v2 tables. delivery uses issue 0 for a project snapshot and positive issues for jobs. delivery_log retains previous versions, including issue data, dependencies, execution IDs, CI, operations, review requests, findings and reasons. delivery_control stores durable holds. Existing runs, attempts, decisions and snapshots are reused. The operation field and phase act as an outbox. Intent and state are committed with their audit entry.

C reads a pinned Git blob, verifies the default branch twice and joins Project cards, assignees, labels, dependencies and pull requests. The current adapter expects a user-owned Project, numeric issue links in Markdown tables and Russian prerequisite lines. The second data cell supplies roadmap dependencies. The parser cannot infer arbitrary prose, cross-repository approvals or every manual gate. Require a reviewed profile. Closed prerequisites require a merged PR with a matching Closes line. Cycles, missing scope and ambiguous ownership block execution. Eligible candidates have no outstanding prerequisites. Ties use priority and issue number.

D reuses a full Run per revision. Local branch names remain unique per Run. Rework starts at the last accepted remote head, then publishes another commit to the same PR branch. Delivery serializes QA before review. Existing PM and orchestrator still plan internal tasks. The reviewer receives the actual diff, base, tree and QA observations. The budget counts starts over seven days across delivery runs in this state directory. A reserve of 20 of 40 is a local call cap, never a measurement of subscription usage. Weekly balance is UNKNOWN. No billing fallback.

E uses fast-forward push, branch lookup and PR markers. Only an exact PR and head with a linked pull_request workflow can pass. The profile supplies required job names. More than 100 jobs or threads, missing evidence, stale CI, non-clean merge state and failures do not pass. Inspection is conservative. No automatic rerun or speculative production fix for CI failures.

F–G build text-only evidence from Git and observed QA logs. Ajv is the only direct dependency added, for validating versioned JSON Schema instead of maintaining a second parser. ZIP requires zip and unzip. See [protocol](external-review-protocol.md).

H schedules one job at a time with an inherited Linux flock per home. All delivery resources share that exclusive reservation. This deliberately serializes builds, agents and transfers. Queued PRs are independent. Pairwise git merge-tree checks do not move refs or prove runtime compatibility. Always recheck after each manual merge. A changed base blocks stale jobs. No automatic rebase or reset of an owner's checkout.

I uses the local CLI and /?delivery=1 in the existing React app. Pause and resume are persisted. The dashboard reads snapshots and links to Run details. Queue entries expire after five minutes. Run a fresh scan for current issue data. Retry and activation remain CLI/profile operations.

J runs npm test and npm run test:browser. Scenarios use simulated agents, GitHub and external responses, actual local Git and ZIP, a fake rclone executable and temporary SQLite. To save synthetic review evidence, provide an empty private directory through BRIDGE_TEST_EVIDENCE when running tests/loop.test.ts.

## Current limits

This is a reviewable vertical slice. EIRONA host-side setup, registered slot lifecycle, TEST/visual/live execution, Project mutations via delivery.py, automated CI repair and multimedia export are not enabled. The generic worker requires a separately isolated machine and review of commands, hooks and tools. Do not activate it for EIRONA. External writer identity and real provider execution remain unverified. No dynamic weekly balance, independent resource pools, full integration suite across PRs, screen for granting permissions, or automated reconciliation of divergent branches. Existing single-goal runs remain available.

## Verification revision

Read [the verification contract](verification.md) before activation. A v3 job needs a current plan and signed reviewer result. Earlier jobs remain in history and cannot be promoted on old evidence. Recreate an obsolete plan only after checking branch ownership and outstanding PRs. The queue command queries live providers. The dashboard displays a dated observation.
