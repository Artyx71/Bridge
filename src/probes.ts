import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, materialize } from './workspace.ts'
import { redact } from './safety.ts'
import { hash } from './planner.ts'
import type { Run } from './domain.ts'
import type { Store } from './storage.ts'
import type { VerificationPlan } from './verification.ts'

type Scenario = VerificationPlan['scenarios'][number]
type Phase = 'red' | 'green' | 'mutation'
const reporter = `export default async function* (events){
  for await(const {type,data} of events){
    if(type==='test:diagnostic'&&data.message?.startsWith('{'))console.error('observation '+data.message)
    if(type==='test:pass'||type==='test:fail'){
      const e=data.details.error?.cause
      yield JSON.stringify({name:data.name,type,skip:!!data.skip||!!data.todo,code:e?.code,message:e?.message,operator:e?.operator})+'\\n'
    }
  }
}`
export function accepted(s: Scenario, phase: Phase, status: number | null, stdout: string) {
  try {
    const event = JSON.parse(stdout)
    if (event.name !== s.name || event.skip !== false) return false
    if (phase === 'green') return event.type === 'test:pass' && status === 0
    return (
      status === 1 &&
      event.type === 'test:fail' &&
      event.code === 'ERR_ASSERTION' &&
      ['strictEqual', 'deepStrictEqual', 'match', 'notStrictEqual'].includes(event.operator) &&
      !!s.red.trim() &&
      event.message.split('\n')[0] === s.red
    )
  } catch {
    return false
  }
}
function trustedPath(root: string, path: string) {
  if (!/^[a-zA-Z0-9_-][\w./-]*$/.test(path) || path.split('/').some((x) => !x || x.startsWith('.')))
    throw Error('Unsafe probe path')
  const file = join(root, path)
  if (realpathSync(file) !== file) throw Error('Linked probe')
  return file
}
let binary: string | undefined
function environment() {
  binary ??= hash(readFileSync(process.execPath))
  return {
    binary,
    version: process.version,
    platform: process.platform,
    architecture: process.arch,
    reporter: hash(reporter),
    revision: 1,
  }
}
function identity(run: Run, v: VerificationPlan, s: Scenario, tree: string, phase: Phase) {
  const testVersion = git(run.repo, ['rev-parse', v.baseSha + ':' + s.test])
  if (testVersion !== git(run.repo, ['rev-parse', tree + ':' + s.test]))
    throw Error('Test changed. Repeat sensitivity review')
  return {
    producer: 'Guardian',
    repository: v.repository,
    issue: v.issue,
    run: run.id,
    plan: v.id,
    slice: s.id,
    criterion: s.criterion,
    testVersion,
    tree,
    phase,
    environment: environment(),
  }
}
export function observe(store: Store, run: Run, v: VerificationPlan, s: Scenario, tree: string, phase: Phase) {
  const id = identity(run, v, s, tree, phase)
  const input = hash(JSON.stringify(id))
  const prior = store.db
    .prepare('select payload from verification_events where run_id=? and input=?')
    .get(run.id, input)
  if (prior) return check(String(prior.payload), input)
  const dir = mkdtempSync(join(run.dir, 'probe-'))
  const work = join(dir, 'work')
  try {
    materialize(run, tree, work)
    trustedPath(work, s.test)
    let mutant
    if (phase === 'mutation') {
      const m = s.mutation!
      if (
        !v.scope.includes(m.path) ||
        m.path === s.test ||
        /crypt|auth|secret|security|token|key|sign|password/i.test(m.path) ||
        !/\.(txt|js|ts|mjs)$/.test(m.path) ||
        m.from === m.to
      )
        throw Error('Unsafe mutation')
      const file = trustedPath(work, m.path)
      const before = readFileSync(file, 'utf8')
      if (before.split(m.from).length !== 2) throw Error('Ambiguous mutation')
      const after = before.replace(m.from, () => m.to)
      writeFileSync(file, after)
      mutant = hash(after)
    }
    writeFileSync(join(dir, 'report.mjs'), reporter)
    const command = [
      '/node',
      '--test',
      '--test-reporter=/report.mjs',
      '--test-name-pattern=^' + s.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$',
      '/work/' + s.test,
    ]
    const start = Date.now()
    const result = spawnSync(
      '/usr/bin/bwrap',
      [
        '--unshare-all',
        '--die-with-parent',
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/bin',
        '/bin',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--ro-bind',
        process.execPath,
        '/node',
        '--ro-bind',
        join(dir, 'report.mjs'),
        '/report.mjs',
        '--ro-bind',
        work,
        '/work',
        '--chdir',
        '/work',
        '--',
        ...command,
      ],
      {
        env: { PATH: '/usr/bin', HOME: '/tmp' },
        timeout: Math.min(run.timeoutMs, 30000),
        maxBuffer: 65536,
        encoding: 'utf8',
      },
    )
    const ok = accepted(s, phase, result.status, result.stdout)
    const diagnostics = redact(result.stderr ?? '')
      .split('\n')
      .filter((line) => line.startsWith('observation '))
      .map((line) => line.slice(12))
    const record = {
      id,
      mutant,
      command,
      diagnostics,
      at: new Date(start).toISOString(),
      durationMs: Date.now() - start,
      exitCode: result.status,
      stdout: redact(result.stdout ?? ''),
      stderr: redact(result.stderr || result.error?.message || ''),
      status: ok ? 'verified' : 'failed',
    }
    const payload = JSON.stringify({ ...record, checksum: hash(JSON.stringify(record)) })
    store.db.prepare('insert into verification_events(run_id,input,payload) values(?,?,?)').run(run.id, input, payload)
    return check(payload, input)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
function check(payload: string, input: string) {
  const { checksum, ...record } = JSON.parse(payload)
  if (hash(JSON.stringify(record)) !== checksum || hash(JSON.stringify(record.id)) !== input)
    throw Error('Invalid evidence')
  if (record.status !== 'verified')
    throw Error('Unverified ' + record.id.phase + ' for ' + record.id.criterion + ' · ' + record.stderr.slice(0, 200))
}
export function evidence(store: Store, run: Run, v: VerificationPlan) {
  const rows = store.db.prepare('select input,payload from verification_events where run_id=? order by id').all(run.id)
  for (const s of v.scenarios) {
    if (s.test === 'unmapped' && run.mode === 'fixture') continue
    for (const phase of ['red', 'green', 'mutation'] as const) {
      if ((phase === 'red' && s.exception) || (phase === 'mutation' && !s.mutation)) continue
      const tree = phase === 'red' ? git(run.repo, ['rev-parse', v.baseSha + '^{tree}']) : run.finalTree!
      const input = hash(JSON.stringify(identity(run, v, s, tree, phase)))
      const row = rows.find((x) => x.input === input)
      if (!row) throw Error('Missing evidence ' + s.criterion)
      check(String(row.payload), input)
    }
  }
  return rows.map((r) => JSON.parse(String(r.payload)))
}
