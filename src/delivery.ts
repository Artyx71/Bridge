import { evidence } from './probes.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readFileSync, statfsSync } from 'node:fs'
import { freemem } from 'node:os'
import type { Store } from './storage.ts'
import { createRun, parseCommands } from './service.ts'
import { git, inspectProject } from './workspace.ts'
import { Runner } from './runner.ts'
import { Guardian } from './guardian.ts'
import { checkpoint, jobs, paused, snapshot, pause } from './journal.ts'
import type { Job } from './journal.ts'
import { hash, overlaps, scan } from './planner.ts'
import type { Candidate, Plan, Profile } from './planner.ts'
import { validPlan, verificationPlan } from './verification.ts'
import { packet } from './packet.ts'
import { branch, github } from './publication.ts'
import type { Publisher } from './publication.ts'
import { bundle, proof } from './bundle.ts'
import type { Transport } from './bundle.ts'
import { handshake, keyFor, manifest, authenticatedReview, send, transport, validate } from './review.ts'
import type { Review } from './review.ts'
import { publicError } from './safety.ts'
import { stamp } from './domain.ts'

export interface Services {
  publisher: Publisher
  transport: Transport
  runner: Runner
  verified: boolean
  fixture?: boolean
}
export function services(s: Store, p: Profile): Services {
  return {
    publisher: github(p),
    transport: transport(p),
    runner: new Runner(s, new Guardian()),
    verified: handshake(s.home, p).verified,
  }
}
export function resources(s: Store, p: Profile) {
  const disk = statfsSync(s.home)
  return {
    ramMiB: Math.floor(freemem() / 1048576),
    diskMiB: Math.floor((disk.bavail * disk.bsize) / 1048576),
    weekly: 'UNKNOWN',
    used: s
      .list()
      .flatMap((r) => (r.delivery ? r.attempts : []))
      .filter((a) => Date.parse(a.startedAt) > Date.now() - 604800000).length,
    limit: p.budget.maxCalls - p.budget.reserve,
  }
}
function block(s: Store, j: Job, reason: string) {
  j.resume = j.phase === 'ready_for_human' ? 'ci_pending' : j.phase
  j.verifiedAt = undefined
  checkpoint(s, j, 'blocked', reason)
}
function observed(s: Store, j: Job, pub: Publisher, p: Profile) {
  const r = pub.inspect(j)
  if (r.number !== j.pr || r.branch !== j.branch || r.head !== j.head) {
    block(s, j, 'Foreign HEAD or PR. Recheck ownership and repeat QA')
    return
  }
  if (r.merged) {
    checkpoint(s, j, 'merged', 'Owner merged')
    return
  }
  if (!r.open || r.base !== j.base) {
    block(s, j, 'Closed PR or stale base')
    return
  }
  if (r.diagnosis) {
    j.diagnostics ??= []
    if (!j.diagnostics.some((x) => x.fingerprint === r.diagnosis!.fingerprint)) j.diagnostics.push(r.diagnosis)
    return block(s, j, 'CI ' + r.diagnosis.category + ' · reproduction required')
  }
  if (p.ciArtifact && !r.artifact) r.ci = 'missing artifact'
  if (
    !r.clear ||
    !r.runId ||
    r.ci !== 'success' ||
    (j.ci &&
      (j.ci !== r.runId ||
        JSON.stringify(r.artifact) !== JSON.stringify(j.artifact) ||
        JSON.stringify(r.details) !== JSON.stringify(j.ciDetails)))
  ) {
    j.verifiedAt = undefined
    j.ci = undefined
    checkpoint(s, j, 'ci_pending', r.ci + ' · mergeable ' + r.clear)
    return
  }
  j.artifact = r.artifact
  j.ci = r.runId
  j.ciDetails = r.details
  return true
}
function match(i: Candidate, j: Job) {
  return i.reasons.filter((r) => r !== 'PR #' + j.pr && r !== 'overlap #' + j.pr)
}
async function advance(s: Store, p: Profile, plan: Plan, j: Job, io: Services) {
  const save = (phase: Job['phase'], reason: string) => checkpoint(s, j, phase, reason)
  const stopped = () => paused(s, p.repository, j.issue)
  if (j.phase === 'merged' || stopped()) return
  if (j.phase === 'publishing' && !j.pr) {
    const existing = plan.open.find((r) => r.head.ref === j.branch && r.head.sha === j.head)
    if (existing) j.pr = existing.number
  }
  if (j.pr && (!plan.items.some((x) => x.issue === j.issue) || j.base !== plan.base || j.phase === 'blocked')) {
    const r = io.publisher.inspect(j)
    if (r.merged && r.number === j.pr && r.branch === j.branch && r.head === j.head)
      return save('merged', 'Owner merged')
  }
  if (j.phase === 'blocked') return
  const i = plan.items.find((x) => x.issue === j.issue)
  if (
    j.base !== plan.base ||
    j.config !== hash(JSON.stringify(p)) ||
    !i ||
    i.key !== j.key ||
    match(i, j).length ||
    JSON.parse(j.packet).requirements !== i.body
  )
    return block(s, j, 'Changed base, policy, requirements or eligibility')
  const verification = verificationPlan(p, plan, i)
  if (!validPlan(verification) || JSON.stringify(verification) !== JSON.stringify(JSON.parse(j.packet).verification))
    return block(s, j, 'Incomplete or changed verification plan')
  if (
    (!io.fixture || p.verification) &&
    verification.scenarios.some((x) => x.test === 'unmapped' || (!x.red && !x.exception))
  )
    return block(s, j, 'Missing trusted behavior test or sensitivity policy')
  if (verification.manualDecisions.length) return block(s, j, 'Manual acceptance required')
  if (j.phase === 'implementing') {
    const r = resources(s, p)
    if (r.ramMiB < p.resources.minRamMiB || r.diskMiB < p.resources.minDiskMiB)
      return save(j.phase, 'Waiting for RAM or disk')
    if (p.adapter !== 'isolated') return block(s, j, 'Registered slot, TEST and trusted host adapter required')
    if (!io.fixture && process.env.BRIDGE_ISOLATED_WORKER !== '1')
      return block(s, j, 'Dedicated isolated worker required')
    if (p.budget.requireKnownWeekly || r.used >= r.limit) return block(s, j, 'Codex budget UNKNOWN or exhausted')
    if (j.pr) {
      const state = io.publisher.inspect(j)
      if (
        !state.open ||
        state.head !== j.head ||
        state.branch !== j.branch ||
        state.base !== j.base ||
        state.number !== j.pr
      )
        return block(s, j, 'Unexpected remote before rework')
    }
    const parent = j.head ?? j.base
    if (!s.db.prepare('SELECT 1 FROM runs WHERE id=?').get(j.runId)) {
      const passport = inspectProject(p.localPath)
      if (passport.head !== j.base || git(p.localPath, ['status', '--porcelain']))
        return block(s, j, 'Source checkout dirty or stale')
      const checks = parseCommands(i.checks.map((c) => JSON.stringify(c)))
      createRun(
        s,
        { passport, models: s.project(passport.root)?.models ?? {}, checks, setup: [], codex: { state: 'unverified' } },
        {
          goal: j.packet,
          mode: io.fixture ? 'fixture' : 'codex',
          timeoutMs: p.budget.timeoutMs,
          maxRetries: p.budget.maxInternalReworkIterations,
          delivery: {
            id: j.runId,
            parent,
            issue: j.issue,
            repository: j.repository,
            scope: j.scope,
            forbidden: p.forbiddenScopes,
            hooks: p.commit === 'hooks',
            maxAttempts: p.budget.maxAttempts,
            calls: r.limit,
          },
        },
      )
    }
    const before = s.get(j.runId)
    if (
      before.delivery?.repository !== j.repository ||
      before.delivery.issue !== j.issue ||
      before.base !== parent ||
      before.goal !== j.packet
    )
      throw Error('Run binding conflict')
    await io.runner.start(j.runId, true)
    const run = s.get(j.runId)
    if (stopped()) return
    if (run.status !== 'done') {
      if (/rate limit/i.test(run.reason ?? '')) pause(s, j.repository, 0, true)
      return block(s, j, run.reason ?? run.status)
    }
    if (run.attempts.some((a) => a.outcome?.reason?.includes('rate limit'))) {
      pause(s, j.repository, 0, true)
      return block(s, j, 'Rate limit')
    }
    j.head = run.finalCommit
    j.tree = run.finalTree
    j.files = git(run.repo, ['diff', '--no-renames', '--name-only', j.base, j.head!]).split('\n')
    j.evidence = evidence(s, run, verification)
    j.qaDigest = proof(run, j).qaDigest
    j.ci = undefined
    j.operation = 'publish:' + j.head
    save('publishing', 'Run complete')
  }
  if (stopped()) return
  const run = s.get(j.runId)
  if (JSON.stringify(evidence(s, run, verification)) !== JSON.stringify(j.evidence)) return block(s, j, 'Changed proof')
  proof(run, j)
  if (j.phase === 'publishing') {
    if (!io.fixture) {
      const fresh = scan(p)
      const current = fresh.items.find((x) => x.issue === j.issue)
      if (
        !current ||
        verificationPlan(p, fresh, current).id !== verification.id ||
        current.body !== i.body ||
        current.key !== i.key ||
        fresh.base !== j.base ||
        match(current, j).length ||
        stopped()
      )
        return block(s, j, 'Changed before publication')
    }
    if (!p.policy.allowPublication) return save(j.phase, 'Publication disabled')
    if (!j.pr && plan.open.length >= p.resources.maxOpenPullRequests && !plan.open.some((x) => x.head.ref === j.branch))
      return save(j.phase, 'PR cap')
    j.pr = io.publisher.publish(j, run.base)
    j.operation = undefined
    save('ci_pending', 'Published #' + j.pr)
  }
  if (!observed(s, j, io.publisher, p) || stopped()) return
  if (j.phase === 'ci_pending') {
    j.previous = j.request ?? j.previous
    j.request = randomUUID()
    j.createdAt = stamp()
    j.response = undefined
    j.operation = 'archive:' + j.request
    save('packaging', 'CI ' + j.ci)
  }
  if (j.phase === 'packaging') {
    const built = bundle(s.home, run, j)
    Object.assign(j, built)
    j.operation = 'send:' + j.request
    save('packaging', 'ZIP verified')
    if (stopped()) return
    if (!io.verified || !p.transport.trusted) return save('packaging', 'EXTERNAL_REVIEW_NOT_VERIFIED')
    send(io.transport, keyFor(j), readFileSync(j.archive!), manifest(p, j, built.index))
    j.operation = undefined
    save('external_review_pending', 'READY verified')
  }
  if (!io.verified || !p.transport.trusted) return block(s, j, 'Unverified import')
  if (hash(readFileSync(j.archive!)) !== j.checksum) return block(s, j, 'Archive checksum mismatch')
  if (j.phase === 'external_review_pending') {
    if (s.db.prepare('select 1 from review_receipts where request=?').get(j.request!)) {
      j.response = undefined
      return block(s, j, 'Response already consumed')
    }
    let review: Review
    try {
      const data = authenticatedReview(io.transport, p, j)
      if (!data) return
      review = data
    } catch (error) {
      if (/Drive read/.test(publicError(error))) throw error
      if (/Stale or foreign review: headSha/.test(publicError(error))) {
        j.previous = j.request
        j.request = randomUUID()
        j.createdAt = stamp()
        j.operation = 'archive:' + j.request
        return save('packaging', 'Stale review rejected, requesting again')
      }
      return block(s, j, publicError(error))
    }
    if (!observed(s, j, io.publisher, p) || stopped()) return
    j.reviewerId = p.reviewer?.id
    j.response = review
    if (review.humanDecisions.length || ['BLOCKED', 'NEEDS_HUMAN'].includes(review.verdict))
      return block(s, j, 'Reviewer requests human decision')
    if (review.verdict === 'REQUEST_CHANGES') {
      const findings = review.findings.filter((f) => f.blocking)
      if (
        j.iteration > p.budget.maxExternalReworkIterations ||
        findings.some(
          (f) =>
            j.defects.includes(f.id) ||
            !j.scope.some((x) => f.path === x || (x.endsWith('/') && f.path.startsWith(x))) ||
            p.forbiddenScopes.some((x) => f.path.startsWith(x)),
        )
      )
        return block(s, j, 'Repeated, out of scope or exhausted rework')
      j.defects.push(...findings.map((f) => f.id))
      j.packet = packet(p, plan, i, findings)
      j.iteration++
      j.runId = randomUUID()
      j.evidence = undefined
      j.qaDigest = undefined
      j.ci = undefined
      j.ciDetails = undefined
      j.artifact = undefined
      j.archive = undefined
      j.checksum = undefined
      j.previous = j.request
      j.request = undefined
      j.verifiedAt = undefined
      return save('implementing', 'External rework ' + j.iteration)
    }
  }
  if (
    j.phase === 'ready_for_human' &&
    JSON.stringify(authenticatedReview(io.transport, p, j)) !== JSON.stringify(j.response)
  )
    return block(s, j, 'Reviewer evidence changed')
  if (validate(j.response, p, j).verdict !== 'APPROVE') return block(s, j, 'Missing external approval')
  j.verifiedAt = stamp()
  save('ready_for_human', 'Current CI, archive and approval verified')
}
export async function tick(s: Store, p: Profile, plan: Plan, io: Services, issue?: number) {
  if (p.policy.allowProductionWrites !== true || paused(s, p.repository)) return
  snapshot(s, p.repository, plan)
  const all = jobs(s, p.repository)
  const active = all.filter((j) => j.phase !== 'merged')
  const next = plan.items.find(
    (i) =>
      i.eligible &&
      (!issue || i.issue === issue) &&
      !paused(s, p.repository, i.issue) &&
      !all.some((j) => j.issue === i.issue) &&
      !active.some((j) => overlaps(j.scope, i.scope)),
  )
  if (
    next &&
    !active.some((j) => j.phase === 'implementing' || j.phase === 'publishing') &&
    Math.max(plan.open.length, active.length) < p.resources.maxOpenPullRequests
  ) {
    const j: Job = {
      repository: p.repository,
      issue: next.issue,
      key: next.key,
      branch: branch(p, next),
      base: plan.base,
      scope: next.scope,
      phase: 'implementing',
      reason: '',
      config: hash(JSON.stringify(p)),
      iteration: 1,
      runId: randomUUID(),
      packet: packet(p, plan, next),
      defects: [],
    }
    checkpoint(s, j, 'implementing', 'Scheduled')
    active.push(j)
  }
  for (const j of active) {
    if ((issue && j.issue !== issue) || (j.retryAt && j.retryAt > Date.now())) continue
    if (j.phase === 'blocked' && plan.items.some((i) => i.issue === j.issue) && j.base === plan.base) continue
    try {
      j.retryAt = undefined
      await advance(s, p, plan, j, io)
    } catch (error) {
      const reason = publicError(error)
      if (j.phase === 'blocked') continue
      j.failures = (j.failures ?? 0) + 1
      j.verifiedAt = undefined
      j.retryAt = Date.now() + Math.min(3600000, 15000 * 2 ** j.failures)
      if (j.failures >= 5 || /conflict|unexpected|foreign|rate limit/i.test(reason)) block(s, j, reason)
      else checkpoint(s, j, j.phase === 'ready_for_human' ? 'ci_pending' : j.phase, reason)
    }
  }
}
export function queue(s: Store, p: Profile, plan: Plan, publisher = github(p)) {
  if (!p.transport.trusted || p.reviewer?.mode !== 'authenticated') return []
  const all = jobs(s, p.repository)
  const sorted = all
    .filter(
      (j) =>
        j.phase === 'ready_for_human' &&
        j.base === plan.base &&
        j.verifiedAt &&
        Date.now() - Date.parse(j.verifiedAt) < 300000 &&
        !paused(s, p.repository, j.issue) &&
        j.config === hash(JSON.stringify(p)) &&
        plan.items.some(
          (i) =>
            i.issue === j.issue &&
            !match(i, j).length &&
            verificationPlan(p, plan, i).id === JSON.parse(j.packet).verification?.id,
        ) &&
        plan.open.some((x) => x.number === j.pr && x.head.sha === j.head && x.head.ref === j.branch) &&
        !all.some((k) => k !== j && k.phase !== 'merged' && overlaps(j.files ?? [], k.files ?? [])),
    )
    .filter((j) => {
      try {
        const run = s.get(j.runId)
        if (JSON.stringify(evidence(s, run, JSON.parse(j.packet).verification)) !== JSON.stringify(j.evidence))
          return false
        proof(run, j)
        const now = publisher.inspect(j)
        if (
          (p.ciArtifact && !now.artifact) ||
          JSON.stringify(now.artifact) !== JSON.stringify(j.artifact) ||
          !now.open ||
          now.merged ||
          !now.clear ||
          now.number !== j.pr ||
          now.branch !== j.branch ||
          now.head !== j.head ||
          now.base !== j.base ||
          now.ci !== 'success' ||
          !now.runId ||
          now.runId !== j.ci ||
          JSON.stringify(now.details) !== JSON.stringify(j.ciDetails)
        )
          return false
        if (
          !s.db
            .prepare('select 1 from review_receipts where request=? and repo=? and issue=? and reviewer=?')
            .get(j.request!, j.repository, j.issue, j.reviewerId!)
        )
          return false
        const review = authenticatedReview(transport(p), p, j)
        return (
          review?.verdict === 'APPROVE' &&
          JSON.stringify(review) === JSON.stringify(j.response) &&
          hash(readFileSync(j.archive!)) === j.checksum
        )
      } catch {
        return false
      }
    })
    .sort((a, b) => plan.items.findIndex((i) => i.issue === a.issue) - plan.items.findIndex((i) => i.issue === b.issue))
  const dir = mkdtempSync(join(tmpdir(), 'bridge-stack-'))
  try {
    const env = {
      GIT_OBJECT_DIRECTORY: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: git(p.localPath, [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'objects',
      ]),
    }
    let combined: string | undefined
    const entries = []
    for (const j of sorted) {
      if (combined) {
        try {
          const tree = git(
            p.localPath,
            ['merge-tree', '--write-tree', '--merge-base=' + plan.base, combined, j.head!],
            env,
          )
          combined = git(p.localPath, ['commit-tree', tree, '-p', combined, '-m', 'Temporary compatibility check'], env)
        } catch {
          break
        }
      } else combined = j.head
      entries.push({
        issue: j.issue,
        key: j.key,
        pr: j.pr,
        head: j.head,
        verifiedAt: j.verifiedAt,
        recheckAfterPrevious: entries.length > 0,
        compatibility: entries.length ? 'text only, functional compatibility unverified' : 'single',
      })
    }
    return entries
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
