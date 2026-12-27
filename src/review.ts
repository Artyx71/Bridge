import { createPublicKey, verify } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Ajv } from 'ajv'
import { LocalDirectoryReviewTransport, archive, safeName } from './bundle.ts'
import type { Transport } from './bundle.ts'
import type { Profile } from './planner.ts'
import { hash } from './planner.ts'
import type { Job } from './journal.ts'
import { durableWrite, redact } from './safety.ts'
import { findingSchema } from './agent-schema.ts'

const str = { type: 'string', minLength: 1, maxLength: 4096 }
const number = { type: 'integer', minimum: 1 }
const sha = { ...str, pattern: '^[a-f0-9]{40}$' }
const checksum = { ...str, pattern: '^[a-f0-9]{64}$' }
const uuid = { ...str, pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }
const time = { ...str, pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?Z$' }
const list = (items: object) => ({ type: 'array', maxItems: 100, items })
const strings = list(str)
const obj = (properties: Record<string, object>) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
})
const shared = {
  schemaVersion: { const: 1 },
  reviewRequestId: uuid,
  repository: { ...str, pattern: '^[\\w-]+/[\\w.-]+$' },
  issue: number,
  pr: number,
  baseSha: sha,
  headSha: sha,
  archiveSha256: checksum,
  reviewIteration: number,
  provider: { enum: ['local', 'rclone'] },
}
export const requestSchema = obj({
  ...shared,
  eirKey: str,
  treeSha: sha,
  archiveName: { const: 'review.zip' },
  createdAt: time,
  ci: obj({ runId: str, conclusion: { const: 'success' }, url: str }),
  requiredReviewAreas: strings,
  previousReviewRequestId: { anyOf: [uuid, { type: 'null' }] },
  issueUrl: str,
  prUrl: str,
  evidence: strings,
  limitations: strings,
  acceptance: strings,
  previousFindings: list(findingSchema),
})
export const resultSchema = obj({
  ...shared,
  verdict: { enum: ['APPROVE', 'REQUEST_CHANGES', 'BLOCKED', 'NEEDS_HUMAN'] },
  summary: str,
  findings: list(findingSchema),
  verified: strings,
  limitations: strings,
  humanDecisions: strings,
  reviewedAt: time,
})
const ajv = new Ajv()
export const validRequest = ajv.compile(requestSchema)
export const validResult = ajv.compile(resultSchema)
export interface Finding {
  id: string
  blocking: boolean
  path: string
  symbol: string
  title: string
  evidence: string
  expected: string
  actual: string
  verification: string
  reproduction: string
  severity: string
}
export interface Review {
  verdict: string
  findings: Finding[]
  humanDecisions: string[]
  verified: string[]
  reviewedAt: string
}
export class RcloneReviewTransport implements Transport {
  root: string
  constructor(root: string) {
    if (!/^[a-zA-Z0-9_-]+:[\w/-]+$/.test(root)) throw Error('Invalid remote')
    safeName(root.split(':')[1])
    this.root = root
  }
  call(args: string[]) {
    return spawnSync('rclone', [...args, '--retries', '1', '--low-level-retries', '2', '--timeout', '30s'], {
      timeout: 90000,
      maxBuffer: 26 * 1024 * 1024,
    })
  }
  get(key: string) {
    const r = this.call(['cat', this.root + '/' + safeName(key)])
    if (r.status === 0) return r.stdout
    if (r.status !== 3 && r.status !== 4) throw Error('Drive read unavailable')
  }
  put(key: string, data: Buffer) {
    const old = this.get(key)
    if (old) {
      if (!old.equals(data)) throw Error('Drive object conflict')
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'bridge-drive-'))
    try {
      const path = join(dir, 'upload')
      writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
      const r = this.call(['copyto', path, this.root + '/' + safeName(key), '--immutable', '--checksum'])
      if (r.status !== 0) throw Error('Drive upload unavailable')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
export const transport = (p: Profile) =>
  p.transport.provider === 'local'
    ? new LocalDirectoryReviewTransport(p.transport.root)
    : new RcloneReviewTransport(p.transport.root)
export const encode = (o: unknown) => Buffer.from(JSON.stringify(o, null, 2))
export const keyFor = (j: Job) => safeName([j.key, j.head, j.request].join('/'))
export function identity(j: Job, p: Profile) {
  return {
    schemaVersion: 1,
    reviewRequestId: j.request,
    repository: j.repository,
    issue: j.issue,
    pr: j.pr,
    baseSha: j.base,
    headSha: j.head,
    archiveSha256: j.checksum,
    reviewIteration: j.iteration,
    provider: p.transport.provider,
  }
}
export function manifest(p: Profile, j: Job, index: string[]) {
  const root = 'https://github.com/' + j.repository
  const task = JSON.parse(j.packet)
  const data = {
    ...identity(j, p),
    eirKey: j.key,
    treeSha: j.tree,
    archiveName: 'review.zip',
    createdAt: j.createdAt,
    ci: { runId: j.ci, conclusion: 'success', url: root + '/actions/runs/' + j.ci },
    requiredReviewAreas: ['architecture', 'correctness', 'qa', 'integration'],
    previousReviewRequestId: j.previous ?? null,
    issueUrl: root + '/issues/' + j.issue,
    prUrl: root + '/pull/' + j.pr,
    evidence: index,
    limitations: ['No human acceptance. Only listed evidence was exported.'],
    acceptance: task.acceptance,
    previousFindings: task.findings ?? [],
  }
  if (!validRequest(data) || redact(JSON.stringify(data)) !== JSON.stringify(data)) throw Error('Invalid manifest')
  return data
}
export function send(
  t: Transport,
  key: string,
  zip: Buffer,
  data: { reviewRequestId?: string; archiveSha256?: string },
) {
  if (hash(zip) !== data.archiveSha256) throw Error('Archive changed')
  const manifest = encode(data)
  const ready = encode({ reviewRequestId: data.reviewRequestId, manifestSha256: hash(manifest) })
  for (const [name, bytes] of [
    ['review.zip', zip],
    ['manifest.json', manifest],
    ['READY.json', ready],
  ] as const) {
    const path = 'incoming/' + key + '/' + name
    t.put(path, bytes)
    if (!t.get(path)?.equals(bytes)) throw Error('Transport verification failed')
  }
}
export function receive(t: Transport, key: string, id: string, profile?: Profile) {
  const prefix = 'reviews/' + key + '/'
  const marker = t.get(prefix + 'COMPLETE.json')
  if (!marker) return
  const complete = JSON.parse(marker.toString())
  const bytes = t.get(prefix + 'review.json')
  if (!bytes || bytes.length > 256000 || complete.reviewRequestId !== id || hash(bytes) !== complete.reviewSha256)
    throw Error('Invalid COMPLETE')
  if (profile) {
    const reviewer = profile.reviewer
    if (reviewer?.mode !== 'authenticated' || !reviewer.id || !reviewer.publicKey)
      throw Error('Review identity: ' + (reviewer?.mode ?? 'unverified'))
    const key = createPublicKey(reviewer.publicKey)
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      complete.reviewerId !== reviewer.id ||
      typeof complete.signature !== 'string' ||
      !verify(null, signatureInput(reviewer.id, bytes), key, Buffer.from(complete.signature, 'base64'))
    )
      throw Error('Unverified reviewer signature')
  }
  return JSON.parse(bytes.toString())
}
export function validate(data: unknown, p: Profile, j: Job): Review {
  if (!validResult(data) || redact(JSON.stringify(data)) !== JSON.stringify(data)) throw Error('Invalid review schema')
  const r = data as unknown as Review
  for (const [k, v] of Object.entries(identity(j, p)))
    if ((data as Record<string, unknown>)[k] !== v) throw Error('Stale or foreign review: ' + k)
  if (!Number.isFinite(Date.parse(r.reviewedAt)) || new Set(r.findings.map((f) => f.id)).size !== r.findings.length)
    throw Error('Invalid review metadata')
  for (const f of r.findings) {
    safeName(f.path.replace(/\/$/, ''))
    if (Object.values(f).some((v) => typeof v === 'string' && (!v.trim() || v.length > 4096)))
      throw Error('Incomplete finding')
  }
  const blocking = r.findings.some((f) => f.blocking)
  if (
    (r.verdict === 'APPROVE' && (blocking || r.humanDecisions.length || !r.verified.length)) ||
    (r.verdict === 'REQUEST_CHANGES' && !blocking)
  )
    throw Error('Contradictory verdict')
  return r
}
export function handshake(home: string, p: Profile, submit = false) {
  const dir = join(home, 'handshake-' + hash(JSON.stringify([p.repository, p.transport.provider, p.transport.root])))
  const path = join(dir, 'challenge.json')
  if (!existsSync(path)) {
    const id = crypto.randomUUID(),
      nonce = crypto.randomUUID()
    const archiveSha256 = archive(join(dir, 'review.zip'), {
      'README.md': 'Bridge handshake only. Return nonce ' + nonce,
    })
    durableWrite(path, JSON.stringify({ id, nonce, archiveSha256 }))
  }
  const { id, nonce, archiveSha256 } = JSON.parse(readFileSync(path, 'utf8'))
  const key = 'HANDSHAKE/' + archiveSha256 + '/' + id
  if (submit) {
    const t = transport(p)
    send(t, key, readFileSync(join(dir, 'review.zip')), {
      reviewRequestId: id,
      archiveSha256,
      ...{ kind: 'handshake' },
    })
    const result = receive(t, key, id)
    if (result?.nonce === nonce && result.reviewRequestId === id) durableWrite(join(dir, 'receipt'), id)
  }
  return { dir, key, verified: existsSync(join(dir, 'receipt')) && p.transport.trusted === true }
}

export function signatureInput(reviewerId: string, bytes: Buffer) {
  return encode(['bridge.review.v1', reviewerId, hash(bytes)])
}
export function authenticatedReview(t: Transport, p: Profile, j: Job) {
  if (!j.request || !j.createdAt) throw Error('Missing request')
  const data = receive(t, keyFor(j), j.request, p)
  if (data === undefined) return
  const review = validate(data, p, j)
  const time = Date.parse(review.reviewedAt)
  if (time < Date.parse(j.createdAt) || time > Date.now() + 60000) throw Error('Stale review time')
  return review
}
