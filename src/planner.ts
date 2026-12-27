import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { git } from './workspace.ts'
import { redact } from './safety.ts'
import { parseCommands } from './service.ts'

export interface Profile {
  repository: string
  localPath: string
  defaultBranch: string
  roadmap: string
  instructions: string[]
  project: number
  projectKey: string
  slotPorts?: number[][]
  deliveryTool: string
  branchPrefix: string
  keyPrefix: string
  allowedExecutors: string[]
  allowedAccounts: string[]
  allowedLabels: string[]
  approved: number[]
  trustedRange: number[]
  excluded: number[]
  humanAreas: string[]
  humanPatterns: string[]
  areas: Record<string, string[]>
  forbiddenScopes: string[]
  validation: string[][]
  visual: string[][]
  workflow: string
  requiredChecks: string[]
  commit: 'hooks' | 'tree'
  adapter: 'registered-slot' | 'isolated'
  verification?:import('./verification.ts').Policy
  ciArtifact?:{name:string;workflowPath:string;tested:'head'|'merge';required:string[]}
  reviewer?: {mode:'authenticated'|'manual'|'unverified'|'unavailable'; id?:string; publicKey?:string}
  transport: { provider: 'local' | 'rclone'; root: string; trusted: boolean }
  resources: { maxOpenPullRequests: number; minRamMiB: number; minDiskMiB: number }
  budget: {
    maxExternalReworkIterations: number
    maxInternalReworkIterations: number
    maxCalls: number
    reserve: number
    requireKnownWeekly: boolean
    maxAttempts: number
    timeoutMs: number
  }
  policy: Record<string, boolean>
}
export const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
export function profile(path: string, repo?: string): Profile {
  const p: Profile = JSON.parse(readFileSync(path, 'utf8'))
  p.localPath = resolve(repo ?? p.localPath)
  if (
    !/^[\w-]+\/[\w.-]+$/.test(p.repository) ||
    !/^\w[\w.-]*$/.test(p.defaultBranch) ||
    !/^\w+$/.test(p.keyPrefix) ||
    !/^[a-z]+$/.test(p.branchPrefix) ||
    !['isolated', 'registered-slot'].includes(p.adapter) ||
    !['hooks', 'tree'].includes(p.commit) ||
    !['local', 'rclone'].includes(p.transport.provider) ||
    !p.validation.length ||
    !p.requiredChecks.length ||
    Object.entries(p.policy).some(
      ([k, v]) =>
        typeof v !== 'boolean' ||
        (v && !['allowProductionWrites', 'allowPublication', 'allowTransportTest'].includes(k)),
    ) ||
    [...Object.values(p.resources), ...Object.values(p.budget).filter((x) => typeof x !== 'boolean')].some(
      (x) => !Number.isSafeInteger(x) || x < 0,
    ) ||
    !Number.isSafeInteger(p.budget.maxCalls - p.budget.reserve) ||
    typeof p.budget.requireKnownWeekly !== 'boolean' ||
    ![0, 2].includes(p.trustedRange.length) ||
    [...p.approved, ...p.trustedRange, ...p.excluded].some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    throw Error('Invalid profile')
  const { budget: b, resources: r } = p
  if (
    ![
      b.maxAttempts,
      b.timeoutMs,
      r.minDiskMiB,
      r.minRamMiB,
      r.maxOpenPullRequests,
      b.maxInternalReworkIterations,
      b.maxExternalReworkIterations,
    ].every(Number.isSafeInteger) ||
    b.timeoutMs < 1000 ||
    b.timeoutMs > 7200000 ||
    b.reserve > b.maxCalls ||
    b.maxExternalReworkIterations > 3 ||
    b.maxInternalReworkIterations > 3 ||
    !Number.isSafeInteger(p.project) ||
    typeof p.transport.trusted !== 'boolean' ||
    typeof p.transport.root !== 'string' ||
    ![
      p.approved,
      p.trustedRange,
      p.excluded,
      p.validation,
      p.visual,
      p.allowedAccounts,
      p.allowedExecutors,
      p.allowedLabels,
      p.forbiddenScopes,
      p.requiredChecks,
    ].every(Array.isArray) ||
    !Object.values(p.areas).every(
      (a) => Array.isArray(a) && a.every((path) => /^[a-zA-Z0-9][\w./-]*$/.test(path) && !path.includes('..')),
    )
  )
    throw Error('Invalid limits or scope')
  if(p.ciArtifact&&(!p.ciArtifact.name||!p.ciArtifact.workflowPath||!['head','merge'].includes(p.ciArtifact.tested)||
    !Array.isArray(p.ciArtifact.required)||!p.ciArtifact.required.length))throw Error('Invalid artifact policy')
  parseCommands([...p.validation, ...p.visual].map((c) => JSON.stringify(c)))
  return p
}
export function gh<T>(args: string[], write = false): T {
  for (let i = 0; ; i++) {
    const r = spawnSync('gh', args, {
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    })
    if (r.status === 0) return JSON.parse(r.stdout)
    const error = redact(r.stderr || r.error?.message || 'gh failed').slice(0, 400)
    if (write || i >= 2 || /rate limit|HTTP 4/i.test(error)) throw Error(error)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * 2 ** i)
  }
}
export const api = <T>(p: Profile, path: string) => gh<T>(['api', 'repos/' + p.repository + path])
export const pages = <T>(p: Profile, path: string) =>
  gh<T[][]>([
    'api',
    '--paginate',
    '--slurp',
    'repos/' + p.repository + path + (path.includes('?') ? '&' : '?') + 'per_page=100',
  ]).flat()
interface RawIssue {
  number: number
  state: string
  title: string
  body: string
  assignees: { login: string }[]
  labels: { name: string }[]
  milestone?: { title: string }
  pull_request?: object
  comments: number
  repository_url: string
}
export interface Pull {
  number: number
  state: string
  merged_at: string | null
  title: string
  body: string
  head: { ref: string; sha: string; repo?: { full_name: string } }
  files: string[]
  checks?: { name: string; status: string; conclusion: string | null }[]
}
export interface Item {
  issue: number
  key: string
  title: string
  body: string
  row: string
  status: string
  area: string
  executor: string
  priority: string
  milestone: string
  flow: string
  owners: string[]
  labels: string[]
  deps: number[]
  native: number[]
  comments: string[]
}
export const overlaps = (a: string[], b: string[]) =>
  a.some((x) =>
    b.some(
      (y) => x === y || x.startsWith(y.endsWith('/') ? y : y + '/') || y.startsWith(x.endsWith('/') ? x : x + '/'),
    ),
  )
const closes = (pr: Pull, n: number) => new RegExp('^Closes #' + n + '\\s*$', 'im').test(pr.body ?? '')
export function evaluate(p: Profile, items: Item[], prs: Pull[], closed: number[]) {
  const byId = new Map(items.map((i) => [i.issue, i]))
  const confirmed = closed.filter(
    (n) => prs.some((r) => r.merged_at && closes(r, n)) && !prs.some((r) => r.state === 'open' && closes(r, n)),
  )
  const open = prs.filter((r) => r.state === 'open')
  return items
    .map((i) => {
      const reasons: string[] = []
      const scope = Object.hasOwn(p.areas, i.area) ? p.areas[i.area] : []
      const seen = new Set<number>()
      function cycle(n: number): boolean {
        if (n === i.issue) return true
        if (seen.has(n)) return false
        seen.add(n)
        return !!byId.get(n)?.deps.some(cycle)
      }
      if (i.deps.some(cycle)) reasons.push('cycle')
      for (const n of i.deps)
        if (!confirmed.includes(n))
          reasons.push(
            '#' + n + (byId.has(n) ? ' open' : closed.includes(n) ? ' closed without merged PR' : ' missing'),
          )
      if (!i.key || !scope.length || !i.row) reasons.push('unconfirmed roadmap/scope')
      if (p.excluded.includes(i.issue)) reasons.push('reserved by owner')
      if (!p.allowedExecutors.includes(i.executor) || i.owners.some((a) => !p.allowedAccounts.includes(a)))
        reasons.push('other executor')
      if (i.labels.some((x) => /^(?:blocked|in progress|on hold|human|needs[- ]decision)$/i.test(x)))
        reasons.push('blocking label')
      if (i.status !== 'Ready') reasons.push('Project ' + (i.status || 'unknown'))
      if (
        p.humanAreas.includes(i.area) ||
        p.humanPatterns.some((x) => (i.body + i.row).toLowerCase().includes(x.toLowerCase()))
      )
        reasons.push('human gate')
      const [lo, hi] = p.trustedRange
      if (
        !p.approved.includes(i.issue) &&
        !(i.issue >= lo && i.issue <= hi) &&
        !i.labels.some((l) => p.allowedLabels.includes(l))
      )
        reasons.push('no opt-in')
      if (prs.some((r) => r.merged_at && closes(r, i.issue))) reasons.push('merged but issue open')
      for (const r of open) {
        if (closes(r, i.issue) || (i.key && r.title.startsWith(i.key))) reasons.push('PR #' + r.number)
        if (overlaps(scope, r.files)) reasons.push('overlap #' + r.number)
      }
      const checks = [...p.validation, ...(['web', 'qa'].includes(i.area) ? p.visual : [])]
      return {
        ...i,
        scope,
        checks,
        reasons,
        confirmed: i.deps.filter((n) => confirmed.includes(n)),
        eligible: !reasons.length,
      }
    })
    .sort((a, b) => a.priority.localeCompare(b.priority) || a.issue - b.issue)
}
export type Candidate = ReturnType<typeof evaluate>[number]
export type Plan = {
  base: string
  revision: string
  scanned: string
  items: Candidate[]
  open: Pull[]
  accepted: string[]
}
export function baseSha(p: Profile) {
  const meta = api<{ default_branch: string; full_name: string }>(p, '')
  if (meta.full_name !== p.repository || meta.default_branch !== p.defaultBranch) throw Error('Repository mismatch')
  return api<{ sha: string }>(p, '/commits/' + p.defaultBranch).sha
}
export function scan(p: Profile, temporary = false): Plan {
  const base = baseSha(p)
  if (!/^[a-f0-9]{40}$/.test(base)) throw Error('Invalid SHA')
  const origin = git(p.localPath, ['remote', 'get-url', 'origin']).replace(/\.git$/, '')
  if (!['https://github.com/' + p.repository, 'git@github.com:' + p.repository].includes(origin))
    throw Error('Wrong origin')
  try {
    git(p.localPath, ['cat-file', '-e', base + '^{commit}'])
  } catch {
    if (temporary) throw Error('Base changed, retry scan')
    const temp = mkdtempSync(resolve(tmpdir(), 'bridge-read-'))
    try {
      git(temp, [
        'clone',
        '--quiet',
        '--bare',
        '--depth=1',
        '--branch',
        p.defaultBranch,
        'https://github.com/' + p.repository + '.git',
        '.',
      ])
      if (git(temp, ['rev-parse', 'HEAD']) !== base) throw Error('Stale remote')
      return scan({ ...p, localPath: temp }, true)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
  const revision = git(p.localPath, ['rev-parse', '--verify', base + ':' + p.roadmap])
  for (const path of p.instructions) git(p.localPath, ['rev-parse', '--verify', base + ':' + path])
  const roadmap = git(p.localPath, ['show', revision])
  const scripts = JSON.parse(git(p.localPath, ['show', base + ':package.json'])).scripts
  for (const [bin, k, v] of [...p.validation, ...p.visual])
    if (bin === 'pnpm' && !scripts[k === 'run' ? v : k]) throw Error('Missing script ' + k)
  const issues = pages<RawIssue>(p, '/issues?state=all').filter((i) => !i.pull_request)
  const prs = pages<Pull>(p, '/pulls?state=all')
  const open = prs
    .filter((r) => r.state === 'open')
    .map((r) => {
      r.files = pages<{ filename: string }>(p, '/pulls/' + r.number + '/files').map((f) => f.filename)
      if (!/^[a-f0-9]{40}$/.test(r.head.sha) || r.files.length >= 3000) throw Error('Incomplete PR')
      const checks = api<{ check_runs: NonNullable<Pull['checks']> }>(
        p,
        '/commits/' + r.head.sha + '/check-runs?per_page=100',
      )
      return {
        checks: checks.check_runs.map((c) => ({ name: redact(c.name), status: c.status, conclusion: c.conclusion })),
        number: r.number,
        title: redact(r.title),
        state: r.state,
        head: { ref: r.head.ref, sha: r.head.sha },
        files: r.files,
        body: '',
        merged_at: null,
      }
    })
  const board = gh<{
    totalCount: number
    items: ({ content: { number: number; repository: string; type: string } } & Record<string, string>)[]
  }>([
    'project',
    'item-list',
    String(p.project),
    '--owner',
    p.repository.split('/')[0],
    '--limit',
    '1000',
    '--format',
    'json',
  ])
  if (board.totalCount > board.items.length) throw Error('Incomplete Project')
  const items = issues
    .filter((x) => x.state === 'open')
    .map((x) => {
      const issue = x.number
      const card = board.items.find(
        (b) => b.content?.repository === p.repository && b.content.type === 'Issue' && b.content.number === issue,
      )
      const body = redact(x.body ?? '')
      const row = roadmap.split('\n').find((l) => l.startsWith('|') && l.includes('/issues/' + issue + ')')) ?? ''
      const native = pages<RawIssue>(p, '/issues/' + issue + '/dependencies/blocked_by').map((d) =>
        d.repository_url === x.repository_url ? d.number : -1,
      )
      const refs = [row.split('|')[2], ...(body.match(/^После [^\n]+?(?=\.\s|$)/gim) ?? [])].join(' ')
      const deps = [...new Set([...native, ...Array.from(refs.matchAll(/#(\d+)/g), (m) => Number(m[1]))])]
      const comments = x.comments
        ? pages<{ body: string }>(p, '/issues/' + issue + '/comments').map((c) => redact(c.body).slice(0, 500))
        : []
      const key = x.title.match(new RegExp('^' + p.keyPrefix + '-\\d+\\b'))?.[0] ?? ''
      return {
        issue,
        title: redact(x.title),
        key,
        body,
        row: redact(row),
        native,
        deps,
        comments,
        owners: x.assignees.map((a) => a.login),
        labels: x.labels.map((l) => l.name),
        milestone: x.milestone?.title ?? '',
        status:
          card?.[p.projectKey] === key && card.priority && card.area && card.executor && x.milestone?.title
            ? card.status
            : 'unknown',
        priority: card?.priority ?? '?',
        executor: card?.executor ?? '?',
        area: card?.area ?? '',
        flow: card?.['design flow'] ?? '',
      }
    })
  if (baseSha(p) !== base) throw Error('Stale roadmap')
  return {
    base,
    revision,
    scanned: new Date().toISOString(),
    items: evaluate(
      p,
      items,
      prs,
      issues.filter((x) => x.state === 'closed').map((x) => x.number),
    ),
    open,
    accepted: prs
      .filter((r) => r.merged_at)
      .slice(0, 10)
      .map((r) => '#' + r.number + ' ' + redact(r.title)),
  }
}
