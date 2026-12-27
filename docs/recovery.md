# Recovery

Use the same --home and --project on every command. Snapshot the state directory with all writers stopped before upgrading. SQLite v3 adds verification_events and review_receipts. Older binaries reject this schema. Restore a backup into a separate directory for rollback.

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

Probe observations are keyed by run, plan, test blob, phase, Git tree and runtime identity. Failed observations remain visible. Inspect the first failure before changing inputs. A failure cached for identical inputs will continue to block. Recheck after a toolchain change. The probe identity does not fingerprint all system libraries. Use a fixed worker image. Delivery repeats arbitrary host-dependent QA commands. After a hard kill inspect orphan probe-* directories only under the stopped run and confirm no live lease before manual cleanup. Do not roll back by lowering user_version.
