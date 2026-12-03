import { FINAL, finalReworkTask, findProof, generation, pending } from '../src/run-proofs.ts'
import type { RoleProof } from '../src/run-proofs.ts'
import type { Attempt, Decision, Handoff, Run, Task } from '../src/domain.ts'

export const roleNames: Record<Attempt['role'], string> = {
  pm: 'PM', orchestrator: 'Оркестратор', lead: 'Техлид', implementer: 'Исполнитель', qa: 'QA', reviewer: 'Ревьюер',
}

export function taskSnapshot(run: Run, task: Task): string | undefined {
  if (task.tree) return task.tree
  // После отказа ревью рантайм переносит проверявшееся дерево в before.
  if (task.status === 'blocked' && task.before === run.workspaceTree) return task.before
}

export function currentAttempt(run: Run, attempt: Attempt): boolean {
  if (attempt.generation !== generation(run, attempt.taskId)) return false
  if (attempt.role === 'qa' && (attempt.checkRevision ?? 0) !== (run.checkRevision ?? 0)) return false
  if (attempt.role !== 'qa' && attempt.role !== 'reviewer') return true
  const task = run.tasks.find(t => t.id === attempt.taskId)
  const tree = attempt.taskId === FINAL ? run.finalTree : task && taskSnapshot(run, task)
  return Boolean(tree && attempt.tree === tree)
}

export function checkResults(run: Run, owner: string, tree?: string) {
  return {
    qa: tree ? findProof(run, owner, tree, 'qa') : undefined,
    reviewer: tree ? findProof(run, owner, tree, 'reviewer') : undefined,
  }
}

export function decisionDetails(run: Run, decision: Decision) {
  const owner = decision.taskIds[0]
  const task = run.tasks.find(t => t.id === owner)
  const final = owner === FINAL
  const checks = checkResults(run, owner, decision.tree)
  const isGate = final || task?.status === 'checking'
  const passed = checks.qa?.verdict === 'pass' && checks.reviewer?.verdict === 'pass'
  const handoff = task?.status === 'planned' && run.attempts.findLast(a =>
    a.taskId === owner && a.role === 'implementer' && a.status === 'succeeded' && currentAttempt(run, a) &&
    (a.outcome?.value as Handoff | undefined)?.status === 'decision' &&
    (a.outcome?.value as Handoff | undefined)?.decision?.question === decision.title)
  const current = decision.status === 'pending' && (isGate
    ? passed && (final
      ? run.finalTree === decision.tree && (!run.workspaceTree || run.workspaceTree === decision.tree)
      : task?.tree === decision.tree)
    : Boolean(handoff))
  const attempts = isGate ? [checks.qa?.attempt, checks.reviewer?.attempt].filter((a): a is Attempt => Boolean(a))
    : handoff ? [handoff] : []
  const visual = isGate && (/визуал|кадр|фрагмент|превью|демо|экран|дизайн|сцен|показ|интерфейс|video/i.test(decision.title)
    || mediaEvidence(attempts).length > 0)
  return { task, final, current, isGate, attempts, visual }
}

export function mediaEvidence(attempts: readonly Attempt[]) {
  return attempts.flatMap(attempt => (attempt.outcome?.artifacts ?? []).flatMap(file => {
    if (!/\.(?:png|jpe?g|webp|webm|mp4)$/i.test(file)) return []
    const media = /\.(?:webm|mp4)$/i.test(file) ? 'Запись' : 'Кадр'
    const viewport = /desktop|wide|десктоп/i.test(file) ? 'десктоп' :
      /portrait|mobile|моб|портрет/i.test(file) ? 'мобильный' : undefined
    const stage = /waterline/i.test(file) ? 'ватерлиния' :
      /underwater/i.test(file) ? 'под водой' : /surface/i.test(file) ? 'поверхность' : undefined
    const label = [media, viewport, stage].filter(Boolean).join(' · ')
    const rank = /ватерлиния/.test(label) && !/resized/i.test(file) ? 0 : media === 'Запись' ? 1 : 2
    return [{ attempt, file, label, rank }]
  })).sort((a, b) => a.rank - b.rank)
}

type MainAction =
  | { kind: 'decision'; id: string; label: string }
  | { kind: 'task'; id: string; label: string; attemptId?: string; rework?: boolean }
  | { kind: 'resume' | 'git'; label: string }

interface Summary {
  kind: 'offline' | 'decision' | 'result' | 'technical' | 'resume' | 'active' | 'done' | 'idle'
  title: string
  reason: string
  next: string
  task?: Task
  checks: ReturnType<typeof checkResults>
  decision?: Decision
  action?: MainAction
  activeAttempts: Attempt[]
  blockedProof?: RoleProof
}

export function summarizeRun(run: Run, online: boolean, active: boolean): Summary {
  const live = active ? run.attempts.filter(pending) : []
  const pendingDecisions = run.decisions.filter(d => d.status === 'pending')
  const decision = pendingDecisions.find(d => decisionDetails(run, d).current)
  const taskProgress = (task: Task) => checkResults(run, task.id, taskSnapshot(run, task))
  const blockedTask = run.tasks.find(t => t.status === 'blocked' && taskProgress(t).reviewer?.verdict === 'fail')
    ?? run.tasks.find(t => t.status === 'blocked')
  const focus = (decision && decisionDetails(run, decision).task)
    || (!active && blockedTask)
    || run.tasks.find(t => live.some(a => a.taskId === t.id))
    || run.tasks.find(t => t.status === 'checking' || t.status === 'working')
    || run.tasks.find(t => t.status === 'ready')
    || (run.status === 'done' ? undefined : run.tasks.find(t => t.status !== 'done'))
  const final = decision?.taskIds[0] === FINAL || (!focus && Boolean(run.finalTree))
  const common = {
    task: focus,
    checks: final ? checkResults(run, FINAL, decision?.tree ?? run.finalTree) :
      focus ? taskProgress(focus) : checkResults(run, ''),
    activeAttempts: online ? live : [],
  }
  if (!online) {
    return { ...common, kind: 'offline', title: 'Нет связи с сервером',
      reason: decision ? 'По последним данным запуск ждал решения.' : run.paused ? 'По последним данным запуск был на паузе.' : {
        queued: 'По последним данным запуск был в очереди.',
        running: 'По последним данным шла работа. Сейчас её состояние неизвестно.',
        waiting: 'По последним данным запуск ждал решения.',
        blocked: 'По последним данным работа упёрлась в блокер.',
        done: 'Последнее известное состояние — запуск завершён.',
      }[run.status],
      next: 'Дождитесь подключения к локальному рантайму. Доска обновится сама.' }
  }
  if (run.status === 'done') {
    return { ...common, kind: 'done', title: 'Завершён', reason: run.finalCommit ? 'Итог сохранён в локальной ветке Git.' : 'Запуск закрыт рантаймом.',
      next: 'Откройте ветку, коммит и diff результата.', action: { kind: 'git', label: 'Открыть итог Git' } }
  }
  if (decision) {
    const details = decisionDetails(run, decision)
    return { ...common, decision, kind: 'decision',
      title: details.visual ? 'QA и ревью прошли, нужен визуальный просмотр' :
        details.final ? 'QA и ревью прошли, нужно финальное одобрение' :
        details.isGate ? 'QA и ревью прошли, нужно одобрение' : 'Нужен ответ для продолжения',
      reason: decision.title, next: 'Откройте решение и посмотрите доказательства перед выбором.',
      action: { kind: 'decision', id: decision.id, label: 'Открыть решение' } }
  }
  if (!active && (run.status === 'blocked' || blockedTask || pendingDecisions.length)) {
    const currentTask = blockedTask ?? focus
    const checks = currentTask ? taskProgress(currentTask) : common.checks
    const rejected = [checks.reviewer, checks.qa].find(p => p?.verdict === 'fail')
    const lastFailure = run.attempts.findLast(a => currentAttempt(run, a) && a.status === 'failed' &&
      a.taskId === (currentTask?.id ?? (run.finalTree ? FINAL : '')))
    const kind = lastFailure?.outcome?.kind
    const unable = [checks.qa, checks.reviewer].find(p => p?.verdict === 'blocked')
    const handoff = currentTask && run.attempts.findLast(a => a.taskId === currentTask.id &&
      a.role === 'implementer' && currentAttempt(run, a) &&
      (a.outcome?.value as Handoff | undefined)?.status === 'blocked')
    if (rejected || handoff) {
      const rework = currentTask ?? (run.finalTree ? finalReworkTask(run) : undefined)
      return { ...common, task: rework, checks, kind: 'result', title: 'Результат требует переделки',
        reason: rejected?.findings.find(Boolean) || rejected?.summary || currentTask?.reason || 'Исполнитель не смог завершить работу.',
        next: rework ? 'Откройте форму и укажите, что исправить.' : 'Откройте итоговые проверки и замечания.',
        blockedProof: rejected,
        action: rework ? { kind: 'task', id: rework.id, label: 'Попросить переделать', rework: true }
          : { kind: 'git', label: 'Открыть итоговые проверки' } }
    }
    const reason = pendingDecisions.length ? 'Сохранённое решение не подтверждено на актуальном снимке.' :
      lastFailure?.outcome?.reason || unable?.findings.find(Boolean) || unable?.summary || currentTask?.reason || run.reason || 'Рантайм не назвал причину.'
    const next = kind === 'model' ? 'Проверьте доступ к выбранной модели Codex.' :
      /bwrap|bubblewrap|изоляци/i.test(reason) ? 'Проверьте bubblewrap и поддержку пространств имён Linux.' :
      /удерживает|может писать|ещё жив/i.test(reason) ? 'Дождитесь завершения прежнего процесса и проверьте его состояние.' :
      pendingDecisions.length ? 'Проверьте снимок и конфигурацию QA. Это решение нельзя принять с этой доски.' :
      kind === 'timeout' ? 'Проверьте длительность команды и лимит времени запуска.' :
      'Проверьте указанные настройки или окружение перед новой попыткой.'
    return { ...common, task: currentTask, checks, kind: 'technical', title: 'Технический блокер', reason, next,
      blockedProof: unable,
      action: currentTask ? { kind: 'task', id: currentTask.id, label: 'Открыть задачу', attemptId: lastFailure?.id || unable?.attempt.id } : undefined }
  }
  if (active) {
    return { ...common, kind: 'active', title: run.paused ? 'Пауза запрошена' : 'В работе',
      reason: live.length ? [...new Set(live.map(a => roleNames[a.role] + (currentAttempt(run, a) ? '' : ' (предыдущая попытка)')))].join(' · ')
        : 'Рантайм готовит следующий шаг.',
      next: run.paused ? 'Текущая попытка завершается. Новые шаги пока не запускаются.' :
        live.some(a => a.role === 'qa' || a.role === 'reviewer') ? 'Дождитесь результата проверок.' : 'Дождитесь следующего шага.',
      action: focus ? { kind: 'task', id: focus.id, label: 'Открыть задачу' } : undefined }
  }
  const interruptedCheck = run.attempts.some(a => currentAttempt(run, a) && (a.role === 'qa' || a.role === 'reviewer') &&
    (pending(a) || a.status === 'interrupted') && findProof(run, a.taskId, a.tree!, a.role)?.verdict !== 'pass')
  if (run.paused || run.status === 'running' || run.status === 'queued') {
    return { ...common, kind: 'resume', title: run.paused ? 'На паузе' : run.status === 'queued' ? 'Готов к запуску' : 'Работа остановлена',
      reason: interruptedCheck ? 'Актуальный снимок сохранён. Не все проверки завершились.' :
        run.status === 'queued' ? 'Запуск ждёт начала работы.' : 'Состояние и рабочая копия сохранены.',
      next: interruptedCheck ? 'Возобновите проверку. Уже принятые результаты сохранятся.' : 'Продолжите из сохранённого состояния.',
      action: { kind: 'resume', label: interruptedCheck ? 'Продолжить проверку' : 'Продолжить' } }
  }
  return { ...common, kind: 'idle', title: 'Запуск ждёт', reason: 'Нет актуального решения, которое можно принять.',
    next: 'Проверьте состояние задачи.', action: focus ? { kind: 'task', id: focus.id, label: 'Открыть задачу' } : undefined }
}
