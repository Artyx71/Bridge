import { Ajv } from 'ajv'
import { hash } from './planner.ts'
import type { Candidate, Plan, Profile } from './planner.ts'

export type Adapter = 'web' | 'http' | 'cli' | 'database' | 'job' | 'filesystem' | 'workflow'
export interface Probe {
  expected: string
  adapter: Adapter
  test: string
  name: string
  red?: string
  exception?: { reason: string; alternative: string }
  mutation?: { path: string; from: string; to: string }
}
export interface Policy {
  kind: 'frontend' | 'backend' | 'fullstack' | 'CLI' | 'infrastructure' | 'documentation' | 'custom'
  risk: 'normal' | 'critical'
  invariants: string[]
  manual?: string[]
  probes?: Record<string, Probe[]>
}
const str = { type: 'string', minLength: 1, maxLength: 16000 }
const sha = { ...str, pattern: '^[a-f0-9]{40}$' }
const array = (items: object, minItems = 1) => ({ type: 'array', items, minItems, maxItems: 100 })
const object = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})
const digest = { ...str, pattern: '^[a-f0-9]{64}$' }
export const verificationSchema = object({
  policyVersion: { const: 1 },
  id: digest,
  repository: str,
  issue: { type: 'integer', minimum: 1 },
  baseSha: sha,
  requirementDigest: digest,
  riskLevel: { enum: ['normal', 'critical'] },
  kind: { enum: ['frontend', 'backend', 'fullstack', 'CLI', 'infrastructure', 'documentation', 'custom'] },
  acceptanceCriteria: array(object({ id: { ...str, pattern: '^AC-[a-f0-9]{12}$' }, expected: str })),
  scenarios: array(
    object({
      id: str,
      criterion: str,
      dependsOn: array(str, 0),
      adapter: { enum: ['web', 'http', 'cli', 'database', 'job', 'filesystem', 'workflow'] },
      test: str,
      name: str,
      red: { type: 'string' },
      exception: { anyOf: [{ type: 'null' }, object({ reason: str, alternative: str })] },
      mutation: { anyOf: [{ type: 'null' }, object({ path: str, from: str, to: str })] },
    }),
  ),
  scope: array(str),
  dependencies: array({ type: 'integer' }, 0),
  invariants: array(str),
  risks: array(str),
  requiredChecks: array(array(str)),
  requiredEvidence: array(str),
  manualDecisions: array(str, 0),
  environment: str,
  rollback: str,
})
const schemaValid = new Ajv().compile(verificationSchema)
export function verificationPlan(p: Profile, plan: Plan, i: Candidate) {
  const policy = p.verification
  const lines = i.body
    .split('\n')
    .flatMap((line) => line.match(/^\s*[-*] \[[ xX]\]\s+(.+)/)?.[1]?.trim() || [])
    .filter(Boolean)
  const acceptanceCriteria = lines.map((expected) => ({ id: 'AC-' + hash(expected).slice(0, 12), expected }))
  const scenarios = acceptanceCriteria.map(({ id, expected }, index) => {
    const probe = policy?.probes?.[i.issue]?.find((x) => x.expected === expected)
    return {
      id: 'slice-' + id,
      criterion: id,
      dependsOn: index ? ['slice-' + acceptanceCriteria[index - 1].id] : [],
      adapter: probe?.adapter ?? 'workflow',
      test: probe?.test ?? 'unmapped',
      name: probe?.name ?? expected,
      red: probe?.red ?? '',
      exception: probe?.exception ?? null,
      mutation: probe?.mutation ?? null,
    }
  })
  const data = {
    policyVersion: 1,
    repository: p.repository,
    issue: i.issue,
    baseSha: plan.base,
    requirementDigest: hash(
      JSON.stringify([i.title, i.body, i.row, i.area, i.flow, i.deps, plan.revision, i.comments]),
    ),
    riskLevel: policy?.risk ?? 'normal',
    kind: policy?.kind ?? 'custom',
    acceptanceCriteria,
    scenarios,
    scope: i.scope,
    dependencies: i.deps,
    invariants: policy?.invariants ?? p.instructions,
    risks: ['Regression of accepted behavior', 'Stale or repeated actions'],
    requiredChecks: i.checks,
    requiredEvidence: ['Guardian test report', 'Independent QA', 'Review', ...(p.ciArtifact?.required ?? [])],
    manualDecisions: [...(policy?.manual ?? []), ...i.reasons.filter((x) => x === 'human gate')],
    environment: p.adapter,
    rollback: 'Revert the PR after checking data compatibility.',
  }
  return { ...data, id: hash(JSON.stringify(data)) }
}
export type VerificationPlan = ReturnType<typeof verificationPlan>
export function validPlan(plan: VerificationPlan) {
  if (!schemaValid(plan)) return false
  const { id, ...body } = plan
  return (
    hash(JSON.stringify(body)) === id &&
    new Set(plan.acceptanceCriteria.map((c) => c.id)).size === plan.acceptanceCriteria.length &&
    plan.scenarios.length === plan.acceptanceCriteria.length &&
    plan.scenarios.every((s, k) => s.criterion === plan.acceptanceCriteria[k].id)
  )
}
