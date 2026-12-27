# Verification and evidence

## A · Baseline

PR 1 at d56ca05 used a transport challenge as evidence of reviewer identity, trusted a cached approval for five minutes and listed CI artifact names. A regression test delivered an unsigned valid APPROVE with a correct checksum. The old loop issued ready_for_human. No original repository AGENTS.md or separate ROADMAP was present. The previous checkpoint is docs/autonomous-delivery.md.

## Engineering references

[Lauren Tan's post reproduced by the independent field manual](https://poteto.fyi/en/prompts/verification-is-the-entrypoint-into-the-agentic-loop/) motivates exercising actual interfaces and leaving reviewable observations. Evidence is approximate. [Matt Pocock's materials](https://github.com/mattpocock/skills/tree/c00d7366b32ef2322bdf338c32962d7599c189d9/skills/engineering) describe public behavior tests in tdd, short reproducible experiments in diagnosing-bugs, specification and dependent slices in to-spec, to-tickets and implement-spec, and small stable interfaces in codebase-design and improve-codebase-architecture. His current TDD reference separates refactoring from the red/green loop. Bridge reruns verification after any refactoring.

These are design influences. Bridge owns the policies for proof identity, SQLite transitions, budgets, cryptographic signatures and human gates. External skill files and scripts are not installed.

## Configuration and execution

A trusted profile may contain the following section. Probe keys are issue numbers. The issue supplies data only. Require a reviewed base test and an exact match to the checkbox text. Distinct behaviors get stable content-derived IDs in issue order. Each maps to a serial Runner task. The packet stores the [schema](../schemas/verification-plan.json), scope, dependencies, checks, current base, requirement hash, invariants, human gates and rollback. Changes invalidate the job. Empty, duplicate or unmapped behavior blocks real execution. The planner cannot infer a correct oracle from prose.

```json
{
  "verification": {
    "kind": "CLI",
    "risk": "critical",
    "invariants": ["Exactly one persisted result after retries"],
    "probes": {
      "1": [{
        "expected": "file",
        "adapter": "filesystem",
        "test": "behavior.test.mjs",
        "name": "output",
        "red": "expected output",
        "mutation": {"path":"file0.txt","from":"revision","to":"broken"}
      }]
    }
  }
}
```

Use frontend, backend, fullstack, CLI, infrastructure, documentation or custom to describe the project. The adapter field describes the interface exercised by the operator's Node test. The shared harness supports local files, child processes, loopback HTTP, disposable SQLite and stateful interactions. Other runtimes need a trusted test entrypoint and available dependencies. A label alone provisions no browser, worker queue, database or credentials.

The current RED strategy replays an existing pinned test on the issue base before each slice. The configured message and structured assertion must match. A justified exception with reason and alternative in place of red still requires a passing mapped test. A changed or removed test fails verification. Only one selected event may pass. Failed discovery, skips, setup crashes and unconditional assert.fail do not count. A configured literal mutation must restore the expected failure on a disposable copy. Use one narrow non-security change. A human or independent reviewer still evaluates assertion quality. Arbitrary new agent-written tests are outside the trusted oracle.

## Reproduce the Bridge profile

Run in a clean Linux checkout with Node 26, Python 3, Git, bubblewrap, zip, unzip, Chromium and Playwright FFmpeg. Use private temporary directories. The GitHub workflow publishes a synthetic subset with no target access. The full local checks cover migration, process isolation, recovery, CLI, queue, browser and transport.

```bash
npm ci
npm run typecheck
npm run build
out=$(mktemp -d)
mkdir "$out/pilot" "$out/browser"
BRIDGE_TEST_EVIDENCE="$out/pilot" npm test
npx playwright install ffmpeg
BRIDGE_BROWSER_EVIDENCE="$out/browser" npm run test:browser
```

The two-commit pilot uses temporary local Git and bare remote, real CLI, HTTP and SQLite observations, separate Guardian workers for QA and reviewer, synthetic model results, fake PR/CI and ephemeral signed review fixtures. Fixture-only state tests may omit probes. Browser evidence shows the synthetic job held for owner inspection. The deployed CLI never switches to a fixture provider.

## CI artifact contract v1

The trusted workflow uploads one archive under the configured name. Replace {key} with the issue key and {sha} with the tested SHA. The root manifest.json must contain schemaVersion 1, repository, pr, headSha, baseSha, testedSha, runId, runAttempt and workflowPath. SHA256SUMS inventories every other regular file including the manifest using lowercase SHA256, two spaces and the relative path. The provider supplies artifact ID, expiry, size and digest after upload. Archive limits are 256 files, 32 MiB per file, 64 MiB total and 200-fold expansion beyond 4 KiB. See tests/ci.test.ts and the PR workflow. Retain the artifact for queue revalidation. Missing or expired evidence blocks the job.

## Architecture review and remaining work

Runner owns ordered execution. Guardian owns worker identity and command evidence. Probes record observations independently of agent answers. Store owns migrations and Journal consumes a signed UUID with the transition. Publisher supplies remote facts, ci.ts selects and verifies evidence, and transport moves bytes. The queue recomputes live evidence and merges trees into temporary Git storage for textual compatibility. Recheck every subsequent candidate after owner merge. Functional batch compatibility remains unverified.

One failure class can be diagnosed from the failed step and retained by fingerprint. An inconclusive failure blocks rather than authorizing arbitrary edits. Automated CI hypothesis experiments, semantic test weakening detection, autonomous test authorship, host slot provisioning, full multimedia viewer and automated functional batch testing remain open. Dedicated process quotas and reliable weekly budget telemetry are external prerequisites. No production delivery or real external reviewer has been certified.
