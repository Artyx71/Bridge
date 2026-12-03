import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { rolePrompt, validRoleResult } from './agents.ts'
import { profiles, stamp } from './domain.ts'
import type { Attempt, Brief, Command, Decision, Handoff, Outcome, PlanResult, Role, Run, Task, Verdict } from './domain.ts'
import type { Guardian } from './guardian.ts'
import { publicError } from './safety.ts'
import type { Store } from './storage.ts'
import { capture, ensureWorktree, finalize, materialize, verifyMaterialized } from './workspace.ts'

const FINAL = '@final'
const checkRoles = ['qa', 'reviewer'] as const
const pending = (a: Attempt) => a.status === 'intent' || a.status === 'running'
const clean = (s: string) => s.trim()
const values = (xs: string[]) => [...new Set(xs.map(clean).filter(Boolean))]
const taskOf = (run: Run, id: string) => run.tasks.find(t => t.id === id)
const generation = (run: Run, id: string) => id === FINAL ? run.finalGeneration : taskOf(run, id)?.generation ?? 0
const cwdOf = (run: Run, a: Attempt) => a.role === 'implementer'
  ? run.worktree : join(run.dir, 'attempts', a.id, 'checkout')
const key = (prefix: string, ...parts: (string | number)[]) =>
  prefix + '-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const blockedByDecision = (run: Run, taskId: string) => run.decisions.some(d => d.status === 'pending' && d.taskIds.includes(taskId))
const commandIs = (a: Command, b: Command) => a.label === b.label && JSON.stringify(a.argv) === JSON.stringify(b.argv)
const gitCheck: Command = { label: 'Git diff --check', argv: ['git', 'diff', '--check'] }

function descendants(run: Run, id: string) {
  const found = new Set([id])
  for (let n = 0; n < run.tasks.length; n++) {
    for (const t of run.tasks) if (t.dependsOn.some(d => found.has(d))) found.add(t.id)
  }
  return [...found]
}

function syncReadiness(run: Run) {
  for (const t of run.tasks) {
    if (t.status !== 'planned' && t.status !== 'ready') continue
    t.status = t.dependsOn.every(id => taskOf(run, id)?.status === 'done') && !blockedByDecision(run, t.id) ? 'ready' : 'planned'
  }
}

function ensureDecision(run: Run, decision: Omit<Decision, 'status' | 'createdAt'>) {
  let id = decision.id
  for (;;) {
    const existing = run.decisions.find(d => d.id === id)
    if (!existing) break
    if (existing.status !== 'superseded') return existing
    id = key('reopened', id)
  }
  const next: Decision = { ...decision, id, status: 'pending', createdAt: stamp() }
  run.decisions.push(next)
  return next
}

function planFailure(run: Run, plan: PlanResult): string | undefined {
  const { tasks } = plan
  if (tasks.length < 1 || tasks.length > 12) return 'Граф должен содержать от одной до двенадцати задач'
  const ids = new Set(tasks.map(t => t.id))
  if (ids.size !== tasks.length || tasks.some(t => !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/.test(t.id))) return 'Недопустимые или повторяющиеся ID задач'
  if (tasks.some(t => !t.title.trim() || !t.description.trim() || !values(t.criteria).length || !profiles.includes(t.profile)
    || t.dependsOn.some(dep => !ids.has(dep)))) return 'В графе нет критериев, указан неизвестный профиль или неизвестная зависимость'
  const accepted = new Set<string>()
  for (let n = 0; n < tasks.length; n++) {
    for (const t of tasks) if (t.dependsOn.every(d => accepted.has(d))) accepted.add(t.id)
  }
  if (accepted.size !== tasks.length) return 'Граф задач содержит цикл'
  const gates = tasks.map(t => t.gate).filter(Boolean)
  const required = values([...(run.brief?.gates ?? []), ...run.requiredGates]).filter(g => g !== run.finalApproval)
  if (gates.length !== required.length || required.some(g => gates.filter(x => x === g).length !== 1)) {
    return 'Граф не сохраняет каждую согласованную точку решения ровно один раз'
  }
}

function qaObservation(out: Outcome) {
  const cited = (out.value as Verdict).evidence.join(' ').toLowerCase()
  return out.actions?.some(event => {
    if (event.exitCode !== 0) return false
    const command = event.command.replace(/^.*(?:bash|zsh|sh) -lc ["']?/, '').replace(/["']$/, '').trim()
    if (!command || /^(?:(pwd|ls|true|date|whoami|git status|git rev-parse)(?:\s+-[\w-]+)*|(?:echo|printf) [^|;&]+)$/.test(command)) return false
    const words = command.match(/(?:^|[;&|]\s*)(?:\w+\s+)?(?:cat|cmp|test|node|npm|python|pytest|cargo|go|rg|curl|grep|diff|stat|ls|wc|od|playwright)\b[^;&|]*/g)
      ?.map(part => part.trim().replace(/^[;&|]\s*/, '').split(/\s+/).slice(0, 2).join(' ').toLowerCase()) ?? []
    return cited.includes(command.toLowerCase()) || words.some(part => part.includes(' ') && cited.includes(part))
  })
}
function normalize(run: Run, a: Attempt, out: Outcome): Outcome {
  if (!out.ok) return out
  const invalid = (reason: string): Outcome => ({ ...out, ok: false, kind: 'invalid', reason })
  if (!validRoleResult(a.role, out.value)) return invalid('Ответ роли не соответствует схеме')
  if (a.role === 'pm') {
    const brief = out.value as Brief
    if (!brief.result.trim() || !values(brief.deliverables).length || !values(brief.criteria).length) {
      return invalid('PM не указал результат, обязательные части и проверяемые критерии')
    }
    out = { ...out, value: { ...brief, gates: values([...brief.gates, ...run.requiredGates]) } }
  }
  if (a.role === 'orchestrator') {
    const error = planFailure(run, out.value as PlanResult)
    if (error) return invalid(error)
  }
  if (a.role === 'implementer') {
    const handoff = out.value as Handoff
    if (!handoff.summary.trim()) return invalid('Исполнитель не объяснил результат')
    if (handoff.status === 'unchanged' && !out.actions?.some(a => a.exitCode === 0 && a.command.trim())) {
      return invalid('Исполнитель не изменил дерево и не приложил наблюдаемую команду проверки')
    }
    if (handoff.status === 'decision') {
      const d = handoff.decision
      if (!d.question.trim() || values(d.options).length < 2 || !d.options.includes(d.recommendation) || !values(d.evidence).length) {
        return invalid('Блокирующее решение не содержит вариантов, рекомендации и доказательств')
      }
    }
  }
  if (a.role === 'qa' && (out.value as Verdict).verdict === 'pass') {
    const observed = (c: Command) => out.checks?.some(r =>
      commandIs(c, r) && r.status === 'pass' && r.exitCode === 0 && out.artifacts?.includes(r.artifact))
    const verified = run.checks.length
      ? run.checks.every(observed)
      : values((out.value as Verdict).evidence).length > 0 && out.artifacts?.includes('qa-commands.txt') &&
        qaObservation(out)
    const hasFailure = [gitCheck, ...run.checks].some(c => out.checks?.some(r => commandIs(c, r) && r.status !== 'pass'))
    if ((!verified || !observed(gitCheck)) && !hasFailure) return invalid('QA заявил успех без наблюдаемого результата обязательных проверок')
  }
  return out
}

type RoleProof = { verdict: Verdict['verdict']; summary: string; findings: string[]; attempt: Attempt }

function proofFor(run: Run, attempt: Attempt): RoleProof | undefined {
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

function findProof(run: Run, id: string, tree: string, role: Role, ignore: Set<string>) {
  const candidates = run.attempts.filter(a => a.taskId === id && a.role === role && a.tree === tree && a.generation === generation(run, id))
  return candidates.map(a => proofFor(run, a)).findLast(p => p?.verdict === 'pass') ??
    candidates.filter(a => !ignore.has(a.id)).map(a => proofFor(run, a)).findLast(Boolean)
}

function setTaskBlocked(t: Task, reason: string) {
  t.status = 'blocked'
  t.reason = reason
}

function recordFinalRework(run: Run, remark: string) {
  // Финальный дефект исправляется в последней задаче без повторного запуска уже подтверждённых задач.
  const sink = [...run.tasks].reverse().find(t => run.tasks.every(other => !other.dependsOn.includes(t.id)))
  if (!sink) throw new Error('В графе нет завершающей задачи')
  run.finalGeneration++
  run.finalTree = undefined
  for (const decision of run.decisions) {
    if (decision.taskIds.includes(FINAL) && decision.status !== 'superseded') decision.status = 'superseded'
  }
  sink.generation++
  sink.tree = undefined
  sink.before = run.workspaceTree
  sink.status = 'ready'
  sink.reason = undefined
  sink.remark = remark
  for (const decision of run.decisions) {
    if (decision.taskIds[0] === sink.id && decision.status !== 'superseded') decision.status = 'superseded'
  }
  run.notes.push({ at: stamp(), kind: 'rework', taskId: sink.id, text: remark })
}

function rollChecks(run: Run, id: string, tree: string, ignore: Set<string>) {
  const task = taskOf(run, id)
  if (id === FINAL ? run.finalTree !== tree || run.tasks.some(t => t.status !== 'done') : task?.status !== 'checking' || task.tree !== tree) return
  const proofs = checkRoles.map(role => findProof(run, id, tree, role, ignore))
  if (proofs.some(p => !p)) return
  const confirmed = proofs as RoleProof[]
  const rejected = confirmed.filter(p => p.verdict === 'fail')
  const unable = confirmed.filter(p => p.verdict === 'blocked')
  if (rejected.length) {
    const reason = rejected.flatMap(p => [p.summary, ...p.findings]).filter(Boolean).join('\n').slice(0, 5000) || 'Проверка отклонила снимок'
    if (task) {
      const rounds = Math.max(1, run.attempts.filter(a => a.taskId === id && a.generation === task.generation &&
        !ignore.has(a.id) && a.role === 'implementer' && a.status === 'succeeded' &&
        ['changed', 'unchanged'].includes((a.outcome?.value as Handoff | undefined)?.status ?? '')).length)
      task.tree = undefined
      task.before = tree
      task.remark = reason
      if (rounds > run.maxRetries) setTaskBlocked(task, 'Исчерпаны доработки. ' + reason)
      else {
        task.status = 'ready'
        task.reason = undefined
        for (const d of run.decisions) if (d.taskIds[0] === task.id && d.status !== 'superseded') d.status = 'superseded'
      }
    } else {
      const rounds = new Set(run.attempts.filter(a => a.taskId === FINAL && !ignore.has(a.id)
        && proofFor(run, a)?.verdict === 'fail').map(a => a.generation)).size
      if (rounds > run.maxRetries) {
        run.status = 'blocked'
        run.reason = 'Исчерпаны доработки итогового снимка. ' + reason
      } else recordFinalRework(run, reason)
    }
    return
  }
  if (unable.length) {
    const reason = unable.flatMap(p => [p.summary, ...p.findings]).filter(Boolean).join('\n').slice(0, 5000) || 'Проверка заблокирована'
    if (task) setTaskBlocked(task, reason)
    else { run.status = 'blocked'; run.reason = reason }
    return
  }
  const gate = task ? task.gate : run.finalApproval
  if (gate) {
    const confirmation = ensureDecision(run, {
      id: key('gate', id, generation(run, id), gate, tree), title: gate,
      reason: task ? 'QA и ревью подтвердили этот снимок. Нужна оценка пользователя для зависимых задач.'
        : 'QA и ревью подтвердили итоговый снимок. Нужна финальная оценка пользователя.',
      tree, taskIds: task ? descendants(run, id) : [FINAL],
      options: ['Одобрить'], recommendation: 'Одобрить',
      evidence: confirmed.flatMap(p => [p.summary, ...(p.attempt.outcome?.artifacts ?? [])]).filter(Boolean),
    })
    if (confirmation.status !== 'approved') return
  }
  if (task) {
    task.status = 'done'
    task.reason = undefined
    syncReadiness(run)
  }
}

function retryable(out?: Outcome) {
  return !out || out.kind === 'transient' || out.kind === 'timeout' || out.kind === 'interrupted' || out.kind === 'invalid'
}

export class Runner {
  readonly store: Store
  readonly guardian: Guardian
  readonly #active = new Map<string, Promise<void>>()
  constructor(store: Store, guardian: Guardian) {
    this.store = store
    this.guardian = guardian
  }

  active(id: string) { return this.#active.has(id) }

  start(id: string, resume = false): Promise<void> {
    const live = this.#active.get(id)
    if (live) {
      if (resume) this.#change(id, 'run.resumed', r => { r.paused = false })
      return live
    }
    const work = Promise.resolve().then(() => this.#drive(id, resume)).catch(error => {
      this.#change(id, 'run.blocked', r => {
        if (r.status !== 'done') {
          r.status = 'blocked'
          r.reason = publicError(error)
        }
      }, publicError(error))
    }).finally(() => { this.#active.delete(id) })
    this.#active.set(id, work)
    return work
  }

  #change(id: string, event: string, fn: (run: Run) => void, detail?: string) {
    const before = this.store.get(id)
    const result = this.store.change(id, event, fn, detail)
    const known = new Set(before.decisions.map(d => d.id))
    for (const d of result.decisions) {
      if (d.status !== 'pending' || known.has(d.id) || result.mode !== 'codex') continue
      try {
        const child = spawn('notify-send', ['--', 'Автопилот ждёт решения', d.title.slice(0, 180)], { stdio: 'ignore' })
        child.on('error', () => {})
        child.unref()
      } catch {
        // Без системных уведомлений решение всё равно видно на доске.
      }
    }
    return result
  }

  #openAttempt(run: Run, role: Role, taskId: string, tree: string, ignore: Set<string>) {
    const t = taskOf(run, taskId)
    const prior = run.attempts.filter(a => a.taskId === taskId && a.role === role && a.tree === tree
      && a.generation === generation(run, taskId) && !ignore.has(a.id)
      && (role !== 'qa' || (a.checkRevision ?? 0) === (run.checkRevision ?? 0)))
    const last = prior.at(-1)
    if (last && !last.outcome?.ok && (!retryable(last.outcome) || prior.length > run.maxRetries)) {
      const message = last.outcome?.reason ?? 'Исчерпаны повторы шага'
      this.#change(run.id, 'attempt.exhausted', r => {
        const task = taskOf(r, taskId)
        if (task) setTaskBlocked(task, message)
        else { r.status = 'blocked'; r.reason = message }
      }, message)
      return
    }
    const model = role === 'orchestrator'
      ? (run.attempts.find(a => a.role === role) ?? { model: run.models.orchestrator ?? run.models.standard }).model
      : (role === 'implementer' ? t?.overrideModel : undefined) ??
        run.models[role === 'lead' ? 'complex' : t?.profile ?? 'standard'] ?? run.models.standard
    const attempt: Attempt = {
      id: randomUUID(), role, taskId, tree, model, status: 'intent', startedAt: stamp(), generation: generation(run, taskId),
      checkRevision: role === 'qa' ? run.checkRevision : undefined,
    }
    let started = false
    this.#change(run.id, 'attempt.intent', r => {
      if (r.paused || r.status === 'done' || generation(r, taskId) !== attempt.generation) return
      if (r.attempts.some(a => pending(a) && (role === 'implementer' || a.role === 'implementer'))) {
        throw new Error('Действующая попытка ещё может изменять рабочую копию')
      }
      r.attempts.push(attempt)
      if (role === 'implementer' && t) {
        const current = taskOf(r, taskId)!
        current.status = 'working'
        current.before ??= tree
        current.reason = undefined
        current.overrideModel = undefined
      }
      started = true
    }, role + ' · ' + (taskId || 'запуск'))
    return started ? attempt : undefined
  }

  async #execute(run: Run, role: Role, taskId: string, tree: string, ignore: Set<string>) {
    const attempt = this.#openAttempt(run, role, taskId, tree, ignore)
    if (!attempt) return
    const current = this.store.get(run.id)
    const cwd = cwdOf(current, attempt)
    let prompt: string
    try {
      if (role !== 'implementer') materialize(current, tree, cwd)
      prompt = rolePrompt(current, attempt)
    } catch (error) {
      this.#settle(run.id, attempt, { ok: false, kind: 'environment', reason: publicError(error) }, ignore)
      return
    }
    this.#change(run.id, 'attempt.running', r => {
      r.attempts.find(a => a.id === attempt.id)!.status = 'running'
    }, role)
    const out = await this.guardian.execute(current, attempt, { cwd, prompt, checks: role === 'qa' ? current.checks : undefined })
    this.#settle(run.id, attempt, out, ignore)
  }

  #settle(id: string, attempt: Attempt, raw: Outcome, ignore: Set<string>) {
    const current = this.store.get(id)
    let out = normalize(current, attempt, raw)
    let liveTree = current.workspaceTree
    if (attempt.role === 'implementer' || checkRoles.some(r => r === attempt.role)) liveTree = capture(current)
    if (attempt.role !== 'implementer' && (out.ok || out.checks?.length)) {
      try { verifyMaterialized(current, attempt.tree!, cwdOf(current, attempt)) }
      catch (error) { out = { ...out, ok: false, kind: 'invalid', checks: undefined, reason: 'Проверяемая копия изменилась: ' + publicError(error) } }
    }
    const changed = liveTree !== (taskOf(current, attempt.taskId)?.before ?? attempt.tree)
    if (attempt.role === 'implementer' && out.ok && (out.value as Handoff).status === 'changed' && !changed) {
      out = { ...out, ok: false, kind: 'invalid', reason: 'Исполнитель сообщил об изменении, но дерево Git не изменилось' }
    }

    this.#change(id, out.kind === 'interrupted' ? 'attempt.interrupted' : out.ok ? 'attempt.completed' : 'attempt.failed', run => {
      const a = run.attempts.find(c => c.id === attempt.id)
      if (!a || !pending(a)) return
      a.status = out.kind === 'interrupted' ? 'interrupted' : out.ok ? 'succeeded' : 'failed'
      a.outcome = out
      a.endedAt = stamp()
      if (attempt.generation !== generation(run, attempt.taskId)) {
        // Новое поручение не теряет уже записанные файлы, но не наследует их результат.
        if (attempt.role === 'implementer') run.workspaceTree = liveTree
        return
      }
      if (attempt.role === 'pm' && out.ok) run.brief = out.value as Brief
      if (attempt.role === 'orchestrator' && out.ok) {
        run.tasks = (out.value as PlanResult).tasks.map(t => ({ ...t, status: 'planned', generation: 0 }))
        syncReadiness(run)
      }
      if (attempt.role === 'implementer') {
        const task = taskOf(run, attempt.taskId)!
        const handoff = out.ok ? out.value as Handoff : undefined
        run.workspaceTree = liveTree
        for (const [kind, messages] of [['doubt', handoff?.doubts], ['backlog', handoff?.backlog]] as const) {
          for (const text of values(messages ?? [])) run.notes.push({ at: stamp(), kind, taskId: task.id, text })
        }
        if (handoff?.status === 'changed' || handoff?.status === 'unchanged' || (out.kind === 'interrupted' && changed)) {
          task.tree = liveTree
          task.status = 'checking'
          task.reason = out.kind === 'interrupted' ? 'Прерванные правки сохранены. Проверяем восстановленный снимок.' : undefined
        } else if (handoff?.status === 'decision') {
          const d = handoff.decision
          const saved = ensureDecision(run, {
            id: key('question', task.id, task.generation, liveTree!, d.question),
            title: d.question, reason: handoff.summary, tree: liveTree!, taskIds: descendants(run, task.id),
            options: values(d.options), recommendation: d.recommendation, evidence: values(d.evidence),
          })
          task.status = 'planned'
          task.tree = undefined
          task.reason = handoff.summary
          if (saved.status === 'approved') {
            setTaskBlocked(task, 'Исполнитель повторно запросил уже принятое решение. ' + handoff.summary)
          }
        } else if (handoff?.status === 'blocked') {
          setTaskBlocked(task, handoff.summary)
        } else {
          const failures = run.attempts.filter(x => x.taskId === task.id && x.generation === task.generation
            && x.role === 'implementer' && !x.outcome?.ok && !pending(x) && !ignore.has(x.id))
          if (!retryable(out) || failures.length > run.maxRetries) setTaskBlocked(task, out.reason ?? 'Не удалось выполнить задачу')
          else { task.status = 'ready'; task.reason = out.reason; task.remark = out.reason }
        }
        syncReadiness(run)
      }
      if (checkRoles.some(r => r === attempt.role) && liveTree === run.workspaceTree) {
        rollChecks(run, attempt.taskId, attempt.tree!, ignore)
      }
    }, attempt.role + ' · ' + (attempt.taskId || 'запуск') + (out.reason ? ' · ' + out.reason : ''))
  }

  #syncWorkspace(id: string) {
    const run = this.store.get(id)
    const tree = capture(run)
    if (run.workspaceTree === tree) return tree
    this.#change(id, 'workspace.observed', r => {
      if (r.workspaceTree && r.workspaceTree !== tree) {
        const active = r.tasks.filter(t => t.status === 'checking' && t.tree)
        for (const t of active) {
          t.generation++
          t.tree = tree
          t.reason = 'Дерево рабочей копии изменилось. Нужны проверки нового снимка.'
        }
        const invalid = new Set([FINAL, ...active.map(t => t.id)])
        for (const d of r.decisions) {
          if (invalid.has(d.taskIds[0]) && d.status !== 'superseded') d.status = 'superseded'
        }
        r.finalGeneration++
        r.finalTree = undefined
      }
      r.workspaceTree = tree
    }, 'Наблюдаемый снимок ' + tree)
    return tree
  }

  async #verify(run: Run, id: string, tree: string, ignore: Set<string>) {
    const settled = await Promise.allSettled(checkRoles
      .filter(role => !findProof(run, id, tree, role, ignore))
      .map(role => this.#execute(this.store.get(run.id), role, id, tree, ignore)))
    const unknown = settled.find(s => s.status === 'rejected')
    if (unknown) throw unknown.reason
    this.#syncWorkspace(run.id)
    this.#change(run.id, 'checks.reconciled', r => { rollChecks(r, id, tree, ignore) }, id)
  }

  async #drive(id: string, resume: boolean) {
    const original = this.store.get(id)
    if (original.status === 'done') return
    const ignore = new Set<string>()
    this.#change(id, 'run.started', r => {
      if (resume) {
        r.paused = false
        if (r.status === 'blocked' || r.tasks.some(t => t.status === 'blocked')) {
          for (const a of r.attempts) if (!pending(a)) ignore.add(a.id)
          for (const t of r.tasks) {
            if (t.status !== 'blocked') continue
            t.status = t.tree ? 'checking' : 'planned'
            t.reason = undefined
          }
        }
      }
      if (!r.paused) { r.status = 'running'; r.reason = undefined }
      syncReadiness(r)
    }, resume ? 'Продолжение из сохранённого состояния' : 'Обработка запуска')
    if (this.store.get(id).paused) return

    ensureWorktree(this.store.get(id))
    for (const a of this.store.get(id).attempts.filter(pending)) {
      const recovered = this.guardian.recover(this.store.get(id), a)
      const outcome: Outcome = recovered ?? { ok: false, kind: 'interrupted', reason: 'Попытка прервана до сохранения результата' }
      if (resume && outcome.kind === 'interrupted') ignore.add(a.id)
      this.#settle(id, a, outcome, ignore)
    }

    for (;;) {
      const before = this.store.get(id)
      if (before.paused || before.status === 'done' || before.status === 'blocked') return
      const tree = this.#syncWorkspace(id)
      const run = this.store.get(id)
      if (!run.brief) { await this.#execute(run, 'pm', '', tree, ignore); continue }
      if (!run.tasks.length) { await this.#execute(run, 'orchestrator', '', tree, ignore); continue }

      const checking = run.tasks.find(t => t.status === 'checking' && t.tree && !blockedByDecision(run, t.id))
      if (checking) {
        await this.#verify(run, checking.id, checking.tree!, ignore)
        continue
      }
      const ready = run.tasks.find(t => t.status === 'ready')
      if (ready) {
        const rejectedTrees = new Set(run.attempts.filter(a => a.taskId === ready.id && a.generation === ready.generation
          && proofFor(run, a)?.verdict === 'fail').map(a => a.tree))
        const leadTried = run.attempts.some(a => a.role === 'lead' && a.taskId === ready.id && a.generation === ready.generation)
        if (!leadTried && (ready.profile === 'complex' || rejectedTrees.size >= 2)) {
          await this.#execute(run, 'lead', ready.id, tree, ignore)
        } else await this.#execute(run, 'implementer', ready.id, tree, ignore)
        continue
      }
      if (run.tasks.some(t => t.status !== 'done')) {
        const waiting = run.decisions.some(d => d.status === 'pending')
        this.#change(id, waiting ? 'run.waiting' : 'run.blocked', r => {
          r.status = waiting ? 'waiting' : 'blocked'
          r.reason = waiting ? 'Нужны решения по отдельным задачам' :
            r.tasks.find(t => t.status === 'blocked')?.reason ?? 'Нет задач с подтверждёнными зависимостями'
        })
        return
      }

      if (run.finalTree !== tree) this.#change(id, 'final.snapshot', r => { r.finalTree = tree }, tree)
      const final = this.store.get(id)
      if (blockedByDecision(final, FINAL)) {
        this.#change(id, 'run.waiting', r => {
          r.status = 'waiting'; r.reason = 'Ожидается финальная оценка пользователя'
        })
        return
      }
      if (checkRoles.some(role => findProof(final, FINAL, tree, role, ignore)?.verdict !== 'pass') ||
        (final.finalApproval && !final.decisions.some(d => d.status === 'approved' && d.tree === tree && d.taskIds[0] === FINAL))) {
        await this.#verify(final, FINAL, tree, ignore)
        continue
      }

      const commit = finalize(final, tree)
      this.#change(id, 'run.completed', r => {
        r.finalCommit = commit
        r.status = 'done'
        r.reason = undefined
      }, commit)
      return
    }
  }
}
