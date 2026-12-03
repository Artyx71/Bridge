import { validRoleResult } from './agent-schema.ts'
import type { Attempt, Command, Role, Run, Verdict } from './domain.ts'

export const FINAL = '@final'
export const checkRoles = ['qa', 'reviewer'] as const
export const pending = (a: Attempt) => a.status === 'intent' || a.status === 'running'
export const generation = (run: Run, id: string) => id === FINAL ? run.finalGeneration : run.tasks.find(t => t.id === id)?.generation ?? 0
export const commandIs = (a: Command, b: Command) => a.label === b.label && JSON.stringify(a.argv) === JSON.stringify(b.argv)
export const gitCheck: Command = { label: 'Git diff --check', argv: ['git', 'diff', '--check'] }
export const finalReworkTask = (run: Run) => run.tasks.findLast(t => run.tasks.every(other => !other.dependsOn.includes(t.id)))

export type RoleProof = { verdict: Verdict['verdict']; summary: string; findings: string[]; attempt: Attempt }

export function proofFor(run: Run, attempt: Attempt): RoleProof | undefined {
  if (!checkRoles.some(r => r === attempt.role) || pending(attempt) || !attempt.outcome) return
  const out = attempt.outcome
  if (!out.ok) return
  if (attempt.role === 'qa' && (attempt.checkRevision ?? 0) !== (run.checkRevision ?? 0)) return
  if (attempt.role === 'qa') {
    const commands = (out.checks ?? []).filter(r => [gitCheck, ...run.checks].some(c => commandIs(c, r)))
    const infra = commands.find(c => c.status === 'error' || c.status === 'timeout')
    if (infra) return { verdict: 'blocked', summary: 'Команда проверки не завершилась: ' + infra.label, findings: [], attempt }
    const failed = commands.filter(c => c.status === 'fail' && typeof c.exitCode === 'number' && c.artifact)
    if (failed.length) return { verdict: 'fail', summary: 'Не прошли проверки: ' + failed.map(c => c.label).join(', '),
      findings: failed.map(c => c.label + ' завершилась с кодом ' + c.exitCode), attempt }
  }
  if (!validRoleResult(attempt.role, out.value)) return
  const v = out.value as Verdict
  return { verdict: v.verdict, summary: v.summary, findings: v.findings, attempt }
}

export function findProof(run: Run, id: string, tree: string, role: Role, ignore: ReadonlySet<string> = new Set()) {
  const candidates = run.attempts.filter(a => a.taskId === id && a.role === role && a.tree === tree && a.generation === generation(run, id))
  return candidates.map(a => proofFor(run, a)).findLast(p => p?.verdict === 'pass') ??
    candidates.filter(a => !ignore.has(a.id)).map(a => proofFor(run, a)).findLast(Boolean)
}
