import { createServer } from 'node:net'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Store } from './storage.ts'
import { jobs, pause, paused, read, snapshot, checkpoint } from './journal.ts'
import { profile, scan } from './planner.ts'
import type { Plan, Profile } from './planner.ts'
import { queue, resources, services, tick } from './delivery.ts'
import { handshake } from './review.ts'
import { packet } from './packet.ts'
import { publicError } from './safety.ts'
import { capabilities } from './codex.ts'

interface Options {
  repo?: string
  project?: string
  issue?: string
  once?: boolean
  foreground?: boolean
  apply?: boolean
  'dry-run'?: boolean
}
type Saved = Plan & {
  settings?: {
    dryRun: boolean
    provider: string
    external: string
    resources: ReturnType<typeof resources>
    config: Profile['resources']
    queue: ReturnType<typeof queue>
  }
}
export function dashboard(s: Store) {
  return s.db
    .prepare('SELECT repo FROM delivery WHERE issue=0')
    .all()
    .map((row) => {
      const repo = String(row.repo)
      const plan = read<Saved>(s, repo)!
      const audit = s.db
        .prepare('SELECT issue,at,reason FROM delivery_log WHERE repo=? ORDER BY id DESC LIMIT 50')
        .all(repo)
      const active = jobs(s, repo).map((j) => {
        const observations = s.db.prepare('select payload from verification_events where run_id=? order by id')
          .all(j.runId).map(row => JSON.parse(String(row.payload)))
        return { ...j, evidence: observations.length ? observations : j.evidence, paused: paused(s, repo, j.issue) }
      })
      const ready =
        plan.settings?.queue.filter(
          (r) =>
            Date.now() - Date.parse(r.verifiedAt!) < 300000 &&
            active.some((j) => j.issue === r.issue && !j.paused && j.phase === 'ready_for_human' && j.head === r.head),
        ) ?? []
      return { repo, plan, audit, active, ready, paused: paused(s, repo) }
    })
}
function summary(s: Store, p: Profile, plan: Plan, dryRun: boolean) {
  const external = handshake(s.home, p).verified ? 'HANDSHAKE_RECEIVED' : 'EXTERNAL_REVIEW_NOT_VERIFIED'
  const settings = {
    dryRun,
    provider: p.transport.provider,
    external,
    resources: resources(s, p),
    config: p.resources,
    queue: dryRun || external !== 'HANDSHAKE_RECEIVED' ? [] : queue(s, p, plan),
  }
  snapshot(s, p.repository, { ...plan, settings })
  return settings
}
export async function delivery(s: Store, action: string, v: Options) {
  if (v.apply && !v.project) throw Error('Explicit trusted --project required with --apply')
  const p = profile(v.project ?? 'profiles/eirona.example.json', v.repo)
  const repo = p.repository
  const n = v.issue === undefined ? undefined : Number(v.issue)
  if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw Error('Invalid issue')
  if (v.apply && v['dry-run']) throw Error('Conflicting flags')
  const dryRun = !v.apply || !p.policy.allowProductionWrites
  if (action === 'init' || action === 'doctor') {
    const versions = Object.fromEntries(
      ['gh', 'git', 'rclone', 'bwrap', 'zip', 'unzip', 'pnpm'].map((bin) => {
        const r = spawnSync(bin, [['zip', 'unzip'].includes(bin) ? '-v' : '--version'], {
          encoding: 'utf8',
          timeout: 5000,
        })
        return [bin, r.stdout?.split('\n')[0] || 'UNAVAILABLE']
      }),
    )
    const slots = await Promise.all(
      (p.slotPorts ?? []).map(async (ports) => {
        const available = await Promise.all(
          ports.map(
            (port) =>
              new Promise<boolean>((done) => {
                const socket = createServer()
                socket.once('error', () => done(false))
                socket.listen(port, '127.0.0.1', () => socket.close(() => done(true)))
              }),
          ),
        )
        return { ports, available: available.every(Boolean), reserved: false }
      }),
    )
    return {
      repo,
      dryRun,
      slots,
      versions,
      node: process.version,
      codex: capabilities(),
      resources: resources(s, p),
      handshake: handshake(s.home, p),
      adapter: p.adapter,
      status: p.adapter === 'registered-slot' ? 'BLOCKED: isolated slot and TEST required' : 'preflight only',
    }
  }
  if (action === 'handshake') {
    if (v.apply && !p.policy.allowTransportTest) throw Error('Transport test disabled')
    return handshake(s.home, p, v.apply)
  }
  if (['pause', 'stop', 'resume'].includes(action)) {
    pause(s, repo, n ?? 0, action !== 'resume')
    return { repo, paused: paused(s, repo, n) }
  }
  if (action === 'retry') {
    const j = jobs(s, repo).find((x) => x.issue === n)
    if (!j || j.phase !== 'blocked' || !j.resume) throw Error('No retryable job')
    j.retryAt = 0
    j.failures = 0
    checkpoint(s, j, j.resume, 'Owner retry')
    return j
  }
  if (['status', 'review', 'artifacts'].includes(action))
    return {
      paused: paused(s, repo),
      resources: resources(s, p),
      jobs: jobs(s, repo).filter((j) => !n || j.issue === n),
    }
  if (!['scan', 'plan', 'simulate', 'queue', 'start', 'reconcile'].includes(action))
    throw Error('Unknown delivery command')
  const execute = ['start', 'reconcile'].includes(action) && !dryRun
  const loop = execute && action === 'start' && v.foreground && !v.once
  let failures = 0
  for (;;) {
    try {
      if (execute && paused(s, repo)) {
        if (!loop) return { paused: true }
        await sleep(10000)
        continue
      }
      const plan = scan(p)
      if (execute) await tick(s, p, plan, services(s, p), n)
      const settings = summary(s, p, plan, !execute)
      if (action === 'queue' && p.policy.allowProductionWrites && handshake(s.home, p).verified)
        return queue(s, p, plan)
      if (action === 'queue') return settings.queue
      const candidate = n ? plan.items.find((i) => i.issue === n) : plan.items.find((i) => i.eligible)
      const output = { repo, ...plan, settings, packet: candidate ? JSON.parse(packet(p, plan, candidate)) : undefined }
      if (!loop) return output
      console.log(plan.scanned, repo, settings.external, settings.queue.length)
      failures = 0
    } catch (error) {
      if (!loop) throw error
      console.error(publicError(error))
      failures++
    }
    await sleep(Math.min(3600000, 120000 * 2 ** failures))
  }
}
