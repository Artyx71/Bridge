import { execFileSync } from 'node:child_process'
import { leaseCommand } from '../src/guardian.ts'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectFixture } from './test-project.ts'
import { Guardian, artifactRoot } from '../src/guardian.ts'
import { gitCheck } from '../src/run-proofs.ts'
import { git } from '../src/workspace.ts'
import type { Attempt, Run, Outcome } from '../src/domain.ts'
import { jobs, checkpoint } from '../src/journal.ts'
import type { Job } from '../src/journal.ts'
import { Runner } from '../src/runner.ts'
import { LocalDirectoryReviewTransport } from '../src/bundle.ts'
import { encode, identity, keyFor, signatureInput } from '../src/review.ts'
import { hash, profile } from '../src/planner.ts'
import type { Candidate, Plan } from '../src/planner.ts'
import { push } from '../src/publication.ts'
import type { State } from '../src/publication.ts'
import { queue, tick } from '../src/delivery.ts'

class Agent extends Guardian {
  writes = 0
  override async execute(r: Run, a: Attempt, input: Parameters<Guardian['execute']>[2]): Promise<Outcome> {
    if ((a.role === 'qa' || a.role === 'reviewer') && r.checks[0].argv[0] === 'grep') {
      const worker = `
        import {Guardian} from './src/guardian.ts'
        import {readFileSync} from 'node:fs'
        const outcome=await new Guardian().execute(...JSON.parse(readFileSync(0,'utf8')))
        process.stdout.write(JSON.stringify(outcome))
      `
      return JSON.parse(
        execFileSync(
          'sh',
          [
            '-c',
            leaseCommand,
            'test',
            join(r.dir, 'checks.lock'),
            process.execPath,
            '--input-type=module',
            '-e',
            worker,
          ],
          { encoding: 'utf8', timeout: 30000, input: JSON.stringify([r, a, input]) },
        ),
      )
    }
    const ok = (value: unknown) => ({ ok: true, value })
    if (a.role === 'pm') return ok({ result: 'file', criteria: ['test'], deliverables: ['file'], gates: [] })
    if (a.role === 'orchestrator')
      return ok({
        tasks: [
          {
            id: 'one',
            title: 'File',
            description: 'file',
            criteria: ['test'],
            dependsOn: [],
            gate: '',
            profile: 'standard',
          },
        ],
        note: '',
      })
    if (a.role === 'implementer') {
      writeFileSync(join(r.worktree, r.delivery!.scope[0]), 'revision ' + ++this.writes + '\n')
      return ok({
        status: 'changed',
        summary: 'file',
        remaining: [],
        doubts: [],
        backlog: [],
        decision: { question: '', options: [], recommendation: '', evidence: [] },
      })
    }
    const pass = ok({ verdict: 'pass', summary: 'fixture', findings: [], evidence: ['fixture'] })
    if (a.role !== 'qa') return pass
    const artifacts = ['diff.txt', 'test.txt']
    const dir = artifactRoot(r, a.id)
    mkdirSync(dir, { recursive: true })
    for (const n of artifacts) writeFileSync(join(dir, n), 'Simulated QA provider\n')
    return {
      ...pass,
      artifacts,
      checks: [gitCheck, ...r.checks].map((c, i) => ({ ...c, exitCode: 0, status: 'pass', artifact: artifacts[i] })),
    }
  }
}
function setup(t: TestContext, count = 1, pilot = '') {
  const f = projectFixture({ goal: 'unrelated' })
  t.after(f.remove)
  const { store: s, repo, temp } = f
  const p = profile('profiles/eirona.example.json', repo)
  delete p.ciArtifact
  delete p.verification
  if (pilot) {
    if (pilot === 'valid') copyFileSync('tests/behavior-fixture.mjs', join(repo, 'behavior.test.mjs'))
    else
      writeFileSync(
        join(repo, 'behavior.test.mjs'),
        `
import {test} from "node:test"
import assert from "node:assert/strict"
import {readFileSync,existsSync} from "node:fs"
test("output",()=>{${pilot}})
`,
      )
    git(repo, ['add', 'behavior.test.mjs'])
    git(repo, ['commit', '-qm', 'Specify output behavior'])
    p.verification = {
      risk: 'critical',
      kind: 'CLI',
      invariants: ['One revision'],
      probes: {
        1: [
          {
            expected: 'file',
            adapter: 'filesystem',
            name: 'output',
            test: 'behavior.test.mjs',
            red: 'expected output',
            mutation: { path: 'file0.txt', from: 'revision', to: 'broken' },
          },
        ],
      },
    }
  }
  p.repository = 'example/demo'
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  p.reviewer = {
    mode: 'authenticated',
    id: 'fixture',
    publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  }
  p.adapter = 'isolated'
  p.commit = 'tree'
  p.policy.allowProductionWrites = p.policy.allowPublication = true
  p.transport = { provider: 'local', root: join(temp, 'local'), trusted: true }
  p.budget.requireKnownWeekly = false
  p.budget.maxCalls = 200
  p.resources.minDiskMiB = p.resources.minRamMiB = 0
  const remote = join(temp, 'remote.git')
  git(repo, ['init', '-q', '--bare', remote])
  const plan: Plan = {
    base: git(repo, ['rev-parse', 'HEAD']),
    revision: 'a',
    scanned: new Date().toISOString(),
    accepted: [],
    open: [],
    items: Array.from(
      { length: count },
      (_, n) =>
        ({
          issue: n + 1,
          key: 'T-00' + n,
          body: '- [ ] file',
          title: 'Example',
          scope: ['file' + n + '.txt'],
          checks: pilot ? [['grep', '-Ex', 'revision [12]', 'file0.txt']] : [['true']],
          eligible: true,
          reasons: [],
          deps: [],
          area: 'docs',
        }) as unknown as Candidate,
    ),
  }
  const agent = new Agent()
  const transport = new LocalDirectoryReviewTransport(p.transport.root)
  const states = new Map<number, State>()
  let crash = '',
    creations = 0
  const publisher = {
    publish(j: Job, parent: string) {
      push(repo, remote, j, parent)
      if (crash === 'push') {
        crash = ''
        throw Error('offline')
      }
      const old = states.get(j.issue)
      if (!old) creations++
      states.set(j.issue, {
        number: j.issue + 10,
        base: j.base,
        branch: j.branch,
        head: j.head!,
        merged: false,
        open: true,
        clear: true,
        ci: 'success',
        runId: String(j.iteration),
      })
      plan.open = [...states.values()].map((x) => ({
        number: x.number,
        state: 'open',
        head: { sha: x.head, ref: x.branch },
        files: [],
        title: '',
        body: '',
        merged_at: null,
      }))
      if (crash === 'pr') {
        crash = ''
        throw Error('offline')
      }
      return j.issue + 10
    },
    inspect(j: Job) {
      return states.get(j.issue)!
    },
  }
  const run = () =>
    tick(s, p, plan, { publisher, runner: new Runner(s, agent), verified: true, transport, fixture: true })
  const list = () => jobs(s, p.repository)
  const respond = (j: Job, changes = false, extra = {}, signed = true) => {
    const finding = {
      id: 'R' + j.iteration,
      severity: 'P1',
      blocking: true,
      path: j.scope[0],
      symbol: 'line 1',
      title: 'problem',
      evidence: 'fixture',
      expected: 'ok',
      actual: 'fail',
      reproduction: 'test',
      verification: 'regression',
    }
    const bytes = encode({
      ...identity(j, p),
      verdict: changes ? 'REQUEST_CHANGES' : 'APPROVE',
      summary: 'fixture',
      verified: ['simulated'],
      findings: changes ? [finding] : [],
      limitations: [],
      humanDecisions: [],
      reviewedAt: new Date().toISOString(),
      ...extra,
    })
    const path = 'reviews/' + keyFor(j) + '/'
    transport.put(path + 'review.json', bytes)
    transport.put(
      path + 'COMPLETE.json',
      encode({
        reviewRequestId: j.request,
        reviewSha256: hash(bytes),
        reviewerId: 'fixture',
        signature: signed ? sign(null, signatureInput('fixture', bytes), privateKey).toString('base64') : undefined,
      }),
    )
  }
  return {
    run,
    list,
    respond,
    plan,
    states,
    agent,
    s,
    p,
    queue: () => queue(s, p, plan, publisher),
    crash: (x: string) => {
      crash = x
    },
    creations: () => creations,
  }
}
test('A/E/F · serial jobs, verified queue and invalidation on manual merge', async (t) => {
  const f = setup(t, 3)
  for (let n = 0; n < 3; n++) {
    await f.run()
    const j = f.list()[n]
    assert.equal(j.phase, 'external_review_pending', j.reason)
    f.respond(j)
  }
  await f.run()
  await f.run()
  assert.deepEqual(
    f.queue().map((x) => x.issue),
    [1, 2, 3],
  )
  assert.equal(f.agent.writes, 3)
  assert.equal(f.queue()[1].compatibility, 'text only, functional compatibility unverified')
  f.states.get(1)!.merged = true
  f.plan.base = f.list()[0].head!
  git(f.p.localPath, ['switch', '--detach', f.plan.base])
  f.plan.open = f.plan.open.filter((pr) => pr.number !== 11)
  f.plan.items = f.plan.items.filter((i) => i.issue !== 1)
  await f.run()
  assert.equal(f.list()[0].phase, 'merged')
  assert.equal(f.queue().length, 0)
  f.plan.items.push({ ...f.plan.items[0], issue: 4, key: 'T-004', deps: [1], confirmed: [1], scope: ['file4.txt'] })
  await f.run()
  assert.equal(f.list()[3].phase, 'external_review_pending', f.list()[3].reason)
})
test('B · rework commits to same branch with new artifact and approval', async (t) => {
  const f = setup(t, 1, 'valid')
  await f.run()
  const first = f.list()[0]
  assert.equal(first.phase, 'external_review_pending', first.reason)
  assert.ok(
    f.s
      .get(first.runId)
      .attempts.filter((a) => ['qa', 'reviewer'].includes(a.role))
      .every((a) => a.outcome?.session),
  )
  assert.equal(f.s.db.prepare('select count(*) n from verification_events').get()?.n, 3)
  assert.deepEqual(JSON.parse(first.evidence![1].diagnostics[0]), { cli: 0, http: [200, 200], before: 0, after: 1 })
  f.respond(first, true)
  await f.run()
  await f.run()
  const second = f.list()[0]
  assert.equal(second.phase, 'external_review_pending', second.reason)
  assert.notEqual(first.checksum, second.checksum)
  assert.equal(second.previous, first.request)
  assert.equal(f.creations(), 1)
  assert.equal(git(f.p.localPath, ['rev-parse', second.head + '^']), first.head)
  f.respond(second)
  await f.run()
  assert.equal(f.queue().length, 1)
  assert.equal(hash(readFileSync(second.archive!)), second.checksum)
  if (process.env.BRIDGE_TEST_EVIDENCE) {
    const out = process.env.BRIDGE_TEST_EVIDENCE
    const job = f.list()[0]
    writeFileSync(
      join(out, 'pilot.json'),
      JSON.stringify(
        {
          ...job,
          archive: undefined,
          reason: 'Synthetic pilot · signed fixture',
          timeline: f.s.db.prepare('select at,reason from delivery_log where issue=1 order by id').all(),
        },
        null,
        2,
      ),
    )
    writeFileSync(join(out, 'verification-plan.json'), JSON.stringify(JSON.parse(job.packet).verification, null, 2))
    copyFileSync(first.archive!, join(out, 'first.zip'))
    copyFileSync(join(f.p.transport.root, 'reviews', keyFor(first), 'review.json'), join(out, 'changes.json'))
    copyFileSync(second.archive!, join(out, 'review.zip'))
    copyFileSync(join(f.p.transport.root, 'incoming', keyFor(second), 'manifest.json'), join(out, 'manifest.json'))
    copyFileSync(join(f.p.transport.root, 'reviews', keyFor(second), 'review.json'), join(out, 'review.json'))
  }
  assert.equal(f.s.db.prepare('select count(*) n from review_receipts').get()?.n, 2)
  f.states.get(1)!.base = 'b'.repeat(40)
  assert.equal(f.queue().length, 0)
  f.states.get(1)!.base = second.base
  f.states.get(1)!.head = 'a'.repeat(40)
  assert.equal(f.queue().length, 0)
  f.states.get(1)!.head = second.head!
  assert.equal(f.queue().length, 1)
  f.s.db.exec('delete from verification_events')
  assert.equal(f.queue().length, 0)
})
for (const at of ['push', 'pr'])
  test('C · restart after ' + at, async (t) => {
    const f = setup(t)
    f.crash(at)
    await f.run()
    const j = f.list()[0]
    assert.equal(j.phase, 'publishing')
    j.retryAt = 0
    checkpoint(f.s, j, j.phase, 'restart')
    await f.run()
    assert.equal(f.list()[0].phase, 'external_review_pending')
    assert.equal(f.creations(), 1)
    assert.equal(f.agent.writes, 1)
  })
test('D · stale approval cannot enter queue', async (t) => {
  const f = setup(t)
  await f.run()
  f.respond(f.list()[0], false, { headSha: 'f'.repeat(40) })
  await f.run()
  assert.equal(f.list()[0].phase, 'packaging')
  await f.run()
  assert.equal(f.list()[0].phase, 'external_review_pending')
  assert.equal(f.queue().length, 0)
})
test('external changes stop after three revisions', async (t) => {
  const f = setup(t)
  for (let n = 0; n < 4; n++) {
    await f.run()
    const j = f.list()[0]
    assert.equal(j.phase, 'external_review_pending', j.reason)
    f.respond(j, true)
    await f.run()
  }
  assert.equal(f.agent.writes, 4)
  assert.equal(f.list()[0].phase, 'blocked')
})
test('resource limits prevent launching, changed remote invalidates ready', async (t) => {
  const f = setup(t)
  f.p.resources.minRamMiB = 1e10
  await f.run()
  assert.equal(f.agent.writes, 0)
  assert.match(f.list()[0].reason, /RAM/)
  const g = setup(t)
  await g.run()
  g.respond(g.list()[0])
  await g.run()
  g.states.get(1)!.head = 'e'.repeat(40)
  await g.run()
  assert.equal(g.queue().length, 0)
})
test('contradictory approval and blockers, duplicate defect and budget fail closed', async (t) => {
  const f = setup(t)
  await f.run()
  f.respond(f.list()[0], true, { verdict: 'APPROVE' })
  await f.run()
  assert.match(f.list()[0].reason, /Contradictory/)
  const g = setup(t)
  g.p.budget.maxCalls = g.p.budget.reserve
  await g.run()
  assert.equal(g.agent.writes, 0)
  assert.match(g.list()[0].reason, /budget/)
})

test('B1 · a checksum and transport trust cannot authenticate an unsigned review', async (t) => {
  const f = setup(t)
  await f.run()
  f.respond(f.list()[0], false, {}, false)
  await f.run()
  assert.notEqual(f.list()[0].phase, 'ready_for_human')
})
test('B2 · changed CI invalidates a queued PR without waiting for TTL', async (t) => {
  const f = setup(t)
  await f.run()
  f.respond(f.list()[0])
  await f.run()
  assert.equal(f.queue().length, 1)
  f.states.get(1)!.ci = 'failure'
  assert.equal(f.queue().length, 0)
})
test('B3 · required CI artifact must exist before review', async (t) => {
  const f = setup(t)
  Object.assign(f.p, {
    ciArtifact: { name: 'review', workflowPath: '.github/workflows/test.yml', required: ['demo.webm'] },
  })
  await f.run()
  assert.equal(f.list()[0].phase, 'ci_pending')
})
test('C · no implementation without a verifiable criterion', async (t) => {
  const f = setup(t)
  f.plan.items[0].body = 'unclear'
  await f.run()
  assert.equal(f.agent.writes, 0)
})
test('C · changing acceptance invalidates proof and stable IDs survive unrelated edits', async (t) => {
  const f = setup(t)
  const { verificationPlan, validPlan } = await import('../src/verification.ts')
  const i = f.plan.items[0]
  const v = verificationPlan(f.p, f.plan, i)
  assert.ok(validPlan(v))
  assert.ok(!validPlan({ ...v, scenarios: [] }))
  assert.ok(!validPlan({ ...v, acceptanceCriteria: [{ ...v.acceptanceCriteria[0], expected: 'weaker' }] }))
  await f.run()
  i.body += '\n- [ ] second'
  assert.deepEqual(verificationPlan(f.p, f.plan, i).acceptanceCriteria[0], v.acceptanceCriteria[0])
  await f.run()
  assert.equal(f.list()[0].phase, 'blocked')
})
for (const code of ['assert.fail("expected output")', 'throw Error("missing dependency")', 'assert.ok(true)']) {
  test('D · invalid RED prevents development ' + code, async (t) => {
    const f = setup(t, 1, code)
    await f.run()
    assert.equal(f.agent.writes, 0)
    assert.equal(f.list()[0].phase, 'blocked')
    const {dashboard}=await import('../src/delivery-cli.ts')
    assert.equal(dashboard(f.s)[0].active[0].evidence?.[0]?.status,'failed')
  })
}
test('E · GREEN requires one observed assertion target, no skip, no zero tests', async () => {
  const { accepted } = await import('../src/probes.ts')
  const s = { name: 'output' } as Parameters<typeof accepted>[0]
  const good = JSON.stringify({ name: 'output', type: 'test:pass', skip: false })
  assert.ok(accepted(s, 'green', 0, good))
  for (const output of ['', good + '\n' + good, good.replace('false', 'true'), good.replace('output', 'other')])
    assert.ok(!accepted(s, 'green', 0, output))
})
test('I · overlapping PRs are excluded and a consumed response cannot be retried', async (t) => {
  const f = setup(t, 2)
  await f.run()
  f.respond(f.list()[0])
  await f.run()
  f.respond(f.list()[1])
  await f.run()
  assert.equal(f.queue().length, 2)
  const [a, b] = f.list()
  b.files = a.files
  checkpoint(f.s, b, b.phase, 'overlap')
  assert.equal(f.queue().length, 0)
  const g = setup(t)
  await g.run()
  const pending = g.list()[0]
  g.respond(pending)
  g.s.db
    .prepare('insert into review_receipts values(?,?,?,?,?)')
    .run(pending.request!, pending.repository, 1, 'fixture', new Date().toISOString())
  await g.run()
  assert.equal(g.list()[0].phase, 'blocked')
  assert.match(g.list()[0].reason, /consumed/)
})
test('A replaced QA log revokes eligibility even with an intact review archive', async (t) => {
  const f = setup(t)
  await f.run()
  f.respond(f.list()[0])
  await f.run()
  assert.equal(f.queue().length, 1)
  const run = f.s.get(f.list()[0].runId)
  const qa = run.attempts.filter((a) => a.role === 'qa').at(-1)!
  writeFileSync(join(artifactRoot(run, qa.id), 'test.txt'), 'edited')
  assert.equal(f.queue().length, 0)
})
