# Recovery

Use the same --home and --project on every command. Snapshot the state directory with all writers stopped before upgrading. SQLite v2 is additive, but v1 refuses the newer schema. Restore a backup into a separate directory for rollback.

|Checkpoint|Action after interruption|
|---|---|
|implementing|Reopen the saved run ID. Guardian checks the boot, session, start time and process group. A surviving worker keeps the lock. Never kill unrelated processes.|
|publishing|Check the expected parent and remote ref, then look for the matching marked PR. An unexpected commit or another owner's PR stops the job.|
|ci_pending|Poll the exact branch, PR and workflow. Missing, stale, cancelled or skipped results cannot advance.|
|packaging|Reuse request UUID and timestamp. Verify ZIP entries and reread remote objects. Never replace different remote content.|
|external_review_pending|Wait for COMPLETE. Preserve invalid data at the source. A stale response head rotates the request. An unexpected GitHub head requires owner investigation.|
|ready_for_human|Check the archive and current PR again. After merge discover the new default SHA, rescan, and invalidate other stale jobs.|
|blocked|Read reason, inspect prior evidence and resolve the underlying condition before retrying. Do not edit SQLite by hand.|

A supervisor signal stops the scheduler. Guardian detects owner exit. Pause is durable at attempt boundaries. Stop the unit for immediate process shutdown. Network failures back off. Job failures stop after five recorded failures. An interrupted CI run requires inspection. Keep the original artifacts and branches until reviewed.

```bash
node dist/runtime/cli.js delivery pause --project "$profile" --home "$BRIDGE_HOME"
node dist/runtime/cli.js delivery status --project "$profile" --home "$BRIDGE_HOME"
node dist/runtime/cli.js delivery artifacts --project "$profile" --home "$BRIDGE_HOME" --issue "$N"
node dist/runtime/cli.js delivery review --project "$profile" --home "$BRIDGE_HOME" --issue "$N"
node dist/runtime/cli.js delivery resume --project "$profile" --home "$BRIDGE_HOME"
```

Use pause or resume with --issue for a job. stop persists a project pause. retry --issue N restores the blocked phase while the service is stopped. reconcile defaults to dry-run. With --apply on an enabled profile it can schedule work. A profile change, divergent head, untrusted reviewer or stale base cannot be cleared by blindly retrying.
