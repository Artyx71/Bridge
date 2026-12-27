import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  lstatSync,
  writeFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  linkSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { Job } from './journal.ts'
import type { Run } from './domain.ts'
import { findProof, FINAL } from './run-proofs.ts'
import { readArtifact, artifactLimit } from './guardian.ts'
import { git, gitBytes } from './workspace.ts'
import { hash } from './planner.ts'
import { redact } from './safety.ts'

export function safeName(path: string) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/.test(path) ||
    path.split('/').some((s) => !s || s.startsWith('.')) ||
    /cookie|secret|token|password|credential|auth\.json|trace|dump|node_modules|\.sqlite|\.pem|\.env|\.har$|\.key$|(^|\/)(dist|target|build)\//i.test(
      path,
    )
  )
    throw Error('Unsafe evidence path')
  return path
}
export function archive(path: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-zip-'))
  try {
    let size = 0
    const sums = []
    for (const [name, value] of Object.entries(files)) {
      size += Buffer.byteLength(value)
      if (
        size > artifactLimit ||
        value.includes('\0') ||
        redact(value) !== value ||
        /PRIVATE KEY|set-cookie:|\bAKIA[A-Z0-9]{16}|\bcookie:\s*\S|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value)
      )
        throw Error('Sensitive or oversized evidence')
      const file = join(dir, safeName(name))
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, value, { flag: 'wx' })
      sums.push(hash(value) + '  ' + name)
    }
    writeFileSync(join(dir, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx' })
    const names = [...Object.keys(files), 'SHA256SUMS']
    for (const name of names) utimesSync(join(dir, name), 946684800, 946684800)
    const opts = { cwd: dir, timeout: 30000, maxBuffer: artifactLimit * 2, env: { PATH: process.env.PATH, TZ: 'UTC' } }
    const bytes = execFileSync('zip', ['-qX', '-', ...names], opts)
    if (bytes.length > artifactLimit) throw Error('ZIP too large')
    writeFileSync(join(dir, 'check.zip'), bytes, { flag: 'wx' })
    for (const name of Object.keys(files))
      if (hash(execFileSync('unzip', ['-p', 'check.zip', name], opts)) !== hash(files[name]))
        throw Error('ZIP verification failed')
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temp = path + '.' + crypto.randomUUID()
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
    return hash(readFileSync(path))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
export function proof(run: Run, j: Job) {
  const qa = findProof(run, FINAL, j.tree!, 'qa')
  const review = findProof(run, FINAL, j.tree!, 'reviewer')
  if (
    run.status !== 'done' ||
    run.finalCommit !== j.head ||
    run.finalTree !== j.tree ||
    !j.tree ||
    !j.head ||
    git(run.repo, ['rev-parse', j.head + '^{tree}']) !== j.tree ||
    qa?.verdict !== 'pass' ||
    review?.verdict !== 'pass' ||
    !run.checks.length ||
    qa.attempt.outcome?.checks?.length !== run.checks.length + 1 ||
    qa.attempt.outcome.checks.some((c) => c.status !== 'pass' || c.exitCode !== 0)
  )
    throw Error('Missing local proof')
  const logs=qa.attempt.outcome.checks.map(c=>{
    const report=readArtifact(run,qa.attempt.id,c.artifact)
    if(!report.length||c.tests===0)throw Error('Missing local check')
    return {name:c.artifact,checksum:hash(report)}
  })
  const qaDigest=hash(JSON.stringify([qa.attempt.id,qa.attempt.outcome.checks,logs,review.attempt.id,review.attempt.outcome]))
  if(j.phase!=='implementing'&&j.qaDigest!==qaDigest)throw Error('Local evidence changed')
  return { qa: qa.attempt, review: review.attempt,qaDigest }
}
export function bundle(home: string, run: Run, j: Job) {
  const { qa, review } = proof(run, j)
  const { repository, issue, key, pr, base, head, tree, iteration, ci, request } = j
  const exact = (args: string[]) =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(gitBytes(run.repo, args))
  const files: Record<string, string> = {
    'README.md':
      key + ' · #' + issue + '\nOnly observed evidence. No human acceptance. Revert PR #' + pr + ' to roll back.',
    'manifest.json': JSON.stringify({ repository, issue, key, pr, base, head, tree, iteration, ci, request }, null, 2),
    'changes.patch': exact(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', base, head!]),
    'changes.txt': git(run.repo, ['diff', '--name-status', '--no-renames', base, head!]),
    'commits.txt': git(run.repo, ['log', '--format=%H %s', base + '..' + head]),
    'review/internal.json': JSON.stringify(review.outcome, null, 2),
    'task.json': j.packet,
    'verification-plan.json': JSON.stringify(JSON.parse(j.packet).verification,null,2),
    'checks/behavior.json': JSON.stringify(j.evidence,null,2),
    'review/risks.json': JSON.stringify({priorDefects:j.defects,diagnostics:j.diagnostics,manual:JSON.parse(j.packet).verification.manualDecisions},null,2),
    'checks/ci.json': JSON.stringify({ runId: ci, artifact:j.artifact, details: j.ciDetails }, null, 2),
    'checks/identity.json':JSON.stringify({qa:qa.id,review:review.id,digest:j.qaDigest}),
    'checks/results.json': JSON.stringify(qa.outcome?.checks, null, 2),
  }
  for (const path of j.files ?? []) {
    safeName(path)
    if (!/\.(md|txt|tsx?|jsx?|mjs|rs|css|py|json|yaml|yml|html)$/i.test(path)) throw Error('Unsupported evidence type')
    const entry = git(run.repo, ['ls-tree', head!, '--', path])
    if (!entry) continue
    if (!entry.startsWith('100')) throw Error('Unsupported Git mode')
    files['source/' + path + (/\.html$/i.test(path)?'.txt':'')] = exact(['show', head + ':' + path])
  }
  for (const c of qa.outcome!.checks!)
    files['checks/' + safeName(c.artifact)] = readArtifact(run, qa.id, c.artifact).toString()
  files['review.html'] =
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>Evidence</title><h1>Review</h1>' +
    Object.keys(files)
      .map((n) => '<p><a href="' + safeName(n) + '">' + n + '</a></p>')
      .join('')
  const path = join(
    home,
    'bundles',
    request!,
    safeName(
      repository.split('/')[1].toUpperCase() + '_' + key + '_Review_v' + iteration + '_' + head!.slice(0, 7) + '.zip',
    ),
  )
  return { archive: path, checksum: archive(path, files), index: Object.keys(files) }
}
export interface Transport {
  put(path: string, data: Buffer): void
  get(path: string): Buffer | undefined
}
export class LocalDirectoryReviewTransport implements Transport {
  root: string
  constructor(root: string) {
    this.root = resolve(root)
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    if (realpathSync(this.root) !== this.root) throw Error('Symlink root')
  }
  path(key: string, create = false) {
    let current = this.root
    for (const part of safeName(key).split('/').slice(0, -1)) {
      current = join(current, part)
      const st = lstatSync(current, { throwIfNoEntry: false })
      if (st && !st.isDirectory()) throw Error('Unsafe directory')
      if (!st && create) mkdirSync(current, { mode: 0o700 })
    }
    return join(this.root, key)
  }
  get(key: string) {
    const file = this.path(key),
      s = lstatSync(file, { throwIfNoEntry: false })
    if (!s) return
    if (!s.isFile() || s.size > artifactLimit) throw Error('Invalid transport object')
    return readFileSync(file)
  }
  put(key: string, data: Buffer) {
    const old = this.get(key)
    if (old) {
      if (!old.equals(data)) throw Error('Immutable object conflict')
      return
    }
    const path = this.path(key, true),
      temp = path + '.' + crypto.randomUUID()
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
    try {
      linkSync(temp, path)
    } finally {
      rmSync(temp)
    }
  }
}
