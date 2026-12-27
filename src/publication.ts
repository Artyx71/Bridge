import { api, gh, pages, baseSha } from './planner.ts'
import type { Profile, Pull } from './planner.ts'
import type { Job } from './journal.ts'
import { diagnose, inspectArtifact } from './ci.ts'
import type { ArtifactProof } from './ci.ts'
import { git } from './workspace.ts'

export interface State {
  number: number
  head: string
  base: string
  branch: string
  merged: boolean
  open: boolean
  clear: boolean
  ci: string
  runId?: string
  artifact?: ArtifactProof
  diagnosis?: ReturnType<typeof diagnose>
  details?: unknown
}
export interface Publisher {
  publish(j: Job, parent: string): number
  inspect(j: Job): State
}
export function push(repo: string, remote: string, j: Job, parent: string) {
  const ref = 'refs/heads/' + j.branch
  git(repo, ['check-ref-format', ref])
  const current = () => git(repo, ['ls-remote', '--heads', remote, ref]).split(/\s/)[0]
  const before = current()
  if (!j.head || !j.branch.endsWith('-' + j.issue) || git(repo, ['rev-parse', j.head + '^']) !== parent)
    throw Error('Unbound commit')
  if (before === j.head) return
  if (before !== (j.pr ? parent : '')) throw Error('Unexpected remote head')
  git(repo, ['push', '--porcelain', remote, j.head + ':' + ref])
  if (current() !== j.head) throw Error('Push not confirmed')
}
interface Workflow {
  path: string
  run_attempt: number
  id: number
  name: string
  head_sha: string
  event: string
  conclusion: string | null
  pull_requests: { number: number; head: { sha: string }; base: { sha: string } }[]
}
export function related(r: Pick<Workflow, 'event' | 'head_sha' | 'pull_requests'>, j: Job, merge?: string) {
  return (
    r.event === 'pull_request' &&
    (r.head_sha === j.head || (!!merge && r.head_sha === merge)) &&
    r.pull_requests.some((x) => x.number === j.pr && x.head.sha === j.head && x.base.sha === j.base)
  )
}
interface Check {
  name: string
  conclusion: string | null
  status: string
}
export function github(p: Profile): Publisher {
  const root = 'repos/' + p.repository
  const owner = p.repository.split('/')[0]
  const remote = 'https://github.com/' + p.repository + '.git'
  function verify(r: Pull & { base: { ref: string } }, j: Job) {
    if (
      r.head.repo?.full_name !== p.repository ||
      r.head.ref !== j.branch ||
      r.head.sha !== j.head ||
      r.base.ref !== p.defaultBranch ||
      r.state !== 'open' ||
      (j.pr && j.pr !== r.number) ||
      !r.body?.includes('<!-- bridge:' + j.branch + ' -->') ||
      !r.body.split('\n').includes('Closes #' + j.issue)
    )
      throw Error('PR binding conflict')
    return r.number
  }
  return {
    publish(j, parent) {
      if (
        !p.policy.allowProductionWrites ||
        !p.policy.allowPublication ||
        baseSha(p) !== j.base ||
        j.branch === p.defaultBranch ||
        j.branch !== branch(p, j)
      )
        throw Error('Publication blocked')
      push(p.localPath, remote, j, parent)
      const find = () =>
        pages<Pull & { base: { ref: string } }>(
          p,
          '/pulls?state=all&head=' + encodeURIComponent(owner + ':' + j.branch),
        )
      let rows = find()
      const marker = '<!-- bridge:' + j.branch + ' -->'
      const block =
        marker +
        '\nCloses #' +
        j.issue +
        '\n\nBridge · ' +
        j.head +
        ' · QA + internal review passed. External review and owner merge pending. Rollback by reverting the PR.\n<!-- /bridge -->'
      if (!rows.length && !j.pr) {
        gh(
          [
            'api',
            root + '/pulls',
            '-f',
            'base=' + p.defaultBranch,
            '-f',
            'head=' + j.branch,
            '-f',
            'title=' + j.key + ' · #' + j.issue,
            '-f',
            'body=' + block,
          ],
          true,
        )
        rows = find()
      }
      if (rows.length !== 1) throw Error('PR creation not confirmed')
      const n = verify(rows[0], j)
      const body = rows[0].body
      if (!body.includes(block)) {
        const start = body.indexOf(marker),
          end = body.indexOf('<!-- /bridge -->', start)
        if (end < 0 || start !== body.lastIndexOf(marker)) throw Error('Edited PR markers')
        const next = body.slice(0, start) + block + body.slice(end + '<!-- /bridge -->'.length)
        gh(['api', '-X', 'PATCH', root + '/pulls/' + n, '-f', 'body=' + next], true)
        const [updated] = find()
        if (verify(updated, j) !== n || updated.body !== next) throw Error('PR update unconfirmed')
      }
      return n
    },
    inspect(j) {
      const r = api<
        Pull & { base: { sha: string; ref: string }; mergeable: boolean; merge_commit_sha: string; draft: boolean }
      >(p, '/pulls/' + j.pr)
      const state: State = {
        number: r.number,
        head: r.head.sha,
        base: r.base.sha,
        branch: r.head.ref,
        merged: !!r.merged_at,
        open: r.state === 'open',
        clear: false,
        ci: 'missing',
      }
      if (state.merged || !state.open || state.head !== j.head) return state
      verify(r, j)
      const query =
        'query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){reviewDecision mergeStateStatus reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}'
      const result = gh<{
        data: {
          repository: {
            pullRequest: {
              reviewDecision: string
              mergeStateStatus: string
              reviewThreads: { pageInfo: { hasNextPage: boolean }; nodes: { isResolved: boolean }[] }
            }
          }
        }
      }>([
        'api',
        'graphql',
        '-f',
        'query=' + query,
        '-f',
        'owner=' + owner,
        '-f',
        'repo=' + p.repository.split('/')[1],
        '-F',
        'n=' + j.pr,
      ])
      const review = result.data.repository.pullRequest
      state.clear =
        r.mergeable === true &&
        !r.draft &&
        review.mergeStateStatus === 'CLEAN' &&
        !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(review.reviewDecision) &&
        !review.reviewThreads.pageInfo.hasNextPage &&
        review.reviewThreads.nodes.every((x) => x.isResolved)
      const runs = api<{ workflow_runs: Workflow[] }>(
        p,
        '/actions/runs?event=pull_request&branch=' + encodeURIComponent(j.branch) + '&per_page=100',
      ).workflow_runs.filter((x) => x.name === p.workflow)
      const run = runs.find((x) => related(x, j, r.merge_commit_sha))
      if (!run) return { ...state, ci: runs.length ? 'stale' : 'missing' }
      state.runId = String(run.id)
      state.ci = run.conclusion ?? 'pending'
      if (state.ci === 'pending') return state
      const jobs = api<{ jobs: Check[]; total_count: number }>(p, '/actions/runs/' + run.id + '/jobs?per_page=100')
      state.details = {
        attempt: run.run_attempt,
        workflow: run.path,
        jobs: jobs.jobs.map((x) => [x.name, x.conclusion]),
      }
      if (state.ci !== 'success') {
        const failure = jobs.jobs.find((x) => x.conclusion === 'failure') as (Check & { steps?: Check[] }) | undefined
        state.diagnosis = diagnose(
          failure?.steps?.find((x) => x.conclusion === 'failure')?.name ?? failure?.name ?? state.ci,
        )
        return state
      }
      if (run.run_attempt > 1) return { ...state, ci: 'flaky candidate', diagnosis: diagnose('passed on retry') }
      const checks = api<{ check_runs: Check[]; total_count: number }>(
        p,
        '/commits/' + run.head_sha + '/check-runs?per_page=100',
      )
      const statuses = pages<{ state: string }>(p, '/commits/' + run.head_sha + '/statuses')
      if (p.ciArtifact) state.artifact = inspectArtifact(p, j, run, r.merge_commit_sha)
      if (
        !jobs.jobs.length ||
        jobs.jobs.length !== jobs.total_count ||
        checks.total_count !== checks.check_runs.length ||
        !p.requiredChecks.every(
          (name) => checks.check_runs.some((c) => c.name === name) && jobs.jobs.some((c) => c.name === name),
        ) ||
        [...jobs.jobs, ...checks.check_runs].some((c) => c.conclusion !== 'success') ||
        statuses.some((s) => s.state !== 'success')
      )
        state.ci = 'checks unresolved'
      return state
    },
  }
}
export const branch = (p: Profile, j: { key: string; issue: number }) =>
  p.branchPrefix + '/' + j.key.toLowerCase() + '-bridge-' + j.issue
