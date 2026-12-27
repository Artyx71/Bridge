import { stamp } from './domain.ts'
import type { Store } from './storage.ts'
import { redact } from './safety.ts'

const edges = {
  implementing: ['publishing', 'blocked', 'merged'],
  publishing: ['ci_pending', 'blocked'],
  ci_pending: ['packaging', 'blocked', 'merged'],
  packaging: ['external_review_pending', 'blocked', 'merged', 'ci_pending'],
  external_review_pending: ['ready_for_human', 'implementing', 'blocked', 'merged', 'ci_pending', 'packaging'],
  ready_for_human: ['merged', 'blocked', 'ci_pending', 'implementing'],
  blocked: ['merged'],
  merged: [],
} as const
export type Phase = keyof typeof edges
export interface Job {
  repository: string
  issue: number
  key: string
  config: string
  base: string
  branch: string
  phase: Phase
  reason: string
  iteration: number
  runId: string
  packet: string
  scope: string[]
  head?: string
  tree?: string
  pr?: number
  qaDigest?: string
  ci?: string
  files?: string[]
  request?: string
  previous?: string
  archive?: string
  checksum?: string
  createdAt?: string
  reviewerId?: string
  response?: unknown
  defects: string[]
  verifiedAt?: string
  retryAt?: number
  failures?: number
  operation?: string
  resume?: Phase
  evidence?: ReturnType<typeof import('./probes.ts').evidence>
  ciDetails?: unknown
  artifact?: import('./ci.ts').ArtifactProof
  diagnostics?: ReturnType<typeof import('./ci.ts').diagnose>[]
}
export function read<T>(s: Store, repo: string, issue = 0): T | undefined {
  const row = s.db.prepare('SELECT payload FROM delivery WHERE repo=? AND issue=?').get(repo, issue)
  return row && JSON.parse(String(row.payload))
}
export function jobs(s: Store, repo: string): Job[] {
  return s.db
    .prepare('SELECT payload FROM delivery WHERE repo=? AND issue>0 ORDER BY issue')
    .all(repo)
    .map((r) => JSON.parse(String(r.payload)))
}
function record(s: Store, repo: string, issue: number, reason: string, value: unknown) {
  const body = JSON.stringify(value)
  s.db
    .prepare('INSERT INTO delivery_log(repo,issue,at,reason,payload) VALUES(?,?,?,?,?)')
    .run(repo, issue, stamp(), redact(reason), body)
  s.db.prepare('INSERT OR REPLACE INTO delivery VALUES(?,?,?)').run(repo, issue, body)
}
export function snapshot(s: Store, repo: string, plan: unknown) {
  s.tx(() => record(s, repo, 0, 'scan', plan))
}
export function checkpoint(s: Store, j: Job, phase: Phase, reason: string) {
  s.tx(() => {
    const old = read<Job>(s, j.repository, j.issue)
    if (
      !old
        ? phase !== 'implementing'
        : old.phase !== phase &&
          !(edges[old.phase] as readonly Phase[]).includes(phase) &&
          !(old.phase === 'blocked' && old.resume === phase)
    )
      throw Error('Invalid delivery transition')
    const result = j.response as
      | { verdict?: string; headSha?: string; archiveSha256?: string; reviewRequestId?: string }
      | undefined
    if (
      phase === 'ready_for_human' &&
      !(
        j.reviewerId &&
        result?.verdict === 'APPROVE' &&
        result.headSha === j.head &&
        result.archiveSha256 === j.checksum &&
        result.reviewRequestId === j.request &&
        j.pr &&
        j.tree &&
        j.qaDigest &&
        j.head &&
        j.request &&
        j.ci &&
        j.checksum &&
        j.verifiedAt &&
        j.response
      )
    )
      throw Error('Missing evidence')
    if (
      old?.phase === 'external_review_pending' &&
      j.reviewerId &&
      j.response &&
      ['ready_for_human', 'implementing', 'blocked'].includes(phase)
    ) {
      s.db
        .prepare('INSERT INTO review_receipts VALUES(?,?,?,?,?)')
        .run(old.request!, j.repository, j.issue, j.reviewerId, stamp())
    }
    j.phase = phase
    j.reason = redact(reason)
    record(s, j.repository, j.issue, j.reason, j)
  })
}
export function paused(s: Store, repo: string, issue = 0) {
  return !!s.db.prepare('SELECT 1 FROM delivery_control WHERE repo=? AND issue IN (0,?) AND paused=1').get(repo, issue)
}
export function pause(s: Store, repo: string, issue: number, value: boolean) {
  s.tx(() => {
    s.db.prepare('INSERT OR REPLACE INTO delivery_control VALUES(?,?,?)').run(repo, issue, Number(value))
    s.db
      .prepare('INSERT INTO delivery_log(repo,issue,at,reason) VALUES(?,?,?,?)')
      .run(repo, issue, stamp(), value ? 'pause' : 'resume')
  })
}
