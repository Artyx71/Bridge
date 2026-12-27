import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { api, hash } from './planner.ts'
import type { Profile } from './planner.ts'
import type { Job } from './journal.ts'

export interface Binding {
  schemaVersion: 1
  repository: string
  pr: number
  headSha: string
  baseSha: string
  testedSha: string
  runId: number
  runAttempt: number
  workflowPath: string
}
interface Artifact {
  id: number
  name: string
  expired: boolean
  expires_at: string
  digest: string
  size_in_bytes: number
  workflow_run: { id: number; head_sha: string; repository_id: number; head_repository_id: number }
}
const limit = 64 * 1024 * 1024
export function verifyArtifact(binding: Binding, required: string[], meta: Artifact, bytes: Buffer) {
  if (
    !Number.isSafeInteger(meta.id) ||
    meta.id <= 0 ||
    meta.expired !== false ||
    !(Date.parse(meta.expires_at) > Date.now()) ||
    meta.workflow_run.id !== binding.runId ||
    meta.workflow_run.head_sha !== binding.headSha ||
    !meta.workflow_run.repository_id ||
    meta.workflow_run.repository_id !== meta.workflow_run.head_repository_id ||
    bytes.length !== meta.size_in_bytes ||
    bytes.length > limit ||
    'sha256:' + hash(bytes) !== meta.digest
  )
    throw Error('Invalid CI artifact metadata or digest')
  const result = spawnSync(
    'python3',
    ['-I', '-S', fileURLToPath(new URL('./inspect_zip.py', import.meta.url)), JSON.stringify([binding, required])],
    { input: bytes, maxBuffer: 256 * 1024, timeout: 12000 },
  )
  if (result.status !== 0)
    throw Error('CI evidence invalid: ' + (result.stderr?.toString().trim() || 'verifier unavailable'))
  return {
    binding,
    artifactId: meta.id,
    digest: meta.digest,
    expiresAt: meta.expires_at,
    files: JSON.parse(result.stdout.toString()) as Record<string, string>,
  }
}
export type ArtifactProof = ReturnType<typeof verifyArtifact>
export function inspectArtifact(
  p: Profile,
  j: Job,
  run: { id: number; run_attempt: number; path: string; head_sha: string },
  mergeSha: string,
) {
  const policy = p.ciArtifact!
  if (run.path !== policy.workflowPath || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1)
    throw Error('Workflow mismatch')
  const binding: Binding = {
    schemaVersion: 1,
    repository: p.repository,
    pr: j.pr!,
    headSha: j.head!,
    baseSha: j.base,
    testedSha: policy.tested === 'head' ? j.head! : mergeSha,
    runId: run.id,
    runAttempt: run.run_attempt,
    workflowPath: run.path,
  }
  if (!/^[a-f0-9]{40}$/.test(binding.testedSha)) throw Error('Unknown tested SHA')
  const list = api<{ artifacts: Artifact[]; total_count: number }>(
    p,
    '/actions/runs/' + run.id + '/artifacts?per_page=100',
  )
  const name = policy.name.replace('{key}', j.key).replace('{sha}', binding.testedSha)
  const matching = list.artifacts.filter((a) => a.name === name)
  if (list.total_count !== list.artifacts.length || matching.length !== 1)
    throw Error('Missing or ambiguous CI artifact')
  const meta = matching[0]
  if (!Number.isSafeInteger(meta.id) || meta.expired || meta.size_in_bytes > limit) throw Error('Invalid artifact')
  const result = spawnSync(
    'gh',
    ['api', '--allow-escape-sequences', 'repos/' + p.repository + '/actions/artifacts/' + meta.id + '/zip'],
    { timeout: 60000, maxBuffer: limit },
  )
  if (result.status !== 0) throw Error('Artifact download unavailable')
  return verifyArtifact(binding, policy.required, meta, result.stdout)
}
export function diagnose(symptom: string) {
  const types = [
    ['permissions', /forbidden|permission denied|not accessible|unauthorized/i],
    ['provider outage', /bad gateway|service unavailable|github outage/i],
    ['infrastructure', /runner lost|out of memory|no space|timed out|docker daemon/i],
    ['dependency', /module not found|cannot find (?:package|module)|install|lockfile/i],
    ['flaky candidate', /flaky|passed on retry/i],
    ['type', /typecheck|tsc\b|TS\d{4}/i],
    ['lint', /lint|clippy|prettier/i],
    ['test', /test|assertion/i],
    ['implementation', /panic|uncaught|build/i],
  ] as const
  const category = types.find(([, pattern]) => pattern.test(symptom))?.[0] ?? 'unknown'
  return {
    category,
    symptom,
    fingerprint: hash(category + symptom.replace(/\d+/g, '#')),
    rootCause: null,
    experiment: 'Reproduce on the same revision before authorizing a change',
    residualRisk: 'Unconfirmed cause',
  }
}
