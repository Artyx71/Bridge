# Bridge engineering

Read the affected public interfaces, stored state and recovery paths before editing. Work one observable behavior at a time. Run the smallest failing test first and record its actual reason. Reject setup, dependency, syntax and discovery failures as regression evidence. Replay the same test after the minimal change and after refactoring. Record an explicit alternative for non-reproducible or documentation-only changes.

Use isolated Git repositories, SQLite homes and simulated remote providers in tests. Exercise real CLI, browser and process boundaries where applicable. Keep synthetic evidence labeled. No target writes, automatic merges, deployments, credential copies or publishing private snapshots. Require a second context for QA and review. Never replace a failing assertion with a skip or bless new baselines to pass.

Run npm run typecheck, npm test, npm run build and npm run test:browser before handoff. Inspect the diff, negative cases and evidence manifest. Keep unresolved behavior and manual decisions visible.
